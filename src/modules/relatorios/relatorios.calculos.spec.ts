import { describe, expect, it } from "bun:test";
import { giro, percentual, realizadoDoItem, resultadoBruto, valoresDeEstoque, type ItemVendaParaRelatorio } from "./relatorios.calculos.js";

const item = (extra: Partial<ItemVendaParaRelatorio>): ItemVendaParaRelatorio => ({
  produtoId: "p",
  codProduto: "PROD-0001",
  nome: "Conjunto",
  categoria: "Conjunto",
  quantidade: 2,
  quantidadeDevolvida: 0,
  subtotal: 312,
  receitaLiquida: 300,
  custoUnitario: 60,
  custoClassificacao: "real",
  ...extra,
});

describe("cálculos dos relatórios", () => {
  it("receita realizada usa a receita líquida (desconto rateado) e desconta devoluções proporcionalmente", () => {
    expect(realizadoDoItem(item({}))).toMatchObject({ pecas: 2, receitaC: 30000, custoC: 12000, classificacao: "real" });
    expect(realizadoDoItem(item({ quantidadeDevolvida: 1 }))).toMatchObject({ pecas: 1, receitaC: 15000, custoC: 6000 });
    expect(realizadoDoItem(item({ receitaLiquida: null }))).toMatchObject({ receitaC: 31200 });
  });

  it("resultado bruto só com custo REAL; estimado e sem custo separados (nunca somados)", () => {
    const r = resultadoBruto([
      item({}),
      item({ custoClassificacao: "estimado", custoUnitario: 50, receitaLiquida: 240 }),
      item({ custoClassificacao: null, custoUnitario: null, receitaLiquida: 100, quantidade: 1 }),
    ]);
    expect(r.custoReal).toEqual({ pecas: 2, receita: 300, custo: 120, resultadoBruto: 180 });
    expect(r.custoEstimado).toEqual({ pecas: 2, receita: 240, custoEstimado: 100 });
    expect(r.semCusto).toEqual({ pecas: 1, receita: 100 });
  });

  it("valor de estoque: real, estimado e sem custo separados; potencial pelo preço vigente", () => {
    const v = valoresDeEstoque([
      { quantidadeTotal: 3, precoVendaEfetivo: 156, custoUnitario: 60, custoClassificacao: "real" },
      { quantidadeTotal: 2, precoVendaEfetivo: 120, custoUnitario: 50, custoClassificacao: "estimado" },
      { quantidadeTotal: 1, precoVendaEfetivo: 99.9, custoUnitario: null, custoClassificacao: "desconhecido" },
      { quantidadeTotal: 0, precoVendaEfetivo: 10, custoUnitario: 5, custoClassificacao: "real" },
    ]);
    expect(v).toEqual({ pecas: 6, pecasCustoReal: 3, valorCustoReal: 180, pecasCustoEstimado: 2, valorCustoEstimado: 100, pecasSemCusto: 1, valorVendaPotencial: 807.9 });
  });

  it("percentual e giro aproximado", () => {
    expect(percentual(3, 10)).toBe(30);
    expect(percentual(1, 0)).toBe(0);
    // saldo atual 7; no período entraram 10 e saíram 3 → início 0; médio 3,5 → 3 ÷ 3,5 = 0,86
    expect(giro(3, 7, 10, 3)).toBe(0.86);
    expect(giro(0, 0, 0, 0)).toBe(0);
  });
});
