import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import { Aquisicao, type AquisicaoDocument } from "../aquisicoes/schemas/aquisicao.schema.js";
import { aptoParaExclusaoEm } from "../produtos/produtos-filtros.util.js";
import { ProdutosRepository } from "../produtos/produtos.repository.js";
import { precoEfetivo } from "../produtos/utils/precos.util.js";
import { valoresDeEstoque, type ClassificacaoCustoRelatorio } from "../relatorios/relatorios.calculos.js";
import { dataCivilNoFuso } from "../../common/utils/data-brasilia.util.js";
import { calcularFaturamento } from "../vendas/faturamento.util.js";
import { VendasRepository, type VendaResumoFinanceiro } from "../vendas/vendas.repository.js";
import type { PontoEvolucaoVendas, ResumoDashboard } from "./dashboard.types.js";
import { calcularMesAnterior, calcularMesesDisponiveis, diasNoMes, labelMes, limitesDeHoje, limitesDoMes, resolverMesReferencia } from "./dashboard.util.js";

/** Vendas contabilizadas nos indicadores comerciais: canceladas nunca entram no faturamento. */
function faturaveis(vendas: VendaResumoFinanceiro[]): VendaResumoFinanceiro[] {
  return vendas.filter((venda) => venda.status !== "cancelada");
}

function evolucaoDoMes(vendasDoMes: VendaResumoFinanceiro[], chave: string): PontoEvolucaoVendas[] {
  const [, mes] = chave.split("-");
  const pontos: PontoEvolucaoVendas[] = [];
  for (let dia = 1; dia <= diasNoMes(chave); dia += 1) {
    // Dia CIVIL da loja (Brasília), como em "vendas hoje" e nos Relatórios — nunca o fuso do processo (UTC no Render/CI).
    const doDia = vendasDoMes.filter((venda) => dataCivilNoFuso(venda.dataVenda).dia === dia);
    pontos.push({
      data: `${chave}-${String(dia).padStart(2, "0")}`,
      label: `${String(dia).padStart(2, "0")}/${mes}`,
      vendas: doDia.length,
      receitaBruta: calcularFaturamento(doDia).faturamentoBruto,
    });
  }
  return pontos;
}

/**
 * Aquisições (spec v3, seção 15.1) — Dashboard simples, página inicial do Backoffice: vendas de hoje e do mês, estoque
 * a custo (real × estimado), aquisições do mês e produtos aptos à exclusão. Fonte de verdade de cada número exibido.
 */
@Injectable()
export class DashboardService {
  constructor(
    private readonly vendasRepository: VendasRepository,
    private readonly produtosRepository: ProdutosRepository,
    @InjectModel(Aquisicao.name) private readonly aquisicaoModel: Model<AquisicaoDocument>,
  ) {}

  async resumo(mesSolicitado?: string, agora = new Date()): Promise<ResumoDashboard> {
    const mesesDisponiveis = calcularMesesDisponiveis(agora);
    const chave = resolverMesReferencia(mesSolicitado, mesesDisponiveis);
    const { inicio: inicioMes, fim: fimMes } = limitesDoMes(chave);
    const { inicio: inicioMesAnterior } = limitesDoMes(calcularMesAnterior(chave));
    const { inicio: inicioHoje, fim: fimHoje } = limitesDeHoje(agora);
    const [ano, mes] = chave.split("-").map(Number) as [number, number];

    const [vendasHojeRaw, vendasDoisMesesRaw, produtos, aquisicoesMes] = await Promise.all([
      this.vendasRepository.encontrarNoIntervalo(inicioHoje, fimHoje),
      this.vendasRepository.encontrarNoIntervalo(inicioMesAnterior, fimMes),
      this.produtosRepository.listarTodosAtivos(),
      this.aquisicaoModel
        .find({ situacao: "confirmada", data: { $gte: new Date(Date.UTC(ano, mes - 1, 1)), $lt: new Date(Date.UTC(ano, mes, 1)) } }, { quantidadeUnidades: 1, desembolsoTotal: 1 })
        .lean<{ quantidadeUnidades: number; desembolsoTotal: number }[]>()
        .exec(),
    ]);

    const hoje = faturaveis(vendasHojeRaw);
    const doisMeses = faturaveis(vendasDoisMesesRaw);
    const doMes = doisMeses.filter((venda) => venda.dataVenda >= inicioMes);
    const doMesAnterior = doisMeses.filter((venda) => venda.dataVenda < inicioMes);
    const fatMes = calcularFaturamento(doMes);
    const fatAnterior = calcularFaturamento(doMesAnterior);
    const estoque = valoresDeEstoque(
      produtos.map((p) => ({
        quantidadeTotal: p.quantidadeTotal,
        precoVendaEfetivo: precoEfetivo(p),
        custoUnitario: p.custo?.unitario ?? null,
        custoClassificacao: (p.custo?.classificacao ?? "desconhecido") as ClassificacaoCustoRelatorio,
      })),
    );

    return {
      mesReferencia: chave,
      mesLabel: labelMes(chave),
      mesesDisponiveis,
      vendasHoje: { quantidade: hoje.length, receitaBruta: calcularFaturamento(hoje).faturamentoBruto },
      mes: {
        vendas: doMes.length,
        receitaBruta: fatMes.faturamentoBruto,
        receitaLiquida: fatMes.faturamentoLiquido,
        ticketMedio: doMes.length ? Math.round((fatMes.faturamentoBruto / doMes.length) * 100) / 100 : 0,
        receitaBrutaMesAnterior: fatAnterior.faturamentoBruto,
        variacaoPercentual: fatAnterior.faturamentoBruto
          ? Math.round(((fatMes.faturamentoBruto - fatAnterior.faturamentoBruto) / fatAnterior.faturamentoBruto) * 10000) / 100
          : null,
      },
      estoque: { pecas: estoque.pecas, valorCustoReal: estoque.valorCustoReal, valorCustoEstimado: estoque.valorCustoEstimado, pecasSemCusto: estoque.pecasSemCusto },
      aquisicoesMes: {
        quantidade: aquisicoesMes.length,
        pecas: aquisicoesMes.reduce((t, a) => t + a.quantidadeUnidades, 0),
        desembolso: Math.round(aquisicoesMes.reduce((t, a) => t + Math.round(a.desembolsoTotal * 100), 0)) / 100,
      },
      aptosExclusao: produtos.filter((p) => {
        const apto = aptoParaExclusaoEm(p);
        return apto !== null && apto.getTime() <= agora.getTime();
      }).length,
      evolucao: evolucaoDoMes(doMes, chave),
    };
  }
}
