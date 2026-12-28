/**
 * Item 4 — política APROVADA de cancelamento e devolução, por PAGAMENTO (funções puras, em centavos inteiros).
 *
 * Para cada evento de cancelamento/devolução, o valor ORIGINAL a devolver (a compra, já com descontos comerciais) é
 * rateado entre os pagamentos efetivamente recebidos e, para cada um, separados:
 *   - valor original devolvido;
 *   - acréscimo devolvido à cliente (crédito acima de 3x), proporcional à parte original devolvida;
 *   - tarifa não recuperada da adquirente, proporcional à parte original devolvida. Regra comercial aprovada: a
 *     adquirente NÃO devolve a tarifa — `tarifaRecuperada` é sempre 0 (sem estado pendente de recuperação).
 *
 * Regras:
 *   - Cancelamento integral: devolve TODO o saldo original ainda não devolvido de cada pagamento (o que foi recebido) e,
 *     portanto, todo o acréscimo e toda a tarifa restantes.
 *   - Devolução parcial: devolve `min(valor dos itens devolvidos, saldo original devolvível)`, rateado entre os
 *     pagamentos na proporção do saldo devolvível de cada um (maiores restos; empate pela ordem do pagamento).
 *   - Proporção do acréscimo e da tarifa pelo ACUMULADO: alvo = round_half_up(total × originalDevolvidoAcumulado /
 *     original); devolve-se alvo − já devolvido. Nunca passa do total; quando o original volta inteiro, o acumulado é
 *     exatamente o total (a última devolução absorve o resíduo de arredondamento).
 *   - Tudo a partir dos valores HISTÓRICOS gravados (pagamento e seu snapshot de tarifa) — nunca da tabela atual.
 *   - Sem dados para um rateio seguro (pagamentos que não conferem com o valor pago, ou devolução anterior sem rateio
 *     registrado), a operação é recusada com erro explícito — nunca se inventa valor.
 */

export interface PagamentoParaEstorno {
  pagamentoId: string;
  forma: string;
  /** Valor original do pagamento (a compra, sem acréscimo). */
  valor: number;
  adquirenteId: string | null;
  adquirenteNome: string | null;
  modalidade: string | null;
  bandeira: string | null;
  /** Acréscimo cobrado da cliente neste pagamento (snapshot); 0 sem acréscimo. */
  acrescimo: number;
  /** Tarifa da adquirente neste pagamento (snapshot); 0 sem tarifa. */
  tarifa: number;
}

export interface EstornoPagamentoCalculado {
  pagamentoId: string;
  forma: string;
  adquirenteId: string | null;
  adquirenteNome: string | null;
  modalidade: string | null;
  bandeira: string | null;
  valorOriginalDevolvido: number;
  acrescimoDevolvido: number;
  /** O que volta para a cliente neste pagamento: original + acréscimo. */
  valorDevolvidoCliente: number;
  tarifaNaoRecuperada: number;
  /** Regra aprovada: a adquirente não devolve a tarifa — sempre 0 (nunca um estado pendente). */
  tarifaRecuperada: number;
}

/** Acumulado já devolvido de um pagamento em eventos anteriores. */
export interface DevolvidoAnterior {
  valorOriginalDevolvido: number;
  acrescimoDevolvido: number;
  tarifaNaoRecuperada: number;
}

export class RateioInseguroErro extends Error {
  constructor(mensagem: string) {
    super(mensagem);
    this.name = "RateioInseguroErro";
  }
}

export const centavos = (valor: number): number => Math.round(Number(valor) * 100);
const reais = (c: number): number => c / 100;

/** round_half_up(total × parte / base), em centavos, para valores não negativos. */
function proporcionalMeioParaCima(totalC: number, parteC: number, baseC: number): number {
  if (baseC <= 0 || totalC <= 0 || parteC <= 0) return 0;
  if (parteC >= baseC) return totalC;
  return Math.floor((2 * totalC * parteC + baseC) / (2 * baseC));
}

/**
 * Rateia `alvoC` centavos entre os saldos `restantesC` (alvo ≤ soma) pelo método dos maiores restos: cada parte é
 * proporcional ao saldo e nunca passa dele; a soma é exatamente o alvo. Empate: a ordem dos pagamentos.
 */
