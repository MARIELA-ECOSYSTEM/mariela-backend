import type { OrigemMovimentacaoEstoque, TipoMovimentacaoEstoque } from "./schemas/movimentacao-estoque.schema.js";

/**
 * Aquisições (spec v3, seção 11.2 + ajuste A-2) — contadores de um tamanho calculados a partir do LEDGER (fonte da
 * verdade, gravada na mesma transação do saldo). Nenhum contador é persistido.
 *  - adquirida: aquisição ± ajustes da aquisição + abertura (inclui o antigo `cadastro`);
 *  - vendida: soma das saídas por venda (bruta); devolvida: entradas por devolução de venda (`cancelamento` — inclusive
 *    a devolução que reconstruiu o cadastro); vendida líquida = vendida − devolvida;
 *  - outrasEntradas / outrasSaidas: movimentações manuais do módulo Estoque;
 *  - disponivel: saldo atual do tamanho (do cadastro), e `esperado` é a conta do ledger (invariante: iguais).
 */
export interface ContadoresTamanho {
  adquirida: number;
  vendida: number;
  devolvida: number;
  vendidaLiquida: number;
  outrasEntradas: number;
  outrasSaidas: number;
  /** adquirida + outrasEntradas + devolvida − vendida − outrasSaidas */
  esperado: number;
}

export type SituacaoEstoque = "em_estoque" | "parcialmente_vendido" | "zerado";

export interface LinhaContavel {
  tipo: TipoMovimentacaoEstoque;
  origem?: OrigemMovimentacaoEstoque | null;
  quantidade: number;
}

export function contadoresVazios(): ContadoresTamanho {
  return { adquirida: 0, vendida: 0, devolvida: 0, vendidaLiquida: 0, outrasEntradas: 0, outrasSaidas: 0, esperado: 0 };
}

/** Acumula uma linha do ledger nos contadores (mutação). */
export function acumularLinha(contadores: ContadoresTamanho, linha: LinhaContavel): void {
  const origem = linha.origem ?? "manual";
  const sinal = linha.tipo === "entrada" ? 1 : -1;
  switch (origem) {
    case "aquisicao":
    case "aquisicao_ajuste":
    case "abertura":
    case "cadastro":
      contadores.adquirida += sinal * linha.quantidade;
      break;
    case "venda":
      if (linha.tipo === "saida") contadores.vendida += linha.quantidade;
      else contadores.devolvida += linha.quantidade;
      break;
    case "cancelamento":
      if (linha.tipo === "entrada") contadores.devolvida += linha.quantidade;
      else contadores.vendida += linha.quantidade;
      break;
    default:
      if (linha.tipo === "entrada") contadores.outrasEntradas += linha.quantidade;
      else contadores.outrasSaidas += linha.quantidade;
  }
  contadores.vendidaLiquida = contadores.vendida - contadores.devolvida;
  contadores.esperado = contadores.adquirida + contadores.outrasEntradas + contadores.devolvida - contadores.vendida - contadores.outrasSaidas;
}

/** Situação calculada: zerado; em estoque (nada saiu); parcialmente vendido (houve saída e ainda há saldo). */
export function situacaoDe(disponivel: number, contadores: ContadoresTamanho): SituacaoEstoque {
  if (disponivel <= 0) return "zerado";
  if (contadores.vendidaLiquida <= 0 && contadores.outrasSaidas === 0) return "em_estoque";
  return "parcialmente_vendido";
}

export function somarContadores(alvo: ContadoresTamanho, parcela: ContadoresTamanho): void {
  alvo.adquirida += parcela.adquirida;
  alvo.vendida += parcela.vendida;
  alvo.devolvida += parcela.devolvida;
  alvo.vendidaLiquida += parcela.vendidaLiquida;
  alvo.outrasEntradas += parcela.outrasEntradas;
  alvo.outrasSaidas += parcela.outrasSaidas;
  alvo.esperado += parcela.esperado;
}
