import { describe, expect, it } from "bun:test";
import {
  custoEstimadoPorPreco,
  divMeioParaCima,
  ErroFormacaoPreco,
  formarPreco,
  paraCentavos,
  somarReais,
} from "./formacao-preco.util.js";

function erroDe(fn: () => unknown): ErroFormacaoPreco {
  try {
    fn();
  } catch (erro) {
    if (erro instanceof ErroFormacaoPreco) return erro;
    throw erro;
  }
  throw new Error("esperava ErroFormacaoPreco");
}

describe("divMeioParaCima", () => {
  it("arredonda meio para cima exatamente", () => {
    expect(divMeioParaCima(5, 10)).toBe(1); // 0,5 → 1
    expect(divMeioParaCima(4, 10)).toBe(0);
    expect(divMeioParaCima(15, 10)).toBe(2); // 1,5 → 2
    expect(divMeioParaCima(14999, 10000)).toBe(1);
    expect(divMeioParaCima(0, 7)).toBe(0);
  });
  it("recusa entradas inválidas", () => {
    expect(() => divMeioParaCima(-1, 2)).toThrow(RangeError);
    expect(() => divMeioParaCima(1, 0)).toThrow(RangeError);
    expect(() => divMeioParaCima(1.5, 2)).toThrow(RangeError);
  });
});

describe("paraCentavos", () => {
  it("converte valores com até 2 casas", () => {
    expect(paraCentavos(49.9)).toBe(4990);
    expect(paraCentavos(0.1 + 0.2)).toBe(30); // 0,30000000000000004
    expect(paraCentavos(1.005 - 0.005)).toBe(100);
  });
  it("recusa negativos, NaN e mais de 2 casas", () => {
    expect(erroDe(() => paraCentavos(-0.01)).codigo).toBe("VALOR_NEGATIVO");
    expect(erroDe(() => paraCentavos(Number.NaN)).codigo).toBe("VALOR_INVALIDO");
    expect(erroDe(() => paraCentavos(49.896)).codigo).toBe("VALOR_COM_MAIS_DE_2_CASAS");
  });
});

describe("formarPreco — Caminho A (percentual)", () => {
  const casos: [number, number, number][] = [
    [60, 100, 120],
    [60, 140, 144],
    [60, 160, 156],
    [60, 200, 180],
    [60, 260, 216],
    [60, 0, 60],
    [18, 177.2, 49.9], // 49,896 → 49,90
    [45, 166.45, 119.9], // 119,9025 → 119,90
    [67.5, 159.26, 175], // 175,0005 → 175,00
    [13, 169.2, 35], // 34,996 → 35,00
    [0.67, 50, 1.01], // 1,005 → 1,01 (Math.round(1.005*100)/100 daria 1,00)
    [0, 160, 0],
  ];
  for (const [custo, percentual, esperado] of casos) {
    it(`custo ${custo}, ${percentual}% → ${esperado}`, () => {
      const r = formarPreco({ custoUnitario: custo, modoPreco: "percentual", percentualAcrescimo: percentual, quantidade: 1 });
      expect(r.precoSugerido).toBe(esperado);
      expect(r.percentualAcrescimo).toBe(percentual);
    });
  }

  it("exemplo completo: Conjunto Bordado 60, 160%, qtd 3", () => {
    const r = formarPreco({ custoUnitario: 60, modoPreco: "percentual", percentualAcrescimo: 160, quantidade: 3 });
    expect(r).toEqual({
      custoUnitario: 60,
      modoPreco: "percentual",
      percentualAcrescimo: 160,
      precoSugerido: 156,
      quantidade: 3,
      custoTotal: 180,
      receitaPotencial: 468,
    });
  });

  it("receita usa o preço já arredondado (49,90 × 4 = 199,60)", () => {
    const r = formarPreco({ custoUnitario: 18, modoPreco: "percentual", percentualAcrescimo: 177.2, quantidade: 4 });
    expect(r.receitaPotencial).toBe(199.6);
    expect(r.custoTotal).toBe(72);
  });

  it("rejeita percentual negativo, acima do limite, com 3 casas ou ausente", () => {
    expect(erroDe(() => formarPreco({ custoUnitario: 60, modoPreco: "percentual", percentualAcrescimo: -10, quantidade: 1 })).codigo).toBe(
      "PERCENTUAL_NEGATIVO",
    );
    expect(erroDe(() => formarPreco({ custoUnitario: 60, modoPreco: "percentual", percentualAcrescimo: 1000.01, quantidade: 1 })).codigo).toBe(
      "PERCENTUAL_ACIMA_DO_LIMITE",
    );
    expect(erroDe(() => formarPreco({ custoUnitario: 60, modoPreco: "percentual", percentualAcrescimo: 177.222, quantidade: 1 })).codigo).toBe(
      "VALOR_COM_MAIS_DE_2_CASAS",
    );
    expect(erroDe(() => formarPreco({ custoUnitario: 60, modoPreco: "percentual", quantidade: 1 })).codigo).toBe("PERCENTUAL_OBRIGATORIO");
  });

  it("aceita exatamente 1000%", () => {
    expect(formarPreco({ custoUnitario: 10, modoPreco: "percentual", percentualAcrescimo: 1000, quantidade: 1 }).precoSugerido).toBe(110);
  });
});

