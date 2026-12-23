import { Injectable, type OnModuleInit } from "@nestjs/common";
import { InjectConnection, InjectModel } from "@nestjs/mongoose";
import { Types, type ClientSession, type Connection, type Model } from "mongoose";
import { ApiException } from "../../common/exceptions/api.exception.js";
import type { ApiMeta } from "../../common/types/api-response.interface.js";
import { inicioDoDiaNoFuso, somarDias, type DataCivil } from "../../common/utils/data-brasilia.util.js";
import { executarEmTransacao } from "../../database/transacao.util.js";
import { ProdutosRepository } from "../produtos/produtos.repository.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import type { ProdutoDocument } from "../produtos/schemas/produto.schema.js";
import { urlCapaDoProduto, urlsImagensDoProduto } from "../produtos/utils/midias.util.js";
import { normalizarTamanho } from "../produtos/utils/normalizacao.util.js";
import type { CustoAberturaDto } from "../produtos/dto/custo-abertura.dto.js";
import type { EntradaEstoqueDto } from "./dto/entrada-estoque.dto.js";
import type { ListarEstoqueQueryDto } from "./dto/listar-estoque-query.dto.js";
import type { ListarMovimentacoesQueryDto } from "./dto/listar-movimentacoes-query.dto.js";
import type { SaidaEstoqueDto } from "./dto/saida-estoque.dto.js";
import { acumularLinha, contadoresVazios, situacaoDe, somarContadores, type ContadoresTamanho, type SituacaoEstoque } from "./contadores-estoque.js";
import { registrarMovimentacaoEstoque, snapshotDoLedger } from "./registrar-movimentacao-estoque.js";
import {
  MovimentacaoEstoque,
  type MovimentacaoEstoqueDocument,
  type OrigemMovimentacaoEstoque,
  type TipoMovimentacaoEstoque,
} from "./schemas/movimentacao-estoque.schema.js";

/**
 * Fase 22.1 — pedido à porta única de movimentação (`EstoqueService.movimentar`). `tamanhoId` OU `tamanho` (nome,
 * só na entrada — cria o tamanho na variante). `idempotencyKey`/`idempotencyAssinatura` só são gravadas quando
 * informadas (operações manuais com chave).
 */
export interface MovimentacaoSolicitada {
  produtoId: string;
  varianteId: string;
  tamanhoId?: string;
  tamanho?: string;
  tipo: TipoMovimentacaoEstoque;
  quantidade: number;
  motivo: string | null;
  usuarioId: string | null;
  origem: OrigemMovimentacaoEstoque;
  vendaId?: string | null;
  /** Aquisições — aquisição de origem (`aquisicao`/`aquisicao_ajuste`). */
  aquisicaoId?: string | null;
  /** Aquisições — custo da abertura na 1ª entrada de produto sem aquisição (padrão: estimado). */
  custoAbertura?: CustoAberturaDto;
  /** Repassado a `ajustarQuantidadeTamanho` (Fase 54.2): só a entrada manual exige o tamanho nas configurações. */
  exigirTamanhoCadastrado?: boolean;
  idempotencyKey?: string;
  idempotencyAssinatura?: string;
}

export interface MovimentacaoAplicada {
  produto: ProdutoDocument;
  tamanhoId: string;
  saldoResultante: number;
  movimentacao: MovimentacaoEstoqueDocument;
}

const MENSAGEM_CHAVE_REUSADA =
  "Esta idempotencyKey já foi usada para uma movimentação de estoque diferente. Gere uma nova chave para esta operação.";

/**
 * Fase 8.1 (F-05) — uma linha do histórico de estoque, como a API devolve. Só campos que o ledger grava; a chave e a
 * assinatura de idempotência (internas) nunca saem. `motivo`/`usuarioId`/`vendaId` podem ser `null`.
 */
