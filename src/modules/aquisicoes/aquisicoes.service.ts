import { HttpStatus, Injectable } from "@nestjs/common";
import { InjectConnection, InjectModel } from "@nestjs/mongoose";
import { isValidObjectId, Types, type ClientSession, type Connection, type Model } from "mongoose";
import { ERROR_CODES } from "../../common/constants/error-codes.constant.js";
import { ApiException } from "../../common/exceptions/api.exception.js";
import type { ApiMeta } from "../../common/types/api-response.interface.js";
import { dataCivilNoFuso, somarDias, type DataCivil } from "../../common/utils/data-brasilia.util.js";
import { ErroFormacaoPreco, formarPreco, paraCentavos, type ResultadoFormacaoPreco } from "../../common/utils/formacao-preco.util.js";
import { executarEmTransacao } from "../../database/transacao.util.js";
import { ConfiguracoesRepository } from "../configuracoes/configuracoes.repository.js";
import { EstoqueService } from "../estoque/estoque.service.js";
import { MovimentacaoEstoque, type MovimentacaoEstoqueDocument } from "../estoque/schemas/movimentacao-estoque.schema.js";
import { ProdutosRepository } from "../produtos/produtos.repository.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import type { ProdutoDocument } from "../produtos/schemas/produto.schema.js";
import { custoDesconhecido } from "../produtos/schemas/custo-produto.schema.js";
import { FotosExibicaoService } from "../media/fotos-historicas/fotos-exibicao.service.js";
import { conflitoTamanhoUnico, normalizarCategoria, normalizarCor, normalizarTamanho } from "../produtos/utils/normalizacao.util.js";
import { SequenciasService } from "../sequencias/sequencias.service.js";
import { CHAVE_SEQUENCIA_AQUISICAO, DIGITOS_CODIGO_AQUISICAO, MAXIMO_ITENS_AQUISICAO, PREFIXO_CODIGO_AQUISICAO } from "./aquisicoes.constants.js";
import type { AtualizarCabecalhoAquisicaoDto } from "./dto/atualizar-cabecalho-aquisicao.dto.js";
import type { CabecalhoAquisicaoDto } from "./dto/cabecalho-aquisicao.dto.js";
import type { CriarAquisicaoDto } from "./dto/criar-aquisicao.dto.js";
import type { CombinacaoAquisicaoDto, ItemAquisicaoDto, PreviaPrecoDto } from "./dto/item-aquisicao.dto.js";
import type { ListarAquisicoesQueryDto, UltimoCustoQueryDto } from "./dto/listar-aquisicoes-query.dto.js";
import { Aquisicao, type AquisicaoDocument, type CombinacaoAquisicao, type ItemAquisicao } from "./schemas/aquisicao.schema.js";

/** Item do detalhe, enriquecido com o estado atual do produto (que pode ter sido excluído). */
export interface ItemAquisicaoDetalhe extends Record<string, unknown> {
  produtoExiste: boolean;
  precoVendaAtual: number | null;
  estoqueAtual: number | null;
  foto: string | null;
}

export interface UltimoCusto {
  custoUnitario: number;
  precoSugerido: number;
  data: string;
  local: string;
  cidade: string;
  uf: string;
  aquisicaoId: string;
  codAquisicao: string;
}

/** Combinação normalizada (rótulos canônicos das listas de configuração). */
interface CombinacaoAlvo {
  cor: string;
  tamanho: string;
  quantidade: number;
}

const chaveDaCombinacao = (cor: string, tamanho: string) => `${normalizarCor(cor)}|${normalizarTamanho(tamanho)}`;

/** Nome normalizado (sem acentos, minúsculas, espaços simples) — mesmo critério das categorias. */
export function normalizarNomeProduto(nome: string): string {
  return normalizarCategoria(nome);
}

/**
 * Aquisições (spec v3, seções 10 e 11; ajustes A-3 e A-4) — rascunho persistido sem estoque; confirmação transacional
 * pela porta única de estoque (`EstoqueService.movimentar`, ledger `aquisicao` com snapshot); edição posterior por
 * quantidade-alvo, validada contra o que já saiu (`aquisicao_ajuste`); vendas e ajustes nunca alteram a aquisição.
 */
@Injectable()
export class AquisicoesService {
  constructor(
    @InjectModel(Aquisicao.name) private readonly aquisicaoModel: Model<AquisicaoDocument>,
    @InjectModel(MovimentacaoEstoque.name) private readonly movimentacaoModel: Model<MovimentacaoEstoqueDocument>,
    private readonly produtosRepository: ProdutosRepository,
    private readonly produtosService: ProdutosService,
    private readonly estoqueService: EstoqueService,
    private readonly configuracoesRepository: ConfiguracoesRepository,
    private readonly sequenciasService: SequenciasService,
    private readonly fotosExibicao: FotosExibicaoService,
    @InjectConnection() private readonly conexao: Connection,
  ) {}

  // ───────────────────────────── criação, leitura, cabeçalho ─────────────────────────────

