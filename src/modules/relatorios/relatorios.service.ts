import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Types, type Model } from "mongoose";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { dataCivilNoFuso, inicioDoDiaNoFuso, somarDias, type DataCivil } from "../../common/utils/data-brasilia.util.js";
import { Aquisicao, type AquisicaoDocument } from "../aquisicoes/schemas/aquisicao.schema.js";
import { MovimentacaoEstoque, type MovimentacaoEstoqueDocument } from "../estoque/schemas/movimentacao-estoque.schema.js";
import { ProdutosRepository } from "../produtos/produtos.repository.js";
import type { ProdutoDocument } from "../produtos/schemas/produto.schema.js";
import { precoEfetivo } from "../produtos/utils/precos.util.js";
import { calcularFaturamento } from "../vendas/faturamento.util.js";
import { Venda, type VendaDocument } from "../vendas/schemas/venda.schema.js";
import { VendasRepository } from "../vendas/vendas.repository.js";
import { montarContasAReceber, type ContasAReceber } from "./contas-a-receber.js";
import { estornosPorPagamento, montarRelatorioTarifas, type PagamentoParaRelatorioTarifas } from "./relatorio-tarifas.js";
import {
  giro,
  percentual,
  realizadoDoItem,
  resultadoBruto,
  somar,
  valoresDeEstoque,
  type ClassificacaoCustoRelatorio,
  type ItemVendaParaRelatorio,
  type ProdutoParaEstoque,
} from "./relatorios.calculos.js";
import type {
  ComposicaoEstoque,
  LinhaAquisicaoRelatorio,
  LinhaDesempenho,
  LinhaGiroProduto,
  LinhaLocalRelatorio,
  MovimentacaoMensal,
  PeriodoRelatorio,
  RelatorioAquisicoes,
  RelatorioEstoque,
  RelatorioProdutos,
  RelatorioTarifas,
  RelatorioVendas,
  RelatorioVisaoGeral,
  ResumoAquisicoesRelatorio,
  ResumoVendasRelatorio,
} from "./relatorios.types.js";

const MESES_MOVIMENTACAO = 6;
const LIMITE_RANKING = 10;

interface VendaParaRelatorio {
  _id: Types.ObjectId;
  status: string;
  dataVenda: Date;
  valorFinal: number;
  valorDevolvido?: number | null;
  descontoTotal?: number | null;
  vendedorId: string;
  vendedorNome: string;
  itens: ItemVendaParaRelatorio[];
}

interface PeriodoResolvido extends PeriodoRelatorio {
  inicio: Date;
  fim: Date;
  /** Datas de compra (gravadas às 12:00 UTC) no período. */
  inicioCompra: Date;
  fimCompra: Date;
}

/**
 * Aquisições (spec v3, seção 15) — Relatórios por aba (visão geral, aquisições, estoque, vendas, produtos). Só leitura;
 * nada aqui depende do cadastro do produto existir, exceto o estoque ATUAL (que só existe nos produtos existentes).
 */
@Injectable()
export class RelatoriosService {
  constructor(
    private readonly produtosRepository: ProdutosRepository,
    private readonly vendasRepository: VendasRepository,
    @InjectModel(Venda.name) private readonly vendaModel: Model<VendaDocument>,
    @InjectModel(Aquisicao.name) private readonly aquisicaoModel: Model<AquisicaoDocument>,
    @InjectModel(MovimentacaoEstoque.name) private readonly movimentacaoModel: Model<MovimentacaoEstoqueDocument>,
  ) {}

  /** Fase 8.6 (C-13) — FIADO em aberto e vencido, por cliente (ver `contas-a-receber.ts`). */
  async contasAReceber(agora = new Date()): Promise<ContasAReceber> {
    return montarContasAReceber(await this.vendasRepository.listarComFiadoEmAberto(), agora);
  }

