import { describe, expect, it } from "bun:test";
import { normalizarCep, normalizarEndereco, normalizarTelefone } from "./normalizacao.util.js";

describe("normalizarTelefone", () => {
  it("remove máscara e mantém só dígitos", () => {
    expect(normalizarTelefone("(83) 99999-9999")).toBe("83999999999");
  });

  it("já normalizado permanece igual", () => {
    expect(normalizarTelefone("83999999999")).toBe("83999999999");
  });

  it("string vazia vira string vazia", () => {
    expect(normalizarTelefone("")).toBe("");
  });

  it("duas máscaras do mesmo número normalizam para o mesmo valor", () => {
    expect(normalizarTelefone("(83) 9 9999-9999")).toBe(normalizarTelefone("83999999999"));
  });
});

describe("normalizarCep (Etapa 6.1)", () => {
  it("com ou sem hífen vira sempre 00000-000", () => {
    expect(normalizarCep("58000000")).toBe("58000-000");
    expect(normalizarCep("58000-000")).toBe("58000-000");
  });
});

describe("normalizarEndereco (Etapa 6.1)", () => {
  it("ausente ou null → null (cliente sem endereço)", () => {
    expect(normalizarEndereco(undefined)).toBeNull();
    expect(normalizarEndereco(null)).toBeNull();
  });

  it("apara os campos, UF em maiúsculas, CEP no formato canônico", () => {
    expect(
      normalizarEndereco({
        cidade: "  João Pessoa ",
        estado: " pb",
        bairro: " Tambaú ",
        logradouro: "Av. Almirante Tamandaré",
        numero: " 100 ",
        cep: "58039010",
        complemento: " Apto 201 ",
      }),
    ).toEqual({
      cidade: "João Pessoa",
      estado: "PB",
      bairro: "Tambaú",
      logradouro: "Av. Almirante Tamandaré",
      numero: "100",
      cep: "58039-010",
      complemento: "Apto 201",
    });
  });

  it("opcionais ausentes, null, vazios ou só com espaços viram null", () => {
    expect(normalizarEndereco({ cidade: "Recife", estado: "PE", bairro: "", numero: "   ", cep: null })).toEqual({
      cidade: "Recife",
      estado: "PE",
      bairro: null,
      logradouro: null,
      numero: null,
      cep: null,
      complemento: null,
    });
  });
});