  /** Cria o rascunho. Repetir a MESMA `idempotencyKey` devolve o rascunho já criado (nunca duplica). */
  async criar(dto: CriarAquisicaoDto): Promise<AquisicaoDocument> {
    const existente = await this.aquisicaoModel.findOne({ idempotencyKey: dto.idempotencyKey }).exec();
    if (existente) return existente;
    const cabecalho = cabecalhoNormalizado(dto);
    try {
      return await executarEmTransacao(this.conexao, async (sessao) => {
        const codAquisicao = await this.sequenciasService.proximoCodigo(CHAVE_SEQUENCIA_AQUISICAO, PREFIXO_CODIGO_AQUISICAO, DIGITOS_CODIGO_AQUISICAO, sessao);
        const [criada] = await this.aquisicaoModel.create(
          [{ codAquisicao, situacao: "rascunho", ...cabecalho, itens: [], ...totaisVazios(cabecalho.valorOperacional), idempotencyKey: dto.idempotencyKey }],
          { session: sessao },
        );
        return criada!;
      });
    } catch (erro) {
      if (ehDuplicidade(erro, "idempotencyKey")) {
        const vencedora = await this.aquisicaoModel.findOne({ idempotencyKey: dto.idempotencyKey }).exec();
        if (vencedora) return vencedora;
      }
      throw erro;
    }
  }

  async listar(query: ListarAquisicoesQueryDto): Promise<{ data: AquisicaoDocument[]; meta: ApiMeta }> {
    const filtro: Record<string, unknown> = {};
    if (query.situacao) filtro["situacao"] = query.situacao;
    const periodo = periodoDeDatas(query.de, query.ate);
    if (periodo) filtro["data"] = periodo;
    if (query.busca) {
      const termo = new RegExp(escaparRegex(query.busca), "i");
      filtro["$or"] = [{ local: termo }, { cidade: termo }, { codAquisicao: termo }];
    }
    const [data, total] = await Promise.all([
      this.aquisicaoModel
        .find(filtro)
        .sort({ data: -1, _id: -1 })
        .skip((query.page - 1) * query.limit)
        .limit(query.limit)
        .exec(),
      this.aquisicaoModel.countDocuments(filtro).exec(),
    ]);
    return { data, meta: { total, page: query.page, limit: query.limit, totalPages: Math.max(1, Math.ceil(total / query.limit)) } };
  }

  async obterDocumento(id: string, sessao?: ClientSession): Promise<AquisicaoDocument> {
    if (!isValidObjectId(id)) throw ApiException.notFound("Aquisição não encontrada.");
    const aquisicao = await this.aquisicaoModel.findById(id).session(sessao ?? null).exec();
    if (!aquisicao) throw ApiException.notFound("Aquisição não encontrada.");
    return aquisicao;
  }

  /** Detalhe: a aquisição + o estado ATUAL de cada produto (preço vigente, estoque, foto) — o produto pode não existir mais. */
  async obter(id: string): Promise<Record<string, unknown>> {
    const aquisicao = await this.obterDocumento(id);
    const ids = aquisicao.itens.map((item) => item.produtoId);
    const [produtos, fotos] = await Promise.all([this.produtosRepository.listarPorIds(ids), this.fotosExibicao.resolver(ids.map(String))]);
    const porId = new Map(produtos.map((produto) => [produto.id as string, produto]));
    const json = aquisicao.toJSON() as unknown as Record<string, unknown> & { itens: Record<string, unknown>[] };
    json.itens = json.itens.map((item) => {
      const produto = porId.get(String(item["produtoId"]));
      const detalhe: ItemAquisicaoDetalhe = {
        ...item,
        produtoId: String(item["produtoId"]),
        produtoExiste: Boolean(produto),
        precoVendaAtual: produto?.precoVenda ?? null,
        estoqueAtual: produto?.quantidadeTotal ?? null,
        foto: fotos.get(String(item["produtoId"])) ?? null,
      };
      return detalhe;
    });
    return json;
  }

  async atualizarCabecalho(id: string, dto: AtualizarCabecalhoAquisicaoDto): Promise<AquisicaoDocument> {
    const cabecalho = cabecalhoNormalizado(dto);
    return executarEmTransacao(this.conexao, async (sessao) => {
      const aquisicao = await this.obterDocumento(id, sessao);
      const igual =
        aquisicao.data.getTime() === cabecalho.data.getTime() &&
        aquisicao.local === cabecalho.local &&
        aquisicao.cidade === cabecalho.cidade &&
        aquisicao.uf === cabecalho.uf &&
        aquisicao.observacao === cabecalho.observacao &&
        aquisicao.valorOperacional === cabecalho.valorOperacional &&
        aquisicao.complementoOperacional === cabecalho.complementoOperacional;
      if (igual) return aquisicao; // repetição idempotente
      exigirVersao(aquisicao, dto.versao);
      Object.assign(aquisicao, cabecalho);
      recalcularTotais(aquisicao);
      return aquisicao.save({ session: sessao });
    });
  }

