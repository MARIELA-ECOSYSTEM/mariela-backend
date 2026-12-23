import { describe, expect, it } from "bun:test";
import { precoEfetivo } from "./precos.util.js";

describe("precoEfetivo", () => {
  it("usa o preço de venda quando não há promoção", () => {
    expect(precoEfetivo({ precoVenda: 100, ehPromocao: false, precoPromocional: null })).toBe(100);
  });

  it("usa o preço promocional quando a promoção está ativa", () => {
    expect(precoEfetivo({ precoVenda: 100, ehPromocao: true, precoPromocional: 79.9 })).toBe(79.9);
  });

  it("ignora precoPromocional nulo mesmo com ehPromocao true", () => {
    expect(precoEfetivo({ precoVenda: 100, ehPromocao: true, precoPromocional: null })).toBe(100);
  });
});
