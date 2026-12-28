import { Inject, Injectable, Logger } from "@nestjs/common";
import { InjectConnection, InjectModel } from "@nestjs/mongoose";
import { Types, type ClientSession, type Connection, type Model } from "mongoose";
import { executarEmTransacao } from "../../database/transacao.util.js";
import { emitirSeguro } from "./reconciliacao-estoque.observabilidade.js";
import { MovimentacaoEstoque, type MovimentacaoEstoqueDocument } from "../estoque/schemas/movimentacao-estoque.schema.js";
import { ApiException } from "../../common/exceptions/api.exception.js";
import type { ApiFacets, ApiMeta } from "../../common/types/api-response.interface.js";
import type { ModalidadeTarifa } from "../adquirentes/adquirentes.constants.js";
import { AdquirentesService, type AdquirenteRespostaPublica } from "../adquirentes/adquirentes.service.js";
import { calcularTarifa, tarifaPixSemAdquirente } from "../adquirentes/tarifas/resolver-tarifa.js";
import {
  calcularEstornos,
  RateioInseguroErro,
  type DevolvidoAnterior,
  type EstornoPagamentoCalculado,
  type PagamentoParaEstorno,
} from "./estorno-cancelamento.js";
import { CaixasRepository } from "../caixas/caixas.repository.js";
import { CaixasService } from "../caixas/caixas.service.js";
import { ClientesRepository } from "../clientes/clientes.repository.js";
import { ProdutosRepository } from "../produtos/produtos.repository.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import { urlCapaDoProduto } from "../produtos/utils/midias.util.js";
import { formatarCodigoVariante, normalizarCor, normalizarTamanho } from "../produtos/utils/normalizacao.util.js";
import type { ProdutoDocument } from "../produtos/schemas/produto.schema.js";
import { precoEfetivo } from "../produtos/utils/precos.util.js";
import { SequenciasService } from "../sequencias/sequencias.service.js";
import { VendedoresRepository } from "../vendedores/vendedores.repository.js";
import {
  CHAVE_SEQUENCIA_VENDA,
  DIGITOS_CODIGO_VENDA,
  DIGITOS_NUMERO_VENDA,
  PREFIXO_CODIGO_VENDA,
  type ModalidadePagamento,
} from "./vendas.constants.js";
import {
  ehFormaPagamento,
  ehFormaPagamentoRecebimento,
  FORMA_INDEFINIDA,
  LIMITE_PARCELAS_CREDITO,
  LIMITE_PARCELAS_FIADO,
  MENSAGEM_FORMA_RECEBIMENTO_INVALIDA,
  MENSAGEM_FORMA_VENDA_INVALIDA,
  modalidadeDaForma,
  regraDaForma,
  rotuloDaForma,
  type FormaPagamentoRecebimento,
} from "./formas-pagamento.js";
import type { ReconciliacaoEstoqueConfig } from "../../config/configuration.js";
import { RECONCILIACAO_ESTOQUE_CONFIG } from "./reconciliacao-estoque.config.js";
import {
  calcularEsperaDeRestauracao,
  classificarRestauracao,
  descreverFalhaDeRestauracao,
  linhaElegivelParaReconciliacaoAutomatica,
  linhaRestauravel,
  ReferenciaDeEstoqueAusenteErro,
  type ClassificacaoRestauracao,
  type DescricaoFalhaRestauracao,
} from "./restauracao-estoque.util.js";
import type { SelecaoFacetas } from "./vendas-filtros.util.js";
import { calcularFaturamento } from "./faturamento.util.js";
import { VendasRepository } from "./vendas.repository.js";
import {
  aplicarNaParcela,
  baixaDestaParcela,
  descreverDistribuicao,
  distribuirRecebimento,
  saldoDaParcela,
  saldoDasParcelas,
} from "./parcelas-fiado.js";
import {
  conflitoDeIdempotenciaDaVenda,
  conflitoDeIdempotenciaEmAndamento,
  ehMesmaOperacao,
  impressaoDigitalDaCriacao,
} from "./idempotencia-venda.js";
import type { BaixarParcelaDto } from "./dto/baixar-parcela.dto.js";
import type { CancelamentoDto } from "./dto/cancelamento.dto.js";
import type { ListarVendasQueryDto } from "./dto/listar-vendas-query.dto.js";
import type { CancelamentoVenda, EfeitoPosCancelamento, ItemDevolvido, ItemVenda, PagamentoVenda, VendaDocument } from "./schemas/venda.schema.js";
import type {
  DadosCriarVenda,
  DadosPersistirVenda,
  DadosReceberPagamento,
  Desconto,
  PagamentoSolicitado,
  PreviaPagamento,
  TarifaAplicada,
} from "./vendas.types.js";
import { registrarMovimentacaoEstoque, snapshotDoLedger, type SnapshotDoLedger } from "../estoque/registrar-movimentacao-estoque.js";

export interface ResultadoListaVendas {
  data: VendaDocument[];
  meta: ApiMeta;
  facets: ApiFacets;
}

/**
 * Fase 60.4.3.4.18 — como uma restauração foi disparada:
 *   - `manual`: pela própria requisição (cancelamento, replay com a mesma chave, rota ADMIN de reconciliação) — tenta
 *     toda linha não concluída, sem esperar o backoff;
 *   - `automatico`: pelo `ReconciliacaoEstoqueWorker` — só linhas elegíveis (agenda vencida, sem `requer_intervencao`).
 */
export type ModoRestauracao = "manual" | "automatico";

interface OpcoesRestauracao {
  modo: ModoRestauracao;
  /** Máximo de linhas TENTADAS nesta chamada (ciclo do worker). Ausente = sem limite. */
  limiteLinhas?: number;
}

/**
 * Fase 60.4.3.4.19.5 — `falha` foi SEPARADO em três desfechos só para contagem (observabilidade); a decisão do estado
 * continua sendo de `registrarFalhaDeRestauracao`, exatamente como antes:
 *   - `falha_recuperavel` / `requer_intervencao`: falha registrada (CAS aplicado) com esse estado;
 *   - `falha_nao_registrada`: o CAS do registro não casou (outra execução alterou a linha) ou a gravação falhou.
 */
type DesfechoRestauracaoLinha =
  | "concluida"
  | "ja_concluida"
  | "adiada"
  | "indeterminada"
  | "falha_recuperavel"
  | "requer_intervencao"
  | "falha_nao_registrada";

export interface ResultadoRestauracaoEstoque {
  tentadas: number;
  concluidas: number;
  jaConcluidas: number;
  /** Soma de todos os desfechos de falha (`falhasRecuperaveis + requeremIntervencao + falhasNaoRegistradas`). */
  falhas: number;
  /** Total: pré-checagem + releitura transacional (ver `adiadasNaTransacao`). */
  adiadas: number;
  /** Fase 60.4.3.4.18.3 — linhas históricas indeterminadas encontradas e DEIXADAS intactas (nenhum caminho as devolve). */
  indeterminadas: number;
}

/**
 * Fase 60.4.3.4.19.5 — detalhamento SÓ para observabilidade (contadores do worker). Não é gravado em lugar nenhum:
 * o evento de auditoria da reconciliação manual continua recebendo apenas `ResultadoRestauracaoEstoque`.
 */
export interface DetalheRestauracaoEstoque extends ResultadoRestauracaoEstoque {
  falhasRecuperaveis: number;
  requeremIntervencao: number;
  falhasNaoRegistradas: number;
  /** Subconjunto de `adiadas`: linhas tentadas que a releitura transacional adiou. */
  adiadasNaTransacao: number;
  /** Subconjunto de `indeterminadas`: linhas tentadas que a releitura transacional encontrou indeterminadas. */
  indeterminadasNaTransacao: number;
}

export interface ResultadoCicloReconciliacao extends DetalheRestauracaoEstoque {
  /** Vendas efetivamente percorridas no ciclo. */
  vendas: number;
  /** Fase 60.4.3.4.19.5 — vendas devolvidas pela consulta inicial. */
  vendasConsultadas: number;
  vendasComErro: number;
}

function detalheVazio(): DetalheRestauracaoEstoque {
  return {
    tentadas: 0,
    concluidas: 0,
    jaConcluidas: 0,
    falhas: 0,
    adiadas: 0,
    indeterminadas: 0,
    falhasRecuperaveis: 0,
    requeremIntervencao: 0,
    falhasNaoRegistradas: 0,
    adiadasNaTransacao: 0,
    indeterminadasNaTransacao: 0,
  };
}

export interface PendenciaRestauracaoEstoque {
  vendaId: string;
  vendaCodigo: string;
  vendaStatus: string;
  eventoId: string;
  eventoTipo: "integral" | "parcial";
  eventoDataHora: Date;
  itemId: string;
  codProduto: string;
  nome: string;
  quantidade: number;
  /** Inclui `indeterminado` (Fase 60.4.3.4.18.3): linha histórica sem prova do estado do estoque. */
  estado: ClassificacaoRestauracao;
  tentativas: number;
  ultimaTentativaEm: Date | null;
  proximaTentativaEm: Date | null;
  ultimaFalha: { classe: string; codigo: string | null; mensagem: string; em: Date } | null;
}

/** Fase 8.6 (C-08) — um efeito pós-cancelamento ainda pendente (sem identificadores internos além dos da venda/evento). */
export interface EfeitoPendenteListado {
  vendaId: string;
  vendaCodigo: string;
  vendaStatus: string;
  clienteNome: string;
  eventoId: string;
  /** `integral` (cancelamento) ou `parcial` (devolução), quando o evento existe na venda. */
  eventoTipo: string | null;
  efeito: string;
  registradoEm: Date;
}

export interface EfeitosPendentesCancelamento {
  /** Vendas com ao menos um efeito pendente (total no banco). */
  totalVendas: number;
  vendasListadas: number;
  itens: EfeitoPendenteListado[];
}

export interface PendenciasRestauracaoEstoque {
  /** Vendas com ao menos uma linha não restaurada (total no banco). */
  totalVendas: number;
  /** Quantas dessas vendas foram listadas (limitado pela consulta). */
  vendasListadas: number;
  itens: PendenciaRestauracaoEstoque[];
}

/**
 * Fase 60.4.3.4.18 — sinal interno: a marcação condicional não alterou a linha porque outra execução já a concluiu
 * (ou ela deixou de estar num estado restaurável — Fase 60.4.3.4.18.3).
 * Lançado DENTRO da transação para abortá-la (desfazendo a devolução física desta tentativa). Não é transitório:
 * `executarEmTransacao` não repete; `restaurarLinha` o traduz em `ja_concluida`.
 */
class LinhaJaRestauradaErro extends Error {
  constructor() {
    super("Linha de restauração já concluída por outra execução.");
    this.name = "LinhaJaRestauradaErro";
  }
}

/**
 * Etapa 18.17 — usa `Math.round`, NUNCA `Number(valor.toFixed(2))`: as duas
 * estratégias divergem em valores de meio-centavo exato (ex.: `0.015` vira
 * `0.01` com `toFixed` mas `0.02` com `Math.round`, comprovado empiricamente
 * na Etapa 18.16 para o mesmo problema em `caixas/dinheiro.util.ts`). Aqui o
 * risco é maior que em Caixa: `resolverDesconto` calcula `(base * percentual) / 100`
 * — uma divisão que frequentemente produz um resultado intermediário de
 * mais de 2 casas decimais antes de arredondar — e é exatamente esse tipo de
 * conta que pode pousar num meio-centavo exato. `Math.round` é o mesmo
 * algoritmo de `produtos/utils/precos.util.ts#arredondarMoeda`, a fonte de
 * verdade de arredondamento monetário do projeto.
 */
function arredondar(valor: number): number {
  return Math.round(valor * 100) / 100;
}

@Injectable()
export class VendasService {
  /**
   * Deduplicação de criação EM MEMÓRIA, por processo — ver `criar()`. Mesma
   * limitação já aceita em outros pontos do projeto (`LoginThrottleService`):
   * não coordena entre múltiplas instâncias; aceitável para o estágio atual
   * (instância única). Chave = `idempotencyKey`; valor = a Promise da
   * execução em andamento, para que uma segunda chamada com a MESMA chave,
   * chegando enquanto a primeira ainda está no meio da baixa de estoque/
   * lançamento no caixa, espere o MESMO resultado em vez de reexecutar tudo
   * do zero (ver "Problemas encontrados" no relatório da Etapa 05 do PDV).
   */
  // Correção D1 — a execução em andamento guarda também a impressão digital da operação: uma chamada concorrente com a
  // MESMA chave só aguarda o resultado se pedir a MESMA operação; dados diferentes → 409 imediato, sem efeito nenhum.
  private readonly criacoesEmAndamento = new Map<string, { impressaoDigital: string; execucao: Promise<VendaDocument> }>();

  private readonly logger = new Logger(VendasService.name);

  constructor(
    private readonly vendasRepository: VendasRepository,
    private readonly produtosService: ProdutosService,
    private readonly produtosRepository: ProdutosRepository,
    private readonly clientesRepository: ClientesRepository,
    private readonly vendedoresRepository: VendedoresRepository,
    private readonly caixasRepository: CaixasRepository,
    private readonly caixasService: CaixasService,
    private readonly sequenciasService: SequenciasService,
    private readonly adquirentesService: AdquirentesService,
    // Fase 60.4.3.4.15 (F04) — ledger de estoque e conexão (sessões/transações).
    @InjectModel(MovimentacaoEstoque.name) private readonly movimentacaoEstoqueModel: Model<MovimentacaoEstoqueDocument>,
    @InjectConnection() private readonly conexao: Connection,
    // Fase 60.4.3.4.18 — limites/backoff da reconciliação de estoque (ver `reconciliacao-estoque.config.ts`).
    @Inject(RECONCILIACAO_ESTOQUE_CONFIG) private readonly configReconciliacao: ReconciliacaoEstoqueConfig,
    // Fase 7.1 — cópia reduzida da foto vendida (gerada DEPOIS da transação, sem afetar a venda).
  ) {}

  /**
   * Único ponto de criação de venda. Exposto ao MARIELA PDV via
   * `POST /pdv/vendas` (`PdvVendasService`) — nunca por nenhuma rota
   * administrativa do Backoffice.
   *
   * Camada FINA de deduplicação em torno de `criarInterno` (que contém toda a
   * regra de negócio, inalterada): se já existe uma execução em andamento
   * para a MESMA `idempotencyKey` (duas requisições praticamente simultâneas
   * — ex.: duplo toque no PDV), a segunda chamada aguarda e devolve o MESMO
   * resultado da primeira, em vez de baixar estoque/lançar caixa/atualizar
   * agregados duas vezes. Sem chave, nenhuma deduplicação é aplicada (mesmo
   * comportamento de sempre — usado hoje também pelos testes de integração).
   */
  async criar(dados: DadosCriarVenda, usuarioId: string | null): Promise<VendaDocument> {
    if (!dados.idempotencyKey) return this.criarInterno(dados, usuarioId);

    const chave = dados.idempotencyKey;
    const impressaoDigital = impressaoDigitalDaCriacao(dados);
    const emAndamento = this.criacoesEmAndamento.get(chave);
    if (emAndamento) {
      if (emAndamento.impressaoDigital !== impressaoDigital) throw conflitoDeIdempotenciaEmAndamento();
      return emAndamento.execucao;
    }

    const execucao = this.criarInterno(dados, usuarioId);
    this.criacoesEmAndamento.set(chave, { impressaoDigital, execucao });
    try {
      return await execucao;
    } finally {
      this.criacoesEmAndamento.delete(chave);
    }
  }

