import { describe, expect, it } from "bun:test";
import {
  calcularEstornos,
  RateioInseguroErro,
  ratearPorMaioresRestos,
  type DevolvidoAnterior,
  type EstornoPagamentoCalculado,
  type PagamentoParaEstorno,
} from "./estorno-cancelamento.js";

/** Item 4 — política aprovada de cancelamento e devolução, por pagamento (puro, em centavos). */

const credito6x = (valor = 100, acrescimo = 5.26, tarifa = 5.26): PagamentoParaEstorno => ({
  pagamentoId: "cred",
  forma: "CARTAO_DE_CREDITO",
  valor,
  adquirenteId: "a1",
  adquirenteNome: "Stone",
  modalidade: "credito",
  bandeira: "VISA",
  acrescimo,
  tarifa,
});
const dinheiro = (valor: number): PagamentoParaEstorno => ({
  pagamentoId: "din",
  forma: "DINHEIRO",
  valor,
  adquirenteId: null,
  adquirenteNome: null,
  modalidade: "dinheiro",
  bandeira: null,
  acrescimo: 0,
  tarifa: 0,
});

/** Acumula estornos como o serviço faz entre eventos sucessivos. */
function acumular(mapa: Map<string, DevolvidoAnterior>, estornos: EstornoPagamentoCalculado[]): Map<string, DevolvidoAnterior> {
  const novo = new Map(mapa);
  for (const e of estornos) {
    const a = novo.get(e.pagamentoId) ?? { valorOriginalDevolvido: 0, acrescimoDevolvido: 0, tarifaNaoRecuperada: 0 };
    novo.set(e.pagamentoId, {
      valorOriginalDevolvido: Math.round((a.valorOriginalDevolvido + e.valorOriginalDevolvido) * 100) / 100,
      acrescimoDevolvido: Math.round((a.acrescimoDevolvido + e.acrescimoDevolvido) * 100) / 100,
      tarifaNaoRecuperada: Math.round((a.tarifaNaoRecuperada + e.tarifaNaoRecuperada) * 100) / 100,
    });
  }
  return novo;
}

