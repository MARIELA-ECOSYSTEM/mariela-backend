import type { ResultadoBruto, ValoresEstoque } from "./relatorios.calculos.js";
import type { RelatorioTarifasCalculado } from "./relatorio-tarifas.js";

/** Período dos relatórios (dias civis de Brasília, inclusivos). */
export interface PeriodoRelatorio {
  de: string;
  ate: string;
}

/** Vendas do período. Receita bruta = valor final das vendas não canceladas; líquida = depois das devoluções. */
export interface ResumoVendasRelatorio {
  quantidade: number;
  pecasVendidas: number;
  receitaBruta: number;
  receitaLiquida: number;
  ticketMedio: number;
  descontos: number;
  canceladas: number;
}

export interface ResumoAquisicoesRelatorio {
  quantidade: number;
  pecasAdquiridas: number;
  /** Investimento em mercadorias (soma dos custos dos itens). */
  mercadorias: number;
  operacional: number;
  desembolso: number;
}

export interface RelatorioVisaoGeral {
  periodo: PeriodoRelatorio;
  vendas: ResumoVendasRelatorio;
  aquisicoes: ResumoAquisicoesRelatorio;
  /** Estoque ATUAL (não depende do período). */
  estoque: ValoresEstoque;
  /** Resultado bruto das vendas do período: só custo real; estimado e sem custo separados. */
  resultado: ResultadoBruto;
}

export interface LinhaAquisicaoRelatorio {
  id: string;
  codAquisicao: string;
  data: string;
  local: string;
  cidade: string;
  uf: string;
  mercadorias: number;
  operacional: number;
  desembolso: number;
  adquiridas: number;
  emEstoque: number;
  vendidas: number;
  devolvidas: number;
  outrasSaidas: number;
  percentualVendido: number;
  receitaRealizada: number;
  /** Receita potencial registrada na aquisição (preço sugerido × peças). */
  receitaPotencialAquisicao: number;
  /** Peças ainda em estoque × preço de venda vigente. */
  receitaPotencialRestante: number;
  /** Receita realizada − custo real das peças vendidas (custo da aquisição é sempre real). */
  resultadoBruto: number;
}

export interface LinhaLocalRelatorio {
  local: string;
  cidade: string;
  uf: string;
  aquisicoes: number;
  adquiridas: number;
  mercadorias: number;
  operacional: number;
  desembolso: number;
  vendidas: number;
  receitaRealizada: number;
}

export interface RelatorioAquisicoes {
  periodo: PeriodoRelatorio;
  aquisicoes: LinhaAquisicaoRelatorio[];
  porLocal: LinhaLocalRelatorio[];
  totais: ResumoAquisicoesRelatorio & { vendidas: number; receitaRealizada: number; receitaPotencialRestante: number };
}

export interface ComposicaoEstoque {
  rotulo: string;
  pecas: number;
  valorCustoReal: number;
  valorCustoEstimado: number;
}

export interface MovimentacaoMensal {
  mes: string;
  rotulo: string;
  entradas: { aquisicao: number; abertura: number; devolucao: number; outras: number };
  saidas: { venda: number; ajusteAquisicao: number; outras: number };
}

export interface RelatorioEstoque {
  estoque: ValoresEstoque;
  porCategoria: ComposicaoEstoque[];
  porTamanho: ComposicaoEstoque[];
  porCor: ComposicaoEstoque[];
  movimentacoesPorMes: MovimentacaoMensal[];
}

export interface PontoEvolucaoRelatorio {
  data: string;
  vendas: number;
  receitaBruta: number;
}

export interface LinhaDesempenho {
  chave: string;
  rotulo: string;
  pecas: number;
  receita: number;
}

/** Item 4 — tarifas de adquirente do período, a partir dos snapshots dos pagamentos (vendas não canceladas). */
export interface RelatorioTarifas extends RelatorioTarifasCalculado {
  periodo: PeriodoRelatorio;
}

export interface RelatorioVendas {
  periodo: PeriodoRelatorio;
  resumo: ResumoVendasRelatorio;
  evolucao: PontoEvolucaoRelatorio[];
  porCategoria: LinhaDesempenho[];
  porProduto: LinhaDesempenho[];
  vendedores: { vendedorId: string; nome: string; vendas: number; receitaBruta: number }[];
  resultado: ResultadoBruto;
}

export interface LinhaGiroProduto {
  produtoId: string;
  codProduto: string;
  nome: string;
  categoria: string;
  vendidas: number;
  saldo: number;
  giro: number;
}

export interface RelatorioProdutos {
  periodo: PeriodoRelatorio;
  maiorGiro: LinhaGiroProduto[];
  menorGiro: LinhaGiroProduto[];
  porCategoria: { categoria: string; vendidas: number; receita: number; saldo: number }[];
}
