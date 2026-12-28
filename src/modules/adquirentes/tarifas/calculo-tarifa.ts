/**
 * Item 4 — aritmética monetária das tarifas, em CENTAVOS INTEIROS (nunca ponto flutuante no resultado).
 *
 * - Percentual com até 2 casas → pontos-base inteiros (`5,99% = 599 pb`); 100% = 10 000 pb.
 * - Tarifa percentual: `round_half_up(base × pb / 10 000)` em centavos inteiros.
 * - Tarifa fixa (só PIX): cobrada UMA vez por transação, limitada ao valor processado.
 * - Gross-up (crédito acima de 3x): o MENOR total em centavos tal que `total − tarifa(total) ≥ valor original`.
 *
 * Todas as funções são puras e determinísticas — a mesma entrada dá sempre o mesmo resultado, no Backend inteiro
 * (venda, recebimento, baixa e prévia usam exatamente estas funções).
 */

export const PONTOS_BASE_100_PORCENTO = 10_000;

/** R$ (até 2 casas, já validado) → centavos inteiros. */
export function paraCentavos(valor: number): number {
  return Math.round(Number(valor) * 100);
}

/** Centavos inteiros → R$. */
export function deCentavos(centavos: number): number {
  return centavos / 100;
}

/** Percentual (até 2 casas, já validado) → pontos-base inteiros. */
export function paraPontosBase(percentual: number): number {
  return Math.round(Number(percentual) * 100);
}

/** Arredondamento meio para cima de `numerador / divisor`, ambos inteiros não negativos. */
function divisaoMeioParaCima(numerador: number, divisor: number): number {
  return Math.floor((2 * numerador + divisor) / (2 * divisor));
}

/** Tarifa percentual em centavos: `round_half_up(base × pb / 10 000)`. */
export function tarifaPercentualCentavos(baseCentavos: number, pontosBase: number): number {
  if (baseCentavos <= 0 || pontosBase <= 0) return 0;
  return divisaoMeioParaCima(baseCentavos * pontosBase, PONTOS_BASE_100_PORCENTO);
}

/** Tarifa fixa em centavos, cobrada uma única vez e nunca maior que o valor processado (líquido nunca negativo). */
export function tarifaFixaCentavos(baseCentavos: number, fixoCentavos: number): number {
  if (baseCentavos <= 0 || fixoCentavos <= 0) return 0;
  return Math.min(fixoCentavos, baseCentavos);
}

export class RepasseInviavelErro extends Error {
  constructor() {
    super("Uma tarifa de 100% não permite repassar o custo ao cliente: nenhum acréscimo cobre a tarifa.");
    this.name = "RepasseInviavelErro";
  }
}

/**
 * Gross-up em centavos: o MENOR `total ≥ original` com `total − tarifa(total) ≥ original`.
 *
 * `g(x) = x − tarifa(x)` é não decrescente (a cada centavo a mais, a tarifa sobe 0 ou 1 centavo, porque pb ≤ 10 000),
 * então a busca binária sobre `[original, limite]` encontra o mínimo exato. Limite superior: como
 * `tarifa(x) ≤ (x·pb + 5 000) / 10 000`, vale `g(x) ≥ x·(10 000 − pb)/10 000 − ½`, que é ≥ original para
 * `x ≥ (original + ½)·10 000 / (10 000 − pb)`.
 *
 * Percentual zero → nenhum acréscimo. 100% → inviável (nenhum total cobre a tarifa).
 */
export function totalComRepasseCentavos(originalCentavos: number, pontosBase: number): number {
  if (originalCentavos <= 0 || pontosBase <= 0) return Math.max(0, originalCentavos);
  if (pontosBase >= PONTOS_BASE_100_PORCENTO) throw new RepasseInviavelErro();
  const liquido = (total: number) => total - tarifaPercentualCentavos(total, pontosBase);
  let baixo = originalCentavos;
  // ceil((2·original + 1)·10 000 / (2·(10 000 − pb)))
  const divisor = 2 * (PONTOS_BASE_100_PORCENTO - pontosBase);
  let alto = Math.ceil(((2 * originalCentavos + 1) * PONTOS_BASE_100_PORCENTO) / divisor);
  if (liquido(alto) < originalCentavos) alto += 1; // defensivo (não deve ocorrer pela prova acima)
  while (baixo < alto) {
    const meio = Math.floor((baixo + alto) / 2);
    if (liquido(meio) >= originalCentavos) alto = meio;
    else baixo = meio + 1;
  }
  return baixo;
}
