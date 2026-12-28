import { describe, expect, it } from "bun:test";
import {
  RepasseInviavelErro,
  paraCentavos,
  paraPontosBase,
  tarifaFixaCentavos,
  tarifaPercentualCentavos,
  totalComRepasseCentavos,
} from "./calculo-tarifa.js";

/** Item 4 — aritmética monetária em centavos inteiros (puro, sem banco). */
describe("calculo-tarifa (Item 4)", () => {
  it("conversões: R$ → centavos e % → pontos-base sem ruído de ponto flutuante", () => {
    expect(paraCentavos(0.29)).toBe(29);
    expect(paraCentavos(105.26)).toBe(10526);
    expect(paraCentavos(1234567.89)).toBe(123456789);
    expect(paraPontosBase(5.99)).toBe(599);
    expect(paraPontosBase(0.29)).toBe(29);
    expect(paraPontosBase(100)).toBe(10000);
  });

  it("tarifa percentual: meio para cima em centavos (0,5 centavo sobe; abaixo desce)", () => {
    expect(tarifaPercentualCentavos(10000, 349)).toBe(349); // 100 × 3,49% = 3,49
    expect(tarifaPercentualCentavos(1050, 500)).toBe(53); // 52,5 centavos → 53
    expect(tarifaPercentualCentavos(1049, 500)).toBe(52); // 52,45 → 52
    expect(tarifaPercentualCentavos(30, 500)).toBe(2); // 1,5 → 2
    expect(tarifaPercentualCentavos(100500, 100)).toBe(1005); // 1005 exatos
    expect(tarifaPercentualCentavos(10000, 0)).toBe(0);
    expect(tarifaPercentualCentavos(10000, 10000)).toBe(10000); // 100%
    expect(tarifaPercentualCentavos(0, 500)).toBe(0);
  });

  it("tarifa fixa: uma vez, limitada ao valor processado (líquido nunca negativo)", () => {
    expect(tarifaFixaCentavos(10000, 50)).toBe(50);
    expect(tarifaFixaCentavos(30, 50)).toBe(30);
    expect(tarifaFixaCentavos(10000, 0)).toBe(0);
  });

  it("gross-up: exemplo da especificação (R$ 100 a 5%) → 105,26, líquido exatamente 100; 105,25 não cobriria", () => {
    const total = totalComRepasseCentavos(10000, 500);
    expect(total).toBe(10526);
    expect(total - tarifaPercentualCentavos(total, 500)).toBe(10000);
    expect(10525 - tarifaPercentualCentavos(10525, 500)).toBeLessThan(10000);
  });

  it("gross-up: 0% não gera acréscimo; 1%, 5%, 12,99%; valores pequenos e altos", () => {
    expect(totalComRepasseCentavos(10000, 0)).toBe(10000);
    expect(totalComRepasseCentavos(10000, 100)).toBe(10101);
    expect(totalComRepasseCentavos(1, 500)).toBe(1); // 1 centavo: a tarifa arredondada é 0
    // 3 centavos a 50%: 5 − round(2,5)=3 → 2 (não cobre); 6 − 3 = 3 (cobre) → 6.
    expect(totalComRepasseCentavos(3, 5000)).toBe(6);
    expect(totalComRepasseCentavos(100000000, 1299)).toBe(114929318); // R$ 1 milhão
  });

  it("gross-up: 100% é inviável (nenhum total cobre a tarifa)", () => {
    expect(() => totalComRepasseCentavos(10000, 10000)).toThrow(RepasseInviavelErro);
  });

  it("gross-up — propriedade em 20 000 casos: total ≥ original, líquido ≥ original e é o MENOR total possível", () => {
    let semente = 20251226;
    const aleatorio = (limite: number) => {
      semente = (semente * 1103515245 + 12345) % 2147483648;
      return semente % limite;
    };
    for (let caso = 0; caso < 20_000; caso += 1) {
      const original = 1 + aleatorio(caso % 10 === 0 ? 100_000_000 : 500_000);
      const pontosBase = aleatorio(9_999); // 0 a 99,98%
      const total = totalComRepasseCentavos(original, pontosBase);
      const liquido = total - tarifaPercentualCentavos(total, pontosBase);
      expect(total).toBeGreaterThanOrEqual(original);
      expect(liquido).toBeGreaterThanOrEqual(original);
      expect(liquido).toBeGreaterThanOrEqual(0);
      if (total > original) {
        const anterior = total - 1;
        expect(anterior - tarifaPercentualCentavos(anterior, pontosBase)).toBeLessThan(original);
      }
    }
  });
});