export interface MovimentacaoEstoqueResumo {
  id: string;
  produtoId: string;
  varianteId: string;
  tamanhoId: string;
  tipo: TipoMovimentacaoEstoque;
  quantidade: number;
  saldoResultante: number;
  motivo: string | null;
  usuarioId: string | null;
  origem: OrigemMovimentacaoEstoque;
  vendaId: string | null;
  /** Aquisições — aquisição de origem e snapshot do item (legíveis mesmo depois da exclusão física do produto). */
  aquisicaoId: string | null;
  codProduto: string | null;
  nomeProduto: string | null;
  cor: string | null;
  tamanho: string | null;
  /** ISO 8601 (UTC). */
  criadoEm: string;
}

/** Aquisições — contadores de um tamanho (ledger) com o saldo atual e a situação calculada. */
export interface ContadoresTamanhoResposta extends ContadoresTamanho {
  tamanhoId: string;
  tamanho: string;
  disponivel: number;
  situacao: SituacaoEstoque;
}

export interface ContadoresProdutoResposta {
  produtoId: string;
  totais: ContadoresTamanho & { disponivel: number; situacao: SituacaoEstoque };
  variantes: { varianteId: string; cor: string; tamanhos: ContadoresTamanhoResposta[] }[];
}

export interface PaginaMovimentacoes {
  data: MovimentacaoEstoqueResumo[];
  meta: ApiMeta;
}

/** Espelha `ResumoEstoqueProduto` (`src/types/estoque.ts`) — a tela de Estoque não vê o produto inteiro. */
export interface ResumoEstoqueProduto {
  produtoId: string;
  codProduto: string;
  nome: string;
  categoria: string;
  foto: string | null;
  fotos: string[];
  cores: {
    varianteId: string;
    cor: string;
    quantidade: number;
    tamanhos: { id: string; tamanho: string; quantidade: number }[];
  }[];
  colecaoId: string | null;
  campanhaId: string | null;
  quantidadeTotal: number;
  totalVariantes: number;
  estoqueZeradoEm: string | null;
}

@Injectable()
export class EstoqueService implements OnModuleInit {
  constructor(
    private readonly produtosService: ProdutosService,
    private readonly produtosRepository: ProdutosRepository,
    @InjectModel(MovimentacaoEstoque.name) private readonly movimentacaoModel: Model<MovimentacaoEstoqueDocument>,
    @InjectConnection() private readonly conexao: Connection,
  ) {}

  /**
   * Fase 22.1 — a idempotência das operações manuais depende do índice único parcial de `idempotencyKey`. Aguarda a
   * criação dos índices do model no boot (o mesmo `init()` que o Mongoose já dispara sozinho — aqui só é ESPERADO),
   * para que nenhuma requisição com chave rode antes de o índice existir. Não usa `syncIndexes()`: nunca remove índice.
   */
  async onModuleInit(): Promise<void> {
    await this.movimentacaoModel.init();
  }

