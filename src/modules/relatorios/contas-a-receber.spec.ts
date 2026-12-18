import { describe, expect, it } from "bun:test";
import type { VendaDocument } from "../vendas/schemas/venda.schema.js";
import { montarContasAReceber } from "./contas-a-receber.js";

/** Fase 8.6 (C-13) — dados sintéticos; datas em UTC com o dia civil de Brasília (UTC−3) explicado em cada caso. */
type Parcela = { numero: number; total: number; vencimento: Date; valor: number; valorRecebido: number; pagoEm: Date | null };
function venda(id: string, cliente: string | null, parcelas: Parcela[], status = "em_pagamento"): VendaDocument {
  return {
    id,
    codigo: `VENDA-${id}`,
    dataVenda: new Date("2026-11-01T12:00:00Z"),
    clienteId: cliente ? `cli-${cliente}` : null,
    clienteNome: cliente ?? "Consumidor final",
    status,
    parcelas,
  } as unknown as VendaDocument;
}
const p = (numero: number, total: number, vencimento: string, valor: number, valorRecebido = 0, pago = false): Parcela => ({
  numero,
  total,
  vencimento: new Date(vencimento),
  valor,
  valorRecebido,
  pagoEm: pago ? new Date(vencimento) : null,
});

// "Agora" = 17/12/2026 01:30 em Brasília (= 17/12 04:30 UTC): o dia civil de hoje é 17/12.
const AGORA = new Date("2026-12-17T04:30:00Z");

describe("Fase 8.6 (C-13) — contas a receber", () => {
  it("vencida = vencimento antes do início de HOJE em Brasília; vence hoje ainda não está vencida; dias de atraso por dia civil", () => {
    const r = montarContasAReceber(
      [
        venda("1", "ana", [
          p(1, 3, "2026-12-16T15:00:00Z", 100), // 16/12 em Brasília → vencida há 1 dia
          p(2, 3, "2026-12-17T03:30:00Z", 100), // 17/12 00:30 em Brasília → vence HOJE (não vencida)
          p(3, 3, "2027-01-16T15:00:00Z", 100), // futuro
        ]),
      ],
      AGORA,
    );
    const parcelas = r.clientes[0]!.vendas[0]!.parcelas;
    expect(parcelas.map((x) => [x.numero, x.vencida, x.diasEmAtraso])).toEqual([
      [1, true, 1],
      [2, false, 0],
      [3, false, 0],
    ]);
    expect(r.resumo).toEqual({ totalEmAberto: 300, totalVencido: 100, clientes: 1, parcelasEmAberto: 3, parcelasVencidas: 1 });
  });

  it("saldo considera o recebido parcial; parcelas quitadas e vendas canceladas ficam de fora", () => {
    const r = montarContasAReceber(
      [
        venda("1", "ana", [p(1, 2, "2026-12-01T15:00:00Z", 50, 50, true), p(2, 2, "2026-12-10T15:00:00Z", 50, 20)]),
        venda("2", "ana", [p(1, 1, "2026-12-01T15:00:00Z", 80)], "cancelada"),
      ],
      AGORA,
    );
    expect(r.clientes).toHaveLength(1);
    const cliente = r.clientes[0]!;
    expect(cliente.vendas.map((v) => v.vendaId)).toEqual(["1"]);
    expect(cliente.vendas[0]!.parcelas).toEqual([
      expect.objectContaining({ numero: 2, saldo: 30, valorRecebido: 20, situacao: "parcial", vencida: true }),
    ]);
    expect(cliente).toMatchObject({ totalEmAberto: 30, totalVencido: 30, parcelasEmAberto: 1, parcelasVencidas: 1 });
  });

  it("agrupa por cliente, soma em centavos (sem erro de ponto flutuante) e ordena: maior vencido primeiro, depois o vencimento mais próximo", () => {
    const r = montarContasAReceber(
      [
        venda("1", "bia", [p(1, 1, "2027-01-05T15:00:00Z", 0.1)]),
        venda("2", "bia", [p(1, 1, "2027-01-02T15:00:00Z", 0.2)]),
        venda("3", "ana", [p(1, 1, "2026-12-01T15:00:00Z", 10)]),
        venda("4", "caio", [p(1, 1, "2026-12-05T15:00:00Z", 40)]),
      ],
      AGORA,
    );
    expect(r.clientes.map((c) => c.clienteNome)).toEqual(["caio", "ana", "bia"]);
    const bia = r.clientes[2]!;
    expect(bia.totalEmAberto).toBe(0.3);
    expect(bia.proximoVencimento?.toISOString()).toBe("2027-01-02T15:00:00.000Z");
    expect(r.resumo.totalEmAberto).toBe(50.3);
    expect(r.resumo.totalVencido).toBe(50);
  });

  it("sem FIADO em aberto: resumo zerado e lista vazia", () => {
    expect(montarContasAReceber([], AGORA)).toEqual({
      geradoEm: AGORA.toISOString(),
      resumo: { totalEmAberto: 0, totalVencido: 0, clientes: 0, parcelasEmAberto: 0, parcelasVencidas: 0 },
      clientes: [],
    });
  });
});