  async visaoGeral(de?: string, ate?: string): Promise<RelatorioVisaoGeral> {
    const periodo = resolverPeriodo(de, ate);
    const [vendas, aquisicoes, produtos] = await Promise.all([this.vendasDoPeriodo(periodo), this.aquisicoesDoPeriodo(periodo), this.produtosRepository.listarTodosAtivos()]);
    return {
      periodo: publico(periodo),
      vendas: resumoDeVendas(vendas),
      aquisicoes: resumoDeAquisicoes(aquisicoes),
      estoque: valoresDeEstoque(produtos.map(paraEstoque)),
      resultado: resultadoBruto(itensValidos(vendas)),
    };
  }

  async aquisicoes(de?: string, ate?: string): Promise<RelatorioAquisicoes> {
    const periodo = resolverPeriodo(de, ate);
    const aquisicoes = await this.aquisicoesDoPeriodo(periodo);
    const ids = aquisicoes.map((a) => a._id);
    const produtoIds = aquisicoes.flatMap((a) => a.itens.map((i) => i.produtoId));
    const [produtos, vendasDasAquisicoes, saidasManuais] = await Promise.all([
      this.produtosRepository.listarPorIds(produtoIds),
      ids.length
        ? this.vendaModel
            .find({ "itens.aquisicaoId": { $in: ids.map(String) }, status: { $ne: "cancelada" } })
            .select("itens status")
            .lean<{ itens: ItemVendaParaRelatorio[]; status: string }[]>()
            .exec()
        : Promise.resolve([]),
      produtoIds.length
        ? this.movimentacaoModel
            .aggregate<{ _id: Types.ObjectId; quantidade: number }>([
              { $match: { produtoId: { $in: produtoIds }, tipo: "saida", origem: "manual" } },
              { $group: { _id: "$produtoId", quantidade: { $sum: "$quantidade" } } },
            ])
            .exec()
        : Promise.resolve([]),
    ]);
    const porProduto = new Map(produtos.map((p) => [p.id as string, p]));
    const saidasPorProduto = new Map(saidasManuais.map((s) => [String(s._id), s.quantidade]));
    const itensPorAquisicao = new Map<string, ItemVendaParaRelatorio[]>();
    for (const venda of vendasDasAquisicoes) {
      for (const item of venda.itens) {
        if (!item.aquisicaoId) continue;
        const lista = itensPorAquisicao.get(item.aquisicaoId) ?? [];
        lista.push(item);
        itensPorAquisicao.set(item.aquisicaoId, lista);
      }
    }

    const linhas: LinhaAquisicaoRelatorio[] = aquisicoes.map((aquisicao) => {
      const itensVendidos = itensPorAquisicao.get(aquisicao.id) ?? [];
      let vendidas = 0;
      let devolvidas = 0;
      let receitaC = 0;
      let custoC = 0;
      for (const item of itensVendidos) {
        const realizado = realizadoDoItem(item);
        vendidas += realizado.pecas;
        devolvidas += Math.min(item.quantidade, item.quantidadeDevolvida ?? 0);
        receitaC += realizado.receitaC;
        custoC += realizado.custoC;
      }
      let emEstoque = 0;
      let restanteC = 0;
      let outrasSaidas = 0;
      for (const item of aquisicao.itens) {
        const produto = porProduto.get(String(item.produtoId));
        outrasSaidas += saidasPorProduto.get(String(item.produtoId)) ?? 0;
        if (!produto) continue;
        emEstoque += produto.quantidadeTotal;
        restanteC += Math.round(precoEfetivo(produto) * 100) * produto.quantidadeTotal;
      }
      return {
        id: aquisicao.id,
        codAquisicao: aquisicao.codAquisicao,
        data: aquisicao.data.toISOString().slice(0, 10),
        local: aquisicao.local,
        cidade: aquisicao.cidade,
        uf: aquisicao.uf,
        mercadorias: aquisicao.totalMercadorias,
        operacional: aquisicao.valorOperacional,
        desembolso: aquisicao.desembolsoTotal,
        adquiridas: aquisicao.quantidadeUnidades,
        emEstoque,
        vendidas,
        devolvidas,
        outrasSaidas,
        percentualVendido: percentual(vendidas, aquisicao.quantidadeUnidades),
        receitaRealizada: receitaC / 100,
        receitaPotencialAquisicao: aquisicao.receitaPotencial,
        receitaPotencialRestante: restanteC / 100,
        resultadoBruto: (receitaC - custoC) / 100,
      };
    });

    const locais = new Map<string, LinhaLocalRelatorio>();
    for (const linha of linhas) {
      const chave = `${linha.local}|${linha.cidade}|${linha.uf}`;
      const atual = locais.get(chave) ?? { local: linha.local, cidade: linha.cidade, uf: linha.uf, aquisicoes: 0, adquiridas: 0, mercadorias: 0, operacional: 0, desembolso: 0, vendidas: 0, receitaRealizada: 0 };
      atual.aquisicoes += 1;
      atual.adquiridas += linha.adquiridas;
      atual.mercadorias = somar([atual.mercadorias, linha.mercadorias]);
      atual.operacional = somar([atual.operacional, linha.operacional]);
      atual.desembolso = somar([atual.desembolso, linha.desembolso]);
      atual.vendidas += linha.vendidas;
      atual.receitaRealizada = somar([atual.receitaRealizada, linha.receitaRealizada]);
      locais.set(chave, atual);
    }

    return {
      periodo: publico(periodo),
      aquisicoes: linhas,
      porLocal: [...locais.values()].sort((a, b) => b.desembolso - a.desembolso),
      totais: {
        ...resumoDeAquisicoes(aquisicoes),
        vendidas: linhas.reduce((t, l) => t + l.vendidas, 0),
        receitaRealizada: somar(linhas.map((l) => l.receitaRealizada)),
        receitaPotencialRestante: somar(linhas.map((l) => l.receitaPotencialRestante)),
      },
    };
  }