  // ───────────────────────────── itens ─────────────────────────────

  /**
   * Inclui ou substitui o item do produto (estado-alvo absoluto). No rascunho só grava; numa aquisição confirmada,
   * aplica as diferenças de quantidade no estoque (`aquisicao_ajuste`, ou `aquisicao` para item novo) e o custo novo no
   * lote — vendas anteriores mantêm o custo do momento.
   */
  async definirItem(id: string, produtoId: string, dto: ItemAquisicaoDto): Promise<AquisicaoDocument> {
    if (!isValidObjectId(produtoId)) throw ApiException.notFound("Produto não encontrado.");
    const preco = formarPrecoOuFalhar(dto, somaDasCombinacoes(dto.combinacoes));
    const alvo = await this.validarCombinacoes(dto.combinacoes, dto.quantidadeTotal);

    return executarEmTransacao(this.conexao, async (sessao) => {
      const aquisicao = await this.obterDocumento(id, sessao);
      const indice = aquisicao.itens.findIndex((item) => String(item.produtoId) === produtoId);
      const atual = indice >= 0 ? aquisicao.itens[indice]! : null;
      const produto = await this.produtosRepository.encontrarPorId(produtoId, sessao);

      if (atual && itemIgual(atual, preco, alvo)) return aquisicao; // repetição idempotente
      exigirVersao(aquisicao, dto.versao);

      if (!atual) {
        if (aquisicao.itens.length >= MAXIMO_ITENS_AQUISICAO) {
          throw ApiException.validation(`Uma aquisição aceita no máximo ${MAXIMO_ITENS_AQUISICAO} produtos.`);
        }
        if (!produto) throw ApiException.notFound("Produto não encontrado.");
        await this.exigirProdutoElegivel(produto, aquisicao, sessao);
      }

      if (!atual && produto) {
        // Vincula o lote à aquisição já no rascunho (e ANTES de qualquer entrada numa confirmada): impede estoque de
        // abertura nele e o uso em outra aquisição; a entrada da aquisição nunca congela custo de abertura.
        await this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
          documento.aquisicaoId = aquisicao._id;
        }, 3, sessao);
      }

      let combinacoesGravadas: CombinacaoAquisicao[];
      if (aquisicao.situacao === "rascunho") {
        if (produto) this.validarTamanhoUnico(produto, alvo);
        combinacoesGravadas = alvo.map((c) => ({ ...c, ...idsExistentes(produto, c) }));
      } else if (produto) {
        combinacoesGravadas = await this.aplicarDiferencas(aquisicao, produto, atual?.combinacoes ?? [], alvo, atual ? "aquisicao_ajuste" : "aquisicao", sessao);
        await this.definirCustoDoLote(produtoId, preco.custoUnitario, aquisicao._id, sessao);
      } else {
        // Produto excluído fisicamente: o item fica somente leitura nas quantidades; custo e preço ainda podem ser corrigidos.
        if (!atual || !mesmasCombinacoes(atual.combinacoes, alvo)) {
          throw conflito("O produto deste item foi excluído: as quantidades não podem mais ser alteradas.", "PRODUTO_EXCLUIDO");
        }
        combinacoesGravadas = atual.combinacoes.map((c) => ({ ...c }));
      }

      const item = montarItem(produto, atual, preco, combinacoesGravadas, produtoId);
      if (atual) aquisicao.itens.splice(indice, 1, item as never);
      else aquisicao.itens.push(item as never);
      recalcularTotais(aquisicao);
      return aquisicao.save({ session: sessao });
    });
  }

  /** Remove o item. Rascunho: só desvincula. Confirmada: zera as quantidades adquiridas (exige o saldo inteiro). */
  async removerItem(id: string, produtoId: string, versao: number): Promise<AquisicaoDocument> {
    return executarEmTransacao(this.conexao, async (sessao) => {
      const aquisicao = await this.obterDocumento(id, sessao);
      const indice = aquisicao.itens.findIndex((item) => String(item.produtoId) === produtoId);
      if (indice < 0) return aquisicao; // já removido (idempotente)
      exigirVersao(aquisicao, versao);
      const item = aquisicao.itens[indice]!;
      const produto = await this.produtosRepository.encontrarPorId(produtoId, sessao);
      if (aquisicao.situacao === "confirmada") {
        if (!produto) throw conflito("O produto deste item foi excluído: o item não pode ser removido da aquisição.", "PRODUTO_EXCLUIDO");
        await this.aplicarDiferencas(aquisicao, produto, item.combinacoes, [], "aquisicao_ajuste", sessao);
      }
      aquisicao.itens.splice(indice, 1);
      recalcularTotais(aquisicao);
      const salva = await aquisicao.save({ session: sessao });
      if (produto) await this.desvincularProduto(produtoId, aquisicao._id, aquisicao.situacao === "confirmada", sessao);
      return salva;
    });
  }

  // ───────────────────────────── confirmação e descarte ─────────────────────────────

  /** Confirma o rascunho: entrada de TODAS as combinações numa única transação, custo real nos lotes. Idempotente. */
  async confirmar(id: string, versao: number): Promise<AquisicaoDocument> {
    const previa = await this.obterDocumento(id);
    if (previa.situacao === "confirmada") return previa;
    // Validação das listas ANTES da transação (leitura fora dela, como no cadastro de variantes).
    for (const item of previa.itens) await this.validarCombinacoes(item.combinacoes, item.quantidadeTotal);

    return executarEmTransacao(this.conexao, async (sessao) => {
      const aquisicao = await this.obterDocumento(id, sessao);
      if (aquisicao.situacao === "confirmada") return aquisicao;
      exigirVersao(aquisicao, versao);
      if (aquisicao.itens.length === 0) throw ApiException.validation("Inclua ao menos um produto antes de confirmar a aquisição.");

      for (const item of aquisicao.itens) {
        const produtoId = String(item.produtoId);
        const produto = await this.produtosRepository.encontrarPorId(produtoId, sessao);
        if (!produto) throw conflito(`O produto ${item.codProduto} não existe mais. Remova o item antes de confirmar.`, "PRODUTO_INDISPONIVEL");
        if (!produto.aquisicaoId || !produto.aquisicaoId.equals(aquisicao._id)) {
          throw conflito(`O produto ${produto.codProduto} não está vinculado a esta aquisição.`, "PRODUTO_INDISPONIVEL");
        }
        this.validarTamanhoUnico(produto, item.combinacoes);
        item.combinacoes = await this.aplicarDiferencas(aquisicao, produto, [], item.combinacoes, "aquisicao", sessao);
        const atualizado = await this.definirCustoDoLote(produtoId, item.custoUnitario, aquisicao._id, sessao);
        item.codProduto = atualizado.codProduto;
        item.nomeProduto = atualizado.nome;
        item.nomeNormalizado = normalizarNomeProduto(atualizado.nome);
        item.categoria = atualizado.categoria;
        item.fornecedorId = atualizado.fornecedorId ?? null;
      }
      aquisicao.situacao = "confirmada";
      aquisicao.confirmadaEm = new Date();
      recalcularTotais(aquisicao);
      return aquisicao.save({ session: sessao });
    });
  }

  /** Descarta um RASCUNHO (ajuste A-3): remove só a aquisição; os produtos continuam cadastros normais, sem estoque. */
  async descartar(id: string): Promise<void> {
    await executarEmTransacao(this.conexao, async (sessao) => {
      const aquisicao = await this.aquisicaoModel.findById(isValidObjectId(id) ? id : null).session(sessao).exec();
      if (!aquisicao) return; // já descartada (idempotente)
      if (aquisicao.situacao !== "rascunho") {
        throw conflito("Uma aquisição confirmada não pode ser descartada. Edite as quantidades se precisar corrigir.", "AQUISICAO_CONFIRMADA");
      }
      for (const item of aquisicao.itens) {
        if (await this.produtosRepository.encontrarPorId(String(item.produtoId), sessao)) {
          await this.desvincularProduto(String(item.produtoId), aquisicao._id, false, sessao);
        }
      }
      await this.aquisicaoModel.deleteOne({ _id: aquisicao._id }).session(sessao).exec();
    });
  }

  // ───────────────────────────── consultas auxiliares ─────────────────────────────

  previa(dto: PreviaPrecoDto): ResultadoFormacaoPreco {
    return formarPrecoOuFalhar(dto, dto.quantidade ?? 1);
  }

  /**
   * Último custo de um modelo (ajuste A-4): a compra confirmada mais recente com o mesmo nome normalizado e a mesma
   * categoria. Só informativo — nunca é aplicado a nenhum produto.
   */
  async ultimoCusto(query: UltimoCustoQueryDto): Promise<UltimoCusto | null> {
    const nomeNormalizado = normalizarNomeProduto(query.nome);
    const categoria = normalizarCategoria(query.categoria);
    if (!nomeNormalizado) return null;
    const filtro: Record<string, unknown> = { situacao: "confirmada", "itens.nomeNormalizado": nomeNormalizado };
    if (query.ignorarAquisicaoId && isValidObjectId(query.ignorarAquisicaoId)) filtro["_id"] = { $ne: new Types.ObjectId(query.ignorarAquisicaoId) };
    const candidatas = await this.aquisicaoModel.find(filtro).sort({ data: -1, confirmadaEm: -1, _id: -1 }).limit(20).exec();
    for (const aquisicao of candidatas) {
      const item = aquisicao.itens.find((i) => i.nomeNormalizado === nomeNormalizado && normalizarCategoria(i.categoria) === categoria);
      if (item) {
        return {
          custoUnitario: item.custoUnitario,
          precoSugerido: item.precoSugerido,
          data: aquisicao.data.toISOString().slice(0, 10),
          local: aquisicao.local,
          cidade: aquisicao.cidade,
          uf: aquisicao.uf,
          aquisicaoId: aquisicao.id,
          codAquisicao: aquisicao.codAquisicao,
        };
      }
    }
    return null;
  }

  // ───────────────────────────── regras internas ─────────────────────────────

  /** Um lote entra numa aquisição só se ainda não pertence a outra e nunca teve movimentação de estoque. */
  private async exigirProdutoElegivel(produto: ProdutoDocument, aquisicao: AquisicaoDocument, sessao: ClientSession): Promise<void> {
    if (produto.aquisicaoId && !produto.aquisicaoId.equals(aquisicao._id)) {
      throw conflito("Este produto já pertence a outra aquisição. Cada nova compra deve ser um novo cadastro de produto.", "PRODUTO_EM_OUTRA_AQUISICAO");
    }
    const movimentacoes = await this.movimentacaoModel.countDocuments({ produtoId: produto._id }).session(sessao).exec();
    if (movimentacoes > 0 || produto.quantidadeTotal > 0) {
      throw conflito(
        "Este produto já tem estoque registrado (abertura ou outra entrada). Cadastre um novo produto para esta aquisição.",
        "PRODUTO_COM_ESTOQUE",
      );
    }
  }

  /** Cor e tamanho precisam existir nas listas de configuração; os rótulos gravados são os canônicos da lista. */
  private async validarCombinacoes(combinacoes: readonly (CombinacaoAquisicaoDto | CombinacaoAquisicao)[], quantidadeTotal?: number): Promise<CombinacaoAlvo[]> {
    const configuracao = await this.configuracoesRepository.obter();
    const cores = new Map(configuracao.cores.map((cor) => [normalizarCor(cor), cor]));
    const tamanhos = new Map(configuracao.tamanhos.map((tamanho) => [normalizarTamanho(tamanho), tamanho]));
    const vistos = new Set<string>();
    const alvo: CombinacaoAlvo[] = [];
    combinacoes.forEach((combinacao, indice) => {
      const cor = cores.get(normalizarCor(combinacao.cor));
      if (!cor) {
        const mensagem = `A cor "${combinacao.cor}" não está cadastrada nas configurações. Cadastre a cor antes de usá-la.`;
        throw ApiException.validation(mensagem, [{ field: `combinacoes.${indice}.cor`, message: mensagem }]);
      }
      const tamanho = tamanhos.get(normalizarTamanho(combinacao.tamanho));
      if (!tamanho) {
        const mensagem = `O tamanho "${combinacao.tamanho}" não está cadastrado nas configurações. Cadastre o tamanho antes de usá-lo.`;
        throw ApiException.validation(mensagem, [{ field: `combinacoes.${indice}.tamanho`, message: mensagem }]);
      }
      const chave = chaveDaCombinacao(cor, tamanho);
      if (vistos.has(chave)) {
        const mensagem = `A combinação ${cor} / ${normalizarTamanho(tamanho)} aparece mais de uma vez. Some as quantidades numa única linha.`;
        throw ApiException.validation(mensagem, [{ field: `combinacoes.${indice}`, message: mensagem }]);
      }
      vistos.add(chave);
      alvo.push({ cor, tamanho: normalizarTamanho(tamanho), quantidade: combinacao.quantidade });
    });
    const soma = alvo.reduce((total, c) => total + c.quantidade, 0);
    if (quantidadeTotal !== undefined && quantidadeTotal !== soma) {
      const mensagem = `A quantidade total (${quantidadeTotal}) é diferente da soma das combinações (${soma}).`;
      throw ApiException.validation(mensagem, [{ field: "quantidadeTotal", message: mensagem }]);
    }
    return alvo;
  }

  /** Regra do tamanho único (U) por cor, considerando os tamanhos que o produto já tem e os do item. */
  private validarTamanhoUnico(produto: ProdutoDocument, combinacoes: readonly CombinacaoAlvo[]): void {
    const porCor = new Map<string, string[]>();
    for (const variante of produto.variantes) porCor.set(variante.corNormalizada, variante.tamanhos.map((t) => t.tamanho));
    for (const combinacao of combinacoes) {
      const chave = normalizarCor(combinacao.cor);
      const existentes = porCor.get(chave) ?? [];
      if (existentes.some((t) => normalizarTamanho(t) === normalizarTamanho(combinacao.tamanho))) continue;
      const conflitoU = conflitoTamanhoUnico(existentes, combinacao.tamanho);
      if (conflitoU) throw ApiException.validation(`${combinacao.cor}: ${conflitoU}`, [{ field: "combinacoes", message: conflitoU }]);
      porCor.set(chave, [...existentes, combinacao.tamanho]);
    }
  }

  /**
   * Aplica no estoque a diferença entre as combinações atuais e o alvo (porta única `EstoqueService.movimentar`, na
   * sessão). Entradas criam a cor/tamanho que faltar; saídas exigem saldo: reduzir abaixo do que já saiu → 409.
   * Devolve as combinações do alvo com os ids resolvidos.
   */
  private async aplicarDiferencas(
    aquisicao: AquisicaoDocument,
    produto: ProdutoDocument,
    atuais: readonly CombinacaoAquisicao[],
    alvo: readonly CombinacaoAlvo[],
    origemEntrada: "aquisicao" | "aquisicao_ajuste",
    sessao: ClientSession,
  ): Promise<CombinacaoAquisicao[]> {
    const produtoId = String(produto._id);
    const porChave = new Map(atuais.map((c) => [chaveDaCombinacao(c.cor, c.tamanho), c]));
    const resultado: CombinacaoAquisicao[] = [];
    const motivo = `Aquisição ${aquisicao.codAquisicao}`;

    // Reduções e remoções primeiro (validam o saldo antes de qualquer entrada nova).
    const reducoes = [
      ...alvo.map((c) => ({ alvo: c, atual: porChave.get(chaveDaCombinacao(c.cor, c.tamanho)) })).filter((p) => p.atual && p.atual.quantidade > p.alvo.quantidade),
      ...atuais.filter((c) => !alvo.some((a) => chaveDaCombinacao(a.cor, a.tamanho) === chaveDaCombinacao(c.cor, c.tamanho))).map((c) => ({ alvo: { ...c, quantidade: 0 }, atual: c })),
    ];
    for (const { alvo: destino, atual } of reducoes) {
      const reducao = atual!.quantidade - destino.quantidade;
      const atualizado = await this.produtosRepository.encontrarPorIdOuFalhar(produtoId, sessao);
      const variante = atualizado.variantes.find((v) => v.corNormalizada === normalizarCor(atual!.cor));
      const tamanho = variante?.tamanhos.find((t) => normalizarTamanho(t.tamanho) === normalizarTamanho(atual!.tamanho));
      const saldo = tamanho?.quantidade ?? 0;
      if (!variante || !tamanho || saldo < reducao) {
        const minimo = atual!.quantidade - saldo;
        throw new ApiException({
          statusCode: HttpStatus.CONFLICT,
          code: ERROR_CODES.CONFLICT,
          message: `${atual!.cor} / ${atual!.tamanho}: ${atual!.quantidade - saldo} peça(s) já saíram do estoque. A quantidade adquirida não pode ficar abaixo de ${minimo}.`,
          errors: [{ field: "combinacoes", message: `Mínimo permitido para ${atual!.cor} / ${atual!.tamanho}: ${minimo}.` }],
          detalhes: { motivo: "QUANTIDADE_ABAIXO_DO_MOVIMENTADO", cor: atual!.cor, tamanho: atual!.tamanho, minimo },
        });
      }
      await this.estoqueService.movimentar(
        {
          produtoId,
          varianteId: String(variante._id),
          tamanhoId: String(tamanho._id),
          tipo: "saida",
          quantidade: reducao,
          motivo: `${motivo} — correção de quantidade`,
          usuarioId: null,
          origem: "aquisicao_ajuste",
          aquisicaoId: aquisicao.id,
        },
        sessao,
      );
    }

    for (const destino of alvo) {
      const atual = porChave.get(chaveDaCombinacao(destino.cor, destino.tamanho));
      const aumento = destino.quantidade - (atual?.quantidade ?? 0);
      let varianteId = atual?.varianteId ?? null;
      let codVariante = atual?.codVariante ?? null;
      let tamanhoId = atual?.tamanhoId ?? null;
      if (aumento > 0) {
        const corrente = await this.produtosRepository.encontrarPorIdOuFalhar(produtoId, sessao);
        let variante = corrente.variantes.find((v) => v.corNormalizada === normalizarCor(destino.cor));
        if (!variante) {
          const criada = await this.produtosService.adicionarVariante(produtoId, { cor: destino.cor }, sessao);
          varianteId = String(criada._id);
          codVariante = criada.codVariante;
        } else {
          varianteId = String(variante._id);
          codVariante = variante.codVariante;
        }
        const existenteTamanho = variante?.tamanhos.find((t) => normalizarTamanho(t.tamanho) === normalizarTamanho(destino.tamanho));
        const aplicada = await this.estoqueService.movimentar(
          {
            produtoId,
            varianteId,
            ...(existenteTamanho ? { tamanhoId: String(existenteTamanho._id) } : { tamanho: destino.tamanho }),
            tipo: "entrada",
            quantidade: aumento,
            motivo: atual ? `${motivo} — correção de quantidade` : motivo,
            usuarioId: null,
            origem: atual ? "aquisicao_ajuste" : origemEntrada,
            aquisicaoId: aquisicao.id,
          },
          sessao,
        );
        tamanhoId = aplicada.tamanhoId;
        variante = aplicada.produto.variantes.find((v) => String(v._id) === varianteId);
      }
      resultado.push({ varianteId, codVariante, tamanhoId, cor: destino.cor, tamanho: destino.tamanho, quantidade: destino.quantidade });
    }
    return resultado;
  }

  /** Custo REAL do lote = custo do item da aquisição. Vendas anteriores mantêm o custo gravado nelas. */
  private async definirCustoDoLote(produtoId: string, custoUnitario: number, aquisicaoId: Types.ObjectId, sessao: ClientSession): Promise<ProdutoDocument> {
    return this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
      documento.aquisicaoId = aquisicaoId;
      documento.custo = { unitario: custoUnitario, classificacao: "real", definidoEm: documento.custo?.definidoEm ?? new Date() };
    }, 3, sessao);
  }

  /** Remove o vínculo do produto com a aquisição (ajuste A-3). Numa confirmada, o lote também perde o custo real. */
  private async desvincularProduto(produtoId: string, aquisicaoId: Types.ObjectId, limparCusto: boolean, sessao: ClientSession): Promise<void> {
    await this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
      if (documento.aquisicaoId && documento.aquisicaoId.equals(aquisicaoId)) documento.aquisicaoId = null;
      if (limparCusto) documento.custo = custoDesconhecido();
    }, 3, sessao);
  }
}