  private async criarInterno(dados: DadosCriarVenda, usuarioId: string | null): Promise<VendaDocument> {
    // Correção D1 — impressão digital da operação INTEIRA pedida (vendedor, caixa, cliente, itens, descontos, linhas de
    // pagamento e observações), calculada ANTES de qualquer leitura ou escrita. Gravada na venda junto com a chave.
    const impressaoDigital = dados.idempotencyKey ? impressaoDigitalDaCriacao(dados) : null;
    if (dados.idempotencyKey && impressaoDigital) {
      const existente = await this.vendasRepository.encontrarPorIdempotencyKey(dados.idempotencyKey);
      // Etapa 10.6: a Venda já existe (retry) — NÃO cria outra, mas ainda
      // assim garante os movimentos de caixa dela (idempotentes por chave
      // determinística). Cobre o cenário "processo morreu entre persistir a
      // Venda e criar todos os movimentos": o retry cai aqui, encontra a
      // Venda pronta e só recria o que faltar — nunca duplica o que já existe.
      //
      // Correção D1 (substitui a comparação leve da Etapa 10.14): só é replay se a operação pedida agora for EXATAMENTE
      // a gravada (mesma impressão digital). Qualquer diferença — inclusive só a forma, o valor, a adquirente ou as
      // parcelas de um pagamento — é 409 `IDEMPOTENCY_KEY_CONFLICT`, antes de qualquer escrita (nem os movimentos da
      // venda existente são re-garantidos por uma requisição que não é a dela).
      if (existente) {
        if (!ehMesmaOperacao(existente, impressaoDigital)) throw conflitoDeIdempotenciaDaVenda(existente, dados.vendedorId);
        await this.garantirMovimentosDeCaixa(existente);
        return existente;
      }
    }

    if (!dados.itens.length) {
      throw ApiException.validation("Dados inválidos.", [{ field: "itens", message: "A venda precisa de ao menos um item." }]);
    }

    const vendedor = await this.vendedoresRepository.encontrarPorIdOuFalhar(dados.vendedorId);
    if (!vendedor.ativo) throw ApiException.validation("Vendedor(a) inativo(a) não pode registrar vendas.");

    const caixa = await this.caixasRepository.encontrarPorIdOuFalhar(dados.caixaId);
    if (caixa.status !== "aberto") throw ApiException.validation("O caixa informado não está aberto.");

    let clienteNome = "Consumidor final";
    if (dados.clienteId) {
      const cliente = await this.clientesRepository.encontrarPorIdOuFalhar(dados.clienteId);
      clienteNome = cliente.nome;
    }

    // Pré-checagem de saldo de TODOS os itens antes de baixar qualquer
    // estoque — reduz (não elimina, sem transações multi-documento) a chance
    // de baixar parte dos itens e falhar no meio da venda por outro item.
    const produtosCache = new Map<string, Awaited<ReturnType<typeof this.produtosRepository.encontrarPorIdOuFalhar>>>();
    const itensMontados: ItemVenda[] = [];
    for (const solicitado of dados.itens) {
      if (solicitado.quantidade <= 0) {
        throw ApiException.validation("Dados inválidos.", [{ field: "quantidade", message: "A quantidade deve ser maior que zero." }]);
      }
      const produto = produtosCache.get(solicitado.produtoId) ?? (await this.produtosRepository.encontrarPorIdOuFalhar(solicitado.produtoId));
      produtosCache.set(solicitado.produtoId, produto);

      const variante = produto.variantes.find((item) => String(item._id) === solicitado.varianteId);
      if (!variante) throw ApiException.notFound("Variante não encontrada.");
      const tamanho = variante.tamanhos.find((item) => String(item._id) === solicitado.tamanhoId);
      if (!tamanho) throw ApiException.notFound("Tamanho não encontrado.");
      if (tamanho.quantidade < solicitado.quantidade) {
        throw ApiException.validation("Dados inválidos.", [
          { field: "quantidade", message: `Estoque insuficiente para ${produto.nome} (${variante.cor}, ${tamanho.tamanho}). Disponível: ${tamanho.quantidade}.` },
        ]);
      }

      // Ordem obrigatória (seção 1 da Etapa 10.3): precoOriginal → precoPraticado
      // (promoção) → desconto do ITEM (sempre sobre o preço PRATICADO, nunca
      // sobre o de tabela — evita contar a promoção duas vezes) → subtotal do
      // item. Cada etapa é arredondada individualmente para não acumular erro
      // de ponto flutuante (mesmo padrão `Number(valor.toFixed(2))` já usado
      // em todo o projeto).
      const precoOriginal = arredondar(produto.precoVenda);
      const precoPraticado = arredondar(precoEfetivo(produto));
      const valorBrutoItem = arredondar(precoPraticado * solicitado.quantidade);
      const descontoItem = this.resolverDesconto(solicitado.desconto, valorBrutoItem, "itens");
      const subtotalItem = arredondar(valorBrutoItem - descontoItem);
      // Referência à capa do produto no momento da venda (a exibição usa a foto resolvida na leitura).
      const capa = urlCapaDoProduto(produto);

      itensMontados.push({
        produtoId: produto.id,
        codProduto: produto.codProduto,
        nome: produto.nome,
        categoria: produto.categoria,
        varianteId: String(variante._id),
        codVariante: variante.codVariante,
        cor: variante.cor,
        tamanho: tamanho.tamanho,
        foto: capa,
        quantidade: solicitado.quantidade,
        precoOriginal,
        precoPraticado,
        emPromocao: precoPraticado < precoOriginal,
        descontoItem,
        subtotal: subtotalItem,
        quantidadeDevolvida: 0,
        // Aquisições — snapshots (o custo é reconfirmado dentro da transação, sobre o produto baixado).
        tamanhoId: String(tamanho._id),
        aquisicaoId: produto.aquisicaoId ? String(produto.aquisicaoId) : null,
        fornecedorId: produto.fornecedorId ?? null,
        custoUnitario: produto.custo?.unitario ?? null,
        custoClassificacao: produto.custo?.classificacao ?? null,
        receitaLiquida: null,
      } as ItemVenda);
    }

    const valorBruto = arredondar(itensMontados.reduce((total, item) => total + item.precoOriginal * item.quantidade, 0));
    const descontoPromocional = arredondar(
      itensMontados.reduce((total, item) => total + (item.precoOriginal - item.precoPraticado) * item.quantidade, 0),
    );
    const descontoItensTotal = arredondar(itensMontados.reduce((total, item) => total + item.descontoItem, 0));
    // Subtotal da venda = soma dos subtotais dos itens (seção 1, passo 5) —
    // já reflete promoção E desconto de item; o desconto da venda incide
    // sobre ESTE valor, nunca sobre `valorBruto` diretamente.
    const subtotalVenda = arredondar(itensMontados.reduce((total, item) => total + item.subtotal, 0));
    const descontoVenda = this.resolverDesconto(dados.descontoVenda, subtotalVenda, "descontoVenda");
    const valorFinal = arredondar(subtotalVenda - descontoVenda);
    ratearReceitaLiquida(itensMontados, descontoVenda);

    // Validação de pagamentos (Etapa 10.4: inclui modalidade/adquirente/
    // parcelamento estruturados) ANTES de qualquer baixa de estoque — nunca
    // vale a pena baixar estoque só para descobrir depois que o pagamento
    // era inválido (adquirente inexistente/inativa, parcelamento não
    // configurado, etc.). `adquirentesCache` evita consultar a mesma
    // adquirente mais de uma vez quando a venda tem múltiplos pagamentos
    // apontando para o mesmo `adquirenteId` (mesmo padrão de `produtosCache`
    // acima, para o mesmo tipo de motivo).
    const dataVenda = new Date();
    const adquirentesCache = new Map<string, AdquirenteRespostaPublica>();
    // Fase 5.1 — as linhas da venda (forma fechada, FIADO, soma = valor final) são validadas ANTES de qualquer consulta
    // de adquirente e de qualquer escrita. A linha FIADO não vira `PagamentoVenda` (não é dinheiro recebido): ela é o
    // saldo pendente da venda, dividido nas parcelas que a própria linha informa.
    const linhaFiado = this.validarLinhasDaVenda(dados.pagamentos ?? [], valorFinal, dados.clienteId);
    const pagamentos: PagamentoVenda[] = [];
    for (const pagamento of dados.pagamentos ?? []) {
      if (pagamento.forma === "FIADO") continue;
      const estruturado = await this.validarPagamentoEstruturado(pagamento, adquirentesCache);
      pagamentos.push({
        forma: estruturado.forma,
        valor: arredondar(pagamento.valor),
        dataPagamento: dataVenda,
        parcelas: estruturado.parcelas,
        observacao: pagamento.observacao ?? null,
        modalidade: estruturado.modalidade,
        adquirenteId: estruturado.adquirenteId,
        tarifaAplicada: estruturado.tarifaAplicada,
      } as PagamentoVenda);
    }
    const valorPago = arredondar(pagamentos.reduce((total, item) => total + item.valor, 0));
    // A soma das linhas já foi conferida contra `valorFinal`: o pendente é exatamente a linha FIADO (zero sem ela).
    const valorPendente = linhaFiado ? arredondar(linhaFiado.valor) : 0;
    const parcelas = linhaFiado ? this.montarParcelas(valorPendente, linhaFiado.parcelas, dataVenda) : [];

    // Data no fuso local do servidor (America/Sao_Paulo, ver `main.ts`) — não `toISOString()`, que é UTC e
    // rotularia como "amanhã" uma venda feita à noite, divergindo do dia usado por Dashboard/Relatórios.
    const dataCodigo = `${dataVenda.getFullYear()}-${String(dataVenda.getMonth() + 1).padStart(2, "0")}-${String(dataVenda.getDate()).padStart(2, "0")}`;

    const historico = [
      { dataHora: dataVenda, tipo: "criacao" as const, descricao: `Venda registrada no PDV com ${itensMontados.length} item(ns) · estoque baixado`, autor: vendedor.nome },
      ...pagamentos.map((pagamento) => ({
        dataHora: pagamento.dataPagamento,
        tipo: "pagamento" as const,
        descricao: `Pagamento recebido em ${rotuloDaForma(pagamento.forma)}`,
        autor: vendedor.nome,
      })),
    ];

    // Fase 60.4.3.4.15 (F04) — TODA escrita da criação acontece numa ÚNICA transação (`executarEmTransacao`):
    // baixa de cada item → trava do caixa aberto → sequência → venda → `movimentacoes_estoque` (saída) → movimentos de
    // caixa → agregados de vendedor/cliente → evento. Ou tudo é confirmado, ou nada fica gravado:
    //   - falha em qualquer etapa (inclusive no insert da venda ou na sequência) aborta a transação e DESFAZ a baixa —
    //     não existe mais a compensação manual que podia falhar ou ser interrompida;
    //   - um retry do PDV com a mesma chave depois de um erro não encontra baixa "órfã" para repetir;
    //   - duas instâncias com a mesma `idempotencyKey`: a perdedora recebe E11000 no insert, sua transação inteira
    //     (incluindo a baixa) é abortada, e ela devolve a venda vencedora (tratado abaixo, FORA da transação);
    //   - conflitos de escrita com vendas concorrentes repetem a transação inteira (limitado; esgotado → 409).
    // As validações acima continuam ANTES da transação, sem efeito no banco; a checagem de saldo é refeita dentro dela
    // (`ajustarQuantidadeTamanho` recusa saldo negativo sobre o snapshot da transação).
    let venda: VendaDocument;
    try {
      venda = await executarEmTransacao(this.conexao, async (sessao) => {
        const baixas: { produtoId: string; varianteId: string; tamanhoId: string; quantidade: number; saldoResultante: number; snapshot: SnapshotDoLedger }[] = [];
        for (const [indice, solicitado] of dados.itens.entries()) {
          const { produto: produtoBaixado, tamanhoId, saldoResultante } = await this.produtosService.ajustarQuantidadeTamanho(
            solicitado.produtoId,
            solicitado.varianteId,
            { tamanhoId: solicitado.tamanhoId, delta: -solicitado.quantidade, exigirExistente: true },
            sessao,
          );
          baixas.push({
            produtoId: solicitado.produtoId,
            varianteId: solicitado.varianteId,
            tamanhoId,
            quantidade: solicitado.quantidade,
            saldoResultante,
            snapshot: snapshotDoLedger(produtoBaixado, solicitado.varianteId, tamanhoId),
          });
          // Aquisições — custo do lote lido na MESMA transação que baixa o saldo (snapshot fiel ao momento da venda).
          const item = itensMontados[indice]!;
          item.custoUnitario = produtoBaixado.custo?.unitario ?? null;
          item.custoClassificacao = produtoBaixado.custo?.classificacao ?? null;
          item.aquisicaoId = produtoBaixado.aquisicaoId ? String(produtoBaixado.aquisicaoId) : null;
        }

        if (!(await this.caixasRepository.travarAbertoNaTransacao(caixa.id, sessao))) {
          throw ApiException.validation("O caixa informado não está aberto.");
        }

        const valor = await this.sequenciasService.proximoValor(CHAVE_SEQUENCIA_VENDA, sessao);
        const codigo = `${PREFIXO_CODIGO_VENDA}-${dataCodigo}-${String(valor).padStart(DIGITOS_CODIGO_VENDA, "0")}`;
        const numero = String(valor).padStart(DIGITOS_NUMERO_VENDA, "0");

        const criada = await this.vendasRepository.criar(
          {
            codigo,
            numero,
            dataVenda,
            clienteId: dados.clienteId ?? null,
            clienteNome,
            vendedorId: vendedor.id,
            vendedorNome: vendedor.nome,
            caixaId: caixa.id,
            caixaCodigo: caixa.codigo,
            itens: itensMontados,
            totalItens: itensMontados.reduce((total, item) => total + item.quantidade, 0),
            valorBruto,
            descontoPromocional,
            descontoVenda,
            // Agora soma as TRÊS fontes de desconto (promocional + item + venda) —
            // generalização direta da fórmula já existente (antes só promocional +
            // venda, porque desconto de item não existia). Preserva o invariante
            // `valorFinal = valorBruto - descontoTotal` usado pelo Backoffice
            // (`descontoConcedido` em `estatisticas()`).
            descontoTotal: arredondar(descontoPromocional + descontoItensTotal + descontoVenda),
            valorFinal,
            valorPago,
            valorPendente,
            valorDevolvido: 0,
            temPromocao: descontoPromocional > 0,
            // Passa a refletir QUALQUER desconto manual (item OU venda), não só o
            // da venda — mesmo princípio de `temPromocao`, mas para desconto
            // operado pelo vendedor em vez de automático.
            temDesconto: descontoItensTotal > 0 || descontoVenda > 0,
            // Fase 5.1 — forma principal (listagem/filtro): a primeira linha RECEBIDA; só uma venda inteiramente fiada
            // fica com "FIADO". Sem linha nenhuma (valor final zero), `FORMA_INDEFINIDA`.
            formaPagamento: pagamentos[0]?.forma ?? (linhaFiado ? "FIADO" : FORMA_INDEFINIDA),
            observacao: dados.observacao?.trim() ?? "",
            pagamentos,
            parcelas,
            historico,
            cancelamentos: [],
            status: valorPendente > 0 ? "em_pagamento" : "concluida",
            idempotencyKey: dados.idempotencyKey ?? null,
            idempotencyFingerprint: impressaoDigital,
          } satisfies DadosPersistirVenda,
          sessao,
        );

        // Ledger de estoque: uma saída por item, com o saldo resultante da MESMA transação (e o snapshot do item).
        for (const baixa of baixas) {
          await registrarMovimentacaoEstoque(
            this.movimentacaoEstoqueModel,
            {
              produtoId: new Types.ObjectId(baixa.produtoId),
              varianteId: baixa.varianteId,
              tamanhoId: baixa.tamanhoId,
              tipo: "saida",
              quantidade: baixa.quantidade,
              saldoResultante: baixa.saldoResultante,
              motivo: `Venda ${codigo}`,
              usuarioId,
              origem: "venda",
              vendaId: criada.id,
              snapshot: baixa.snapshot,
            },
            sessao,
          );
        }

        // Etapa 10.6: 1 movimento de caixa POR PAGAMENTO (nunca mais um único
        // agregado usando só a primeira forma) — ver `garantirMovimentosDeCaixa`.
        await this.garantirMovimentosDeCaixa(criada, sessao);
        await this.atualizarAgregadosNaCriacao(criada, sessao);
        return criada;
      });
    } catch (erro) {
      // Corrida de `idempotencyKey` entre instâncias (ou processos): a transação desta chamada já foi abortada — com
      // a baixa dela — e a venda vencedora está confirmada. Mesmo critério do replay do início da função: só devolve a
      // vencedora se for a MESMA operação; e re-garante os movimentos dela (idempotente, fora de transação).
      if (dados.idempotencyKey && impressaoDigital && this.vendasRepository.ehErroDeIdempotencyKeyDuplicada(erro)) {
        const vencedora = await this.vendasRepository.encontrarPorIdempotencyKey(dados.idempotencyKey);
        if (vencedora) {
          if (!ehMesmaOperacao(vencedora, impressaoDigital)) throw conflitoDeIdempotenciaDaVenda(vencedora, dados.vendedorId);
          await this.garantirMovimentosDeCaixa(vencedora);
          return vencedora;
        }
      }
      throw erro;
    }
    return venda;
  }


  async listar(query: ListarVendasQueryDto): Promise<ResultadoListaVendas> {
    // Fase 8.6 (C-04) — o filtro por forma considera TODAS as linhas da venda (ver `vendas-filtros.util.ts`).
    const pagamento = query.pagamento;
    const selecao: SelecaoFacetas = {
      status: query.status,
      periodo: query.periodo,
      vendedor: query.vendedor,
      cliente: query.cliente,
      pagamento,
      caixa: query.caixa,
      valor: query.valor,
      condicoes: query.condicoes,
      financeiro: query.financeiro,
    };

    const { itens, total, facets } = await this.vendasRepository.listarComFacetas({
      busca: query.busca,
      ordenarPor: query.ordenarPor,
      ordem: query.ordem,
      selecao,
      page: query.page,
      limit: query.limit,
    });

    return {
      data: itens,
      meta: { total, page: query.page, limit: query.limit, totalPages: Math.max(1, Math.ceil(total / query.limit)) },
      facets,
    };
  }

  async obterPorId(id: string): Promise<VendaDocument> {
    return this.vendasRepository.encontrarPorIdOuFalhar(id);
  }

  async estatisticas(): Promise<{
    totalVendas: number;
    /** @deprecated Ambíguo — mantido por compatibilidade, sempre igual a `faturamentoLiquido`. Use `faturamentoBruto`/`faturamentoLiquido`. */
    faturamento: number;
    faturamentoBruto: number;
    faturamentoLiquido: number;
    ticketMedio: number;
    itensVendidos: number;
    vendasEmPagamento: number;
    valorEmAberto: number;
    vendasCanceladas: number;
    valorCancelado: number;
    descontoConcedido: number;
  }> {
    // `listarComFacetas` pagina — estatísticas precisam do conjunto inteiro,
    // por isso usam uma projeção dedicada (só os campos financeiros, sem
    // itens/histórico) em vez de reaproveitar a listagem paginada.
    const vendas = await this.vendasRepository.encontrarTodasParaEstatisticas();

    const faturaveis = vendas.filter((venda) => venda.status !== "cancelada");
    const canceladas = vendas.filter((venda) => venda.status === "cancelada");
    const emPagamento = vendas.filter((venda) => venda.status === "em_pagamento");
    // Fonte única (Fase 29B.1) — mesma fórmula usada pelo Dashboard, para os
    // dois nunca mais divergirem sobre o que "faturamento" significa. O campo
    // legado `faturamento` sempre igualou o LÍQUIDO (nunca o bruto) — mantido
    // assim por compatibilidade retroativa.
    const { faturamentoBruto, faturamentoLiquido } = calcularFaturamento(vendas);

    return {
      totalVendas: vendas.length,
      faturamento: faturamentoLiquido,
      faturamentoBruto,
      faturamentoLiquido,
      ticketMedio: faturaveis.length ? arredondar(faturamentoLiquido / faturaveis.length) : 0,
      itensVendidos: faturaveis.reduce((total, venda) => total + venda.totalItens, 0),
      vendasEmPagamento: emPagamento.length,
      valorEmAberto: arredondar(emPagamento.reduce((total, venda) => total + venda.valorPendente, 0)),
      vendasCanceladas: canceladas.length,
      valorCancelado: arredondar(canceladas.reduce((total, venda) => total + venda.valorFinal, 0)),
      descontoConcedido: arredondar(faturaveis.reduce((total, venda) => total + venda.descontoTotal, 0)),
    };
  }

