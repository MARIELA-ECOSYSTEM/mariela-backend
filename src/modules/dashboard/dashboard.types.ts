/**
 * Aquisições (spec v3, seção 15.1) — Dashboard SIMPLES (página inicial): poucos indicadores de acompanhamento rápido.
 * As análises completas ficam em Relatórios.
 */

export interface MesReferencia {
  valor: string;
  label: string;
}

export interface PontoEvolucaoVendas {
  data: string;
  label: string;
  vendas: number;
  /** Σ valorFinal das vendas não canceladas do dia. */
  receitaBruta: number;
}

export interface ResumoDashboard {
  mesReferencia: string;
  mesLabel: string;
  mesesDisponiveis: MesReferencia[];
  /** Hoje (sempre o dia corrente, independentemente do mês escolhido). */
  vendasHoje: { quantidade: number; receitaBruta: number };
  /** Mês de referência. Receita bruta = Σ valorFinal; líquida = depois das devoluções. */
  mes: {
    vendas: number;
    receitaBruta: number;
    receitaLiquida: number;
    ticketMedio: number;
    receitaBrutaMesAnterior: number;
    /** `null` quando o mês anterior não teve receita. */
    variacaoPercentual: number | null;
  };
  /** Estoque ATUAL: peças e valor a custo, real e estimado sempre separados. */
  estoque: { pecas: number; valorCustoReal: number; valorCustoEstimado: number; pecasSemCusto: number };
  /** Aquisições confirmadas no mês de referência. */
  aquisicoesMes: { quantidade: number; pecas: number; desembolso: number };
  /** Produtos zerados há 7 dias (aptos à exclusão). */
  aptosExclusao: number;
  evolucao: PontoEvolucaoVendas[];
}