// ───────────────────────────── funções puras ─────────────────────────────

function cabecalhoNormalizado(dto: CabecalhoAquisicaoDto) {
  let valorOperacional = 0;
  if (dto.valorOperacional !== undefined && dto.valorOperacional !== null) {
    try {
      valorOperacional = paraCentavos(dto.valorOperacional, "valorOperacional", "Valor operacional") / 100;
    } catch (erro) {
      throw paraApiException(erro);
    }
  }
  return {
    data: dataDaCompra(dto.data),
    local: dto.local.trim(),
    cidade: dto.cidade.trim(),
    uf: dto.uf.trim().toUpperCase(),
    observacao: dto.observacao?.trim() || null,
    valorOperacional,
    complementoOperacional: dto.complementoOperacional?.trim() || null,
  };
}

/** AAAA-MM-DD → Date às 12:00 UTC. Recusa datas inexistentes e datas no futuro (dia civil de Brasília). */
function dataDaCompra(valor: string): Date {
  const [ano, mes, dia] = valor.split("-").map(Number) as [number, number, number];
  const conferida = somarDias({ ano, mes, dia }, 0);
  if (mes < 1 || mes > 12 || conferida.ano !== ano || conferida.mes !== mes || conferida.dia !== dia) {
    throw ApiException.validation("Dados inválidos.", [{ field: "data", message: "Data inexistente." }]);
  }
  const hoje = dataCivilNoFuso(new Date());
  if (compararDatas({ ano, mes, dia }, hoje) > 0) {
    throw ApiException.validation("Dados inválidos.", [{ field: "data", message: "A data da compra não pode estar no futuro." }]);
  }
  return new Date(Date.UTC(ano, mes - 1, dia, 12));
}