  /**
   * Baixa de uma parcela pré-calculada em `montarParcelas` — SEMPRE quitada
   * por inteiro (nunca parcialmente; ver "regra de domínio" no relatório da
   * Etapa 10.11 sobre por que não existe baixa parcial de uma parcela
   * individual — isso é papel de `receberPagamento`, que opera sobre
   * `valorPendente` da venda inteira, não sobre uma parcela específica).
   *
   * Etapa 10.11 — PAGAMENTO ESTRUTURADO: `modalidade`/`adquirenteId`/
   * `parcelas` (opcionais, aditivos) são validados e a tarifa é calculada
   * reaproveitando `validarPagamentoEstruturado` — a MESMA função usada por
   * `criar()`/`receberPagamento()`, sem nenhuma regra duplicada. Sem
   * `modalidade` (contrato legado, ex.: `{ formaPagamento: "PIX" }` ou `{}`),
   * o comportamento é idêntico ao de antes desta etapa: `tarifaAplicada`
   * fica `null`.
   *
   * Etapa 10.10/10.11 — CAIXA ATUAL: resolvido uma única vez no início (fail
   * fast), nunca `venda.caixaId` (ver `cancelar`/`receberPagamento`).
   *
   * Idempotência (Etapa 10.11, NOVA): `dto.idempotencyKey`, opcional,
   * fornecida pelo chamador (nunca gerada aqui). Cobre o cenário "processo
   * morreu entre salvar a venda e lançar o movimento de caixa": sem chave,
   * uma segunda tentativa encontraria `parcela.pagoEm` já setado e seria
   * rejeitada como "já baixada" — mesmo que o movimento de caixa nunca
   * tivesse sido criado, deixando a baixa presa sem receita registrada. Com
   * a chave, o replay é detectado ANTES dessa checagem (mesmo padrão de
   * `receberPagamento`) e apenas garante o movimento, sem reaplicar a baixa.
   *
   * Concorrência: preservada — a checagem `parcela.pagoEm` é reavaliada
   * DENTRO do callback de `salvarComRetentativa`, contra o documento
   * recém-lido a cada tentativa; duas baixas concorrentes da MESMA parcela
   * nunca resultam em dois pagamentos (a segunda encontra `pagoEm` já
   * setado e é rejeitada).
   */
  async baixarParcela(vendaId: string, parcelaId: string, dto: BaixarParcelaDto): Promise<VendaDocument> {
    const vendaAtual = await this.vendasRepository.encontrarPorIdOuFalhar(vendaId);
    if (vendaAtual.status === "cancelada") throw ApiException.validation("Venda cancelada não aceita novas baixas.");

    const caixaAtual = await this.caixasService.obterAtual();
    if (!caixaAtual) {
      throw ApiException.validation("Nenhum caixa aberto. Abra o caixa antes de registrar a baixa.");
    }

    const parcelaAtual = vendaAtual.parcelas.find((item) => String(item._id) === parcelaId);
    if (!parcelaAtual) throw ApiException.notFound("Parcela não encontrada.");

    // Replay: já processado antes (crash entre salvar a venda e lançar o
    // caixa) — só garante o movimento, nunca reaplica a baixa nem recalcula
    // tarifa. Correção D2 — a PROVA de que o pagamento com esta chave é a baixa
    // DESTA parcela está na trilha da própria parcela (`recebimentos`, com o
    // `pagamentoId` e a origem `baixa`); substitui o antigo proxy por valor
    // (Etapa 10.15), que deixou de servir quando a parcela passou a ter saldo
    // parcial. Chave existente sem essa prova = chave de OUTRA operação → 409.
    if (dto.idempotencyKey) {
      const existente = vendaAtual.pagamentos.find((pagamento) => pagamento.idempotencyKey === dto.idempotencyKey);
      if (existente && baixaDestaParcela(parcelaAtual, existente)) {
        await this.garantirMovimentoDeBaixaParcela(caixaAtual.id, vendaAtual, dto.idempotencyKey, existente, parcelaAtual.numero, parcelaAtual.total);
        return vendaAtual;
      }
      if (existente) {
        throw ApiException.conflict("Esta idempotencyKey já foi usada para baixar outra parcela desta venda. Gere uma nova chave para esta operação.");
      }
    }

    // Correção D2 — a baixa quita o SALDO da parcela (valor original − já recebido), nunca o valor original.
    const saldoParcela = saldoDaParcela(parcelaAtual);
    if (saldoParcela === 0) throw ApiException.validation("Esta parcela já está quitada.");

    // Etapa 10.12 — nunca além do saldo da VENDA (checado aqui e de novo contra o documento fresco). Com a Correção D2
    // a soma dos saldos das parcelas é o saldo da venda, então isto só falha num documento inconsistente.
    if (saldoParcela > vendaAtual.valorPendente) {
      throw ApiException.validation("Dados inválidos.", [
        {
          field: "valor",
          message: `O saldo da parcela (${saldoParcela.toFixed(2)}) excede o saldo pendente da venda (${vendaAtual.valorPendente.toFixed(2)}).`,
        },
      ]);
    }

    // A baixa quita a parcela por inteiro — `valor`, quando informado, é só uma confirmação defensiva do SALDO da
    // parcela (protege contra um bug de UI enviando a quantia errada), nunca um valor livre/parcial. Pagamento parcial
    // de uma parcela é um recebimento posterior (distribuído pelas parcelas).
    if (dto.valor !== undefined) {
      const valorInformado = arredondar(dto.valor);
      if (valorInformado > saldoParcela) {
        throw ApiException.validation("Dados inválidos.", [
          {
            field: "valor",
            message: `O valor informado (${valorInformado.toFixed(2)}) é maior que o saldo da parcela ${parcelaAtual.numero}/${parcelaAtual.total} (${saldoParcela.toFixed(2)}).`,
          },
        ]);
      }
      if (valorInformado !== saldoParcela) {
        throw ApiException.validation("Dados inválidos.", [
          {
            field: "valor",
            message: `A baixa quita o saldo inteiro da parcela ${parcelaAtual.numero}/${parcelaAtual.total} (${saldoParcela.toFixed(2)}). Para receber só uma parte, use "Receber pagamento".`,
          },
        ]);
      }
    }

    // Fase 5.1 — a forma da baixa é sempre informada (código fechado, nunca FIADO) e validada pela MESMA regra de
    // `criar()`/`receberPagamento()` (adquirente, parcelas, tarifa) — sem o antigo atalho "ausente = a forma da venda",
    // que podia ser FIADO ou um texto histórico. A tarifa é calculada sobre o saldo que está sendo pago.
    const adquirentesCache = new Map<string, AdquirenteRespostaPublica>();
    const estruturado = await this.validarPagamentoEstruturado(
      {
        forma: dto.formaPagamento,
        valor: saldoParcela,
        adquirenteId: dto.adquirenteId,
        parcelas: dto.parcelas,
        observacao: dto.observacao,
        bandeira: dto.bandeira,
        valorCobradoConfirmado: dto.valorCobradoConfirmado,
      },
      adquirentesCache,
      "formaPagamento",
    );
    const forma = estruturado.forma;

    let pagamentoAplicado: PagamentoVenda | null = null;

    const venda = await this.vendasRepository.salvarComRetentativa(vendaId, (documento) => {
      if (documento.status === "cancelada") throw ApiException.validation("Venda cancelada não aceita novas baixas.");
      const parcela = documento.parcelas.find((item) => String(item._id) === parcelaId);
      if (!parcela) throw ApiException.notFound("Parcela não encontrada.");
      if (dto.idempotencyKey) {
        const existentePagamento = documento.pagamentos.find((pagamento) => pagamento.idempotencyKey === dto.idempotencyKey);
        if (existentePagamento && baixaDestaParcela(parcela, existentePagamento)) {
          // Concorrência: outra tentativa com a MESMA chave já baixou ESTA
          // parcela enquanto esta rodava — reconhece como replay.
          pagamentoAplicado = existentePagamento;
          return;
        }
        if (existentePagamento) {
          throw ApiException.conflict("Esta idempotencyKey já foi usada para baixar outra parcela desta venda. Gere uma nova chave para esta operação.");
        }
      }
      const saldoAgora = saldoDaParcela(parcela);
      if (saldoAgora === 0) throw ApiException.validation("Esta parcela já está quitada.");
      // O saldo mudou entre a validação (tarifa calculada sobre ele) e esta gravação — ex.: um recebimento concorrente
      // foi distribuído nesta parcela. Nada é gravado; a operadora repete com o saldo atualizado.
      if (saldoAgora !== saldoParcela) {
        throw ApiException.conflict(
          `O saldo da parcela ${parcela.numero}/${parcela.total} mudou durante a operação (agora ${saldoAgora.toFixed(2)}). Atualize a venda e tente novamente.`,
        );
      }
      // Reavaliado contra o documento FRESCO a cada tentativa (Etapa 10.12).
      if (saldoAgora > documento.valorPendente) {
        throw ApiException.validation("Dados inválidos.", [
          {
            field: "valor",
            message: `O saldo da parcela (${saldoAgora.toFixed(2)}) excede o saldo pendente da venda (${documento.valorPendente.toFixed(2)}).`,
          },
        ]);
      }

      const agora = new Date();
      documento.pagamentos.push({
        forma,
        valor: saldoAgora,
        dataPagamento: agora,
        parcelas: estruturado.parcelas,
        observacao: dto.observacao?.trim() || `Parcela ${parcela.numero}/${parcela.total} (baixa no backoffice)`,
        modalidade: estruturado.modalidade,
        adquirenteId: estruturado.adquirenteId,
        tarifaAplicada: estruturado.tarifaAplicada,
        idempotencyKey: dto.idempotencyKey ?? null,
      } as PagamentoVenda);
      const novoPagamento = documento.pagamentos[documento.pagamentos.length - 1]!;
      // Correção D2 — a baixa é registrada na trilha da parcela (origem `baixa`) e a quita (`pagoEm`/`formaPagamento`).
      aplicarNaParcela(parcela, saldoAgora, { pagamentoId: String(novoPagamento._id), data: agora, forma, origem: "baixa" });
      documento.valorPago = arredondar(documento.pagamentos.reduce((total, item) => total + item.valor, 0));
      documento.valorPendente = arredondar(Math.max(0, documento.valorFinal - documento.valorPago));
      if (documento.valorPendente === 0) documento.status = "concluida";
      documento.historico.push({
        dataHora: agora,
        tipo: "baixa_parcela",
        descricao: `Baixa da parcela ${parcela.numero}/${parcela.total} em ${rotuloDaForma(forma)} (${saldoAgora.toFixed(2)})`,
        autor: "Backoffice",
      });

      pagamentoAplicado = novoPagamento;
    });

    if (pagamentoAplicado) {
      await this.garantirMovimentoDeBaixaParcela(caixaAtual.id, venda, dto.idempotencyKey, pagamentoAplicado, parcelaAtual.numero, parcelaAtual.total);
    }

    return venda;
  }

  /**
   * Registra um RECEBIMENTO POSTERIOR contra o saldo pendente de uma venda já
   * criada (Etapa 10.8) — mecanismo isolado e ADICIONAL a `baixarParcela`
   * (que só quita o valor FIXO de uma parcela pré-calculada em
   * `montarParcelas`): aqui o valor é livre — qualquer quantia, desde que não
   * ultrapasse `valorPendente` — com suporte completo a modalidade/
   * adquirente/tarifa, reaproveitando `validarPagamentoEstruturado` sem
   * duplicar NENHUMA das regras das Etapas 10.4/10.5.
   *
   * Ordem de validação (seção 21 do pedido — nenhum efeito colateral antes de
   * qualquer rejeição): venda existe → não cancelada → (replay de
   * idempotência, se houver) → valor > 0 → modalidade/adquirente/tarifa
   * válidos → dentro do retry de concorrência: não cancelada (de novo, contra
   * o documento fresco) → ainda há saldo pendente → valor não excede o saldo
   * → só then persiste. Não baixa estoque (já baixado na criação — seção 14)
   * nem recalcula desconto/preço praticado (seção 15): o valor devido já
   * pertence ao snapshot da venda.
   *
   * Concorrência: mesmo padrão de `baixarParcela`/`cancelar` — a validação
   * "valor não excede o saldo" é reavaliada DENTRO do callback de
   * `salvarComRetentativa`, contra o documento recém-lido a cada tentativa
   * (nunca contra uma cópia capturada antes do loop). Sob duas requisições
   * concorrentes disputando o mesmo saldo, a que perder a corrida de escrita
   * relê o saldo já reduzido pela vencedora e rejeita corretamente se o seu
   * valor não couber mais — nunca ultrapassa `valorFinal` nem deixa
   * `valorPendente` negativo.
   *
   * Idempotência: chave DETERMINÍSTICA fornecida pelo chamador
   * (`dados.idempotencyKey`, mesmo padrão de `DadosCriarVenda` — nunca um
   * UUID gerado aqui). Se um pagamento com essa chave já existe na venda, a
   * operação é um NO-OP para o valorPago/valorPendente (nunca reaplicada) —
   * mas o movimento de caixa correspondente é sempre RE-GARANTIDO (chave
   * derivada `${idempotencyKey}:recebimento`, idempotente por construção via
   * `MovimentosCaixaRepository`), cobrindo o mesmo cenário "processo morreu
   * entre salvar a venda e lançar o caixa" já tratado em
   * `garantirMovimentosDeCaixa`. Sem `idempotencyKey`, nenhuma deduplicação é
   * aplicada (mesmo comportamento de sempre para chamadas sem chave).
   *
   * Atomicidade: a venda é salva PRIMEIRO; o movimento de caixa é lançado
   * DEPOIS — mesma ordem e mesma limitação já aceitas em `criarInterno` (sem
   * transação multi-documento nesta etapa; ver "Riscos" no relatório).
   *
   * Etapa 10.10 — CAIXA ATUAL, nunca `venda.caixaId`: o recebimento é lançado
   * no caixa ATUALMENTE aberto, resolvido uma única vez logo no início (antes
   * de qualquer mutação da venda). Motivo: `registrarMovimentoDeVenda` rejeita
   * lançamento num caixa fechado (`exigirAberto`), e o caixa em que a venda
   * original foi criada quase certamente já está fechado quando o cliente
   * volta, dias ou semanas depois, para pagar o saldo — usar `venda.caixaId`
   * (como a Etapa 10.8 fazia) tornava essa chamada permanentemente impossível
   * de completar assim que esse caixa fechasse (o erro só aconteceria DEPOIS
   * de `valorPago` já ter sido incrementado e salvo, deixando a venda com o
   * pagamento aplicado mas sem o movimento correspondente). Resolver o caixa
   * ANTES da mutação evita esse estado parcial no caminho comum; a única
   * janela residual (caixa fecha entre esta checagem e o lançamento do
   * movimento, alguns milissegundos depois) é recuperável por retry com a
   * mesma `idempotencyKey` — mesma classe de limitação já aceita em toda
   * operação financeira deste serviço sem transação multi-documento.
   */
  async receberPagamento(vendaId: string, dados: DadosReceberPagamento): Promise<VendaDocument> {
    const vendaAtual = await this.vendasRepository.encontrarPorIdOuFalhar(vendaId);
    if (vendaAtual.status === "cancelada") {
      throw ApiException.validation("Venda cancelada não aceita novos recebimentos.");
    }

    const caixaAtual = await this.caixasService.obterAtual();
    if (!caixaAtual) {
      throw ApiException.validation("Nenhum caixa aberto. Abra o caixa antes de registrar o recebimento.");
    }

    const valor = arredondar(dados.valor);
    if (!Number.isFinite(valor) || valor <= 0) {
      throw ApiException.validation("Dados inválidos.", [{ field: "valor", message: "O valor recebido deve ser maior que zero." }]);
    }

    // Etapa 10.14 — CONFLITO DE CHAVE: um pagamento com esta chave já existe,
    // mas com um valor DIFERENTE do pedido agora — a chave foi reaproveitada
    // para um recebimento genuinamente diferente desta mesma venda. Nunca
    // reconcilia como se fosse o mesmo pedido.
    if (dados.idempotencyKey) {
      const existente = vendaAtual.pagamentos.find((pagamento) => pagamento.idempotencyKey === dados.idempotencyKey);
      if (existente && existente.valor === valor) {
        await this.garantirMovimentoDeRecebimento(caixaAtual.id, vendaAtual, dados.idempotencyKey, existente);
        return vendaAtual;
      }
      if (existente) {
        throw ApiException.conflict("Esta idempotencyKey já foi usada para um recebimento com valor diferente. Gere uma nova chave para esta operação.");
      }
    }

    // Reaproveita EXATAMENTE a mesma validação de forma/adquirente/tarifa da criação (Etapas 10.4/10.5, Fase 5.1) —
    // FIADO é recusado: receber o saldo nunca gera um novo fiado.
    const adquirentesCache = new Map<string, AdquirenteRespostaPublica>();
    const estruturado = await this.validarPagamentoEstruturado(dados, adquirentesCache);

    const dataRecebimento = new Date();
    let pagamentoAplicado: PagamentoVenda | null = null;

    const venda = await this.vendasRepository.salvarComRetentativa(vendaId, (documento) => {
      if (documento.status === "cancelada") {
        throw ApiException.validation("Venda cancelada não aceita novos recebimentos.");
      }
      if (dados.idempotencyKey) {
        const existente = documento.pagamentos.find((pagamento) => pagamento.idempotencyKey === dados.idempotencyKey);
        if (existente && existente.valor === valor) {
          // Concorrência: outra tentativa com a MESMA chave e o MESMO valor
          // já aplicou este recebimento enquanto esta rodava — replay.
          pagamentoAplicado = existente;
          return;
        }
        if (existente) {
          throw ApiException.conflict("Esta idempotencyKey já foi usada para um recebimento com valor diferente. Gere uma nova chave para esta operação.");
        }
      }
      if (documento.valorPendente <= 0) {
        throw ApiException.validation("Dados inválidos.", [
          { field: "valor", message: "Esta venda já está quitada; nenhum recebimento é necessário." },
        ]);
      }
      if (valor > documento.valorPendente) {
        throw ApiException.validation("Dados inválidos.", [
          { field: "valor", message: `Recebimento maior que o saldo pendente (${documento.valorPendente.toFixed(2)}).` },
        ]);
      }
      // Correção D2 — o recebimento é distribuído entre as parcelas do FIADO; elas precisam comportar o valor (a soma
      // dos saldos das parcelas É o saldo pendente). Divergência = documento inconsistente: recusa sem gravar nada.
      if (documento.parcelas.length > 0 && Math.round(valor * 100) > Math.round(saldoDasParcelas(documento.parcelas) * 100)) {
        throw ApiException.validation("Dados inválidos.", [
          {
            field: "valor",
            message: `As parcelas desta venda têm saldo de ${saldoDasParcelas(documento.parcelas).toFixed(2)}, menor que o recebimento. Confira a venda antes de receber.`,
          },
        ]);
      }

      documento.pagamentos.push({
        forma: estruturado.forma,
        valor,
        dataPagamento: dataRecebimento,
        parcelas: estruturado.parcelas,
        observacao: dados.observacao ?? null,
        modalidade: estruturado.modalidade,
        adquirenteId: estruturado.adquirenteId,
        tarifaAplicada: estruturado.tarifaAplicada,
        idempotencyKey: dados.idempotencyKey ?? null,
      } as PagamentoVenda);
      // Sempre sobre o valor BRUTO (seções 1/4/17 do pedido) — a tarifa
      // (`estruturado.tarifaAplicada`) nunca entra nesta soma.
      const novoPagamento = documento.pagamentos[documento.pagamentos.length - 1]!;
      // Correção D2 — distribuição entre as parcelas com saldo (vencimento mais antigo primeiro), na MESMA gravação do
      // documento que registra o pagamento e o saldo: ou tudo é gravado, ou nada. Retry com a mesma chave cai no
      // replay acima e nunca distribui de novo.
      const aplicacoes = distribuirRecebimento(documento.parcelas, valor, {
        pagamentoId: String(novoPagamento._id),
        data: dataRecebimento,
        forma: estruturado.forma,
      });
      documento.valorPago = arredondar(documento.valorPago + valor);
      documento.valorPendente = arredondar(Math.max(0, documento.valorFinal - documento.valorPago));
      if (documento.valorPendente === 0) documento.status = "concluida";
      documento.historico.push({
        dataHora: dataRecebimento,
        tipo: "pagamento",
        descricao:
          `Recebimento posterior de ${valor.toFixed(2)} em ${rotuloDaForma(estruturado.forma)}` +
          (aplicacoes.length ? ` · aplicado em ${descreverDistribuicao(aplicacoes, documento.parcelas.length)}` : ""),
        autor: "Backoffice",
      });

      pagamentoAplicado = novoPagamento;
    });

    if (pagamentoAplicado) {
      await this.garantirMovimentoDeRecebimento(caixaAtual.id, venda, dados.idempotencyKey, pagamentoAplicado);
    }

    return venda;
  }

