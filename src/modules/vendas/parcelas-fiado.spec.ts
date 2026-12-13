import { describe, expect, it } from "bun:test";
import {
  anotarParcelasSerializadas,
  baixaDestaParcela,
  distribuirRecebimento,
  saldoDaParcela,
  saldoDasParcelas,
  situacaoDaParcela,
} from "./parcelas-fiado.js";

/** Correção D2 — distribuição dos recebimentos entre as parcelas do FIADO (unitário, sem banco). */
function parcelas(valores: number[], vencimentos?: number[]) {
  return valores.map((valor, i) => ({
    numero: i + 1,
    total: valores.length,
    valor,
    vencimento: new Date(Date.UTC(2027, 0, 1 + (vencimentos?.[i] ?? i * 30))),
    pagoEm: null as Date | null,
    formaPagamento: null as string | null,
    valorRecebido: 0,
    recebimentos: [] as Array<{ pagamentoId: string; valor: number; data: Date; forma: string; origem: string }>,
  }));
}
const registro = { pagamentoId: "pg-1", data: new Date("2027-02-01T12:00:00Z"), forma: "PIX" };

describe("distribuirRecebimento", () => {
  it("quita a mais antiga antes de passar à seguinte; o resto abate parcialmente", () => {
    const ps = parcelas([100, 100, 100]);
    const aplicacoes = distribuirRecebimento(ps, 150, registro);
    expect(aplicacoes).toEqual([
      { numero: 1, valor: 100, quitou: true },
      { numero: 2, valor: 50, quitou: false },
    ]);
    expect(ps.map(saldoDaParcela)).toEqual([0, 50, 100]);
    expect(ps[0]!.pagoEm).toEqual(registro.data);
    expect(ps[0]!.formaPagamento).toBe("PIX");
    expect(ps[1]!.pagoEm).toBeNull();
    expect(ps[1]!.recebimentos).toEqual([{ ...registro, valor: 50, origem: "recebimento" }]);
  });

  it("ordem: vencimento mais antigo primeiro; empate pelo número", () => {
    const ps = parcelas([100, 100, 100], [0, 60, 0]); // 1 e 3 vencem juntas; a 2 por último
    distribuirRecebimento(ps, 150, registro);
    expect(ps.map(saldoDaParcela)).toEqual([0, 100, 50]);
  });

  it("centavos: 100 em 3 (33,33 / 33,33 / 33,34) recebido em pedaços quebrados fecha exato", () => {
    const ps = parcelas([33.33, 33.33, 33.34]);
    distribuirRecebimento(ps, 0.01, registro);
    distribuirRecebimento(ps, 66.65, { ...registro, pagamentoId: "pg-2" });
    expect(ps.map(saldoDaParcela)).toEqual([0, 0, 33.34]);
    distribuirRecebimento(ps, 33.34, { ...registro, pagamentoId: "pg-3" });
    expect(saldoDasParcelas(ps)).toBe(0);
    expect(ps.every((p) => p.pagoEm)).toBe(true);
  });

  it("recusa distribuir mais do que o saldo das parcelas (erro de programação — o serviço já impede)", () => {
    expect(() => distribuirRecebimento(parcelas([50, 50]), 100.01, registro)).toThrow();
  });

  it("venda sem parcelas: nada a distribuir", () => {
    expect(distribuirRecebimento([], 10, registro)).toEqual([]);
  });
});

describe("saldo, situação, baixa e serialização", () => {
  it("parcela com pagoEm está quitada mesmo sem trilha (saldo 0)", () => {
    expect(saldoDaParcela({ valor: 100, pagoEm: new Date(), valorRecebido: 0 })).toBe(0);
  });

  it("situação: aberta, parcial, quitada e cancelada", () => {
    expect(situacaoDaParcela({ valor: 100, pagoEm: null, valorRecebido: 0 }, false)).toBe("aberta");
    expect(situacaoDaParcela({ valor: 100, pagoEm: null, valorRecebido: 40 }, false)).toBe("parcial");
    expect(situacaoDaParcela({ valor: 100, pagoEm: new Date(), valorRecebido: 100 }, false)).toBe("quitada");
    expect(situacaoDaParcela({ valor: 100, pagoEm: null, valorRecebido: 40 }, true)).toBe("cancelada");
    expect(situacaoDaParcela({ valor: 100, pagoEm: new Date(), valorRecebido: 100 }, true)).toBe("quitada");
  });

  it("baixaDestaParcela só reconhece a baixa registrada NA trilha desta parcela", () => {
    const parcela = { recebimentos: [{ pagamentoId: "a", origem: "recebimento" }, { pagamentoId: "b", origem: "baixa" }] };
    expect(baixaDestaParcela(parcela, { _id: "b" })).toBe(true);
    expect(baixaDestaParcela(parcela, { _id: "a" })).toBe(false);
    expect(baixaDestaParcela(parcela, { _id: "c" })).toBe(false);
  });

  it("serialização acrescenta saldo e situação a cada parcela", () => {
    const ret: Record<string, unknown> = {
      parcelas: [
        { valor: 100, valorRecebido: 100, pagoEm: new Date(), recebimentos: [] },
        { valor: 100, valorRecebido: 50, pagoEm: null, recebimentos: [] },
        { valor: 100, pagoEm: null },
      ],
    };
    anotarParcelasSerializadas(ret, "em_pagamento");
    expect((ret["parcelas"] as Array<Record<string, unknown>>).map((p) => [p["valorRecebido"], p["saldo"], p["situacao"], (p["recebimentos"] as unknown[]).length])).toEqual([
      [100, 0, "quitada", 0],
      [50, 50, "parcial", 0],
      [0, 100, "aberta", 0],
    ]);
  });
});
