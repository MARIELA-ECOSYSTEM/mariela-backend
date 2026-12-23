/**
 * Formação de preço e custos monetários — Aquisições (spec v3, seção 11.7) e custo estimado da abertura (11.6).
 *
 * Toda a aritmética é feita em CENTAVOS INTEIROS (e o percentual em CENTÉSIMOS DE PONTO PERCENTUAL), com
 * arredondamento meio-para-cima exato. Os valores continuam entrando e saindo em reais (`number` com até 2 casas),
 * a convenção do restante da API. `arredondarMoeda` (`Math.round(v*100)/100`) NÃO é usado aqui: ele erra em casos de
 * ponto flutuante (1,005 → 1,00), o que mudaria um preço sugerido em um centavo.
 *
 * Fórmulas (decisão do usuário):
 *  - Caminho A ("percentual"): preço = custo × (1 + percentual/100)
 *  - Caminho B ("preco"):      percentual = ((preço / custo) − 1) × 100
 *  - custo total = custo × qtd; receita potencial = preço sugerido × qtd
 *  - custo estimado (abertura) = preço de venda ÷ 2,4 (acréscimo padrão de 140%)
 *
 * Esta é a autoridade dos cálculos: o Backoffice reproduz a mesma lógica só como prévia.
 */

export const MODOS_PRECO = ["percentual", "preco"] as const;
export type ModoPreco = (typeof MODOS_PRECO)[number];

/** Limite superior do percentual de acréscimo (proteção contra digitação). */
export const PERCENTUAL_MAXIMO = 1000;
/** Divisor do custo estimado: preço ÷ 2,4 (= acréscimo de 140%). Em décimos para manter inteiros: ×10 / 24. */
const DIVISOR_ESTIMADO_DECIMOS = 24;

export type CodigoErroPreco =
  | "VALOR_INVALIDO"
  | "VALOR_NEGATIVO"
  | "VALOR_COM_MAIS_DE_2_CASAS"
  | "PERCENTUAL_NEGATIVO"
  | "PERCENTUAL_ACIMA_DO_LIMITE"
  | "PRECO_ABAIXO_DO_CUSTO"
  | "PERCENTUAL_OBRIGATORIO"
  | "PRECO_OBRIGATORIO";

/** Erro de domínio da formação de preço; o chamador traduz em 400 com `campo` e `codigo`. */
export class ErroFormacaoPreco extends Error {
  constructor(
    readonly codigo: CodigoErroPreco,
    readonly campo: string,
    mensagem: string,
  ) {
    super(mensagem);
    this.name = "ErroFormacaoPreco";
  }
}

const TOLERANCIA_CASAS = 1e-6;

/** Converte um valor com até 2 casas em inteiro ×100, recusando negativos, não finitos e mais de 2 casas. */
function paraInteiroCentesimal(valor: number, campo: string, rotulo: string): number {
  if (typeof valor !== "number" || !Number.isFinite(valor)) {
    throw new ErroFormacaoPreco("VALOR_INVALIDO", campo, `${rotulo} inválido.`);
  }
  if (valor < 0) {
    throw new ErroFormacaoPreco(campo === "percentualAcrescimo" ? "PERCENTUAL_NEGATIVO" : "VALOR_NEGATIVO", campo, `${rotulo} não pode ser negativo.`);
  }
  const escalado = valor * 100;
  const inteiro = Math.round(escalado);
  if (Math.abs(escalado - inteiro) > TOLERANCIA_CASAS) {
    throw new ErroFormacaoPreco("VALOR_COM_MAIS_DE_2_CASAS", campo, `${rotulo} aceita no máximo 2 casas decimais.`);
  }
  return inteiro;
}

/** Reais (até 2 casas, ≥ 0) → centavos inteiros. */
export function paraCentavos(valor: number, campo = "valor", rotulo = "Valor"): number {
  return paraInteiroCentesimal(valor, campo, rotulo);
}

/** Centavos inteiros → reais. */
export function deCentavos(centavos: number): number {
  return centavos / 100;
}

/** Divisão inteira com arredondamento meio-para-cima exato, para `a ≥ 0` e `b > 0`. */
export function divMeioParaCima(a: number, b: number): number {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b <= 0) {
    throw new RangeError(`divMeioParaCima exige inteiros seguros a ≥ 0 e b > 0 (a=${a}, b=${b}).`);
  }
  return Math.floor((2 * a + b) / (2 * b));
}

/** Preço sugerido (centavos) pelo Caminho A. `percentualBp` em centésimos de ponto percentual (160% → 16000). */
export function precoPorPercentualCentavos(custoCentavos: number, percentualBp: number): number {
  return divMeioParaCima(custoCentavos * (10000 + percentualBp), 10000);
}