function compararDatas(a: DataCivil, b: DataCivil): number {
  return a.ano - b.ano || a.mes - b.mes || a.dia - b.dia;
}

function periodoDeDatas(de?: string, ate?: string): Record<string, Date> | null {
  if (!de && !ate) return null;
  const periodo: Record<string, Date> = {};
  if (de) {
    const [a, m, d] = de.split("-").map(Number) as [number, number, number];
    periodo["$gte"] = new Date(Date.UTC(a, m - 1, d, 0));
  }
  if (ate) {
    const [a, m, d] = ate.split("-").map(Number) as [number, number, number];
    periodo["$lte"] = new Date(Date.UTC(a, m - 1, d, 23, 59, 59, 999));
  }
  return periodo;
}

function totaisVazios(valorOperacional: number) {
  return { totalMercadorias: 0, desembolsoTotal: valorOperacional, quantidadeProdutos: 0, quantidadeUnidades: 0, receitaPotencial: 0 };
}

/** Totais recalculados em centavos inteiros (nunca soma de floats). */
function recalcularTotais(aquisicao: AquisicaoDocument): void {
  let mercadoriasC = 0;
  let receitaC = 0;
  let unidades = 0;
  for (const item of aquisicao.itens) {
    mercadoriasC += Math.round(item.custoTotal * 100);
    receitaC += Math.round(item.receitaPotencial * 100);
    unidades += item.quantidadeTotal;
  }
  aquisicao.totalMercadorias = mercadoriasC / 100;
  aquisicao.receitaPotencial = receitaC / 100;
  aquisicao.quantidadeUnidades = unidades;
  aquisicao.quantidadeProdutos = aquisicao.itens.length;
  aquisicao.desembolsoTotal = (mercadoriasC + Math.round(aquisicao.valorOperacional * 100)) / 100;
}

