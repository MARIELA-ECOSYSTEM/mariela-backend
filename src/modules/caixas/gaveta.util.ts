import { normalizarFormaPagamento } from "../produtos/utils/normalizacao.util.js";
import { SENTIDO_POR_TIPO } from "./caixas.constants.js";
import { arredondar } from "./dinheiro.util.js";
import type { ResumoFormaPagamentoCaixa } from "./caixas.types.js";
import type { MovimentoCaixaDocument } from "./schemas/movimento-caixa.schema.js";
import { apresentarForma, codigoDaForma, regraDaForma, rotuloDaForma } from "../vendas/formas-pagamento.js";

/**
 * Regra do DINHEIRO FÍSICO da gaveta (Fase 22.8.9.12; Fase 5.1). O fechamento confere o dinheiro contado na gaveta; só
 * a forma DINHEIRO movimenta a gaveta — o código novo e, nos registros antigos, o texto histórico "Dinheiro" (comparado
 * sem acento, sem diferença de maiúsculas e de espaços, ver `codigoDaForma`). PIX, cartões e QUALQUER outra forma —
 * inclusive um texto antigo desconhecido — NÃO entram no dinheiro físico esperado: nunca são classificadas como
 * dinheiro por suposição. Elas continuam visíveis em `porFormaPagamento`.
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
 * Totais INFORMATIVOS por forma de pagamento (não entram no cálculo do dinheiro físico). Fase 5.1 — agrupados pelo
 * CÓDIGO: movimentos novos (código) e antigos com texto histórico conhecido ("Dinheiro", "Pix") somam na mesma linha.
 * Um texto antigo desconhecido forma a sua própria linha, com o texto do primeiro movimento e `antiga: true`.
 * Ordem: dinheiro primeiro, depois pelo rótulo.
 */
export function resumirPorFormaPagamento(movimentos: readonly MovimentoParaGaveta[]): ResumoFormaPagamentoCaixa[] {
  const grupos = new Map<string, ResumoFormaPagamentoCaixa>();
  for (const movimento of movimentos) {
    const { forma, antiga } = apresentarForma(movimento.formaPagamento);
    // Textos antigos desconhecidos continuam agrupados como antes: pelo nome normalizado (`normalizarFormaPagamento`).
    const chave = antiga ? `antiga:${normalizarFormaPagamento(forma)}` : forma;
    const grupo = grupos.get(chave) ?? {
      forma,
      rotulo: rotuloDaForma(movimento.formaPagamento),
      antiga,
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