  async estoque(agora = new Date()): Promise<RelatorioEstoque> {
    const produtos = await this.produtosRepository.listarTodosAtivos();
    const porCategoria = new Map<string, ComposicaoEstoque>();
    const porTamanho = new Map<string, ComposicaoEstoque>();
    const porCor = new Map<string, ComposicaoEstoque>();
    const acumular = (mapa: Map<string, ComposicaoEstoque>, rotulo: string, pecas: number, produto: ProdutoDocument) => {
      if (pecas <= 0) return;
      const atual = mapa.get(rotulo) ?? { rotulo, pecas: 0, valorCustoReal: 0, valorCustoEstimado: 0 };
      atual.pecas += pecas;
      const custo = (produto.custo?.unitario ?? 0) * pecas;
      if (produto.custo?.classificacao === "real") atual.valorCustoReal = somar([atual.valorCustoReal, custo]);
      if (produto.custo?.classificacao === "estimado") atual.valorCustoEstimado = somar([atual.valorCustoEstimado, custo]);
      mapa.set(rotulo, atual);
    };
    for (const produto of produtos) {
      acumular(porCategoria, produto.categoria, produto.quantidadeTotal, produto);
      for (const variante of produto.variantes) {
        acumular(porCor, variante.cor, variante.quantidadeVariante, produto);
        for (const tamanho of variante.tamanhos) acumular(porTamanho, tamanho.tamanho, tamanho.quantidade, produto);
      }
    }
    const ordenar = (mapa: Map<string, ComposicaoEstoque>) => [...mapa.values()].sort((a, b) => b.pecas - a.pecas);
    return {
      estoque: valoresDeEstoque(produtos.map(paraEstoque)),
      porCategoria: ordenar(porCategoria),
      porTamanho: ordenar(porTamanho),
      porCor: ordenar(porCor),
      movimentacoesPorMes: await this.movimentacoesPorMes(agora),
    };
  }