  /**
   * Fase 8.1 (F-05) — histórico do ledger `movimentacoes_estoque`, SOMENTE LEITURA (nenhuma escrita, nenhuma
   * reconstrução: só devolve o que foi gravado). Filtros combinados com E; ordem decrescente por `criadoEm` e, no
   * empate, por `_id` (ordem estável entre páginas). `de`/`ate` são dias civis de Brasília, inclusivos.
   */
  async listarMovimentacoes(query: ListarMovimentacoesQueryDto): Promise<PaginaMovimentacoes> {
    const filtro: Record<string, unknown> = {};
    if (query.produtoId) filtro["produtoId"] = new Types.ObjectId(query.produtoId);
    if (query.varianteId) filtro["varianteId"] = query.varianteId;
    if (query.tamanhoId) filtro["tamanhoId"] = query.tamanhoId;
    if (query.tipo) filtro["tipo"] = query.tipo;
    if (query.origem) filtro["origem"] = query.origem === "abertura" ? { $in: ["abertura", "cadastro"] } : query.origem;
    if (query.aquisicaoId) filtro["aquisicaoId"] = new Types.ObjectId(query.aquisicaoId);

    const inicio = query.de ? dataDoFiltro(query.de, "de") : null;
    const fimInclusivo = query.ate ? dataDoFiltro(query.ate, "ate") : null;
    if (inicio && fimInclusivo && compararDatas(inicio, fimInclusivo) > 0) {
      throw ApiException.validation("Dados inválidos.", [{ field: "ate", message: "A data final deve ser igual ou posterior à data inicial." }]);
    }
    if (inicio || fimInclusivo) {
      const periodo: Record<string, Date> = {};
      if (inicio) periodo["$gte"] = inicioDoDiaNoFuso(inicio);
      if (fimInclusivo) periodo["$lt"] = inicioDoDiaNoFuso(somarDias(fimInclusivo, 1));
      filtro["criadoEm"] = periodo;
    }

    const [linhas, total] = await Promise.all([
      this.movimentacaoModel
        .find(filtro)
        .sort({ criadoEm: -1, _id: -1 })
        .skip((query.page - 1) * query.limit)
        .limit(query.limit)
        .lean<LinhaDoLedger[]>()
        .exec(),
      this.movimentacaoModel.countDocuments(filtro).exec(),
    ]);

    return {
      data: linhas.map(mapearMovimentacao),
      meta: { total, page: query.page, limit: query.limit, totalPages: Math.max(1, Math.ceil(total / query.limit)) },
    };
  }

  /**
   * Aquisições — contadores por variante/tamanho do produto (adquirida, vendida, devolvida, outras entradas/saídas),
   * calculados a partir do ledger, mais o saldo atual e a situação. Só leitura.
   */
  async contadoresDoProduto(produtoId: string): Promise<ContadoresProdutoResposta> {
    const produto = await this.produtosRepository.encontrarPorIdOuFalhar(produtoId);
    const linhas = await this.movimentacaoModel
      .find({ produtoId: produto._id }, { tamanhoId: 1, tipo: 1, origem: 1, quantidade: 1 })
      .lean<{ tamanhoId: string; tipo: TipoMovimentacaoEstoque; origem?: OrigemMovimentacaoEstoque; quantidade: number }[]>()
      .exec();
    const porTamanho = new Map<string, ContadoresTamanho>();
    for (const linha of linhas) {
      const contadores = porTamanho.get(linha.tamanhoId) ?? contadoresVazios();
      acumularLinha(contadores, linha);
      porTamanho.set(linha.tamanhoId, contadores);
    }
    const totais = contadoresVazios();
    const variantes = produto.variantes.map((variante) => ({
      varianteId: String(variante._id),
      cor: variante.cor,
      tamanhos: variante.tamanhos.map((tamanho) => {
        const contadores = porTamanho.get(String(tamanho._id)) ?? contadoresVazios();
        somarContadores(totais, contadores);
        return {
          ...contadores,
          tamanhoId: String(tamanho._id),
          tamanho: tamanho.tamanho,
          disponivel: tamanho.quantidade,
          situacao: situacaoDe(tamanho.quantidade, contadores),
        };
      }),
    }));
    return {
      produtoId: produto.id,
      totais: { ...totais, disponivel: produto.quantidadeTotal, situacao: situacaoDe(produto.quantidadeTotal, totais) },
      variantes,
    };
  }

