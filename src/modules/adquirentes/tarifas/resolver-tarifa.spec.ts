import { describe, expect, it } from "bun:test";
import { ApiException } from "../../../common/exceptions/api.exception.js";
import { BANDEIRAS, type Bandeira } from "../adquirentes.constants.js";
import { calcularTarifa, haRepasseAoCliente, selecionarTarifaCartao, type AdquirenteParaTarifa } from "./resolver-tarifa.js";

/** Item 4 — seleção da tarifa (específica → padrão → recusa) e cálculo completo do snapshot (puro, sem banco). */
function adquirente(extra: Partial<AdquirenteParaTarifa> = {}): AdquirenteParaTarifa {
  return { id: "adq-1", nome: "Adquirente Teste", tabelaTarifas: [], versaoTabela: 3, ...extra };
}

function mensagem(fn: () => unknown): string {
  try {
    fn();
  } catch (erro) {
    expect(erro).toBeInstanceOf(ApiException);
    return (erro as ApiException).errors[0]?.message ?? "";
  }
  throw new Error("esperava ApiException");
}

describe("resolver-tarifa (Item 4)", () => {
  describe("seleção da tarifa de cartão", () => {
    const tabela = adquirente({
      tabelaTarifas: [
        { modalidade: "credito", bandeira: null, parcelas: 2, percentual: 4 },
        { modalidade: "credito", bandeira: "ELO", parcelas: 2, percentual: 4.5 },
        { modalidade: "credito", bandeira: "AMERICAN_EXPRESS", parcelas: 5, percentual: 6 },
        { modalidade: "debito", parcelas: 1, percentual: 1.2 }, // linha anterior ao Item 4 (sem `bandeira`) = padrão
      ],
    });

    it("prioridade: específica da bandeira > padrão; padrão vale para qualquer bandeira sem específica", () => {
      expect(selecionarTarifaCartao(tabela, "credito", "ELO", 2)).toEqual({ percentual: 4.5, origem: "ESPECIFICA" });
      for (const bandeira of ["VISA", "MASTERCARD", "HIPERCARD", "AMERICAN_EXPRESS"] as Bandeira[]) {
        expect(selecionarTarifaCartao(tabela, "credito", bandeira, 2)).toEqual({ percentual: 4, origem: "PADRAO" });
      }
      expect(selecionarTarifaCartao(tabela, "credito", null, 2)).toEqual({ percentual: 4, origem: "PADRAO" });
      expect(selecionarTarifaCartao(tabela, "debito", "VISA", 1)).toEqual({ percentual: 1.2, origem: "PADRAO" });
    });

    it("sem específica E sem padrão → null (nunca tarifa zero implícita)", () => {
      expect(selecionarTarifaCartao(tabela, "credito", "VISA", 5)).toBeNull();
      expect(selecionarTarifaCartao(tabela, "credito", null, 5)).toBeNull();
      expect(selecionarTarifaCartao(tabela, "credito", "AMERICAN_EXPRESS", 5)).toEqual({ percentual: 6, origem: "ESPECIFICA" });
      expect(selecionarTarifaCartao(tabela, "credito", "ELO", 3)).toBeNull();
    });
  });

  describe("cartões", () => {
    it("débito 1x e crédito de 1x a 12x: até 3x a loja absorve; de 4x a 12x o cliente paga o acréscimo (gross-up)", () => {
      const tabelaTarifas = [
        { modalidade: "debito" as const, bandeira: null, parcelas: 1, percentual: 2 },
        ...Array.from({ length: 12 }, (_, i) => ({ modalidade: "credito" as const, bandeira: null, parcelas: i + 1, percentual: 5 })),
      ];
      const adq = adquirente({ tabelaTarifas });

      const debito = calcularTarifa({ modalidade: "debito", adquirente: adq, bandeira: "VISA", parcelas: 1, valorOriginal: 100 });
      expect(debito).toMatchObject({ acrescimo: 0, valorCobrado: 100, valorBruto: 100, valorTarifa: 2, valorLiquido: 98, responsavel: "LOJA" });

      for (let parcelas = 1; parcelas <= 12; parcelas += 1) {
        const r = calcularTarifa({ modalidade: "credito", adquirente: adq, bandeira: "MASTERCARD", parcelas, valorOriginal: 100 });
        expect(haRepasseAoCliente("credito", parcelas)).toBe(parcelas > 3);
        if (parcelas <= 3) {
          expect(r).toMatchObject({ valorOriginal: 100, acrescimo: 0, valorCobrado: 100, valorTarifa: 5, valorLiquido: 95, responsavel: "LOJA" });
        } else {
          expect(r).toMatchObject({ valorOriginal: 100, acrescimo: 5.26, valorCobrado: 105.26, valorBruto: 105.26, valorTarifa: 5.26, valorLiquido: 100, responsavel: "CLIENTE" });
        }
      }
    });

    it("snapshot completo: bandeira, origem, tipo, percentual, versão e adquirente", () => {
      const adq = adquirente({ tabelaTarifas: [{ modalidade: "credito", bandeira: "VISA", parcelas: 6, percentual: 7.99 }] });
      expect(calcularTarifa({ modalidade: "credito", adquirente: adq, bandeira: "VISA", parcelas: 6, valorOriginal: 1200 })).toEqual({
        modalidade: "credito",
        adquirenteId: "adq-1",
        adquirenteNome: "Adquirente Teste",
        bandeira: "VISA",
        parcelas: 6,
        origemConfiguracao: "ESPECIFICA",
        tipoTarifa: "PERCENTUAL",
        percentual: 7.99,
        valorFixo: null,
        valorOriginal: 1200,
        acrescimo: 104.21,
        valorCobrado: 1304.21,
        valorBruto: 1304.21,
        valorTarifa: 104.21,
        valorLiquido: 1200,
        responsavel: "CLIENTE",
        versaoTabela: 3,
      });
    });

    it("percentual 0 (sem acréscimo, mesmo acima de 3x) e 100% (até 3x: líquido zero; acima de 3x: repasse inviável)", () => {
      const adq = adquirente({
        tabelaTarifas: [
          { modalidade: "credito", bandeira: null, parcelas: 2, percentual: 100 },
          { modalidade: "credito", bandeira: null, parcelas: 6, percentual: 0 },
          { modalidade: "credito", bandeira: null, parcelas: 7, percentual: 100 },
        ],
      });
      expect(calcularTarifa({ modalidade: "credito", adquirente: adq, parcelas: 6, valorOriginal: 100 })).toMatchObject({ acrescimo: 0, valorTarifa: 0, valorLiquido: 100 });
      expect(calcularTarifa({ modalidade: "credito", adquirente: adq, parcelas: 2, valorOriginal: 100 })).toMatchObject({ valorTarifa: 100, valorLiquido: 0 });
      expect(mensagem(() => calcularTarifa({ modalidade: "credito", adquirente: adq, parcelas: 7, valorOriginal: 100 }))).toContain("100%");
    });

    it("recusas explícitas: configuração inexistente, bandeira fora da lista fixa", () => {
      const adq = adquirente({ tabelaTarifas: [{ modalidade: "credito", bandeira: "ELO", parcelas: 2, percentual: 3 }] });
      expect(mensagem(() => calcularTarifa({ modalidade: "credito", adquirente: adq, bandeira: "VISA", parcelas: 2, valorOriginal: 10 }))).toBe(
        "Crédito em 2x não está configurado para esta adquirente.",
      );
      expect(mensagem(() => calcularTarifa({ modalidade: "debito", adquirente: adq, parcelas: 1, valorOriginal: 10 }))).toBe(
        "Pagamento no débito não está configurado para esta adquirente.",
      );
      expect(mensagem(() => calcularTarifa({ modalidade: "credito", adquirente: adq, bandeira: "DINERS", parcelas: 2, valorOriginal: 10 }))).toContain("Bandeira inválida");
      expect(BANDEIRAS).toHaveLength(5);
    });
  });

  describe("PIX", () => {
    it("ISENTO (configurado ou ausente): tarifa 0 registrada explicitamente", () => {
      for (const adq of [adquirente(), adquirente({ pix: null }), adquirente({ pix: { tipo: "ISENTO" } })]) {
        expect(calcularTarifa({ modalidade: "pix", adquirente: adq, parcelas: 1, valorOriginal: 80 })).toMatchObject({
          modalidade: "pix",
          tipoTarifa: "ISENTO",
          origemConfiguracao: "PIX",
          percentual: null,
          valorFixo: null,
          valorTarifa: 0,
          valorLiquido: 80,
          acrescimo: 0,
          valorCobrado: 80,
          responsavel: "LOJA",
        });
      }
    });

    it("PERCENTUAL sobre o bruto (meio para cima)", () => {
      const adq = adquirente({ pix: { tipo: "PERCENTUAL", percentual: 0.99, valorFixo: null } });
      expect(calcularTarifa({ modalidade: "pix", adquirente: adq, parcelas: 1, valorOriginal: 150 })).toMatchObject({
        tipoTarifa: "PERCENTUAL",
        percentual: 0.99,
        valorTarifa: 1.49, // 148,5 centavos → 149
        valorLiquido: 148.51,
      });
    });

    it("FIXO: uma única vez por transação (nunca por parcela) e limitado ao bruto", () => {
      const adq = adquirente({ pix: { tipo: "FIXO", percentual: null, valorFixo: 0.5 } });
      expect(calcularTarifa({ modalidade: "pix", adquirente: adq, parcelas: 1, valorOriginal: 1000 })).toMatchObject({
        tipoTarifa: "FIXO",
        valorFixo: 0.5,
        percentual: null,
        valorTarifa: 0.5,
        valorLiquido: 999.5,
      });
      expect(calcularTarifa({ modalidade: "pix", adquirente: adq, parcelas: 1, valorOriginal: 0.3 })).toMatchObject({ valorTarifa: 0.3, valorLiquido: 0 });
    });

    it("bandeira no PIX é recusada", () => {
      expect(mensagem(() => calcularTarifa({ modalidade: "pix", adquirente: adquirente(), bandeira: "VISA", parcelas: 1, valorOriginal: 10 }))).toContain("PIX");
    });
  });
});