  async vendas(de?: string, ate?: string): Promise<RelatorioVendas> {
    const periodo = resolverPeriodo(de, ate);
    const vendas = await this.vendasDoPeriodo(periodo);
    const validas = vendas.filter((v) => v.status !== "cancelada");
    const evolucao = new Map<string, { vendas: number; receitaC: number }>();
    for (let dia: DataCivil = paraData(periodo.de); compararDatas(dia, paraData(periodo.ate)) <= 0; dia = somarDias(dia, 1)) {
      evolucao.set(textoData(dia), { vendas: 0, receitaC: 0 });
    }
    const vendedores = new Map<string, { vendedorId: string; nome: string; vendas: number; receitaC: number }>();
    for (const venda of validas) {
      const chave = textoData(dataCivilNoFuso(venda.dataVenda));
      const ponto = evolucao.get(chave);
      if (ponto) {
        ponto.vendas += 1;
        ponto.receitaC += Math.round(venda.valorFinal * 100);
      }
      const vendedor = vendedores.get(venda.vendedorId) ?? { vendedorId: venda.vendedorId, nome: venda.vendedorNome, vendas: 0, receitaC: 0 };
      vendedor.vendas += 1;
      vendedor.receitaC += Math.round(venda.valorFinal * 100);
      vendedores.set(venda.vendedorId, vendedor);
    }
    const itens = itensValidos(vendas);
    return {
      periodo: publico(periodo),
      resumo: resumoDeVendas(vendas),
      evolucao: [...evolucao.entries()].map(([data, p]) => ({ data, vendas: p.vendas, receitaBruta: p.receitaC / 100 })),
      porCategoria: desempenho(itens, (i) => i.categoria, (i) => i.categoria),
      porProduto: desempenho(itens, (i) => i.produtoId, (i) => `${i.codProduto} — ${i.nome}`).slice(0, LIMITE_RANKING),
      vendedores: [...vendedores.values()].map((v) => ({ vendedorId: v.vendedorId, nome: v.nome, vendas: v.vendas, receitaBruta: v.receitaC / 100 })).sort((a, b) => b.receitaBruta - a.receitaBruta),
      resultado: resultadoBruto(itens),
    };
  }

  /**
   * Item 4 — tarifas de adquirente dos pagamentos REGISTRADOS no período (`dataPagamento`, inclusive recebimentos
   * posteriores e baixas), de vendas não canceladas, a partir dos snapshots. Agrupado por adquirente, modalidade e
   * bandeira. Sem lucro e sem indicador no dashboard.
   */
  async tarifas(de?: string, ate?: string): Promise<RelatorioTarifas> {
    const periodo = resolverPeriodo(de, ate);
    // Item 4 — vendas canceladas também entram: a tarifa original não some; o estorno (acréscimo devolvido e tarifa não
    // recuperada) vem dos eventos de cancelamento/devolução, vinculado a cada pagamento original.
    const vendas = await this.vendaModel
      .find({
        pagamentos: { $elemMatch: { dataPagamento: { $gte: periodo.inicio, $lt: periodo.fim }, tarifaAplicada: { $ne: null } } },
      })
      .select("pagamentos._id pagamentos.dataPagamento pagamentos.tarifaAplicada cancelamentos.estornos")
      .lean<
        {
          pagamentos: (Omit<PagamentoParaRelatorioTarifas, "estornos"> & { _id: unknown })[];
          cancelamentos?: Parameters<typeof estornosPorPagamento>[0];
        }[]
      >()
      .exec();
    const pagamentos = vendas.flatMap((venda) => {
      const estornos = estornosPorPagamento(venda.cancelamentos);
      return venda.pagamentos.map((pagamento) => ({ ...pagamento, estornos: estornos.get(String(pagamento._id)) ?? null }));
    });
    return { periodo: publico(periodo), ...montarRelatorioTarifas(pagamentos, periodo.inicio, periodo.fim) };
  }