  /**
   * Cancelamento/devolução — ver histórico de correções nas Etapas 10.9
   * (valor devolvido correto) e 10.11 (caixa atual, nunca `venda.caixaId`).
   *
   * Etapa 10.13 — IDEMPOTÊNCIA E RECUPERAÇÃO:
   *
   * 1. REPLAY: se `dto.idempotencyKey` for informada e já existir um evento
   *    em `venda.cancelamentos` com essa MESMA chave, a chamada é a MESMA
   *    operação lógica repetida — em vez de rejeitar com "já cancelada",
   *    RECONCILIA efeitos ainda faltantes (estoque/caixa, ver
   *    `reconciliarCancelamento`) e devolve a venda. Uma chave reusada para
   *    tipo/itens DIFERENTES continua rejeitando normalmente — nunca permite
   *    dois cancelamentos DIFERENTES sob a mesma chave. Sem `idempotencyKey`
   *    (contrato legado), o comportamento é IDÊNTICO ao de antes: sempre
   *    cria um novo evento.
   *
   * 2. RECUPERAÇÃO GRANULAR DE ESTOQUE: fecha a janela "venda salva como
   *    cancelada → processo cai → estoque nunca restaurado → retry rejeitado
   *    antes de terminar". Cada linha de item devolvido, dentro de CADA
   *    evento de `cancelamentos[]` (Etapa 10.22 — array de eventos, nunca
   *    mais "o" cancelamento único), carrega seu próprio `restaurado:
   *    boolean`, `false` na gravação inicial e só vira `true` DEPOIS que
   *    `ProdutosService.ajustarQuantidadeTamanho` confirma sucesso (nunca
   *    junto com a gravação do cancelamento em si, nem antes da confirmação
   *    — bug corrigido na Etapa 10.22) — ver `restaurarEstoquePendente`. A
   *    "reivindicação" de cada item é atômica e em DUAS fases
   *    (`VendasRepository.reivindicarRestauracaoDeItem` +
   *    `marcarItemRestaurado`/`liberarReivindicacaoDeItem`), então a mesma
   *    unidade nunca é devolvida duas vezes mesmo sob duas chamadas (replay +
   *    concorrência) rodando ao mesmo tempo.
   *
   * 3. MOVIMENTO DE CAIXA: sempre re-garantido via
   *    `garantirMovimentoDeCancelamento` — idempotente por chave GLOBAL
   *    derivada `${vendaId}:cancelamento:${idempotencyKey}` (não mais
   *    escopada por caixa, ver `movimento-caixa.schema.ts`) — chamar de novo
   *    (replay/reconciliação) nunca duplica, mesmo que o caixa atualmente
   *    aberto seja outro.
   *
   * 4. CONCORRÊNCIA: a decisão de "o que devolver" continua tomada DENTRO do
   *    `salvarComRetentativa`, contra o documento fresco a cada tentativa
   *    (Etapa 10.9, preservada). Uma tentativa que perde a corrida de escrita
   *    para OUTRA com a MESMA `idempotencyKey` reconhece isso como replay
   *    dentro do próprio callback (`eraReplayConcorrente`), em vez de lançar
   *    "já cancelada" para uma operação que, na prática, é a sua própria.
   *
   * Atomicidade: mesma limitação já aceita em `criarInterno`/`receberPagamento`
   * — sem transação multi-documento (Venda e Produto são coleções
   * diferentes); a idempotência acima é o que torna essa limitação segura de
   * conviver com um crash, não uma transação.
   */
  async cancelar(vendaId: string, dto: CancelamentoDto, usuarioId: string | null): Promise<VendaDocument> {
    // Fase 22.4 (B) — antes de QUALQUER leitura, cálculo ou escrita: um pedido parcial com o mesmo `itemId` repetido
    // calcularia o restante de cada repetição sobre o mesmo valor e devolveria além do vendido. Recusado (400) aqui, no
    // serviço — vale para qualquer chamador, não depende do DTO nem do Backoffice.
    exigirItensDistintosNaDevolucao(dto);
    const vendaAtual = await this.vendasRepository.encontrarPorIdOuFalhar(vendaId);

    // Etapa 10.14 — a checagem de replay/conflito por `idempotencyKey` roda
    // ANTES de olhar `status`: uma devolução PARCIAL bem-sucedida deixa a
    // venda em "em_pagamento" (nunca "cancelada"), então um retry dessa MESMA
    // operação (ou um reaproveitamento indevido da chave para uma operação
    // DIFERENTE) precisa ser reconhecido independentemente do status atual —
    // não só quando o cancelamento anterior fechou a venda por completo.
    //
    // Etapa 10.22 — agora busca entre TODOS os eventos já registrados
    // (`cancelamentos[]`, nunca mais "o" cancelamento único): uma venda pode
    // ter várias devoluções parciais anteriores, cada uma com sua própria
    // `idempotencyKey`.
    const eventoExistenteNaEntrada = dto.idempotencyKey
      ? vendaAtual.cancelamentos.find((evento) => evento.idempotencyKey === dto.idempotencyKey)
      : undefined;
    if (eventoExistenteNaEntrada) {
      this.verificarMesmaOperacaoDeCancelamento(eventoExistenteNaEntrada, dto);
      return this.reconciliarCancelamento(vendaAtual, eventoExistenteNaEntrada);
    }
    if (vendaAtual.status === "cancelada") {
      throw ApiException.validation("Esta venda já está cancelada.");
    }

    const caixaAtual = await this.caixasService.obterAtual();
    if (!caixaAtual) {
      throw ApiException.validation("Nenhum caixa aberto. Abra o caixa antes de registrar o cancelamento.");
    }

    if (dto.tipo === "parcial" && !(dto.itens ?? []).length) {
      throw ApiException.validation("Dados inválidos.", [{ field: "itens", message: "Selecione ao menos um item para devolver." }]);
    }

    const motivo = dto.motivo.trim();
    const agora = new Date();

    const venda = await this.vendasRepository.salvarComRetentativa(vendaId, (documento) => {
      // Mesma checagem de replay/conflito da entrada da função, agora contra
      // o documento FRESCO desta tentativa — cobre a corrida onde outra
      // chamada com a MESMA chave (replay concorrente genuíno, ou reuso
      // indevido para operação diferente) venceu a escrita entre a leitura
      // inicial e agora.
      const eventoExistenteNaTentativa = dto.idempotencyKey
        ? documento.cancelamentos.find((evento) => evento.idempotencyKey === dto.idempotencyKey)
        : undefined;
      if (eventoExistenteNaTentativa) {
        this.verificarMesmaOperacaoDeCancelamento(eventoExistenteNaTentativa, dto);
        // É a MESMA operação — não muta de novo; a conclusão fora deste callback cuida do resto (estoque e as
        // pendências registradas pela chamada que gravou o evento — Fase 22.6.2).
        return;
      }
      if (documento.status === "cancelada") {
        throw ApiException.validation("Esta venda já está cancelada.");
      }

      const devolvidosDaTentativa: ItemDevolvido[] = [];
      if (dto.tipo === "integral") {
        for (const item of documento.itens) {
          const restante = item.quantidade - item.quantidadeDevolvida;
          if (restante <= 0) continue;
          devolvidosDaTentativa.push({
            itemId: String(item._id),
            codProduto: item.codProduto,
            nome: item.nome,
            quantidade: restante,
            valor: this.calcularValorDevolucaoItem(documento, item, restante),
            restaurado: false,
            // Fase 60.4.3.4.18 — estado explícito desde a gravação: a linha nasce PENDENTE e assim fica, visível no
            // banco, até uma transação de restauração confirmá-la.
            estadoRestauracao: "pendente",
            tentativas: 0,
          } as ItemDevolvido);
        }
      } else {
        for (const solicitado of dto.itens ?? []) {
          const item = documento.itens.find((registro) => String(registro._id) === solicitado.itemId);
          if (!item) throw ApiException.notFound("Item da venda não encontrado.");
          const restante = item.quantidade - item.quantidadeDevolvida;
          const quantidade = Math.min(Math.max(0, Math.floor(solicitado.quantidade)), restante);
          if (quantidade <= 0) continue;
          devolvidosDaTentativa.push({
            itemId: String(item._id),
            codProduto: item.codProduto,
            nome: item.nome,
            quantidade,
            valor: this.calcularValorDevolucaoItem(documento, item, quantidade),
            restaurado: false,
            // Fase 60.4.3.4.18 — estado explícito desde a gravação: a linha nasce PENDENTE e assim fica, visível no
            // banco, até uma transação de restauração confirmá-la.
            estadoRestauracao: "pendente",
            tentativas: 0,
          } as ItemDevolvido);
        }
        if (!devolvidosDaTentativa.length) throw ApiException.validation("Nenhuma quantidade disponível para devolução.");
      }

      for (const devolvido of devolvidosDaTentativa) {
        const item = documento.itens.find((registro) => String(registro._id) === devolvido.itemId);
        if (item) item.quantidadeDevolvida += devolvido.quantidade;
        // Fase 22.4 (B) — invariante: nunca devolver além do vendido. Com itens distintos e o limite ao restante isto não
        // ocorre; se ocorrer, a escrita inteira é abortada (nada é gravado) em vez de persistir um estado impossível.
        if (item && item.quantidadeDevolvida > item.quantidade) {
          throw ApiException.validation("Dados inválidos.", [
            { field: "itens", message: "A quantidade devolvida não pode ultrapassar a quantidade vendida." },
          ]);
        }
      }

      const valorDevolvidoDaTentativa = arredondar(devolvidosDaTentativa.reduce((total, item) => total + item.valor, 0));
      // Item 4 — rateio do estorno entre os pagamentos recebidos (original, acréscimo e tarifa separados), calculado
      // contra o documento FRESCO desta tentativa e gravado no próprio evento (imutável a partir daqui).
      const estornos = this.calcularEstornosDoEvento(documento, dto.tipo, valorDevolvidoDaTentativa);
      const acrescimoDevolvido = arredondar(estornos.reduce((total, estorno) => total + estorno.acrescimoDevolvido, 0));
      documento.valorDevolvido = arredondar(documento.valorDevolvido + valorDevolvidoDaTentativa);
      // Etapa 10.22 — CORREÇÃO: ADICIONA um novo evento (nunca mais
      // sobrescreve `documento.cancelamento`, que causava a perda de
      // histórico de devoluções parciais anteriores — ver relatório da
      // correção). `cancelamento` (legado, singular) nunca é mais escrito.
      documento.cancelamentos.push({
        tipo: dto.tipo,
        motivo,
        dataHora: agora,
        autor: "Backoffice",
        valorDevolvido: valorDevolvidoDaTentativa,
        itens: devolvidosDaTentativa,
        idempotencyKey: dto.idempotencyKey ?? null,
        // Fase 22.4 (A) — o que foi PEDIDO (não o aplicado), para reconhecer o retry legítimo.
        assinaturaSolicitacao: assinaturaDaSolicitacaoDeCancelamento(dto),
        // Fase 22.6.3 — os efeitos posteriores deste evento são acompanhados desde a gravação (pendências abaixo).
        efeitosRastreados: true,
        estornos,
        rateioRegistrado: true,
      } as never);
      const eventoRecemCriado = documento.cancelamentos[documento.cancelamentos.length - 1]!;
      const eventoId = String(eventoRecemCriado._id);
      documento.historico.push({
        dataHora: agora,
        tipo: dto.tipo === "integral" ? "cancelamento" : "devolucao",
        descricao:
          (dto.tipo === "integral"
            ? `Venda cancelada integralmente · ${motivo}`
            : `Devolução parcial de ${devolvidosDaTentativa.length} item(ns) · ${motivo}`) +
          (acrescimoDevolvido > 0 ? ` · acréscimo do parcelamento devolvido: R$ ${acrescimoDevolvido.toFixed(2).replace(".", ",")}` : ""),
        autor: "Backoffice",
      });

      const todosDevolvidos = documento.itens.every((item) => item.quantidadeDevolvida >= item.quantidade);
      // A checagem acima garante que a venda NÃO estava cancelada nesta tentativa: entrar aqui é a transição.
      const transitouParaCancelada = dto.tipo === "integral" || todosDevolvidos;
      if (transitouParaCancelada) {
        documento.status = "cancelada";
        documento.valorPendente = 0;
      }

      // Fase 22.6.2 — os efeitos posteriores nascem PENDENTES na mesma escrita do evento: se a requisição falhar
      // depois daqui (caixa fechado, conflito, processo derrubado), a pendência fica gravada e é
      // retomada pela repetição com a mesma chave — nunca some sem rastro. Agregados só na transição para cancelada
      // (mesma regra de antes: devolução parcial que mantém a venda ativa não mexe nos agregados).
      // Aquisições (spec v3, seção 14) — a auditoria genérica saiu: não existe mais o efeito "auditoria".
      const pendentes: EfeitoPosCancelamento[] = transitouParaCancelada ? ["caixa", "agregados"] : ["caixa"];
      for (const efeito of pendentes) {
        documento.efeitosPendentesCancelamento.push({ efeito, eventoId, usuarioId, registradoEm: agora } as never);
      }
    });

    // Etapa 10.22 — `restaurarEstoquePendente` processa TODOS os eventos da venda (não só o desta chamada): qualquer
    // chamada subsequente completa uma restauração que ficou pendente de uma tentativa ANTERIOR.
    // Fase 60.4.3.4.18 — modo "manual": a própria requisição tenta restaurar AGORA todas as linhas não concluídas da
    // venda (sem respeitar o backoff do worker). Falha não interrompe o cancelamento: fica registrada na linha e o
    // `ReconciliacaoEstoqueWorker` a retoma.
    await this.restaurarEstoquePendente(venda.id, { modo: "manual" });

    // Fase 22.6.2 — caixa e agregados: cada pendência da venda (desta chamada e de anteriores) é concluída
    // com o próprio controle de idempotência. Também cobre a corrida "perdi a gravação, mas a operação é minha" (replay
    // concorrente com a mesma chave): as pendências gravadas pela outra chamada são concluídas uma única vez, por quem
    // chegar primeiro. Qualquer falha é PROPAGADA (nunca vira sucesso) depois de tentar as demais; a pendência que
    // falhou continua gravada.
    await this.concluirEfeitosPosCancelamento(venda.id);
    // Fase 60.4.3.4.18 — devolve a venda RELIDA depois da restauração: o `restauracaoEstoque` serializado reflete o
    // estado real (concluída × pendente), nunca o snapshot anterior à devolução de estoque.
    return this.vendasRepository.encontrarPorIdOuFalhar(venda.id);
  }

  /**
   * Etapa 10.14 — confirma que uma `idempotencyKey` reencontrada num evento
   * de `venda.cancelamentos` representa a MESMA operação pedida agora, nunca
   * apenas "a mesma chave". Um cancelamento PARCIAL bem-sucedido não fecha a
   * venda (status continua "em_pagamento"), então nada além desta checagem
   * impediria reaproveitar a chave para um `tipo`/conjunto de itens
   * diferente enquanto a venda seguir aberta. `tipo` precisa bater sempre; um
   * "parcial" também precisa pedir exatamente o mesmo conjunto
   * itemId+quantidade já persistido — reusa `ApiException.conflict` (mesmo
   * código de erro já usado para o conflito de criação/recebimento/parcela).
   */
  private verificarMesmaOperacaoDeCancelamento(existente: CancelamentoVenda, dto: CancelamentoDto): void {
    const mensagem = "Esta idempotencyKey já foi usada para um cancelamento diferente. Gere uma nova chave para esta operação.";
    // Fase 22.4 (A) — evento com a assinatura da solicitação original: a MESMA solicitação (tipo + itens pedidos, com a
    // quantidade PEDIDA) é replay; qualquer diferença é 409 — inclusive uma solicitação diferente que resultaria na mesma
    // quantidade aplicada. Eventos anteriores (sem o campo) seguem a comparação legada abaixo, inalterada.
    if (existente.assinaturaSolicitacao) {
      if (existente.assinaturaSolicitacao !== assinaturaDaSolicitacaoDeCancelamento(dto)) {
        throw ApiException.conflict(mensagem);
      }
      return;
    }
    if (existente.tipo !== dto.tipo) {
      throw ApiException.conflict(mensagem);
    }
    if (dto.tipo === "parcial") {
      const solicitados = [...(dto.itens ?? [])].sort((a, b) => a.itemId.localeCompare(b.itemId));
      const persistidos = [...existente.itens].sort((a, b) => a.itemId.localeCompare(b.itemId));
      const itensBatem =
        solicitados.length === persistidos.length &&
        solicitados.every((solicitado, indice) => {
          const persistido = persistidos[indice];
          return persistido !== undefined && solicitado.itemId === persistido.itemId && solicitado.quantidade === persistido.quantidade;
        });
      if (!itensBatem) {
        throw ApiException.conflict(mensagem);
      }
    }
  }