  async listar(query: ListarEstoqueQueryDto): Promise<ResumoEstoqueProduto[]> {
    const filtro: Record<string, unknown> = {};
    const termo = query.busca?.trim();
    if (termo) {
      const regex = new RegExp(termo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filtro["$or"] = [{ nome: regex }, { codProduto: regex }];
    }
    if (query.disponibilidade === "disponivel") filtro["quantidadeTotal"] = { $gt: 0 };
    if (query.disponibilidade === "sem-estoque") filtro["quantidadeTotal"] = { $lte: 0 };

    const produtos = await this.produtosRepository.listarTodosAtivos(filtro);
    return produtos.map(mapearResumo);
  }

  /**
   * Fase 22.1 — PORTA ÚNICA de movimentação de estoque: ajusta o saldo do tamanho (pela regra e pela concorrência
   * otimista já existentes em `ProdutosService.ajustarQuantidadeTamanho` — nada duplicado aqui) e grava a linha do
   * ledger `movimentacoes_estoque`, as DUAS escritas na MESMA sessão. A sessão é obrigatória: quem chama abre a
   * transação (`executarEmTransacao`) e qualquer erro aqui — saldo insuficiente, tamanho inexistente, falha do
   * ledger, chave duplicada — propaga e desfaz tudo. Nunca há saldo sem histórico nem histórico sem saldo.
   *
   * Hoje usada pelas entradas/saídas manuais. Vendas e cancelamentos continuam com a gravação própria deles (já
   * transacional desde a F04) — migrá-los para esta porta é uma fase futura, fora do escopo da 22.1.
   */
  async movimentar(dados: MovimentacaoSolicitada, sessao: ClientSession): Promise<MovimentacaoAplicada> {
    if (dados.tipo !== "entrada" && dados.tipo !== "saida") {
      throw ApiException.validation("Dados inválidos.", [{ field: "tipo", message: "Tipo de movimentação inválido." }]);
    }
    if (!Number.isInteger(dados.quantidade) || dados.quantidade <= 0) {
      throw ApiException.validation("Dados inválidos.", [{ field: "quantidade", message: "Quantidade deve ser um inteiro maior que zero." }]);
    }

    const { produto, tamanhoId, saldoResultante } = await this.produtosService.ajustarQuantidadeTamanho(
      dados.produtoId,
      dados.varianteId,
      {
        tamanhoId: dados.tamanhoId,
        tamanho: dados.tamanho,
        delta: dados.tipo === "entrada" ? dados.quantidade : -dados.quantidade,
        // Saída nunca cria tamanho; entrada pode criá-lo pelo nome (comportamento já existente).
        exigirExistente: dados.tipo === "saida",
        exigirTamanhoCadastrado: dados.exigirTamanhoCadastrado ?? false,
        custoAbertura: dados.custoAbertura,
      },
      sessao,
    );

    const movimentacao = await registrarMovimentacaoEstoque(
      this.movimentacaoModel,
      {
        produtoId: produto.id,
        varianteId: dados.varianteId,
        tamanhoId,
        tipo: dados.tipo,
        quantidade: dados.quantidade,
        saldoResultante,
        motivo: dados.motivo,
        usuarioId: dados.usuarioId,
        origem: dados.origem,
        vendaId: dados.vendaId ?? null,
        aquisicaoId: dados.aquisicaoId ?? null,
        snapshot: snapshotDoLedger(produto, dados.varianteId, tamanhoId),
        idempotencyKey: dados.idempotencyKey,
        idempotencyAssinatura: dados.idempotencyAssinatura,
      },
      sessao,
    );

    return { produto, tamanhoId, saldoResultante, movimentacao };
  }

  async entrada(dto: EntradaEstoqueDto, usuarioId: string | null): Promise<ProdutoDocument> {
    return this.registrarManual(
      {
        produtoId: dto.produtoId,
        varianteId: dto.varianteId,
        tamanhoId: dto.tamanhoId,
        tamanho: dto.tamanho,
        tipo: "entrada",
        quantidade: dto.quantidade,
        motivo: null,
        usuarioId,
        origem: "manual",
        // Fase 54.2 — só a entrada de estoque (único ponto onde um tamanho
        // pode ser digitado como texto livre, criando-o na hora) exige que
        // ele já esteja em `configuracoes.tamanhos`.
        exigirTamanhoCadastrado: true,
        custoAbertura: dto.custoAbertura,
      },
      dto.idempotencyKey,
    );
  }

  async saida(dto: SaidaEstoqueDto, usuarioId: string | null): Promise<ProdutoDocument> {
    return this.registrarManual(
      {
        produtoId: dto.produtoId,
        varianteId: dto.varianteId,
        tamanhoId: dto.tamanhoId,
        tipo: "saida",
        quantidade: dto.quantidade,
        motivo: dto.motivo,
        usuarioId,
        origem: "manual",
      },
      dto.idempotencyKey,
    );
  }

  /**
   * Fase 22.1 — entrada/saída manual pela porta única, numa transação própria, com idempotência OPCIONAL:
   *   - sem chave: comportamento de sempre (cada chamada lança uma movimentação);
   *   - chave já usada com a MESMA assinatura: replay — não lança de novo, devolve o produto no estado atual;
   *   - chave já usada com assinatura DIFERENTE (outra operação, produto, tamanho, quantidade ou motivo): 409;
   *   - duas chamadas simultâneas com a mesma chave: o índice único deixa só uma confirmar; a outra tem a transação
   *     inteira abortada (inclusive o saldo) e cai no replay acima.
   * A chave identifica UMA operação manual de estoque em todo o ledger (mesmo escopo global de `movimentos_caixa`).
   */
  private async registrarManual(dados: MovimentacaoSolicitada, idempotencyKey: string | undefined): Promise<ProdutoDocument> {
    if (!idempotencyKey) {
      const { produto } = await executarEmTransacao(this.conexao, (sessao) => this.movimentar(dados, sessao));
      return produto;
    }

    const assinatura = assinaturaDaOperacaoManual(dados);
    const anterior = await this.replayDaChave(idempotencyKey, assinatura);
    if (anterior) return anterior;

    try {
      const { produto } = await executarEmTransacao(this.conexao, (sessao) =>
        this.movimentar({ ...dados, idempotencyKey, idempotencyAssinatura: assinatura }, sessao),
      );
      return produto;
    } catch (erro) {
      if (ehChaveDeIdempotenciaDuplicada(erro)) {
        const vencedora = await this.replayDaChave(idempotencyKey, assinatura);
        if (vencedora) return vencedora;
      }
      throw erro;
    }
  }

  /** `null` se a chave nunca foi usada; 409 se foi usada para outra operação; senão o produto atual (replay). */
  private async replayDaChave(idempotencyKey: string, assinatura: string): Promise<ProdutoDocument | null> {
    const existente = await this.movimentacaoModel.findOne({ idempotencyKey }).exec();
    if (!existente) return null;
    if (existente.idempotencyAssinatura !== assinatura) throw ApiException.conflict(MENSAGEM_CHAVE_REUSADA);
    return this.produtosService.obterPorId(String(existente.produtoId));
  }
}

/**
 * JSON canônico (ordem fixa de campos) do que define uma operação manual: operação, produto, variante, tamanho
 * (id ou nome normalizado), quantidade e motivo (sem espaços nas pontas). `usuarioId` fica de fora: um retry do
 * mesmo pedido é a mesma operação.
 */
function assinaturaDaOperacaoManual(dados: MovimentacaoSolicitada): string {
  return JSON.stringify({
    operacao: `estoque.${dados.tipo}`,
    produtoId: dados.produtoId,
    varianteId: dados.varianteId,
    tamanhoId: dados.tamanhoId ?? null,
    tamanho: dados.tamanho?.trim() ? normalizarTamanho(dados.tamanho) : null,
    quantidade: dados.quantidade,
    motivo: dados.motivo?.trim() ?? null,
    custoAbertura: dados.custoAbertura ? { modo: dados.custoAbertura.modo, unitario: dados.custoAbertura.unitario ?? null } : null,
  });
}

/** E11000 especificamente no índice de `idempotencyKey` (nunca mascara outra violação de unicidade). */
function ehChaveDeIdempotenciaDuplicada(erro: unknown): boolean {
  if (typeof erro !== "object" || erro === null || (erro as { code?: unknown }).code !== 11000) return false;
  const keyPattern = (erro as { keyPattern?: Record<string, unknown> }).keyPattern;
  if (keyPattern) return "idempotencyKey" in keyPattern;
  return String((erro as { message?: unknown }).message ?? "").includes("idempotencyKey");
}

/** Documento cru do ledger (`lean`). `origem` pode faltar nos registros anteriores à F04 (lidos como `manual`). */
interface LinhaDoLedger {
  _id: Types.ObjectId;
  produtoId: Types.ObjectId;
  varianteId: string;
  tamanhoId: string;
  tipo: TipoMovimentacaoEstoque;
  quantidade: number;
  saldoResultante: number;
  motivo?: string | null;
  usuarioId?: string | null;
  origem?: OrigemMovimentacaoEstoque;
  vendaId?: string | null;
  aquisicaoId?: Types.ObjectId | null;
  codProduto?: string | null;
  nomeProduto?: string | null;
  cor?: string | null;
  tamanho?: string | null;
  criadoEm: Date;
}

function mapearMovimentacao(linha: LinhaDoLedger): MovimentacaoEstoqueResumo {
  return {
    id: String(linha._id),
    produtoId: String(linha.produtoId),
    varianteId: linha.varianteId,
    tamanhoId: linha.tamanhoId,
    tipo: linha.tipo,
    quantidade: linha.quantidade,
    saldoResultante: linha.saldoResultante,
    motivo: linha.motivo ?? null,
    usuarioId: linha.usuarioId ?? null,
    origem: linha.origem ?? "manual",
    vendaId: linha.vendaId ?? null,
    aquisicaoId: linha.aquisicaoId ? String(linha.aquisicaoId) : null,
    codProduto: linha.codProduto ?? null,
    nomeProduto: linha.nomeProduto ?? null,
    cor: linha.cor ?? null,
    tamanho: linha.tamanho ?? null,
    criadoEm: linha.criadoEm.toISOString(),
  };
}

/** AAAA-MM-DD (formato já validado no DTO) → data civil, recusando datas inexistentes (ex.: 2026-02-30). */
function dataDoFiltro(valor: string, campo: "de" | "ate"): DataCivil {
  const [ano, mes, dia] = valor.split("-").map(Number) as [number, number, number];
  const data = { ano, mes, dia };
  const conferida = somarDias(data, 0);
  if (mes < 1 || mes > 12 || conferida.ano !== ano || conferida.mes !== mes || conferida.dia !== dia) {
    throw ApiException.validation("Dados inválidos.", [{ field: campo, message: "Data inexistente." }]);
  }
  return data;
}

function compararDatas(a: DataCivil, b: DataCivil): number {
  return a.ano - b.ano || a.mes - b.mes || a.dia - b.dia;
}

function mapearResumo(produto: ProdutoDocument): ResumoEstoqueProduto {
  // Fase 7 — `foto` é a capa do produto e `fotos` todas as imagens, variante a variante (principal primeiro).
  return {
    produtoId: produto.id,
    codProduto: produto.codProduto,
    nome: produto.nome,
    categoria: produto.categoria,
    foto: urlCapaDoProduto(produto),
    fotos: urlsImagensDoProduto(produto),
    cores: produto.variantes.map((variante) => ({
      varianteId: String(variante._id),
      cor: variante.cor,
      quantidade: variante.quantidadeVariante,
      tamanhos: variante.tamanhos.map((tamanho) => ({
        id: String(tamanho._id),
        tamanho: tamanho.tamanho,
        quantidade: tamanho.quantidade,
      })),
    })),
    colecaoId: produto.colecaoId,
    campanhaId: produto.campanhaId,
    quantidadeTotal: produto.quantidadeTotal,
    totalVariantes: produto.variantes.length,
    estoqueZeradoEm: produto.estoqueZeradoEm ? produto.estoqueZeradoEm.toISOString() : null,
  };
}