function somaDasCombinacoes(combinacoes: readonly { quantidade: number }[]): number {
  return combinacoes.reduce((total, c) => total + c.quantidade, 0);
}

function formarPrecoOuFalhar(
  dto: { custoUnitario: number; modoPreco: ItemAquisicaoDto["modoPreco"]; percentualAcrescimo?: number | null; precoSugerido?: number | null },
  quantidade: number,
): ResultadoFormacaoPreco {
  try {
    return formarPreco({
      custoUnitario: dto.custoUnitario,
      modoPreco: dto.modoPreco,
      percentualAcrescimo: dto.percentualAcrescimo ?? null,
      precoSugerido: dto.precoSugerido ?? null,
      quantidade,
    });
  } catch (erro) {
    throw paraApiException(erro);
  }
}

function paraApiException(erro: unknown): unknown {
  if (erro instanceof ErroFormacaoPreco) {
    return new ApiException({
      statusCode: HttpStatus.BAD_REQUEST,
      code: ERROR_CODES.VALIDATION_ERROR,
      message: erro.message,
      errors: [{ field: erro.campo, message: erro.message }],
      detalhes: { motivo: erro.codigo },
    });
  }
  return erro;
}

function idsExistentes(produto: ProdutoDocument | null, combinacao: CombinacaoAlvo): Pick<CombinacaoAquisicao, "varianteId" | "codVariante" | "tamanhoId"> {
  const variante = produto?.variantes.find((v) => v.corNormalizada === normalizarCor(combinacao.cor));
  const tamanho = variante?.tamanhos.find((t) => normalizarTamanho(t.tamanho) === normalizarTamanho(combinacao.tamanho));
  return { varianteId: variante ? String(variante._id) : null, codVariante: variante?.codVariante ?? null, tamanhoId: tamanho ? String(tamanho._id) : null };
}

