import { describe, expect, it } from "bun:test";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { CriarVendaPdvDto, LIMITE_OBSERVACAO_VENDA } from "./criar-venda-pdv.dto.js";

/** Item 4 — "Observação da venda" no contrato de `POST /pdv/vendas`: opcional, texto, sem espaços nas pontas, até 400. */
describe("CriarVendaPdvDto — observação da venda", () => {
  const base = {
    idempotencyKey: "4a3f9f3e-6d0b-4c1d-9c55-2d7c7c0b8b11",
    itens: [{ produtoId: "665f1c2e9b1d4a0012345678", varianteId: "665f1c2e9b1d4a0012345679", tamanhoId: "665f1c2e9b1d4a0012345670", quantidade: 1 }],
    pagamentos: [{ forma: "PIX", valor: 100 }],
  };
  const validar = (extra: Record<string, unknown>) => {
    const dto = plainToInstance(CriarVendaPdvDto, { ...base, ...extra });
    return { dto, erros: validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }).filter((e) => e.property === "observacao") };
  };

  it("é opcional", () => {
    expect(validar({}).erros).toEqual([]);
  });

  it("remove os espaços das pontas", () => {
    const { dto, erros } = validar({ observacao: "  PIX recebido em conta CNPJ Nubank.  " });
    expect(erros).toEqual([]);
    expect(dto.observacao).toBe("PIX recebido em conta CNPJ Nubank.");
  });

  it(`limite de ${LIMITE_OBSERVACAO_VENDA} caracteres (contados depois do trim)`, () => {
    expect(validar({ observacao: "a".repeat(LIMITE_OBSERVACAO_VENDA) }).erros).toEqual([]);
    expect(validar({ observacao: ` ${"a".repeat(LIMITE_OBSERVACAO_VENDA)} ` }).erros).toEqual([]);
    const longa = validar({ observacao: "a".repeat(LIMITE_OBSERVACAO_VENDA + 1) }).erros;
    expect(Object.values(longa[0]?.constraints ?? {})).toContain(`A observação da venda pode ter no máximo ${LIMITE_OBSERVACAO_VENDA} caracteres.`);
  });

  it("precisa ser texto", () => {
    expect(Object.values(validar({ observacao: 123 }).erros[0]?.constraints ?? {})).toContain("A observação da venda deve ser um texto.");
  });
});
