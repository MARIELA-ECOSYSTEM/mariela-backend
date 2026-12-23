import { describe, expect, it } from "bun:test";
import { acumularLinha, contadoresVazios, situacaoDe } from "./contadores-estoque.js";

describe("contadores de estoque (ledger → adquirida/vendida/devolvida/saídas)", () => {
  it("aquisição 10, venda 3: adquirida 10, vendida 3, esperado 7, parcialmente vendido", () => {
    const c = contadoresVazios();
    acumularLinha(c, { tipo: "entrada", origem: "aquisicao", quantidade: 10 });
    acumularLinha(c, { tipo: "saida", origem: "venda", quantidade: 3 });
    expect(c).toMatchObject({ adquirida: 10, vendida: 3, devolvida: 0, vendidaLiquida: 3, esperado: 7 });
    expect(situacaoDe(7, c)).toBe("parcialmente_vendido");
  });
  it("devolução (cancelamento) não é aquisição nem abertura — ajuste A-2", () => {
    const c = contadoresVazios();
    acumularLinha(c, { tipo: "entrada", origem: "aquisicao", quantidade: 2 });
    acumularLinha(c, { tipo: "saida", origem: "venda", quantidade: 2 });
    acumularLinha(c, { tipo: "entrada", origem: "cancelamento", quantidade: 1 });
    expect(c).toMatchObject({ adquirida: 2, vendida: 2, devolvida: 1, vendidaLiquida: 1, esperado: 1 });
  });
  it("ajuste de aquisição com sinal; abertura e cadastro antigo contam como adquirida; manuais são outras", () => {
    const c = contadoresVazios();
    acumularLinha(c, { tipo: "entrada", origem: "aquisicao", quantidade: 10 });
    acumularLinha(c, { tipo: "saida", origem: "aquisicao_ajuste", quantidade: 2 });
    acumularLinha(c, { tipo: "entrada", origem: "cadastro", quantidade: 1 });
    acumularLinha(c, { tipo: "entrada", origem: "abertura", quantidade: 1 });
    acumularLinha(c, { tipo: "entrada", origem: "manual", quantidade: 3 });
    acumularLinha(c, { tipo: "saida", origem: null, quantidade: 1 });
    expect(c).toMatchObject({ adquirida: 10, outrasEntradas: 3, outrasSaidas: 1, esperado: 12 });
  });
  it("situação: zerado, em estoque", () => {
    const c = contadoresVazios();
    acumularLinha(c, { tipo: "entrada", origem: "aquisicao", quantidade: 4 });
    expect(situacaoDe(4, c)).toBe("em_estoque");
    expect(situacaoDe(0, c)).toBe("zerado");
  });
});