describe("formarPreco — Caminho B (preço final)", () => {
  it("custo 18, preço 49,90 → 177,22%", () => {
    const r = formarPreco({ custoUnitario: 18, modoPreco: "preco", precoSugerido: 49.9, quantidade: 2 });
    expect(r.percentualAcrescimo).toBe(177.22);
    expect(r.precoSugerido).toBe(49.9);
    expect(r.receitaPotencial).toBe(99.8);
  });
  it("Macacão 65 → 169,90 = 161,38%; Vestido Croche 60 → 149,90 = 149,83%", () => {
    expect(formarPreco({ custoUnitario: 65, modoPreco: "preco", precoSugerido: 169.9, quantidade: 1 }).percentualAcrescimo).toBe(161.38);
    expect(formarPreco({ custoUnitario: 60, modoPreco: "preco", precoSugerido: 149.9, quantidade: 1 }).percentualAcrescimo).toBe(149.83);
  });
  it("preço igual ao custo → 0%", () => {
    expect(formarPreco({ custoUnitario: 60, modoPreco: "preco", precoSugerido: 60, quantidade: 1 }).percentualAcrescimo).toBe(0);
  });
  it("custo 0 → percentual null (sem divisão por zero)", () => {
    const r = formarPreco({ custoUnitario: 0, modoPreco: "preco", precoSugerido: 10, quantidade: 1 });
    expect(r.percentualAcrescimo).toBeNull();
    expect(r.precoSugerido).toBe(10);
  });
  it("rejeita preço abaixo do custo, negativo ou ausente", () => {
    expect(erroDe(() => formarPreco({ custoUnitario: 60, modoPreco: "preco", precoSugerido: 59.99, quantidade: 1 })).codigo).toBe(
      "PRECO_ABAIXO_DO_CUSTO",
    );
    expect(erroDe(() => formarPreco({ custoUnitario: 60, modoPreco: "preco", precoSugerido: -1, quantidade: 1 })).codigo).toBe("VALOR_NEGATIVO");
    expect(erroDe(() => formarPreco({ custoUnitario: 60, modoPreco: "preco", quantidade: 1 })).codigo).toBe("PRECO_OBRIGATORIO");
  });
  it("rejeita preço que corresponde a acréscimo acima de 1000%", () => {
    expect(erroDe(() => formarPreco({ custoUnitario: 10, modoPreco: "preco", precoSugerido: 110.01, quantidade: 1 })).codigo).toBe(
      "PERCENTUAL_ACIMA_DO_LIMITE",
    );
  });
});

describe("formarPreco — validações gerais", () => {
  it("rejeita custo negativo e com 3 casas", () => {
    expect(erroDe(() => formarPreco({ custoUnitario: -1, modoPreco: "percentual", percentualAcrescimo: 10, quantidade: 1 })).codigo).toBe(
      "VALOR_NEGATIVO",
    );
    expect(erroDe(() => formarPreco({ custoUnitario: 1.234, modoPreco: "percentual", percentualAcrescimo: 10, quantidade: 1 })).campo).toBe(
      "custoUnitario",
    );
  });
  it("rejeita quantidade inválida", () => {
    expect(erroDe(() => formarPreco({ custoUnitario: 1, modoPreco: "percentual", percentualAcrescimo: 10, quantidade: 1.5 })).campo).toBe("quantidade");
  });
});

describe("custoEstimadoPorPreco (÷ 2,4)", () => {
  it("120,00 → 50,00; 49,90 → 20,79; 29,90 → 12,46", () => {
    expect(custoEstimadoPorPreco(120)).toBe(50);
    expect(custoEstimadoPorPreco(49.9)).toBe(20.79);
    expect(custoEstimadoPorPreco(29.9)).toBe(12.46);
  });
  it("estimado × 2,4 reproduz o preço dentro de 1 centavo de arredondamento", () => {
    expect(formarPreco({ custoUnitario: custoEstimadoPorPreco(120), modoPreco: "percentual", percentualAcrescimo: 140, quantidade: 1 }).precoSugerido).toBe(
      120,
    );
  });
});

describe("somarReais", () => {
  it("soma sem erro de ponto flutuante", () => {
    expect(somarReais([4171, 800])).toBe(4971);
    expect(somarReais([0.1, 0.2])).toBe(0.3);
  });
});