export function ratearPorMaioresRestos(alvoC: number, restantesC: readonly number[]): number[] {
  const soma = restantesC.reduce((s, r) => s + r, 0);
  if (alvoC <= 0 || soma <= 0) return restantesC.map(() => 0);
  if (alvoC >= soma) return [...restantesC];
  const partes = restantesC.map((r) => Math.floor((alvoC * r) / soma));
  let sobra = alvoC - partes.reduce((s, p) => s + p, 0);
  const ordem = restantesC
    .map((r, indice) => ({ indice, resto: (alvoC * r) % soma, r }))
    .filter((x) => x.r > 0)
    .sort((a, b) => b.resto - a.resto || a.indice - b.indice);
  for (const { indice } of ordem) {
    if (sobra <= 0) break;
    if (partes[indice]! < restantesC[indice]!) {
      partes[indice]! += 1;
      sobra -= 1;
    }
  }
  return partes;
}

/**
 * Calcula o estorno de um evento. `valorDosItensDevolvidos` é o valor econômico dos itens devolvidos no evento
 * (`calcularValorDevolucaoItem`). `valorPago` confere a integridade dos pagamentos registrados.
 */
export function calcularEstornos(entrada: {
  tipo: "integral" | "parcial";
  pagamentos: readonly PagamentoParaEstorno[];
  anteriores: ReadonlyMap<string, DevolvidoAnterior>;
  valorDosItensDevolvidos: number;
  valorPago: number;
}): EstornoPagamentoCalculado[] {
  const somaPagamentosC = entrada.pagamentos.reduce((s, p) => s + centavos(p.valor), 0);
  if (somaPagamentosC !== centavos(entrada.valorPago)) {
    throw new RateioInseguroErro(
      `Não é possível ratear a devolução entre as formas de pagamento: os pagamentos registrados (R$ ${reais(somaPagamentosC).toFixed(2)}) não conferem com o valor pago (R$ ${reais(centavos(entrada.valorPago)).toFixed(2)}).`,
    );
  }
  const restantesC = entrada.pagamentos.map((p) => {
    const anterior = entrada.anteriores.get(p.pagamentoId);
    return Math.max(0, centavos(p.valor) - centavos(anterior?.valorOriginalDevolvido ?? 0));
  });
  const devolvivelC = restantesC.reduce((s, r) => s + r, 0);
  const alvoC = entrada.tipo === "integral" ? devolvivelC : Math.min(centavos(entrada.valorDosItensDevolvidos), devolvivelC);
  const partes = ratearPorMaioresRestos(alvoC, restantesC);

  const estornos: EstornoPagamentoCalculado[] = [];
  entrada.pagamentos.forEach((p, indice) => {
    const parteC = partes[indice] ?? 0;
    if (parteC <= 0) return;
    const anterior = entrada.anteriores.get(p.pagamentoId);
    const valorC = centavos(p.valor);
    const originalAntesC = centavos(anterior?.valorOriginalDevolvido ?? 0);
    const originalDepoisC = originalAntesC + parteC;
    const acrescimoC = proporcionalMeioParaCima(centavos(p.acrescimo), originalDepoisC, valorC) - centavos(anterior?.acrescimoDevolvido ?? 0);
    const tarifaC = proporcionalMeioParaCima(centavos(p.tarifa), originalDepoisC, valorC) - centavos(anterior?.tarifaNaoRecuperada ?? 0);
    const acrescimoDevolvidoC = Math.max(0, acrescimoC);
    estornos.push({
      pagamentoId: p.pagamentoId,
      forma: p.forma,
      adquirenteId: p.adquirenteId,
      adquirenteNome: p.adquirenteNome,
      modalidade: p.modalidade,
      bandeira: p.bandeira,
      valorOriginalDevolvido: reais(parteC),
      acrescimoDevolvido: reais(acrescimoDevolvidoC),
      valorDevolvidoCliente: reais(parteC + acrescimoDevolvidoC),
      tarifaNaoRecuperada: reais(Math.max(0, tarifaC)),
      tarifaRecuperada: 0,
    });
  });
  return estornos;
}
