import { describe, expect, it } from "bun:test";
import { estornosPorPagamento, montarRelatorioTarifas, type PagamentoParaRelatorioTarifas } from "./relatorio-tarifas.js";

/** Item 4 — agregação do relatório de tarifas a partir dos snapshots (pura). */
describe("montarRelatorioTarifas (Item 4)", () => {
  const inicio = new Date("2026-12-01T03:00:00.000Z");
  const fim = new Date("2027-01-01T03:00:00.000Z");
  const dentro = new Date("2026-12-15T15:00:00.000Z");

  const pagamentos: PagamentoParaRelatorioTarifas[] = [
    // crédito 6x com repasse (Item 4)
    {
      dataPagamento: dentro,
      tarifaAplicada: {
        adquirenteId: "a1", adquirenteNome: "Stone", modalidade: "credito", bandeira: "VISA",
        valorOriginal: 100, acrescimo: 5.26, valorBruto: 105.26, valorTarifa: 5.26, valorLiquido: 100, responsavel: "CLIENTE",
      },
    },
    // crédito 2x absorvido, sem bandeira registrada
    {
      dataPagamento: dentro,
      tarifaAplicada: {
        adquirenteId: "a1", adquirenteNome: "Stone", modalidade: "credito", bandeira: null,
        valorOriginal: 200, acrescimo: 0, valorBruto: 200, valorTarifa: 8, valorLiquido: 192, responsavel: "LOJA",
      },
    },
    // PIX fixo em outra adquirente
    {
      dataPagamento: dentro,
      tarifaAplicada: {
        adquirenteId: "a2", adquirenteNome: "Rede", modalidade: "pix", bandeira: null,
        valorOriginal: 50, acrescimo: 0, valorBruto: 50, valorTarifa: 0.5, valorLiquido: 49.5, responsavel: "LOJA",
      },
    },
    // snapshot ANTERIOR ao Item 4 (sem original/acréscimo/responsável) → loja absorve
    {
      dataPagamento: dentro,
      tarifaAplicada: { adquirenteId: "a2", adquirenteNome: "Rede", modalidade: "debito", valorBruto: 100, valorTarifa: 1.99, valorLiquido: 98.01 },
    },
    // fora do período e sem snapshot: ignorados
    { dataPagamento: new Date("2026-11-30T12:00:00.000Z"), tarifaAplicada: { adquirenteId: "a1", adquirenteNome: "Stone", modalidade: "debito", valorBruto: 999, valorTarifa: 9, valorLiquido: 990 } },
    { dataPagamento: dentro, tarifaAplicada: null },
  ];

  it("resumo: processado, tarifas, acréscimos, líquido estimado, absorvidas × repassadas (em centavos)", () => {
    const r = montarRelatorioTarifas(pagamentos, inicio, fim);
    expect(r.resumo).toEqual({
      pagamentos: 4,
      valorOriginal: 450,
      valorProcessado: 455.26,
      tarifas: 15.75,
      acrescimos: 5.26,
      liquidoEstimado: 439.51,
      tarifasAbsorvidas: 10.49,
      tarifasRepassadas: 5.26,
      valorOriginalDevolvido: 0,
      acrescimosDevolvidos: 0,
      acrescimosRetidos: 5.26,
      tarifasRecuperadas: 0,
      tarifasNaoRecuperadas: 0,
    });
  });

  it("agrupado por adquirente, modalidade e bandeira (cartões; sem bandeira = 'Não registrada'; PIX fora das bandeiras)", () => {
    const r = montarRelatorioTarifas(pagamentos, inicio, fim);
    expect(r.porAdquirente.map((l) => [l.rotulo, l.pagamentos, l.tarifas])).toEqual([
      ["Stone", 2, 13.26],
      ["Rede", 2, 2.49],
    ]);
    expect(r.porModalidade.map((l) => [l.chave, l.rotulo, l.valorProcessado])).toEqual([
      ["credito", "Crédito", 305.26],
      ["debito", "Débito", 100],
      ["pix", "PIX", 50],
    ]);
    expect(r.porBandeira.map((l) => [l.chave, l.rotulo, l.pagamentos])).toEqual([
      ["NAO_REGISTRADA", "Não registrada", 2],
      ["VISA", "Visa", 1],
    ]);
  });

  it("sem pagamentos tarifados: tudo zerado, listas vazias", () => {
    const r = montarRelatorioTarifas([], inicio, fim);
    expect(r.resumo.pagamentos).toBe(0);
    expect(r.resumo.tarifas).toBe(0);
    expect(r.porAdquirente).toEqual([]);
  });

  it("PIX sem adquirente (isento): entra no bruto e no líquido, sem tarifa, agrupado em 'Sem adquirente'", () => {
    const r = montarRelatorioTarifas(
      [
        {
          dataPagamento: dentro,
          tarifaAplicada: { adquirenteId: null, adquirenteNome: null, modalidade: "pix", valorOriginal: 80, acrescimo: 0, valorBruto: 80, valorTarifa: 0, valorLiquido: 80, responsavel: "LOJA" },
        },
      ],
      inicio,
      fim,
    );
    expect(r.resumo).toMatchObject({ pagamentos: 1, valorProcessado: 80, liquidoEstimado: 80, tarifas: 0 });
    expect(r.porAdquirente.map((l) => [l.chave, l.rotulo])).toEqual([["SEM_ADQUIRENTE", "Sem adquirente"]]);
    expect(r.porBandeira).toEqual([]);
  });

  it("venda cancelada / devolução parcial: a tarifa original fica; acréscimo devolvido, retido e tarifa não recuperada ao lado", () => {
    const estornos = estornosPorPagamento([
      { estornos: [{ pagamentoId: "p1", valorOriginalDevolvido: 40, acrescimoDevolvido: 2.1, tarifaNaoRecuperada: 2.1, tarifaRecuperada: 0 }] },
      { estornos: [{ pagamentoId: "p1", valorOriginalDevolvido: 60, acrescimoDevolvido: 3.16, tarifaNaoRecuperada: 3.16, tarifaRecuperada: 0 }] },
    ]);
    const r = montarRelatorioTarifas([{ ...pagamentos[0]!, estornos: estornos.get("p1") ?? null }], inicio, fim);
    expect(r.resumo).toMatchObject({
      pagamentos: 1,
      tarifas: 5.26,
      acrescimos: 5.26,
      valorOriginalDevolvido: 100,
      acrescimosDevolvidos: 5.26,
      acrescimosRetidos: 0,
      tarifasNaoRecuperadas: 5.26,
      tarifasRecuperadas: 0,
    });
    expect(r.porAdquirente[0]).toMatchObject({ chave: "a1", acrescimosDevolvidos: 5.26, tarifasNaoRecuperadas: 5.26 });
    expect(r.porBandeira[0]).toMatchObject({ chave: "VISA", valorOriginalDevolvido: 100 });
  });
});