  /**
   * Reconcilia uma venda que JÁ tem um evento com a MESMA `idempotencyKey`
   * (Etapa 10.13) — chamado quando `cancelar()` detecta, ANTES de qualquer
   * mutação, que a operação já foi persistida (crash ou retry de rede
   * depois do `salvarComRetentativa` original). Só completa o que faltar
   * (estoque/caixa) de TODOS os eventos pendentes da venda; nunca reaplica
   * o evento em si — o snapshot em `evento` já existe e é imutável a partir
   * daqui.
   */
  private async reconciliarCancelamento(venda: VendaDocument, evento: CancelamentoVenda): Promise<VendaDocument> {
    const caixaAtual = await this.caixasService.obterAtual();
    if (!caixaAtual) {
      throw ApiException.validation("Nenhum caixa aberto. Abra o caixa antes de concluir o cancelamento.");
    }
    await this.restaurarEstoquePendente(venda.id, { modo: "manual" });
    // Mantido para eventos anteriores à Fase 22.6.2 (sem pendências gravadas): idempotente pela chave global do caixa.
    await this.garantirMovimentoDeCancelamento(caixaAtual.id, venda, evento);
    // Fase 22.6.2 — retoma o que a chamada original deixou pendente (agregados, auditoria, caixa), cada efeito uma vez.
    await this.concluirEfeitosPosCancelamento(venda.id);
    return this.vendasRepository.encontrarPorIdOuFalhar(venda.id);
  }

  /**
   * Fase 22.6.2 — conclui as pendências gravadas em `efeitosPendentesCancelamento` (de qualquer evento da venda).
   * Cada efeito tem o próprio controle — nunca "executar tudo de novo":
   *   - caixa: chave idempotente global do movimento (índice único) e só então a pendência é retirada; evento sem
   *     `idempotencyKey` (sem deduplicação possível) retira a pendência ANTES de lançar — no máximo uma vez, como antes;
   *   - agregados: uma transação retira a pendência (CAS) e aplica o efeito juntos — exatamente uma vez, mesmo com
   *     chamadas concorrentes;
   *   - "auditoria" (só em vendas gravadas antes da remoção da auditoria genérica): a pendência é apenas retirada.
   * Tenta todas as pendências; se alguma falhar, as demais seguem e a PRIMEIRA falha é propagada ao chamador com o
   * status original (400/409/500) — nunca vira sucesso. O que falhou continua gravado e é retomado depois.
   */
  private async concluirEfeitosPosCancelamento(vendaId: string): Promise<void> {
    const venda = await this.vendasRepository.encontrarPorIdOuFalhar(vendaId);
    const pendentes = [...(venda.efeitosPendentesCancelamento ?? [])];
    let primeiraFalha: { erro: unknown } | null = null;
    for (const pendente of pendentes) {
      const entradaId = String(pendente._id);
      try {
        if (pendente.efeito === "caixa") await this.concluirEfeitoCaixa(venda, entradaId, pendente.eventoId);
        else if (pendente.efeito === "agregados") await this.concluirEfeitoAgregados(venda.id, entradaId, pendente.eventoId);
        else await this.vendasRepository.retirarEfeitoPendente(venda.id, entradaId);
      } catch (erro) {
        primeiraFalha ??= { erro };
        const falha = descreverFalhaDeRestauracao(erro);
        emitirSeguro(this.logger, "warn", {
          evento: "cancelamento.efeito_pendente.falha",
          vendaId: venda.id,
          vendaCodigo: venda.codigo,
          eventoId: pendente.eventoId,
          efeito: pendente.efeito,
          erroClasse: falha.classe,
          erroCodigo: falha.codigo,
          erroMensagem: falha.mensagem,
        });
      }
    }
    if (primeiraFalha) throw primeiraFalha.erro;
  }

  private async concluirEfeitoCaixa(venda: VendaDocument, entradaId: string, eventoId: string): Promise<void> {
    const evento = venda.cancelamentos.find((registro) => String(registro._id) === eventoId);
    if (!evento) {
      // Defensivo: eventos são append-only; uma pendência sem evento não tem o que lançar.
      await this.vendasRepository.retirarEfeitoPendente(venda.id, entradaId);
      emitirSeguro(this.logger, "error", { evento: "cancelamento.efeito_pendente.evento_inexistente", vendaId: venda.id, eventoId, efeito: "caixa" });
      return;
    }
    const caixaAtual = await this.caixasService.obterAtual();
    if (!caixaAtual) {
      throw ApiException.validation("Nenhum caixa aberto. Abra o caixa antes de concluir o cancelamento.");
    }
    if (evento.idempotencyKey) {
      await this.garantirMovimentoDeCancelamento(caixaAtual.id, venda, evento);
      await this.vendasRepository.retirarEfeitoPendente(venda.id, entradaId);
      return;
    }
    // Sem chave não há deduplicação do movimento: quem retira a pendência é o único que lança (no máximo uma vez).
    if (!(await this.vendasRepository.retirarEfeitoPendente(venda.id, entradaId))) return;
    try {
      await this.garantirMovimentoDeCancelamento(caixaAtual.id, venda, evento);
    } catch (erro) {
      emitirSeguro(this.logger, "error", { evento: "cancelamento.caixa.nao_lancado_sem_chave", vendaId: venda.id, vendaCodigo: venda.codigo, eventoId });
      throw erro;
    }
  }

  private async concluirEfeitoAgregados(vendaId: string, entradaId: string, eventoId: string): Promise<void> {
    const resultado = await executarEmTransacao(this.conexao, async (sessao) => {
      if (!(await this.vendasRepository.retirarEfeitoPendente(vendaId, entradaId, sessao))) return null;
      const venda = await this.vendasRepository.encontrarPorIdOuFalhar(vendaId, sessao);
      return this.reverterAgregados(venda, sessao);
    });
    if (resultado && (resultado.vendedor === "inexistente" || resultado.cliente === "inexistente")) {
      emitirSeguro(this.logger, "warn", { evento: "cancelamento.agregados.registro_inexistente", vendaId, eventoId, ...resultado });
    }
  }

  /**
   * Etapa 10.22 — CORREÇÃO: restaura o estoque de cada linha AINDA pendente
   * (`restaurado: false`) de TODOS os eventos em `cancelamentos[]` (nunca
   * mais só "o" cancelamento) — sempre relê a venda antes de decidir (nunca
   * confia num snapshot potencialmente desatualizado sob concorrência).
   *
   * Reivindicação em DUAS fases, nunca mais uma escrita só: primeiro
   * `reivindicarRestauracaoDeItem` (CAS `restaurado:false AND
   * restaurando≠true` → `restaurando:true`) garante exclusividade ANTES de
   * qualquer tentativa física; só então `devolverAoEstoque` roda de fato; só
   * SUCESSO confirmado marca `restaurado:true`
   * (`VendasRepository.marcarItemRestaurado`) — uma falha genuína NUNCA
   * marca o item como restaurado (bug corrigido nesta etapa) e libera a
   * reivindicação (`liberarReivindicacaoDeItem`) para uma tentativa futura
   * poder tentar de novo.
   *
   * Fase 60.4.3.4.18.3 — REMOVIDA a antiga exceção "produto/variante excluído (404) = concluído sem devolver": toda
   * referência ausente agora vai para `requer_intervencao` com código específico (`resolverDestinoDaDevolucao`).
   */
  private async restaurarEstoquePendente(vendaId: string, opcoes: OpcoesRestauracao): Promise<DetalheRestauracaoEstoque> {
    // Fase 60.4.3.4.18 — passou a: (i) receber o id (sempre relê a venda), (ii) registrar PERSISTENTEMENTE cada falha
    // na própria linha (estado, tentativas, agenda, falha segura) para o `ReconciliacaoEstoqueWorker` retomá-la mesmo
    // após um restart, (iii) no modo "automatico", respeitar backoff e `requer_intervencao`, e (iv) devolver um
    // resultado contável. A transação por linha (Fase 60.4.3.4.15) é a mesma — ver `restaurarLinha`.
    //
    // Fase 60.4.3.4.15 (F04) — cada linha pendente é restaurada numa TRANSAÇÃO própria que confirma JUNTAS a devolução
    // física (`ajustarQuantidadeTamanho`), a entrada no ledger (`movimentacoes_estoque`) e `restaurado: true`.
    // Substitui a reivindicação em duas fases (`restaurando`), que tinha duas lacunas: (i) falha ao marcar DEPOIS de
    // devolver liberava a reivindicação e a reconciliação devolvia de novo; (ii) queda entre reivindicar e marcar
    // deixava `restaurando: true` para sempre. Agora:
    //   - falha em qualquer ponto → nada é confirmado; a linha continua `restaurado: false` e a próxima chamada a
    //     `cancelar()`/reconciliação a restaura uma única vez;
    //   - duas chamadas concorrentes na mesma linha → a segunda conflita na escrita da venda, repete a transação, lê
    //     `restaurado: true` e não faz nada;
    //   - `restaurando` deixa de ser consultado.
    //
    // Fase 60.4.3.4.18.3 — PROTEÇÃO HISTÓRICA: só linhas com estado EXPLÍCITO restaurável (`classificarRestauracao`)
    // são tentadas, em TODOS os modos (worker, cancelamento, repetição com a mesma chave, rota ADMIN). Linhas
    // `indeterminado` (ex.: `restaurado:false` gravado antes de `78194a7`, quando ele não provava pendência) são
    // contadas e deixadas intactas: sem estoque, sem ledger, sem marcação, sem gravação de estado.
    const resultado = detalheVazio();
    const atual = await this.vendasRepository.encontrarPorIdOuFalhar(vendaId);
    for (const evento of atual.cancelamentos) {
      const eventoId = String(evento._id);
      for (const devolvido of evento.itens) {
        const classificacao = classificarRestauracao(devolvido);
        if (classificacao === "concluida") continue;
        if (!linhaRestauravel(classificacao)) {
          resultado.indeterminadas += 1;
          continue;
        }
        if (opcoes.modo === "automatico" && !linhaElegivelParaReconciliacaoAutomatica(devolvido, new Date())) {
          resultado.adiadas += 1;
          continue;
        }
        if (opcoes.limiteLinhas !== undefined && resultado.tentadas >= opcoes.limiteLinhas) return resultado;
        resultado.tentadas += 1;
        const desfecho = await this.restaurarLinha(atual.id, atual.codigo, eventoId, devolvido, opcoes.modo);
        // Fase 60.4.3.4.19.5 — exatamente UM desfecho por linha tentada (contagem; nenhuma decisão muda aqui).
        if (desfecho === "concluida") resultado.concluidas += 1;
        else if (desfecho === "ja_concluida") resultado.jaConcluidas += 1;
        else if (desfecho === "adiada") {
          resultado.adiadas += 1;
          resultado.adiadasNaTransacao += 1;
        } else if (desfecho === "indeterminada") {
          resultado.indeterminadas += 1;
          resultado.indeterminadasNaTransacao += 1;
        } else {
          resultado.falhas += 1;
          if (desfecho === "falha_recuperavel") resultado.falhasRecuperaveis += 1;
          else if (desfecho === "requer_intervencao") resultado.requeremIntervencao += 1;
          else resultado.falhasNaoRegistradas += 1;
        }
      }
    }
    return resultado;
  }

  /**
   * Fase 60.4.3.4.18 — restaura UMA linha numa transação própria (releitura → checagem → devolução física → ledger →
   * marcação condicional, tudo na mesma sessão: confirmados juntos ou abortados juntos). Segurança entre instâncias:
   *   - duas transações na mesma linha escrevem o mesmo produto e a mesma venda → o MongoDB aborta uma com
   *     `WriteConflict` (`TransientTransactionError`); `executarEmTransacao` a repete, ela relê `restaurado: true` e
   *     devolve `ja_concluida` — nunca uma segunda devolução;
   *   - defesa adicional: `marcarItemRestaurado` é condicional (`restaurado ≠ true`); se não alterar nada, a transação
   *     é ABORTADA (`LinhaJaRestauradaErro`), desfazendo a devolução física desta tentativa;
   *   - commit ambíguo (`UnknownTransactionCommitResult` esgotado): a falha é registrada com CAS que exige
   *     `restaurado ≠ true` — se o commit tiver sido aplicado, o registro não casa e nada muda; se não, a linha
   *     continua pendente e a próxima tentativa relê o estado real. Nunca há devolução dupla.
   */
  private async restaurarLinha(
    vendaId: string,
    vendaCodigo: string,
    eventoId: string,
    linhaLida: ItemDevolvido,
    modo: ModoRestauracao,
  ): Promise<DesfechoRestauracaoLinha> {
    const estadoAnterior = classificarRestauracao(linhaLida);
    const tentativasLidas = linhaLida.tentativas ?? 0;
    try {
      const desfecho = await executarEmTransacao(this.conexao, async (sessao): Promise<DesfechoRestauracaoLinha> => {
        const fresca = await this.vendasRepository.encontrarPorIdOuFalhar(vendaId, sessao);
        const linha = fresca.cancelamentos
          .find((registro) => String(registro._id) === eventoId)
          ?.itens.find((registro) => registro.itemId === linhaLida.itemId);
        if (!linha || linha.restaurado === true) return "ja_concluida"; // confirmada por outra execução.
        // Fase 60.4.3.4.18.3 — reconfere a classificação no snapshot da transação: nunca devolve uma linha indeterminada.
        if (!linhaRestauravel(classificarRestauracao(linha))) return "indeterminada";
        // No automático, outra instância pode ter acabado de registrar uma falha (nova agenda): respeita-a.
        if (modo === "automatico" && !linhaElegivelParaReconciliacaoAutomatica(linha, new Date())) return "adiada";

        // Fase 60.4.3.4.18.3 — toda referência é verificada ANTES de tocar o estoque; qualquer ausência aborta a
        // transação com um código específico (→ `requer_intervencao`), nunca vira "concluída sem devolução".
        const item = fresca.itens.find((registro) => String(registro._id) === linha.itemId);
        if (!item) throw new ReferenciaDeEstoqueAusenteErro("ITEM_VENDA_INEXISTENTE");
        const tamanhoId = await this.resolverDestinoDaDevolucao(item, sessao);
        await this.devolverAoEstoque(item, tamanhoId, linha.quantidade, fresca, sessao);
        const marcou = await this.vendasRepository.marcarItemRestaurado(vendaId, eventoId, linha.itemId, sessao);
        if (!marcou) throw new LinhaJaRestauradaErro();
        return "concluida";
      });
      if (desfecho === "concluida") {
        this.registrarLogRestauracao("log", {
          evento: "restauracao_estoque.concluida",
          modo,
          vendaId,
          vendaCodigo,
          eventoId,
          itemId: linhaLida.itemId,
          quantidade: linhaLida.quantidade,
          tentativa: tentativasLidas + 1,
          estadoAnterior,
          estadoNovo: "concluida",
        });
      }
      return desfecho;
    } catch (erro) {
      if (erro instanceof LinhaJaRestauradaErro) return "ja_concluida";
      const registro = await this.registrarFalhaDeRestauracao(vendaId, vendaCodigo, eventoId, linhaLida, estadoAnterior, tentativasLidas, modo, erro);
      return registro.registrada ? registro.estadoNovo : "falha_nao_registrada";
    }
  }

  /**
   * Fase 60.4.3.4.18.3 — confere, no snapshot da transação, que existe ONDE devolver a quantidade (produto ativo →
   * variante → tamanho), e devolve o `tamanhoId`. Nunca recria um tamanho removido (antes, `exigirExistente: false`
   * recriava silenciosamente). Cada ausência lança `ReferenciaDeEstoqueAusenteErro` com o código específico.
   */
  private async resolverDestinoDaDevolucao(item: ItemVenda, sessao: ClientSession): Promise<string> {
    if (!item.varianteId) throw new ReferenciaDeEstoqueAusenteErro("ITEM_SEM_VARIANTE");
    let produto: ProdutoDocument = (await this.produtosRepository.encontrarPorId(item.produtoId, sessao)) ?? (await this.reconstruirProdutoDaVenda(item, sessao));
    // Aquisições (seção 12.5; ajuste A-2) — produto excluído fisicamente: o cadastro mínimo é RECONSTRUÍDO a partir do
    // snapshot do item (mesmo `_id`, código, cor e tamanho), sem nova aquisição nem abertura; a devolução em si continua
    // sendo a entrada `cancelamento` vinculada à venda (feita por `devolverAoEstoque`).
    let variante = produto.variantes.find((registro) => String(registro._id) === item.varianteId);
    const nomeTamanho = item.tamanho ? normalizarTamanho(item.tamanho) : null;
    // Num produto já reconstruído, outra cor/tamanho vendido também é recriado pelo snapshot. Num produto normal, uma
    // cor/tamanho removido pelo administrador continua indo para intervenção (regra da Fase 60.4.3.4.18.3).
    if ((!variante || !variante.tamanhos.some((t) => normalizarTamanho(t.tamanho) === nomeTamanho)) && produto.reconstruidoEm) {
      produto = await this.recriarVarianteDoSnapshot(produto, item, sessao);
      variante = produto.variantes.find((registro) => String(registro._id) === item.varianteId);
    }
    if (!variante) throw new ReferenciaDeEstoqueAusenteErro("VARIANTE_INEXISTENTE");
    const tamanho = nomeTamanho === null ? undefined : variante.tamanhos.find((registro) => normalizarTamanho(registro.tamanho) === nomeTamanho);
    if (!tamanho) throw new ReferenciaDeEstoqueAusenteErro("TAMANHO_INEXISTENTE");
    return String(tamanho._id);
  }

  /**
   * Recria o cadastro mínimo do produto excluído (seção 12.5): `_id`, código, nome, categoria, preço de tabela da venda,
   * custo e aquisição do snapshot, fornecedor, e só a cor/tamanho devolvidos (com os ids originais). Descrição, coleção,
   * campanha e galeria não são reconstruídas (lacuna documentada); `reconstruidoEm` marca o cadastro para revisão.
   */
  private async reconstruirProdutoDaVenda(item: ItemVenda, sessao: ClientSession): Promise<ProdutoDocument> {
    if (!item.tamanhoId || !item.varianteId || !item.cor || !item.tamanho) throw new ReferenciaDeEstoqueAusenteErro("SEM_DADOS_PARA_RECONSTRUIR");
    const agora = new Date();
    const produto = await this.produtosRepository.reconstruir(
      {
        _id: new Types.ObjectId(item.produtoId),
        codProduto: item.codProduto,
        nome: item.nome,
        descricao: "",
        categoria: item.categoria,
        colecaoId: null,
        campanhaId: null,
        fornecedorId: item.fornecedorId ?? null,
        precoVenda: item.precoOriginal,
        aquisicaoId: item.aquisicaoId ? new Types.ObjectId(item.aquisicaoId) : null,
        custo: { unitario: item.custoUnitario ?? null, classificacao: item.custoClassificacao ?? "desconhecido", definidoEm: agora },
        reconstruidoEm: agora,
        ehNovidade: false,
        ehPromocao: false,
        precoPromocional: null,
        quantidadeTotal: 0,
        estoqueZeradoEm: null,
        variantes: [varianteDoSnapshot(item)],
        midias: [],
      },
      sessao,
    );
    emitirSeguro(this.logger, "log", { evento: "produto.reconstruido_na_devolucao", produtoId: item.produtoId, codProduto: item.codProduto });
    return produto;
  }

