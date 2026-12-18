import { SENTIDO_POR_TIPO } from "./caixas.constants.js";
import { arredondar } from "./dinheiro.util.js";
import type { ResumoFormaPagamentoCaixa } from "./caixas.types.js";
import type { MovimentoCaixaDocument } from "./schemas/movimento-caixa.schema.js";
import { codigoDaForma, regraDaForma, rotuloDaForma } from "../vendas/formas-pagamento.js";

/**
 * Regra do DINHEIRO FÍSICO da gaveta (Fase 22.8.9.12; Fase 5.1). O fechamento confere o dinheiro contado na gaveta; só
 * a forma DINHEIRO movimenta a gaveta. PIX, cartões e QUALQUER outro valor NÃO entram no dinheiro físico esperado: nunca
 * são classificados como dinheiro por suposição. Eles continuam visíveis em `porFormaPagamento`.
 *
 * A regra vale igualmente para todos os tipos de movimento (venda, cancelamento, injeção e sangria): o efeito na gaveta
 * é decidido pela forma registrada NO MOVIMENTO.
 */
export function ehDinheiroFisico(formaPagamento: string): boolean {
  const codigo = codigoDaForma(formaPagamento);
  return codigo !== null && regraDaForma(codigo).gaveta;
}

type MovimentoParaGaveta = Pick<MovimentoCaixaDocument, "tipo" | "formaPagamento" | "valor">;

/** Valor de abertura + entradas em dinheiro − saídas em dinheiro. Pode ser negativo, como o saldo (Etapa 18.2). */
export function calcularDinheiroEsperado(movimentos: readonly MovimentoParaGaveta[], valorInicial: number): number {
  let total = valorInicial;
  for (const movimento of movimentos) {
    if (!ehDinheiroFisico(movimento.formaPagamento)) continue;
    total += SENTIDO_POR_TIPO[movimento.tipo] === "entrada" ? movimento.valor : -movimento.valor;
  }
  return arredondar(total);
}

/**
 * Totais INFORMATIVOS por forma de pagamento (não entram no cálculo do dinheiro físico), agrupados pelo CÓDIGO da forma.
 * Fase 8.6 — sem a camada de textos históricos (o sistema nunca operou antes da Fase 5.1). Ordem: dinheiro primeiro,
 * depois pelo rótulo.
 */
export function resumirPorFormaPagamento(movimentos: readonly MovimentoParaGaveta[]): ResumoFormaPagamentoCaixa[] {
  const grupos = new Map<string, ResumoFormaPagamentoCaixa>();
  for (const movimento of movimentos) {
    const forma = codigoDaForma(movimento.formaPagamento) ?? movimento.formaPagamento.trim();
    const chave = forma;
    const grupo = grupos.get(chave) ?? {
      forma,
      rotulo: rotuloDaForma(movimento.formaPagamento),
      dinheiroFisico: ehDinheiroFisico(movimento.formaPagamento),
      entradas: 0,
      saidas: 0,
      saldo: 0,
    };
    if (SENTIDO_POR_TIPO[movimento.tipo] === "entrada") grupo.entradas = arredondar(grupo.entradas + movimento.valor);
    else grupo.saidas = arredondar(grupo.saidas + movimento.valor);
    grupo.saldo = arredondar(grupo.entradas - grupo.saidas);
    grupos.set(chave, grupo);
  }
  return [...grupos.values()].sort(
    (a, b) => Number(b.dinheiroFisico) - Number(a.dinheiroFisico) || a.rotulo.localeCompare(b.rotulo, "pt-BR"),
  );
}
