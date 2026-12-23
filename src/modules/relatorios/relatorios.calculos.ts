/**
 * Aquisições (spec v3, seção 15) — cálculos PUROS dos relatórios (sem banco), em centavos inteiros. Nunca confundir:
 *  - receita realizada (vendas) × receita potencial (preço × peças em estoque/adquiridas);
 *  - valor de estoque a custo REAL × a custo ESTIMADO (abertura, preço ÷ 2,4) × peças SEM custo;
 *  - resultado bruto: só com custo REAL (estimado fica à parte, sempre rotulado); lucro líquido não é calculado.
 */

export type ClassificacaoCustoRelatorio = "real" | "estimado" | "desconhecido";

const c = (reais: number | null | undefined) => Math.round((reais ?? 0) * 100);
const r = (centavos: number) => centavos / 100;

export interface ItemVendaParaRelatorio {
  produtoId: string;
  codProduto: string;
  nome: string;
  categoria: string;
  cor?: string | null;
  tamanho?: string | null;
  quantidade: number;
  quantidadeDevolvida?: number | null;
  subtotal: number;
  receitaLiquida?: number | null;
  custoUnitario?: number | null;
  custoClassificacao?: ClassificacaoCustoRelatorio | null;
  aquisicaoId?: string | null;
}

/** Peças líquidas e receita realizada do item (desconto da venda rateado; devoluções descontadas proporcionalmente). */
export function realizadoDoItem(item: ItemVendaParaRelatorio): { pecas: number; receitaC: number; custoC: number; classificacao: ClassificacaoCustoRelatorio } {
  const devolvida = Math.min(item.quantidade, Math.max(0, item.quantidadeDevolvida ?? 0));
  const pecas = item.quantidade - devolvida;
  const baseC = c(item.receitaLiquida ?? item.subtotal);
  const receitaC = item.quantidade > 0 ? Math.round((baseC * pecas) / item.quantidade) : 0;
  const classificacao: ClassificacaoCustoRelatorio =
    item.custoClassificacao && item.custoUnitario !== null && item.custoUnitario !== undefined ? item.custoClassificacao : "desconhecido";
  const custoC = classificacao === "desconhecido" ? 0 : c(item.custoUnitario) * pecas;
  return { pecas, receitaC, custoC, classificacao };
}

export interface ResultadoBruto {
  /** Só itens vendidos com custo REAL: receita − custo. */
  custoReal: { pecas: number; receita: number; custo: number; resultadoBruto: number };
  /** Itens de estoque de abertura (custo estimado = preço ÷ 2,4): mostrados à parte, nunca somados ao resultado. */
  custoEstimado: { pecas: number; receita: number; custoEstimado: number };
  /** Itens sem custo conhecido: só a receita. */
  semCusto: { pecas: number; receita: number };
}

export function resultadoBruto(itens: readonly ItemVendaParaRelatorio[]): ResultadoBruto {
  const acc = { real: { pecas: 0, receitaC: 0, custoC: 0 }, estimado: { pecas: 0, receitaC: 0, custoC: 0 }, sem: { pecas: 0, receitaC: 0 } };
  for (const item of itens) {
    const realizado = realizadoDoItem(item);
    if (realizado.classificacao === "real") {
      acc.real.pecas += realizado.pecas;
      acc.real.receitaC += realizado.receitaC;
      acc.real.custoC += realizado.custoC;
    } else if (realizado.classificacao === "estimado") {
      acc.estimado.pecas += realizado.pecas;
      acc.estimado.receitaC += realizado.receitaC;
      acc.estimado.custoC += realizado.custoC;
    } else {
      acc.sem.pecas += realizado.pecas;
      acc.sem.receitaC += realizado.receitaC;
    }
  }
  return {
    custoReal: { pecas: acc.real.pecas, receita: r(acc.real.receitaC), custo: r(acc.real.custoC), resultadoBruto: r(acc.real.receitaC - acc.real.custoC) },
    custoEstimado: { pecas: acc.estimado.pecas, receita: r(acc.estimado.receitaC), custoEstimado: r(acc.estimado.custoC) },
    semCusto: { pecas: acc.sem.pecas, receita: r(acc.sem.receitaC) },
  };
}

export interface ProdutoParaEstoque {
  quantidadeTotal: number;
  precoVendaEfetivo: number;
  custoUnitario: number | null;
  custoClassificacao: ClassificacaoCustoRelatorio;
}

export interface ValoresEstoque {
  pecas: number;
  pecasCustoReal: number;
  valorCustoReal: number;
  pecasCustoEstimado: number;
  valorCustoEstimado: number;
  pecasSemCusto: number;
  /** Receita potencial do estoque (preço vigente × peças) — não é faturamento. */
  valorVendaPotencial: number;
}

export function valoresDeEstoque(produtos: readonly ProdutoParaEstoque[]): ValoresEstoque {
  let pecas = 0;
  let pecasReal = 0;
  let realC = 0;
  let pecasEstimado = 0;
  let estimadoC = 0;
  let pecasSem = 0;
  let vendaC = 0;
  for (const produto of produtos) {
    const q = Math.max(0, produto.quantidadeTotal);
    if (q === 0) continue;
    pecas += q;
    vendaC += c(produto.precoVendaEfetivo) * q;
    if (produto.custoClassificacao === "real" && produto.custoUnitario !== null) {
      pecasReal += q;
      realC += c(produto.custoUnitario) * q;
    } else if (produto.custoClassificacao === "estimado" && produto.custoUnitario !== null) {
      pecasEstimado += q;
      estimadoC += c(produto.custoUnitario) * q;
    } else {
      pecasSem += q;
    }
  }
  return {
    pecas,
    pecasCustoReal: pecasReal,
    valorCustoReal: r(realC),
    pecasCustoEstimado: pecasEstimado,
    valorCustoEstimado: r(estimadoC),
    pecasSemCusto: pecasSem,
    valorVendaPotencial: r(vendaC),
  };
}

/** Percentual com 2 casas (0 quando o divisor é 0). */
export function percentual(parte: number, total: number): number {
  return total > 0 ? Math.round((parte / total) * 10000) / 100 : 0;
}

/** Soma em reais via centavos. */
export function somar(valores: readonly number[]): number {
  return r(valores.reduce((total, valor) => total + c(valor), 0));
}

/**
 * Giro aproximado no período: peças vendidas ÷ saldo médio, com saldo médio = (saldo no início + saldo atual) ÷ 2. O
 * saldo no início é reconstruído pelo ledger (saldo atual − entradas + saídas desde o início do período).
 */
export function giro(vendidas: number, saldoAtual: number, entradasNoPeriodo: number, saidasNoPeriodo: number): number {
  const saldoInicio = Math.max(0, saldoAtual - entradasNoPeriodo + saidasNoPeriodo);
  const medio = (saldoInicio + Math.max(0, saldoAtual)) / 2;
  if (medio <= 0) return vendidas > 0 ? vendidas : 0;
  return Math.round((vendidas / medio) * 100) / 100;
}