/**
 * Percentual (centésimos de ponto) pelo Caminho B, arredondado meio-para-cima a 2 casas. `null` quando o custo é 0
 * (sem divisão por zero). Exige preço ≥ custo (validado por quem chama).
 */
export function percentualPorPrecoBp(custoCentavos: number, precoCentavos: number): number | null {
  if (custoCentavos === 0) return null;
  return divMeioParaCima((precoCentavos - custoCentavos) * 10000, custoCentavos);
}

export interface EntradaFormacaoPreco {
  custoUnitario: number;
  modoPreco: ModoPreco;
  /** Obrigatório no modo "percentual". */
  percentualAcrescimo?: number | null;
  /** Obrigatório no modo "preco". */
  precoSugerido?: number | null;
  /** Inteiro ≥ 0 (validado no DTO). */
  quantidade: number;
}

export interface ResultadoFormacaoPreco {
  custoUnitario: number;
  modoPreco: ModoPreco;
  /** `null` só no modo "preco" com custo 0. */
  percentualAcrescimo: number | null;
  precoSugerido: number;
  quantidade: number;
  custoTotal: number;
  receitaPotencial: number;
}

/**
 * Calcula o item da aquisição a partir do campo âncora (`modoPreco`): o campo informado prevalece e o outro é
 * derivado. Lança `ErroFormacaoPreco` para valores negativos, mais de 2 casas, percentual negativo ou acima do
 * limite, e preço abaixo do custo.
 */
export function formarPreco(entrada: EntradaFormacaoPreco): ResultadoFormacaoPreco {
  const custoC = paraCentavos(entrada.custoUnitario, "custoUnitario", "Custo unitário");
  const quantidade = entrada.quantidade;
  if (!Number.isSafeInteger(quantidade) || quantidade < 0) {
    throw new ErroFormacaoPreco("VALOR_INVALIDO", "quantidade", "Quantidade inválida.");
  }

  let precoC: number;
  let percentualBp: number | null;
  if (entrada.modoPreco === "percentual") {
    if (entrada.percentualAcrescimo === null || entrada.percentualAcrescimo === undefined) {
      throw new ErroFormacaoPreco("PERCENTUAL_OBRIGATORIO", "percentualAcrescimo", "Informe o percentual de acréscimo sobre o custo.");
    }
    percentualBp = paraInteiroCentesimal(entrada.percentualAcrescimo, "percentualAcrescimo", "Percentual de acréscimo");
    if (percentualBp > PERCENTUAL_MAXIMO * 100) {
      throw new ErroFormacaoPreco("PERCENTUAL_ACIMA_DO_LIMITE", "percentualAcrescimo", `Percentual de acréscimo acima de ${PERCENTUAL_MAXIMO}%.`);
    }
    precoC = precoPorPercentualCentavos(custoC, percentualBp);
  } else {
    if (entrada.precoSugerido === null || entrada.precoSugerido === undefined) {
      throw new ErroFormacaoPreco("PRECO_OBRIGATORIO", "precoSugerido", "Informe o preço final desejado.");
    }
    precoC = paraCentavos(entrada.precoSugerido, "precoSugerido", "Preço final");
    if (precoC < custoC) {
      throw new ErroFormacaoPreco("PRECO_ABAIXO_DO_CUSTO", "precoSugerido", "O preço final não pode ficar abaixo do custo.");
    }
    percentualBp = percentualPorPrecoBp(custoC, precoC);
    if (percentualBp !== null && percentualBp > PERCENTUAL_MAXIMO * 100) {
      throw new ErroFormacaoPreco("PERCENTUAL_ACIMA_DO_LIMITE", "precoSugerido", `O preço final corresponde a um acréscimo acima de ${PERCENTUAL_MAXIMO}%.`);
    }
  }

  return {
    custoUnitario: deCentavos(custoC),
    modoPreco: entrada.modoPreco,
    percentualAcrescimo: percentualBp === null ? null : percentualBp / 100,
    precoSugerido: deCentavos(precoC),
    quantidade,
    custoTotal: deCentavos(custoC * quantidade),
    receitaPotencial: deCentavos(precoC * quantidade),
  };
}

/** Custo estimado do estoque de abertura: preço de venda ÷ 2,4, meio-para-cima em centavos. */
export function custoEstimadoPorPreco(precoVenda: number): number {
  const precoC = paraCentavos(precoVenda, "precoVenda", "Preço de venda");
  return deCentavos(divMeioParaCima(precoC * 10, DIVISOR_ESTIMADO_DECIMOS));
}

/** Soma valores em reais sem erro de ponto flutuante (via centavos). Cada parcela precisa ter até 2 casas. */
export function somarReais(valores: readonly number[]): number {
  return deCentavos(valores.reduce((total, valor) => total + paraCentavos(valor), 0));
}