  /** Produto já reconstruído: acrescenta a cor (ou o tamanho) do item pelo snapshot, com os ids originais. */
  private async recriarVarianteDoSnapshot(produto: ProdutoDocument, item: ItemVenda, sessao: ClientSession): Promise<ProdutoDocument> {
    if (!item.tamanhoId || !item.cor || !item.tamanho) throw new ReferenciaDeEstoqueAusenteErro("SEM_DADOS_PARA_RECONSTRUIR");
    return this.produtosRepository.salvarComRetentativa(produto.id, (documento) => {
      const variante = documento.variantes.find((registro) => String(registro._id) === item.varianteId);
      if (!variante) {
        documento.variantes.push(varianteDoSnapshot(item) as never);
        return;
      }
      if (!variante.tamanhos.some((t) => normalizarTamanho(t.tamanho) === normalizarTamanho(item.tamanho!))) {
        variante.tamanhos.push({ _id: new Types.ObjectId(item.tamanhoId!), tamanho: normalizarTamanho(item.tamanho!), quantidade: 0 } as never);
      }
    }, 3, sessao);
  }

  /**
   * Fase 60.4.3.4.18 — persiste a falha de UMA linha (fora de transação — a da restauração já abortou): incrementa
   * `tentativas`, agenda `proximaTentativaEm` com backoff exponencial ou, ao atingir `maxTentativas`, marca
   * `requer_intervencao` (o worker para de tentar; só a rota ADMIN de reconciliação a retoma). Nunca lança: uma falha
   * ao REGISTRAR a falha só é logada — a linha continua não restaurada e elegível, e o próximo ciclo a encontra.
   */
  private async registrarFalhaDeRestauracao(
    vendaId: string,
    vendaCodigo: string,
    eventoId: string,
    linha: ItemDevolvido,
    estadoAnterior: ClassificacaoRestauracao,
    tentativasLidas: number,
    modo: ModoRestauracao,
    erro: unknown,
  ): Promise<{ estadoNovo: "falha_recuperavel" | "requer_intervencao"; registrada: boolean }> {
    const agora = new Date();
    const tentativa = tentativasLidas + 1;
    // Fase 60.4.3.4.18.3 — referência ausente não se resolve com nova tentativa: vai direto para intervenção.
    const estadoNovo =
      erro instanceof ReferenciaDeEstoqueAusenteErro || tentativa >= this.configReconciliacao.maxTentativas ? "requer_intervencao" : "falha_recuperavel";
    const proximaTentativaEm =
      estadoNovo === "falha_recuperavel"
        ? new Date(agora.getTime() + calcularEsperaDeRestauracao(tentativa, this.configReconciliacao.esperaBaseMs, this.configReconciliacao.esperaMaximaMs))
        : null;
    const falha = descreverFalhaDeRestauracao(erro);
    let registrada = false;
    let falhaAoRegistrar: DescricaoFalhaRestauracao | null = null;
    try {
      registrada = await this.vendasRepository.registrarFalhaDeRestauracao(vendaId, eventoId, linha.itemId, {
        tentativasLidas,
        estado: estadoNovo,
        em: agora,
        proximaTentativaEm,
        falha,
      });
    } catch (erroAoRegistrar) {
      falhaAoRegistrar = descreverFalhaDeRestauracao(erroAoRegistrar);
    }
    this.registrarLogRestauracao(estadoNovo === "requer_intervencao" ? "error" : "warn", {
      evento: estadoNovo === "requer_intervencao" ? "restauracao_estoque.requer_intervencao" : "restauracao_estoque.falha",
      modo,
      vendaId,
      vendaCodigo,
      eventoId,
      itemId: linha.itemId,
      quantidade: linha.quantidade,
      tentativa,
      estadoAnterior,
      estadoNovo,
      erroClasse: falha.classe,
      erroCodigo: falha.codigo,
      erroMensagem: falha.mensagem,
      proximaTentativaEm: proximaTentativaEm ? proximaTentativaEm.toISOString() : null,
      // `false` sem `falhaAoRegistrar`: outra execução alterou a linha antes (concluiu ou registrou esta tentativa).
      falhaRegistrada: registrada,
      ...(falhaAoRegistrar ? { erroAoRegistrarClasse: falhaAoRegistrar.classe, erroAoRegistrarCodigo: falhaAoRegistrar.codigo } : {}),
    });
    // Fase 60.4.3.4.19.5 — informa o desfecho real ao chamador (só contagem): `registrada: false` = CAS não aplicado.
    return { estadoNovo, registrada };
  }

  /**
   * Fase 60.4.3.4.18 — log estruturado (JSON na mensagem): só ids, quantidades, estados e dados seguros do erro.
   * Fase 60.4.3.4.19.5 — emissão PROTEGIDA (`emitirSeguro`): uma falha do logger nunca chega ao fluxo. Em especial,
   * `restauracao_estoque.concluida` é emitido DEPOIS do commit, dentro do `try` de `restaurarLinha` — antes desta fase,
   * um erro do logger ali caía no `catch` e transformava um sucesso confirmado em "falha" (sem devolução dupla: o CAS
   * do registro não casava, mas o desfecho e o log eram enganosos).
   */
  private registrarLogRestauracao(nivel: "log" | "warn" | "error", dados: Record<string, unknown>): void {
    emitirSeguro(this.logger, nivel, dados);
  }

  /**
   * Fase 60.4.3.4.18 — reconciliação SOLICITADA por um operador (rota ADMIN `POST /vendas/:id/restauracao-estoque/
   * reconciliacao`): tenta agora TODAS as linhas não concluídas da venda, inclusive as em backoff e as
   * `requer_intervencao` — sem repetir o cancelamento, sem chave nova, sem tocar caixa ou agregados. Uma linha que
   * falhar de novo continua registrada (e, se já tinha esgotado o limite, permanece `requer_intervencao`).
   */
  async reconciliarRestauracaoEstoque(vendaId: string): Promise<VendaDocument> {
    const venda = await this.vendasRepository.encontrarPorIdOuFalhar(vendaId);
    await this.restaurarEstoquePendente(venda.id, { modo: "manual" });
    return this.vendasRepository.encontrarPorIdOuFalhar(venda.id);
  }

  /**
   * Fase 60.4.3.4.18 — um ciclo da reconciliação AUTOMÁTICA (chamado pelo `ReconciliacaoEstoqueWorker`). Descobre no
   * BANCO (nunca em memória) as vendas com linhas elegíveis, em lote limitado, e tenta no máximo
   * `maxItensPorCiclo` linhas. Seguro com várias instâncias rodando ao mesmo tempo (ver `restaurarLinha`). Uma falha
   * numa venda não interrompe as demais.
   */
  async reconciliarAutomaticamente(): Promise<ResultadoCicloReconciliacao> {
    const { loteVendas, maxItensPorCiclo } = this.configReconciliacao;
    const ciclo: ResultadoCicloReconciliacao = { ...detalheVazio(), vendas: 0, vendasConsultadas: 0, vendasComErro: 0 };
    const vendas = await this.vendasRepository.buscarVendasComRestauracaoElegivel(new Date(), loteVendas);
    ciclo.vendasConsultadas = vendas.length;
    for (const venda of vendas) {
      const restantes = maxItensPorCiclo - ciclo.tentadas;
      if (restantes <= 0) break;
      ciclo.vendas += 1;
      try {
        const resultado = await this.restaurarEstoquePendente(venda.id, { modo: "automatico", limiteLinhas: restantes });
        ciclo.tentadas += resultado.tentadas;
        ciclo.concluidas += resultado.concluidas;
        ciclo.jaConcluidas += resultado.jaConcluidas;
        ciclo.falhas += resultado.falhas;
        ciclo.adiadas += resultado.adiadas;
        ciclo.indeterminadas += resultado.indeterminadas;
        ciclo.falhasRecuperaveis += resultado.falhasRecuperaveis;
        ciclo.requeremIntervencao += resultado.requeremIntervencao;
        ciclo.falhasNaoRegistradas += resultado.falhasNaoRegistradas;
        ciclo.adiadasNaTransacao += resultado.adiadasNaTransacao;
        ciclo.indeterminadasNaTransacao += resultado.indeterminadasNaTransacao;
      } catch (erro) {
        // Ex.: falha de leitura da venda — nada foi alterado; o próximo ciclo a encontra de novo.
        ciclo.vendasComErro += 1;
        const falha = descreverFalhaDeRestauracao(erro);
        this.registrarLogRestauracao("warn", { evento: "restauracao_estoque.erro_venda", vendaId: venda.id, erroClasse: falha.classe, erroCodigo: falha.codigo });
      }
    }
    return ciclo;
  }

  /**
   * Fase 60.4.3.4.18 — consulta do operador (rota ADMIN `GET /vendas/restauracoes-estoque/pendentes`): toda linha
   * ainda não restaurada, com estado, tentativas, agenda e falha segura. Somente leitura.
   */
  /**
   * Fase 8.6 (C-08) — efeitos pós-cancelamento ainda pendentes (lançamento no caixa, reversão de agregados, auditoria).
   * Antes só eram retomados quando o Backoffice repetia a MESMA operação (mesma chave); se a operação fosse descartada,
   * a pendência ficava para sempre. Somente leitura.
   */
  async listarEfeitosPendentes(limite: number): Promise<EfeitosPendentesCancelamento> {
    const { vendas, total } = await this.vendasRepository.listarVendasComEfeitosPendentes(limite);
    const itens: EfeitoPendenteListado[] = [];
    for (const venda of vendas) {
      for (const pendente of venda.efeitosPendentesCancelamento ?? []) {
        const evento = venda.cancelamentos?.find((item) => String(item._id) === pendente.eventoId);
        itens.push({
          vendaId: venda.id,
          vendaCodigo: venda.codigo,
          vendaStatus: venda.status,
          clienteNome: venda.clienteNome,
          eventoId: pendente.eventoId,
          eventoTipo: evento?.tipo ?? null,
          efeito: pendente.efeito,
          registradoEm: pendente.registradoEm,
        });
      }
    }
    return { totalVendas: total, vendasListadas: vendas.length, itens };
  }

  /**
   * Fase 8.6 (C-08) — conclusão SOLICITADA por um operador, sem repetir a operação nem precisar da chave original:
   * a mesma rotina do replay (`concluirEfeitosPosCancelamento`), em que cada efeito tem o próprio controle de
   * "exatamente uma vez". O que falhar de novo continua pendente e o erro original é devolvido (nunca vira sucesso).
   */
  async concluirEfeitosPendentes(vendaId: string): Promise<VendaDocument> {
    const venda = await this.vendasRepository.encontrarPorIdOuFalhar(vendaId);
    await this.concluirEfeitosPosCancelamento(venda.id);
    return this.vendasRepository.encontrarPorIdOuFalhar(venda.id);
  }

  async listarPendenciasDeRestauracao(limite: number): Promise<PendenciasRestauracaoEstoque> {
    const { vendas, total } = await this.vendasRepository.listarVendasComRestauracaoNaoConcluida(limite);
    const itens: PendenciaRestauracaoEstoque[] = [];
    for (const venda of vendas) {
      for (const evento of venda.cancelamentos) {
        for (const linha of evento.itens) {
          const estado = classificarRestauracao(linha);
          if (estado === "concluida") continue;
          itens.push({
            vendaId: venda.id,
            vendaCodigo: venda.codigo,
            vendaStatus: venda.status,
            eventoId: String(evento._id),
            eventoTipo: evento.tipo,
            eventoDataHora: evento.dataHora,
            itemId: linha.itemId,
            codProduto: linha.codProduto,
            nome: linha.nome,
            quantidade: linha.quantidade,
            estado,
            tentativas: linha.tentativas ?? 0,
            ultimaTentativaEm: linha.ultimaTentativaEm ?? null,
            proximaTentativaEm: linha.proximaTentativaEm ?? null,
            ultimaFalha: linha.ultimaFalha
              ? { classe: linha.ultimaFalha.classe, codigo: linha.ultimaFalha.codigo ?? null, mensagem: linha.ultimaFalha.mensagem, em: linha.ultimaFalha.em }
              : null,
          });
        }
      }
    }
    return { totalVendas: total, vendasListadas: vendas.length, itens };
  }

  /**
   * Garante o movimento de caixa de UM evento específico de cancelamento/
   * devolução — sempre a partir do snapshot JÁ PERSISTIDO do evento (nunca
   * de um valor calculado ad-hoc pelo chamador), para que chamar isto de
   * novo (replay/reconciliação) seja idempotente por construção. Chave
   * DERIVADA GLOBAL (Etapa 10.13) `${vendaId}:cancelamento:${idempotencyKey}`
   * — nunca duplica mesmo que o caixa atualmente aberto seja outro (ver
   * `movimento-caixa.schema.ts`). Sem `idempotencyKey` no evento, nenhuma
   * deduplicação (mesmo padrão do resto do projeto).
   *
   * Etapa 10.22 — CORREÇÃO: uma venda pode ter vários eventos agora; o valor
   * enviado ao caixa por ESTE evento é limitado ao que ainda resta de
   * `valorPago` depois de descontar os eventos ANTERIORES a ele (mesma
   * fórmula de antes — `min(valorDevolvido, valorPago)` — quando só existe 1
   * evento, já que a soma de eventos anteriores é 0 nesse caso).
   */
  private async garantirMovimentoDeCancelamento(caixaId: string, venda: VendaDocument, evento: CancelamentoVenda): Promise<void> {
    const atual = await this.vendasRepository.encontrarPorIdOuFalhar(venda.id);
    const eventoId = String(evento._id);
    const indice = atual.cancelamentos.findIndex((item) => String(item._id) === eventoId);
    if (indice === -1) return; // defensivo: o evento não existe mais no documento persistido.

    const eventoAtual = atual.cancelamentos[indice]!;
    // Item 4 — evento com rateio registrado: UM movimento por pagamento estornado, na forma DELE (nunca mais tudo na
    // forma principal). O caixa recebeu o valor ORIGINAL de cada pagamento (o acréscimo do parcelamento nunca entrou no
    // caixa: ele é processado pela adquirente), então o estorno no caixa é o original devolvido; o acréscimo devolvido
    // fica registrado no evento (`estornos[].acrescimoDevolvido`). Chave derivada por pagamento — replay nunca duplica.
    if (eventoAtual.rateioRegistrado) {
      for (const estorno of eventoAtual.estornos ?? []) {
        if (!(estorno.valorOriginalDevolvido > 0)) continue;
        await this.caixasService.registrarMovimentoDeVenda({
          caixaId,
          tipo: "cancelamento",
          descricao:
            eventoAtual.tipo === "integral"
              ? `Cancelamento da venda ${atual.codigo} · ${atual.clienteNome}`
              : `Devolução parcial da venda ${atual.codigo} · ${atual.clienteNome}`,
          referencia: atual.codigo,
          vendaId: atual.id,
          vendaCodigo: atual.codigo,
          formaPagamento: estorno.forma,
          valor: estorno.valorOriginalDevolvido,
          observacao: eventoAtual.motivo,
          idempotencyKey: eventoAtual.idempotencyKey ? `${venda.id}:cancelamento:${eventoAtual.idempotencyKey}:${estorno.pagamentoId}` : null,
        });
      }
      return;
    }
    const somaEventosAnteriores = arredondar(
      atual.cancelamentos.slice(0, indice).reduce((total, item) => total + item.valorDevolvido, 0),
    );
    const valorParaCaixa = arredondar(Math.min(eventoAtual.valorDevolvido, Math.max(0, atual.valorPago - somaEventosAnteriores)));
    if (valorParaCaixa <= 0) return;
    await this.caixasService.registrarMovimentoDeVenda({
      caixaId,
      // Etapa 18.2 — o Caixa não distingue mais cancelamento total de
      // devolução parcial (ambos são `tipo: "cancelamento"`, sentido saída);
      // essa distinção continua existindo aqui, só em `evento.tipo`
      // (autoridade comercial de Vendas), refletida na descrição do lançamento.
      tipo: "cancelamento",
      descricao:
        eventoAtual.tipo === "integral"
          ? `Cancelamento da venda ${atual.codigo} · ${atual.clienteNome}`
          : `Devolução parcial da venda ${atual.codigo} · ${atual.clienteNome}`,
      referencia: atual.codigo,
      vendaId: atual.id,
      vendaCodigo: atual.codigo,
      // Fase 5.1 — o estorno continua saindo na forma principal da venda (regra de sempre; a comparação de replay do
      // movimento inclui a forma, então vendas antigas seguem idênticas). Exceção: venda inteiramente FIADA, cuja forma
      // principal é FIADO — que nunca movimenta o caixa. Aí o estorno sai na forma do primeiro pagamento RECEBIDO
      // depois (`valorParaCaixa` nunca passa do que foi recebido; sem nada recebido ele é zero e nem chega aqui).
      formaPagamento: atual.formaPagamento === "FIADO" ? (atual.pagamentos[0]?.forma ?? atual.formaPagamento) : atual.formaPagamento,
      valor: valorParaCaixa,
      observacao: eventoAtual.motivo,
      idempotencyKey: eventoAtual.idempotencyKey ? `${venda.id}:cancelamento:${eventoAtual.idempotencyKey}` : null,
    });
  }