  async produtos(de?: string, ate?: string): Promise<RelatorioProdutos> {
    const periodo = resolverPeriodo(de, ate);
    const [vendas, produtos, movimentos] = await Promise.all([
      this.vendasDoPeriodo(periodo),
      this.produtosRepository.listarTodosAtivos(),
      this.movimentacaoModel
        .aggregate<{ _id: { produtoId: Types.ObjectId; tipo: string }; quantidade: number }>([
          { $match: { criadoEm: { $gte: periodo.inicio } } },
          { $group: { _id: { produtoId: "$produtoId", tipo: "$tipo" }, quantidade: { $sum: "$quantidade" } } },
        ])
        .exec(),
    ]);
    const vendidasPorProduto = new Map<string, { pecas: number; receitaC: number }>();
    for (const item of itensValidos(vendas)) {
      const realizado = realizadoDoItem(item);
      const atual = vendidasPorProduto.get(item.produtoId) ?? { pecas: 0, receitaC: 0 };
      atual.pecas += realizado.pecas;
      atual.receitaC += realizado.receitaC;
      vendidasPorProduto.set(item.produtoId, atual);
    }
    const entradas = new Map<string, number>();
    const saidas = new Map<string, number>();
    for (const m of movimentos) (m._id.tipo === "entrada" ? entradas : saidas).set(String(m._id.produtoId), m.quantidade);

    const linhas: LinhaGiroProduto[] = produtos.map((produto) => {
      const vendidas = vendidasPorProduto.get(produto.id as string)?.pecas ?? 0;
      return {
        produtoId: produto.id as string,
        codProduto: produto.codProduto,
        nome: produto.nome,
        categoria: produto.categoria,
        vendidas,
        saldo: produto.quantidadeTotal,
        giro: giro(vendidas, produto.quantidadeTotal, entradas.get(produto.id as string) ?? 0, saidas.get(produto.id as string) ?? 0),
      };
    });
    const categorias = new Map<string, { categoria: string; vendidas: number; receitaC: number; saldo: number }>();
    for (const produto of produtos) {
      const atual = categorias.get(produto.categoria) ?? { categoria: produto.categoria, vendidas: 0, receitaC: 0, saldo: 0 };
      const vendido = vendidasPorProduto.get(produto.id as string);
      atual.vendidas += vendido?.pecas ?? 0;
      atual.receitaC += vendido?.receitaC ?? 0;
      atual.saldo += produto.quantidadeTotal;
      categorias.set(produto.categoria, atual);
    }
    return {
      periodo: publico(periodo),
      maiorGiro: linhas.filter((l) => l.vendidas > 0).sort((a, b) => b.giro - a.giro || b.vendidas - a.vendidas).slice(0, LIMITE_RANKING),
      menorGiro: linhas.filter((l) => l.saldo > 0).sort((a, b) => a.giro - b.giro || b.saldo - a.saldo).slice(0, LIMITE_RANKING),
      porCategoria: [...categorias.values()].map((c) => ({ categoria: c.categoria, vendidas: c.vendidas, receita: c.receitaC / 100, saldo: c.saldo })).sort((a, b) => b.vendidas - a.vendidas),
    };
  }

  // ───────────────────────────── leituras ─────────────────────────────

  private vendasDoPeriodo(periodo: PeriodoResolvido): Promise<VendaParaRelatorio[]> {
    return this.vendaModel
      .find({ dataVenda: { $gte: periodo.inicio, $lt: periodo.fim } })
      .select("status dataVenda valorFinal valorDevolvido descontoTotal vendedorId vendedorNome itens")
      .lean<VendaParaRelatorio[]>()
      .exec();
  }

  private aquisicoesDoPeriodo(periodo: PeriodoResolvido): Promise<AquisicaoDocument[]> {
    return this.aquisicaoModel
      .find({ situacao: "confirmada", data: { $gte: periodo.inicioCompra, $lte: periodo.fimCompra } })
      .sort({ data: -1, _id: -1 })
      .exec();
  }