describe("estorno de cancelamento e devolução (Item 4)", () => {
  it("cancelamento integral com acréscimo: devolve o original, TODO o acréscimo; toda a tarifa vira não recuperada", () => {
    const [estorno] = calcularEstornos({ tipo: "integral", pagamentos: [credito6x()], anteriores: new Map(), valorDosItensDevolvidos: 100, valorPago: 100 });
    expect(estorno).toEqual({
      pagamentoId: "cred",
      forma: "CARTAO_DE_CREDITO",
      adquirenteId: "a1",
      adquirenteNome: "Stone",
      modalidade: "credito",
      bandeira: "VISA",
      valorOriginalDevolvido: 100,
      acrescimoDevolvido: 5.26,
      valorDevolvidoCliente: 105.26,
      tarifaNaoRecuperada: 5.26,
      tarifaRecuperada: 0,
    });
  });

  it("devolução parcial: acréscimo proporcional à parte original devolvida (meio para cima)", () => {
    // 40% de 100 → 40% de 5,26 = 2,104 → 2,10
    const [e] = calcularEstornos({ tipo: "parcial", pagamentos: [credito6x()], anteriores: new Map(), valorDosItensDevolvidos: 40, valorPago: 100 });
    expect([e!.valorOriginalDevolvido, e!.acrescimoDevolvido, e!.tarifaNaoRecuperada, e!.valorDevolvidoCliente]).toEqual([40, 2.1, 2.1, 42.1]);
    // 50% de 5,25 = 2,625 → 2,63 (meio para cima)
    const [m] = calcularEstornos({ tipo: "parcial", pagamentos: [credito6x(100, 5.25, 5.25)], anteriores: new Map(), valorDosItensDevolvidos: 50, valorPago: 100 });
    expect(m!.acrescimoDevolvido).toBe(2.63);
  });

  it("devoluções parciais sucessivas: nunca devolvem mais acréscimo do que o cobrado; a última fecha o resíduo", () => {
    let anteriores = new Map<string, DevolvidoAnterior>();
    let totalAcrescimo = 0;
    // 3 devoluções de 33,33 + o resto: os arredondamentos parciais não podem somar mais que 5,26.
    for (const valor of [33.33, 33.33, 33.33]) {
      const estornos = calcularEstornos({ tipo: "parcial", pagamentos: [credito6x()], anteriores, valorDosItensDevolvidos: valor, valorPago: 100 });
      totalAcrescimo += Math.round(estornos[0]!.acrescimoDevolvido * 100);
      anteriores = acumular(anteriores, estornos);
    }
    expect(totalAcrescimo).toBeLessThanOrEqual(526);
    const final = calcularEstornos({ tipo: "parcial", pagamentos: [credito6x()], anteriores, valorDosItensDevolvidos: 50, valorPago: 100 });
    expect(final[0]!.valorOriginalDevolvido).toBe(0.01); // só o saldo devolvível
    totalAcrescimo += Math.round(final[0]!.acrescimoDevolvido * 100);
    expect(totalAcrescimo).toBe(526); // exatamente o cobrado
    anteriores = acumular(anteriores, final);
    expect(anteriores.get("cred")).toEqual({ valorOriginalDevolvido: 100, acrescimoDevolvido: 5.26, tarifaNaoRecuperada: 5.26 });
    // Nada mais a devolver.
    expect(calcularEstornos({ tipo: "integral", pagamentos: [credito6x()], anteriores, valorDosItensDevolvidos: 10, valorPago: 100 })).toEqual([]);
  });

  it("parcial seguida de integral: o integral devolve exatamente o saldo de original, acréscimo e tarifa", () => {
    const primeira = calcularEstornos({ tipo: "parcial", pagamentos: [credito6x()], anteriores: new Map(), valorDosItensDevolvidos: 40, valorPago: 100 });
    const segunda = calcularEstornos({ tipo: "integral", pagamentos: [credito6x()], anteriores: acumular(new Map(), primeira), valorDosItensDevolvidos: 59.99, valorPago: 100 });
    expect([segunda[0]!.valorOriginalDevolvido, segunda[0]!.acrescimoDevolvido, segunda[0]!.tarifaNaoRecuperada]).toEqual([60, 3.16, 3.16]);
  });

  it("múltiplas formas: rateio pelo saldo de cada pagamento (maiores restos), soma exata, cada um com seu acréscimo", () => {
    const pagamentos = [dinheiro(71), credito6x(100)];
    // devolução de 85,50 entre 71 e 100 (171): 35,50 + 50,00 → arredondado pelos maiores restos.
    const estornos = calcularEstornos({ tipo: "parcial", pagamentos, anteriores: new Map(), valorDosItensDevolvidos: 85.5, valorPago: 171 });
    const soma = estornos.reduce((s, e) => s + Math.round(e.valorOriginalDevolvido * 100), 0);
    expect(soma).toBe(8550);
    expect(estornos.map((e) => [e.forma, e.valorOriginalDevolvido, e.acrescimoDevolvido])).toEqual([
      ["DINHEIRO", 35.5, 0],
      ["CARTAO_DE_CREDITO", 50, 2.63],
    ]);
    // integral: cada pagamento devolve o próprio saldo; o acréscimo só no cartão.
    const integral = calcularEstornos({ tipo: "integral", pagamentos, anteriores: acumular(new Map(), estornos), valorDosItensDevolvidos: 0, valorPago: 171 });
    expect(integral.map((e) => [e.forma, e.valorOriginalDevolvido, e.acrescimoDevolvido, e.valorDevolvidoCliente])).toEqual([
      ["DINHEIRO", 35.5, 0, 35.5],
      ["CARTAO_DE_CREDITO", 50, 2.63, 52.63],
    ]);
  });

  it("nunca devolve mais do que foi recebido: fiado parcialmente pago devolve só o pago", () => {
    const estornos = calcularEstornos({ tipo: "parcial", pagamentos: [dinheiro(30)], anteriores: new Map(), valorDosItensDevolvidos: 80, valorPago: 30 });
    expect(estornos.map((e) => e.valorOriginalDevolvido)).toEqual([30]);
    expect(calcularEstornos({ tipo: "parcial", pagamentos: [], anteriores: new Map(), valorDosItensDevolvidos: 80, valorPago: 0 })).toEqual([]);
  });

  it("dados insuficientes para um rateio seguro: erro explícito, nunca valores inventados", () => {
    expect(() =>
      calcularEstornos({ tipo: "integral", pagamentos: [dinheiro(50)], anteriores: new Map(), valorDosItensDevolvidos: 100, valorPago: 100 }),
    ).toThrow(RateioInseguroErro);
  });

  it("maiores restos: determinístico, soma exata, nunca passa do saldo, empate pela ordem", () => {
    expect(ratearPorMaioresRestos(100, [1, 1, 1])).toEqual([1, 1, 1]);
    expect(ratearPorMaioresRestos(2, [1, 1, 1])).toEqual([1, 1, 0]);
    expect(ratearPorMaioresRestos(1000, [333, 333, 334])).toEqual([333, 333, 334]);
    // 166,5 / 166,5 / 167 → pisos 166+166+167 = 499; o centavo restante vai ao primeiro dos restos empatados.
    expect(ratearPorMaioresRestos(500, [333, 333, 334])).toEqual([167, 166, 167]);
    const r = ratearPorMaioresRestos(500, [333, 333, 334]);
    expect(r.reduce((s, x) => s + x, 0)).toBe(500);
    r.forEach((x, i) => expect(x).toBeLessThanOrEqual([333, 333, 334][i]!));
    expect(ratearPorMaioresRestos(0, [10, 20])).toEqual([0, 0]);
  });
});