  /**
   * Valor econômico devolvido para `quantidade` unidades de um item (Etapa
   * 10.9) — SEMPRE a partir do snapshot já persistido, nunca do preço/
   * promoção/tarifa atuais (seção 3 do pedido):
   *
   * 1. Valor unitário EFETIVO = `item.subtotal / item.quantidade` — `subtotal`
   *    já é `precoPraticado × quantidade − descontoItem` (resolvido na
   *    criação, ver `criarInterno`), então dividir pela quantidade ORIGINAL
   *    da linha (nunca a quantidade sendo devolvida agora) dá o valor por
   *    unidade já líquido de `descontoItem` e de promoção — sem recalcular
   *    percentual nenhum, só usando o campo que já existe.
   * 2. Rateio de `descontoVenda` (seção 6 do pedido — nenhuma regra de rateio
   *    existia antes desta etapa): proporcional ao peso de CADA item no
   *    subtotal da venda (soma de `item.subtotal`, recomputada aqui a partir
   *    dos itens persistidos — nunca um campo `subtotalVenda` armazenado, que
   *    não existe no schema). Com `descontoVenda = 0` (o caso comum, todas as
   *    vendas de todas as etapas anteriores), o fator é exatamente 1 e o
   *    valor não muda em nada — retrocompatível por construção.
   *
   * Tarifa de adquirente (Etapa 10.5) NUNCA entra aqui (seção 9 do pedido): a
   * tarifa é custo de operação sobre o PAGAMENTO, não sobre o item vendido —
   * o valor devolvido ao cliente é sempre bruto, nunca `valorLiquido`.
   */
  /**
   * Item 4 — rateio do estorno de um evento entre os pagamentos recebidos (`estorno-cancelamento.ts`), a partir dos
   * valores HISTÓRICOS (pagamento + snapshot da tarifa) e do que os eventos anteriores já devolveram de cada pagamento.
   * Sem dados para um rateio seguro, recusa com erro explícito (400) — nunca inventa valores.
   */
  private calcularEstornosDoEvento(documento: VendaDocument, tipo: "integral" | "parcial", valorDosItensDevolvidos: number): EstornoPagamentoCalculado[] {
    const anteriores = new Map<string, DevolvidoAnterior>();
    for (const evento of documento.cancelamentos) {
      if (!evento.rateioRegistrado && evento.valorDevolvido > 0 && documento.valorPago > 0) {
        throw ApiException.validation(
          "Não é possível ratear esta devolução entre as formas de pagamento: há uma devolução anterior registrada sem o rateio por pagamento.",
        );
      }
      for (const estorno of evento.estornos ?? []) {
        const atual = anteriores.get(estorno.pagamentoId) ?? { valorOriginalDevolvido: 0, acrescimoDevolvido: 0, tarifaNaoRecuperada: 0 };
        anteriores.set(estorno.pagamentoId, {
          valorOriginalDevolvido: arredondar(atual.valorOriginalDevolvido + estorno.valorOriginalDevolvido),
          acrescimoDevolvido: arredondar(atual.acrescimoDevolvido + estorno.acrescimoDevolvido),
          tarifaNaoRecuperada: arredondar(atual.tarifaNaoRecuperada + estorno.tarifaNaoRecuperada),
        });
      }
    }
    const pagamentos: PagamentoParaEstorno[] = documento.pagamentos.map((pagamento) => ({
      pagamentoId: String(pagamento._id),
      forma: pagamento.forma,
      valor: pagamento.valor,
      adquirenteId: pagamento.tarifaAplicada?.adquirenteId ?? pagamento.adquirenteId ?? null,
      adquirenteNome: pagamento.tarifaAplicada?.adquirenteNome ?? null,
      modalidade: pagamento.tarifaAplicada?.modalidade ?? pagamento.modalidade ?? null,
      bandeira: pagamento.tarifaAplicada?.bandeira ?? null,
      acrescimo: pagamento.tarifaAplicada?.acrescimo ?? 0,
      tarifa: pagamento.tarifaAplicada?.valorTarifa ?? 0,
    }));
    try {
      return calcularEstornos({ tipo, pagamentos, anteriores, valorDosItensDevolvidos, valorPago: documento.valorPago });
    } catch (erro) {
      if (erro instanceof RateioInseguroErro) throw ApiException.validation(erro.message);
      throw erro;
    }
  }

  private calcularValorDevolucaoItem(documento: VendaDocument, item: ItemVenda, quantidade: number): number {
    const valorUnitarioEfetivo = item.quantidade > 0 ? item.subtotal / item.quantidade : 0;
    const valorBrutoDevolucao = valorUnitarioEfetivo * quantidade;

    const subtotalVenda = documento.itens.reduce((total, atual) => total + atual.subtotal, 0);
    const fatorDescontoVenda = subtotalVenda > 0 ? (subtotalVenda - documento.descontoVenda) / subtotalVenda : 1;

    return arredondar(valorBrutoDevolucao * fatorDescontoVenda);
  }

  /**
   * Resolve a INTENÇÃO de desconto (percentual ou valor absoluto — seção 2 da
   * Etapa 10.3) num valor MONETÁRIO concreto, validado contra a base sobre a
   * qual incide. Compartilhado entre desconto de item (`base` = preço
   * praticado × quantidade dessa linha) e desconto da venda (`base` =
   * subtotal da venda, já com os descontos de item aplicados) — mesma regra,
   * duas bases diferentes, nunca duas implementações.
   *
   * Retrocompatibilidade: um `number` puro é tratado como
   * `{ tipo: "valor", valor }` — o contrato que `descontoVenda` sempre teve
   * antes desta etapa continua funcionando sem nenhuma mudança no chamador.
   *
   * Nunca persiste o percentual como autoridade: o retorno é sempre o valor
   * monetário já resolvido e arredondado.
   */
  private resolverDesconto(bruto: number | Desconto | null | undefined, base: number, campo: string): number {
    if (bruto === undefined || bruto === null) return 0;
    const desconto: Desconto = typeof bruto === "number" ? { tipo: "valor", valor: bruto } : bruto;

    if (!Number.isFinite(desconto.valor) || desconto.valor < 0) {
      throw ApiException.validation("Dados inválidos.", [{ field: campo, message: "Desconto não pode ser negativo." }]);
    }

    let valorMonetario: number;
    if (desconto.tipo === "percentual") {
      if (desconto.valor > 100) {
        throw ApiException.validation("Dados inválidos.", [{ field: campo, message: "Percentual de desconto não pode ultrapassar 100%." }]);
      }
      valorMonetario = arredondar((base * desconto.valor) / 100);
    } else {
      valorMonetario = arredondar(desconto.valor);
    }

    if (valorMonetario > base) {
      throw ApiException.validation("Dados inválidos.", [
        { field: campo, message: "Desconto não pode ultrapassar o valor sobre o qual está sendo aplicado." },
      ]);
    }

    return valorMonetario;
  }

  /**
   * Fase 5.1 — valida as LINHAS da venda antes de qualquer consulta ao banco e de qualquer escrita:
   *   - cada linha usa um dos cinco códigos fechados (`formas-pagamento.ts`), nunca texto livre;
   *   - no máximo uma linha FIADO; ela exige cliente identificável (nunca uma dívida de "Consumidor final", Etapa 10.7),
   *     tem de 1 a `LIMITE_PARCELAS_FIADO` parcelas e não aceita adquirente;
   *   - a soma de TODAS as linhas, incluindo FIADO, é exatamente o valor final (nem a menos — o saldo pendente implícito
   *     deixou de existir —, nem a mais: troco é calculado no PDV, que envia só o valor da linha).
   * Devolve a linha FIADO normalizada (ou `null`). As regras de cada linha recebida (adquirente, parcelas, tarifa) ficam
   * em `validarPagamentoEstruturado`.
   */
  private validarLinhasDaVenda(
    linhas: PagamentoSolicitado[],
    valorFinal: number,
    clienteId: string | null | undefined,
  ): { valor: number; parcelas: number } | null {
    for (const linha of linhas) {
      if (!ehFormaPagamento(linha.forma)) {
        throw ApiException.validation("Dados inválidos.", [{ field: "pagamentos", message: MENSAGEM_FORMA_VENDA_INVALIDA }]);
      }
      if (!Number.isFinite(linha.valor) || arredondar(linha.valor) <= 0) {
        throw ApiException.validation("Dados inválidos.", [{ field: "pagamentos", message: "Valor do pagamento deve ser maior que zero." }]);
      }
    }

    const fiados = linhas.filter((linha) => linha.forma === "FIADO");
    if (fiados.length > 1) {
      throw ApiException.validation("Dados inválidos.", [{ field: "pagamentos", message: "A venda aceita no máximo uma linha FIADO." }]);
    }
    const fiado = fiados[0];
    if (fiado) {
      if (!clienteId) {
        throw ApiException.validation("Dados inválidos.", [
          { field: "clienteId", message: "Cliente é obrigatório para vendas com saldo pendente (venda fiada)." },
        ]);
      }
      if (fiado.adquirenteId) {
        throw ApiException.validation("Dados inválidos.", [{ field: "pagamentos", message: "Adquirente não deve ser informada para FIADO." }]);
      }
      const parcelasFiado = fiado.parcelas ?? 1;
      if (!Number.isInteger(parcelasFiado) || parcelasFiado < 1 || parcelasFiado > LIMITE_PARCELAS_FIADO) {
        throw ApiException.validation("Dados inválidos.", [
          { field: "pagamentos", message: `FIADO deve ter de 1 a ${LIMITE_PARCELAS_FIADO} parcelas.` },
        ]);
      }
    }

    const soma = arredondar(linhas.reduce((total, linha) => total + arredondar(linha.valor), 0));
    if (soma !== valorFinal) {
      throw ApiException.validation("Dados inválidos.", [
        {
          field: "pagamentos",
          message: `A soma dos pagamentos (${soma.toFixed(2)}) deve ser igual ao valor final da venda (${valorFinal.toFixed(2)}). Use uma linha FIADO para o saldo que a cliente fica devendo.`,
        },
      ]);
    }

    return fiado ? { valor: arredondar(fiado.valor), parcelas: fiado.parcelas ?? 1 } : null;
  }

  /**
   * Valida uma linha RECEBIDA (criação da venda, recebimento posterior e baixa de parcela) e, nos cartões, calcula e
   * devolve o snapshot da tarifa aplicada (Etapa 10.5). NUNCA confia no que o PDV exibiu como opções válidas — sempre
   * consulta o `AdquirentesService` de novo (nunca acesso direto ao Mongo de Adquirentes a partir daqui).
   *
   * Fase 5.1 — a FORMA (código fechado) é a autoridade das regras; a modalidade técnica gravada no pagamento
   * (`PagamentoVenda.modalidade`, mantida para o histórico e para a tarifa) decorre dela, nunca do chamador:
   *   - DINHEIRO: sem adquirente, 1 parcela, nunca `tarifaAplicada`;
   *   - PIX (Item 4): 1 parcela; com adquirente → snapshot da tarifa PIX dela (isento/percentual/fixo); sem adquirente →
   *     snapshot isento "SEM_ADQUIRENTE" (`tarifaPixSemAdquirente`), nunca uma adquirente fictícia;
   *   - CARTAO_DE_DEBITO: adquirente ativa, bandeira (opcional), tarifa específica ou padrão de débito, exatamente 1x;
   *   - CARTAO_DE_CREDITO: adquirente ativa, bandeira (opcional), tarifa específica ou padrão para as parcelas (1 a 12);
   *     acima de 3x o cliente paga o acréscimo (gross-up), que precisa vir confirmado (`valorCobradoConfirmado`);
   *   - FIADO: recusado aqui (a linha FIADO só existe na criação da venda e é tratada por `validarLinhasDaVenda`).
   *
   * O cálculo (`calcularTarifa`, em centavos) NUNCA reduz `pagamento.valor` — `valorPago`/`valorPendente`/`valorFinal`
   * continuam sobre o valor da linha (a compra, depois dos descontos). O acréscimo do repasse e a tarifa ficam no
   * snapshot do próprio pagamento (`tarifaAplicada`).
   */
  /**
   * Item 4 — PRÉVIA de um pagamento (PDV e Backoffice): EXATAMENTE a mesma validação e o mesmo cálculo da confirmação
   * (`validarPagamentoEstruturado` → `calcularTarifa`), só sem exigir o total confirmado — é ela que fornece esse total.
   * Nada é gravado. A confirmação recalcula tudo de novo com a configuração vigente.
   */
  async previaPagamento(pagamento: PagamentoSolicitado): Promise<PreviaPagamento> {
    const estruturado = await this.validarPagamentoEstruturado(pagamento, new Map(), "forma", false);
    const tarifa = estruturado.tarifaAplicada;
    const valorOriginal = arredondar(pagamento.valor);
    return {
      forma: estruturado.forma,
      parcelas: estruturado.parcelas,
      adquirenteId: estruturado.adquirenteId,
      valorOriginal,
      acrescimo: tarifa?.acrescimo ?? 0,
      valorCobrado: tarifa?.valorCobrado ?? valorOriginal,
      responsavel: tarifa?.responsavel ?? null,
      tarifa,
    };
  }

  private async validarPagamentoEstruturado(
    pagamento: PagamentoSolicitado,
    adquirentesCache: Map<string, AdquirenteRespostaPublica>,
    campoForma = "forma",
    conferirConfirmacao = true,
  ): Promise<{
    forma: FormaPagamentoRecebimento;
    modalidade: ModalidadePagamento;
    adquirenteId: string | null;
    parcelas: number;
    tarifaAplicada: TarifaAplicada | null;
  }> {
    if (!ehFormaPagamentoRecebimento(pagamento.forma)) {
      const mensagem =
        pagamento.forma === "FIADO"
          ? "FIADO só é aceito na criação da venda, para o saldo que a cliente fica devendo."
          : MENSAGEM_FORMA_RECEBIMENTO_INVALIDA;
      throw ApiException.validation("Dados inválidos.", [{ field: campoForma, message: mensagem }]);
    }
    const forma = pagamento.forma;
    const regra = regraDaForma(forma);
    const modalidade = modalidadeDaForma(forma);
    const bandeiraInformada = pagamento.bandeira !== undefined && pagamento.bandeira !== null;

    if (!regra.exigeAdquirente) {
      if (bandeiraInformada) {
        throw ApiException.validation("Dados inválidos.", [{ field: "pagamentos", message: `Bandeira não se aplica a pagamento em ${regra.rotulo}.` }]);
      }
      if (pagamento.adquirenteId && !regra.aceitaAdquirente) {
        throw ApiException.validation("Dados inválidos.", [
          { field: "pagamentos", message: `Adquirente não deve ser informado para pagamento em ${regra.rotulo}.` },
        ]);
      }
      if ((pagamento.parcelas ?? 1) !== 1) {
        throw ApiException.validation("Dados inválidos.", [{ field: "pagamentos", message: `Pagamento em ${regra.rotulo} deve ser em 1 parcela.` }]);
      }
      if (conferirConfirmacao) this.recusarConfirmacaoSemAcrescimo(pagamento);
      // Item 4 — PIX com adquirente identificada: tarifa PIX dela (ISENTO quando não configurada — nunca bloqueia).
      // PIX SEM adquirente (permitido): snapshot isento "SEM_ADQUIRENTE" — sem tarifa nem acréscimo, sem adquirente fictícia.
      if (modalidade === "pix") {
        if (pagamento.adquirenteId) {
          const adquirente = await this.adquirenteAtivaParaPagamento(pagamento.adquirenteId, adquirentesCache);
          const tarifaAplicada = calcularTarifa({ modalidade: "pix", adquirente, parcelas: 1, valorOriginal: arredondar(pagamento.valor) });
          return { forma, modalidade, adquirenteId: pagamento.adquirenteId, parcelas: 1, tarifaAplicada };
        }
        return { forma, modalidade, adquirenteId: null, parcelas: 1, tarifaAplicada: tarifaPixSemAdquirente(arredondar(pagamento.valor)) };
      }
      return { forma, modalidade, adquirenteId: null, parcelas: 1, tarifaAplicada: null };
    }
    // Só os cartões exigem adquirente: a modalidade aqui é sempre a de uma tarifa ("debito"/"credito").
    const modalidadeTarifa: ModalidadeTarifa = modalidade === "debito" ? "debito" : "credito";

    if (!pagamento.adquirenteId) {
      throw ApiException.validation("Dados inválidos.", [
        { field: "pagamentos", message: `Adquirente é obrigatório para pagamento no ${modalidade === "credito" ? "crédito" : "débito"}.` },
      ]);
    }

    const adquirente = await this.adquirenteAtivaParaPagamento(pagamento.adquirenteId, adquirentesCache);

    let parcelas: number;
    if (modalidade === "debito") {
      parcelas = pagamento.parcelas ?? 1;
      if (parcelas !== 1) {
        throw ApiException.validation("Dados inválidos.", [{ field: "pagamentos", message: "Pagamento no débito deve ser em 1 parcela." }]);
      }
    } else {
      if (pagamento.parcelas === undefined || pagamento.parcelas === null) {
        throw ApiException.validation("Dados inválidos.", [{ field: "pagamentos", message: "Parcelamento no crédito deve ser informado." }]);
      }
      if (pagamento.parcelas < 1 || pagamento.parcelas > LIMITE_PARCELAS_CREDITO) {
        throw ApiException.validation("Dados inválidos.", [
          { field: "pagamentos", message: `Parcelamento no crédito deve estar entre 1 e ${LIMITE_PARCELAS_CREDITO} parcelas.` },
        ]);
      }
      parcelas = pagamento.parcelas;
    }

    // A CONFIGURAÇÃO é a autoridade (Item 4: tarifa específica da bandeira → tarifa padrão → recusa explícita), e o
    // cálculo é o ÚNICO do sistema (`calcularTarifa`, o mesmo das prévias) — sobre o valor DESTA linha (já com os
    // descontos comerciais), nunca sobre o total da venda. Crédito acima de 3x: gross-up (o cliente paga o acréscimo).
    const tarifaAplicada: TarifaAplicada = calcularTarifa({
      modalidade: modalidadeTarifa,
      adquirente,
      bandeira: pagamento.bandeira ?? null,
      parcelas,
      valorOriginal: arredondar(pagamento.valor),
    });
    if (conferirConfirmacao) this.conferirAcrescimoConfirmado(pagamento, tarifaAplicada);

    return { forma, modalidade, adquirenteId: pagamento.adquirenteId, parcelas, tarifaAplicada };
  }

  /** Adquirente ativa (consultada uma vez por operação — cache) para um pagamento de cartão ou PIX. */
  private async adquirenteAtivaParaPagamento(
    adquirenteId: string,
    adquirentesCache: Map<string, AdquirenteRespostaPublica>,
  ): Promise<AdquirenteRespostaPublica> {
    let adquirente = adquirentesCache.get(adquirenteId);
    if (!adquirente) {
      // `AdquirentesService.obterPorId` já lança NOT_FOUND se não existir — mesmo padrão de erro de todo o projeto.
      adquirente = await this.adquirentesService.obterPorId(adquirenteId);
      adquirentesCache.set(adquirenteId, adquirente);
    }
    if (!adquirente.ativo) {
      throw ApiException.validation("Dados inválidos.", [{ field: "pagamentos", message: "A adquirente informada está inativa." }]);
    }
    return adquirente;
  }