function mesmasCombinacoes(atuais: readonly CombinacaoAquisicao[], alvo: readonly CombinacaoAlvo[]): boolean {
  if (atuais.length !== alvo.length) return false;
  const mapa = new Map(atuais.map((c) => [chaveDaCombinacao(c.cor, c.tamanho), c.quantidade]));
  return alvo.every((c) => mapa.get(chaveDaCombinacao(c.cor, c.tamanho)) === c.quantidade);
}

function itemIgual(atual: ItemAquisicao, preco: ResultadoFormacaoPreco, alvo: readonly CombinacaoAlvo[]): boolean {
  return (
    atual.custoUnitario === preco.custoUnitario &&
    atual.modoPreco === preco.modoPreco &&
    atual.percentualAcrescimo === preco.percentualAcrescimo &&
    atual.precoSugerido === preco.precoSugerido &&
    mesmasCombinacoes(atual.combinacoes, alvo)
  );
}

function montarItem(
  produto: ProdutoDocument | null,
  atual: ItemAquisicao | null,
  preco: ResultadoFormacaoPreco,
  combinacoes: CombinacaoAquisicao[],
  produtoId: string,
): Omit<ItemAquisicao, "_id"> & { _id?: Types.ObjectId } {
  const quantidadeTotal = somaDasCombinacoes(combinacoes);
  const custoC = Math.round(preco.custoUnitario * 100);
  const precoC = Math.round(preco.precoSugerido * 100);
  return {
    ...(atual ? { _id: atual._id } : {}),
    produtoId: new Types.ObjectId(produtoId),
    codProduto: produto?.codProduto ?? atual!.codProduto,
    nomeProduto: produto?.nome ?? atual!.nomeProduto,
    nomeNormalizado: normalizarNomeProduto(produto?.nome ?? atual!.nomeProduto),
    categoria: produto?.categoria ?? atual!.categoria,
    fornecedorId: produto ? (produto.fornecedorId ?? null) : atual!.fornecedorId,
    custoUnitario: preco.custoUnitario,
    modoPreco: preco.modoPreco,
    percentualAcrescimo: preco.percentualAcrescimo,
    precoSugerido: preco.precoSugerido,
    quantidadeTotal,
    custoTotal: (custoC * quantidadeTotal) / 100,
    receitaPotencial: (precoC * quantidadeTotal) / 100,
    combinacoes,
  };
}

function exigirVersao(aquisicao: AquisicaoDocument, versao: number): void {
  if (aquisicao.__v !== versao) {
    throw new ApiException({
      statusCode: HttpStatus.CONFLICT,
      code: ERROR_CODES.CONFLICT,
      message: "A aquisição foi alterada por outra operação. Recarregue e tente de novo.",
      detalhes: { motivo: "AQUISICAO_ALTERADA", versaoAtual: aquisicao.__v },
    });
  }
}

function conflito(mensagem: string, motivo: string): ApiException {
  return new ApiException({ statusCode: HttpStatus.CONFLICT, code: ERROR_CODES.CONFLICT, message: mensagem, detalhes: { motivo } });
}

function ehDuplicidade(erro: unknown, campo: string): boolean {
  if (typeof erro !== "object" || erro === null || (erro as { code?: unknown }).code !== 11000) return false;
  const keyPattern = (erro as { keyPattern?: Record<string, unknown> }).keyPattern;
  return keyPattern ? campo in keyPattern : String((erro as { message?: unknown }).message ?? "").includes(campo);
}

function escaparRegex(texto: string): string {
  return texto.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