  private async movimentacoesPorMes(agora: Date): Promise<MovimentacaoMensal[]> {
    const hoje = dataCivilNoFuso(agora);
    const meses: MovimentacaoMensal[] = [];
    for (let i = MESES_MOVIMENTACAO - 1; i >= 0; i -= 1) {
      const total = hoje.ano * 12 + (hoje.mes - 1) - i;
      const ano = Math.floor(total / 12);
      const mes = (total % 12) + 1;
      meses.push({
        mes: `${ano}-${String(mes).padStart(2, "0")}`,
        rotulo: new Date(Date.UTC(ano, mes - 1, 15)).toLocaleDateString("pt-BR", { month: "short", year: "2-digit", timeZone: "UTC" }),
        entradas: { aquisicao: 0, abertura: 0, devolucao: 0, outras: 0 },
        saidas: { venda: 0, ajusteAquisicao: 0, outras: 0 },
      });
    }
    const primeiro = meses[0]!.mes.split("-").map(Number) as [number, number];
    const inicio = inicioDoDiaNoFuso({ ano: primeiro[0], mes: primeiro[1], dia: 1 });
    const linhas = await this.movimentacaoModel
      .find({ criadoEm: { $gte: inicio } }, { criadoEm: 1, tipo: 1, origem: 1, quantidade: 1 })
      .lean<{ criadoEm: Date; tipo: string; origem?: string; quantidade: number }[]>()
      .exec();
    const porMes = new Map(meses.map((m) => [m.mes, m]));
    for (const linha of linhas) {
      const d = dataCivilNoFuso(linha.criadoEm);
      const mes = porMes.get(`${d.ano}-${String(d.mes).padStart(2, "0")}`);
      if (!mes) continue;
      const origem = linha.origem ?? "manual";
      if (linha.tipo === "entrada") {
        if (origem === "aquisicao" || origem === "aquisicao_ajuste") mes.entradas.aquisicao += linha.quantidade;
        else if (origem === "abertura" || origem === "cadastro") mes.entradas.abertura += linha.quantidade;
        else if (origem === "cancelamento") mes.entradas.devolucao += linha.quantidade;
        else mes.entradas.outras += linha.quantidade;
      } else if (origem === "venda") mes.saidas.venda += linha.quantidade;
      else if (origem === "aquisicao_ajuste") mes.saidas.ajusteAquisicao += linha.quantidade;
      else mes.saidas.outras += linha.quantidade;
    }
    return meses;
  }
}

// ───────────────────────────── funções puras ─────────────────────────────

function paraEstoque(produto: ProdutoDocument): ProdutoParaEstoque {
  return {
    quantidadeTotal: produto.quantidadeTotal,
    precoVendaEfetivo: precoEfetivo(produto),
    custoUnitario: produto.custo?.unitario ?? null,
    custoClassificacao: (produto.custo?.classificacao ?? "desconhecido") as ClassificacaoCustoRelatorio,
  };
}

function itensValidos(vendas: readonly VendaParaRelatorio[]): ItemVendaParaRelatorio[] {
  return vendas.filter((v) => v.status !== "cancelada").flatMap((v) => v.itens.map((item) => ({ ...item, produtoId: String(item.produtoId) })));
}

function resumoDeVendas(vendas: readonly VendaParaRelatorio[]): ResumoVendasRelatorio {
  const validas = vendas.filter((v) => v.status !== "cancelada");
  const { faturamentoBruto, faturamentoLiquido } = calcularFaturamento(validas);
  const pecas = itensValidos(vendas).reduce((total, item) => total + realizadoDoItem(item).pecas, 0);
  return {
    quantidade: validas.length,
    pecasVendidas: pecas,
    receitaBruta: faturamentoBruto,
    receitaLiquida: faturamentoLiquido,
    ticketMedio: validas.length ? Math.round((faturamentoBruto / validas.length) * 100) / 100 : 0,
    descontos: somar(validas.map((v) => v.descontoTotal ?? 0)),
    canceladas: vendas.length - validas.length,
  };
}