  /**
   * Item 4 — com acréscimo (crédito acima de 3x), o operador PRECISA ter mostrado e confirmado o total com o cliente:
   * `valorCobradoConfirmado` tem de ser exatamente o total calculado AGORA. Ausente, de uma prévia antiga ou de uma
   * tabela alterada → 409 `ACRESCIMO_NAO_CONFIRMADO` com o total vigente em `detalhes` (nada é gravado). Sem acréscimo, a
   * confirmação, se vier, tem de ser o próprio valor da linha.
   */
  private conferirAcrescimoConfirmado(pagamento: PagamentoSolicitado, tarifa: TarifaAplicada): void {
    if (tarifa.acrescimo <= 0) {
      this.recusarConfirmacaoSemAcrescimo(pagamento);
      return;
    }
    const confirmado = pagamento.valorCobradoConfirmado;
    if (confirmado === undefined || confirmado === null || Math.round(confirmado * 100) !== Math.round(tarifa.valorCobrado * 100)) {
      throw ApiException.acrescimoNaoConfirmado(
        `O crédito em ${tarifa.parcelas}x tem acréscimo de parcelamento: o total para o cliente é ${tarifa.valorCobrado.toFixed(2)} (compra de ${tarifa.valorOriginal.toFixed(2)} + acréscimo de ${tarifa.acrescimo.toFixed(2)}). Confirme esse total com o cliente antes de concluir.`,
        "pagamentos",
        {
          valorOriginal: tarifa.valorOriginal,
          acrescimo: tarifa.acrescimo,
          valorCobrado: tarifa.valorCobrado,
          parcelas: tarifa.parcelas,
          adquirenteId: tarifa.adquirenteId,
          bandeira: tarifa.bandeira,
          valorCobradoConfirmado: confirmado ?? null,
        },
      );
    }
  }

  private recusarConfirmacaoSemAcrescimo(pagamento: PagamentoSolicitado): void {
    const confirmado = pagamento.valorCobradoConfirmado;
    if (confirmado !== undefined && confirmado !== null && Math.round(confirmado * 100) !== Math.round(pagamento.valor * 100)) {
      throw ApiException.validation("Dados inválidos.", [
        { field: "pagamentos", message: "Este pagamento não tem acréscimo: o total cobrado é o próprio valor da linha." },
      ]);
    }
  }

  /**
   * Etapa 10.6 — 1 movimento de caixa POR PAGAMENTO da venda (nunca mais um
   * único movimento agregado usando só a primeira forma de pagamento).
   * Idempotente por pagamento via uma chave DETERMINÍSTICA (nunca UUID
   * aleatório — precisa ser reproduzível em qualquer retry):
   *
   *   `${venda.idempotencyKey ?? venda.id}:pagamento:${indice}`
   *
   * Chamado em DOIS pontos de `criarInterno`: (1) logo após persistir uma
   * venda nova, e (2) quando um retry encontra a venda JÁ existente
   * (idempotência de Venda) — nos dois casos o efeito é o mesmo: cada
   * pagamento tenta criar seu movimento; o que já existe (mesma chave) é
   * devolvido sem duplicar pelo mecanismo já corrigido na Etapa 10.2
   * (`MovimentosCaixaRepository.criar` captura o erro 11000 de
   * `idempotencyKey` e devolve o vencedor da corrida). Isso cobre
   * exatamente o cenário "processo morreu entre persistir a Venda e criar
   * todos os movimentos": o retry não recria a venda, e recria só os
   * movimentos que estiverem faltando — os que já existem são ignorados
   * pela idempotência, nunca duplicados.
   *
   * A tarifa (Etapa 10.5) NUNCA altera o valor do movimento: cada movimento
   * sempre representa o valor BRUTO daquele pagamento (`pagamento.valor`),
   * nunca o valor líquido pós-tarifa — o Caixa reflete o que o cliente
   * efetivamente pagou, não a liquidação da adquirente.
   */
  private async garantirMovimentosDeCaixa(venda: VendaDocument, sessao?: ClientSession): Promise<void> {
    // Fase 60.4.3.4.15 (F04) — com `sessao`: dentro da transação de criação (movimentos nascem com a venda); sem
    // `sessao`: replay de uma venda já confirmada (idempotente pela chave determinística, como sempre).
    if (!venda.caixaId) return;
    const chaveBase = venda.idempotencyKey ?? venda.id;

    for (let indice = 0; indice < venda.pagamentos.length; indice += 1) {
      const pagamento = venda.pagamentos[indice]!;
      if (pagamento.valor <= 0) continue; // defensivo — o DTO já exige valor positivo em cada pagamento.

      await this.caixasService.registrarMovimentoDeVenda({
        caixaId: venda.caixaId,
        tipo: "venda",
        descricao: `Venda ${venda.codigo} · ${venda.clienteNome} · ${rotuloDaForma(pagamento.forma)}`,
        referencia: venda.codigo,
        vendaId: venda.id,
        vendaCodigo: venda.codigo,
        formaPagamento: pagamento.forma,
        valor: pagamento.valor,
        observacao: "",
        idempotencyKey: `${chaveBase}:pagamento:${indice}`,
      }, sessao);
    }
  }

  /**
   * Lança no Caixa o movimento de um RECEBIMENTO POSTERIOR (Etapa 10.8) —
   * Etapa 18.2: usa `tipo: "venda"` (o Caixa não distingue mais "venda à
   * vista" de "recebimento de parcela" — qualquer entrada de dinheiro de uma
   * venda é só "venda", ver `caixas.constants.ts`). Recebe `caixaId`
   * explicitamente — desde a Etapa 10.10, é sempre o caixa ATUALMENTE aberto
   * (resolvido pelo chamador antes de qualquer mutação da venda), nunca
   * `venda.caixaId` (ver comentário completo em `receberPagamento`).
   * Idempotente por chave DERIVADA (`${venda.id}:recebimento:${idempotencyKey}`)
   * quando o chamador informou uma — sem chave, nenhuma deduplicação (mesmo
   * padrão do resto do projeto). Prefixar com `venda.id` (Etapa 10.13) é o
   * que sustenta a unicidade GLOBAL do índice de `MovimentoCaixa` (não mais
   * por caixa — ver `movimento-caixa.schema.ts`): sem isso, a mesma
   * `idempotencyKey` bruta usada por engano em duas vendas diferentes
   * colidiria uma com a outra. Sempre o valor BRUTO do pagamento, nunca o
   * líquido pós-tarifa (seção 10 do pedido).
   */
  private async garantirMovimentoDeRecebimento(caixaId: string, venda: VendaDocument, idempotencyKey: string | undefined, pagamento: PagamentoVenda): Promise<void> {
    if (pagamento.valor <= 0) return;
    await this.caixasService.registrarMovimentoDeVenda({
      caixaId,
      tipo: "venda",
      descricao: `Recebimento posterior da venda ${venda.codigo} · ${venda.clienteNome} · ${rotuloDaForma(pagamento.forma)}`,
      referencia: venda.codigo,
      vendaId: venda.id,
      vendaCodigo: venda.codigo,
      formaPagamento: pagamento.forma,
      valor: pagamento.valor,
      observacao: pagamento.observacao ?? "",
      idempotencyKey: idempotencyKey ? `${venda.id}:recebimento:${idempotencyKey}` : null,
    });
  }

  /**
   * Lança no Caixa o movimento de uma BAIXA DE PARCELA (`baixarParcela`) —
   * Etapa 18.2: `tipo: "venda"` (mesma unificação de `garantirMovimentoDeRecebimento`),
   * agora no caixa ATUALMENTE aberto (Etapa 10.10/10.11), nunca `venda.caixaId`.
   * Idempotente por chave DERIVADA (`${venda.id}:parcela:${idempotencyKey}`,
   * prefixada pela venda desde a Etapa 10.13 para sustentar a unicidade
   * GLOBAL do índice — ver `garantirMovimentoDeRecebimento`) quando o
   * chamador informou uma — cobre "processo morreu entre salvar a venda e
   * lançar o caixa" sem duplicar o movimento num retry. Sempre o valor
   * BRUTO do pagamento (nunca o líquido pós-tarifa).
   */
  private async garantirMovimentoDeBaixaParcela(
    caixaId: string,
    venda: VendaDocument,
    idempotencyKey: string | undefined,
    pagamento: PagamentoVenda,
    numeroParcela: number,
    totalParcelas: number,
  ): Promise<void> {
    if (pagamento.valor <= 0) return;
    await this.caixasService.registrarMovimentoDeVenda({
      caixaId,
      tipo: "venda",
      descricao: `Recebimento da parcela ${numeroParcela}/${totalParcelas} · ${venda.clienteNome}`,
      referencia: venda.codigo,
      vendaId: venda.id,
      vendaCodigo: venda.codigo,
      formaPagamento: pagamento.forma,
      valor: pagamento.valor,
      observacao: pagamento.observacao ?? "Baixa registrada no backoffice",
      idempotencyKey: idempotencyKey ? `${venda.id}:parcela:${idempotencyKey}` : null,
    });
  }

  /**
   * Etapa 10.22 — não engole erros: o chamador (`restaurarLinha`) decide o que fazer com uma falha.
   * Fase 60.4.3.4.15 (F04) — sempre dentro da transação da restauração: devolução + entrada no ledger juntas.
   * Fase 60.4.3.4.18.3 — recebe o destino JÁ verificado (`resolverDestinoDaDevolucao`) e exige que o tamanho exista
   * (`exigirExistente: true`): nunca retorna sem devolver (o antigo `if (!varianteId) return` marcava a linha como
   * concluída sem estoque) e nunca recria um tamanho removido.
   */
  private async devolverAoEstoque(item: ItemVenda, tamanhoIdDestino: string, quantidade: number, venda: VendaDocument, sessao: ClientSession): Promise<void> {
    if (!item.varianteId) throw new ReferenciaDeEstoqueAusenteErro("ITEM_SEM_VARIANTE");
    const { produto, tamanhoId, saldoResultante } = await this.produtosService.ajustarQuantidadeTamanho(
      item.produtoId,
      item.varianteId,
      { tamanhoId: tamanhoIdDestino, delta: quantidade, exigirExistente: true },
      sessao,
    );
    await registrarMovimentacaoEstoque(
      this.movimentacaoEstoqueModel,
      {
        produtoId: new Types.ObjectId(item.produtoId),
        varianteId: item.varianteId,
        tamanhoId,
        tipo: "entrada",
        quantidade,
        saldoResultante,
        motivo: `Cancelamento/devolução da venda ${venda.codigo}`,
        usuarioId: null,
        origem: "cancelamento",
        vendaId: venda.id,
        snapshot: snapshotDoLedger(produto, item.varianteId, tamanhoId),
      },
      sessao,
    );
  }

  private montarParcelas(valorPendente: number, totalParcelas: number, dataVenda: Date) {
    const total = Math.max(1, totalParcelas);
    const valorParcela = arredondar(valorPendente / total);
    return Array.from({ length: total }, (_, indice) => {
      const numero = indice + 1;
      // Fase 8.6 (C-10) — a 1ª parcela vence 30 dias depois da venda; as seguintes, a cada 30 dias (30, 60, 90…).
      const vencimento = new Date(dataVenda);
      vencimento.setDate(vencimento.getDate() + numero * 30);
      const valor = numero === total ? arredondar(valorPendente - valorParcela * (total - 1)) : valorParcela;
      // Correção D2 — nasce sem nada recebido; a trilha de aplicações começa vazia.
      return { numero, total, valor, vencimento, pagoEm: null, formaPagamento: null, valorRecebido: 0, recebimentos: [] };
    }) as never[];
  }

  /** Fase 60.4.3.4.15 (F04) — dentro da transação de criação: o agregado só conta a venda se ela for confirmada. */
  private async atualizarAgregadosNaCriacao(venda: VendaDocument, sessao: ClientSession): Promise<void> {
    await this.vendedoresRepository.salvarComRetentativa(venda.vendedorId, (documento) => {
      documento.vendas += 1;
      documento.totalVendido = arredondar(documento.totalVendido + venda.valorFinal);
      documento.ultimaVenda = venda.dataVenda;
    }, 3, sessao);
    if (venda.clienteId) {
      await this.clientesRepository.salvarComRetentativa(venda.clienteId, (documento) => {
        documento.compras += 1;
        documento.totalComprado = arredondar(documento.totalComprado + venda.valorFinal);
        documento.ultimaCompra = venda.dataVenda;
      }, 3, sessao);
    }
  }

  /**
   * Chamado só quando uma venda TRANSITA para cancelada — nunca em devolução parcial que mantém a venda ativa.
   *
   * Fase 22.6.2 — sempre dentro da transação que retira a pendência `agregados` (exatamente uma vez). Vendedor e
   * cliente são lidos INCLUINDO os excluídos logicamente: a exclusão não apaga o histórico, então os agregados
   * continuam corretos — só `vendas`/`totalVendido`/`ultimaVenda` (e equivalentes do cliente) mudam; `excluidoEm`,
   * `ativo` e dados cadastrais nunca são tocados. Documento FISICAMENTE inexistente: não há agregado a ajustar —
   * nada é recriado nem inventado; o lado ausente é informado ao chamador (log) e a reversão do outro lado prossegue.
   */
  private async reverterAgregados(
    venda: VendaDocument,
    sessao: ClientSession,
  ): Promise<{ vendedor: "revertido" | "inexistente"; cliente: "revertido" | "inexistente" | "sem_cliente" }> {
    let resultadoVendedor: "revertido" | "inexistente" = "inexistente";
    const vendedor = await this.vendedoresRepository.encontrarPorIdIncluindoExcluidos(venda.vendedorId, sessao);
    if (vendedor) {
      const ultimaVendedor = await this.vendasRepository.encontrarUltimaValidaPorVendedor(venda.vendedorId, sessao);
      vendedor.vendas = Math.max(0, vendedor.vendas - 1);
      vendedor.totalVendido = arredondar(Math.max(0, vendedor.totalVendido - venda.valorFinal));
      vendedor.ultimaVenda = ultimaVendedor?.dataVenda ?? null;
      await vendedor.save({ session: sessao });
      resultadoVendedor = "revertido";
    }

    if (!venda.clienteId) return { vendedor: resultadoVendedor, cliente: "sem_cliente" };
    const cliente = await this.clientesRepository.encontrarPorIdIncluindoExcluidos(venda.clienteId, sessao);
    if (!cliente) return { vendedor: resultadoVendedor, cliente: "inexistente" };
    const ultimaCliente = await this.vendasRepository.encontrarUltimaValidaPorCliente(venda.clienteId, sessao);
    cliente.compras = Math.max(0, cliente.compras - 1);
    cliente.totalComprado = arredondar(Math.max(0, cliente.totalComprado - venda.valorFinal));
    cliente.ultimaCompra = ultimaCliente?.dataVenda ?? null;
    await cliente.save({ session: sessao });
    return { vendedor: resultadoVendedor, cliente: "revertido" };
  }

}

/**
 * Fase 22.4 (A) — assinatura determinística da SOLICITAÇÃO de cancelamento: JSON canônico com `tipo` e, no parcial, os
 * itens ordenados por `itemId` com a quantidade PEDIDA. Fica de fora o que não muda a operação (motivo — que a
 * comparação legada também nunca considerou —, horários e ids gerados). No integral, os itens não fazem parte da
 * operação (devolve-se todo o restante), então só o `tipo` entra — mesma regra da comparação legada.
 */
export function assinaturaDaSolicitacaoDeCancelamento(dto: Pick<CancelamentoDto, "tipo" | "itens">): string {
  if (dto.tipo !== "parcial") return JSON.stringify({ tipo: dto.tipo });
  const itens = [...(dto.itens ?? [])]
    .map((item) => ({ itemId: item.itemId, quantidade: item.quantidade }))
    .sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
  return JSON.stringify({ tipo: dto.tipo, itens });
}

/**
 * Fase 22.4 (B) — um pedido parcial com o mesmo `itemId` mais de uma vez é recusado (400) antes de qualquer leitura,
 * cálculo ou escrita (nenhum evento, devolução, estoque, ledger ou caixa).
 */
function exigirItensDistintosNaDevolucao(dto: Pick<CancelamentoDto, "tipo" | "itens">): void {
  if (dto.tipo !== "parcial") return;
  const vistos = new Set<string>();
  for (const item of dto.itens ?? []) {
    if (vistos.has(item.itemId)) {
      throw ApiException.validation("Dados inválidos.", [
        {
          field: "itens",
          message: "O mesmo item foi informado mais de uma vez. Informe cada item uma única vez, com a quantidade total a devolver.",
        },
      ]);
    }
    vistos.add(item.itemId);
  }
}

/**
 * Aquisições — rateia o desconto da VENDA entre os itens, proporcional ao subtotal, em centavos inteiros; o resíduo de
 * arredondamento vai para o último item. `receitaLiquida` = subtotal − parcela do desconto (nunca negativa).
 */
export function ratearReceitaLiquida(itens: Pick<ItemVenda, "subtotal" | "receitaLiquida">[], descontoVenda: number): void {
  const subtotaisC = itens.map((item) => Math.round(item.subtotal * 100));
  const totalC = subtotaisC.reduce((soma, valor) => soma + valor, 0);
  const descontoC = Math.round(descontoVenda * 100);
  let distribuido = 0;
  itens.forEach((item, indice) => {
    const parcela =
      indice === itens.length - 1 ? descontoC - distribuido : totalC > 0 ? Math.floor((descontoC * subtotaisC[indice]!) / totalC) : 0;
    distribuido += parcela;
    item.receitaLiquida = Math.max(0, subtotaisC[indice]! - parcela) / 100;
  });
}

/** Variante mínima (cor + o tamanho vendido, saldo 0) a partir do snapshot do item — ids originais preservados. */
function varianteDoSnapshot(item: ItemVenda): Record<string, unknown> {
  return {
    _id: new Types.ObjectId(item.varianteId!),
    cor: item.cor!,
    corNormalizada: normalizarCor(item.cor!),
    codVariante: item.codVariante ?? formatarCodigoVariante(item.codProduto, item.cor!),
    quantidadeVariante: 0,
    midiaPrincipalId: null,
    tamanhos: [{ _id: new Types.ObjectId(item.tamanhoId!), tamanho: normalizarTamanho(item.tamanho!), quantidade: 0 }],
  };
}