function resumoDeAquisicoes(aquisicoes: readonly AquisicaoDocument[]): ResumoAquisicoesRelatorio {
  return {
    quantidade: aquisicoes.length,
    pecasAdquiridas: aquisicoes.reduce((t, a) => t + a.quantidadeUnidades, 0),
    mercadorias: somar(aquisicoes.map((a) => a.totalMercadorias)),
    operacional: somar(aquisicoes.map((a) => a.valorOperacional)),
    desembolso: somar(aquisicoes.map((a) => a.desembolsoTotal)),
  };
}

function desempenho(itens: readonly ItemVendaParaRelatorio[], chaveDe: (i: ItemVendaParaRelatorio) => string, rotuloDe: (i: ItemVendaParaRelatorio) => string): LinhaDesempenho[] {
  const mapa = new Map<string, { rotulo: string; pecas: number; receitaC: number }>();
  for (const item of itens) {
    const realizado = realizadoDoItem(item);
    const chave = chaveDe(item);
    const atual = mapa.get(chave) ?? { rotulo: rotuloDe(item), pecas: 0, receitaC: 0 };
    atual.pecas += realizado.pecas;
    atual.receitaC += realizado.receitaC;
    mapa.set(chave, atual);
  }
  return [...mapa.entries()].map(([chave, v]) => ({ chave, rotulo: v.rotulo, pecas: v.pecas, receita: v.receitaC / 100 })).sort((a, b) => b.receita - a.receita);
}

const FORMATO_DATA = /^\d{4}-\d{2}-\d{2}$/;

function paraData(texto: string): DataCivil {
  const [ano, mes, dia] = texto.split("-").map(Number) as [number, number, number];
  return { ano, mes, dia };
}

function textoData(data: DataCivil): string {
  return `${data.ano}-${String(data.mes).padStart(2, "0")}-${String(data.dia).padStart(2, "0")}`;
}

function compararDatas(a: DataCivil, b: DataCivil): number {
  return a.ano - b.ano || a.mes - b.mes || a.dia - b.dia;
}

/** Período padrão: mês corrente (Brasília). Datas inválidas ou invertidas → 400. */
export function resolverPeriodo(de?: string, ate?: string, agora = new Date()): PeriodoResolvido {
  const hoje = dataCivilNoFuso(agora);
  const inicio = de ? validarData(de, "de") : { ano: hoje.ano, mes: hoje.mes, dia: 1 };
  const fim = ate ? validarData(ate, "ate") : hoje;
  if (compararDatas(inicio, fim) > 0) throw ApiException.validation("Dados inválidos.", [{ field: "ate", message: "A data final deve ser igual ou posterior à inicial." }]);
  return {
    de: textoData(inicio),
    ate: textoData(fim),
    inicio: inicioDoDiaNoFuso(inicio),
    fim: inicioDoDiaNoFuso(somarDias(fim, 1)),
    inicioCompra: new Date(Date.UTC(inicio.ano, inicio.mes - 1, inicio.dia, 0)),
    fimCompra: new Date(Date.UTC(fim.ano, fim.mes - 1, fim.dia, 23, 59, 59, 999)),
  };
}

function validarData(texto: string, campo: string): DataCivil {
  if (!FORMATO_DATA.test(texto)) throw ApiException.validation("Dados inválidos.", [{ field: campo, message: "Use o formato AAAA-MM-DD." }]);
  const data = paraData(texto);
  const conferida = somarDias(data, 0);
  if (compararDatas(conferida, data) !== 0 || data.mes < 1 || data.mes > 12) {
    throw ApiException.validation("Dados inválidos.", [{ field: campo, message: "Data inexistente." }]);
  }
  return data;
}

function publico(periodo: PeriodoResolvido): PeriodoRelatorio {
  return { de: periodo.de, ate: periodo.ate };
}
