import "reflect-metadata";
import { describe, expect, it } from "bun:test";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { CriarClienteDto } from "./criar-cliente.dto.js";
import { ListarClientesQueryDto } from "./listar-clientes-query.dto.js";

describe("CriarClienteDto", () => {
  it("aceita um payload válido mínimo", async () => {
    const dto = plainToInstance(CriarClienteDto, { nome: "Maria Souza", telefone: "(83) 99999-9999" });
    const erros = await validate(dto);
    expect(erros).toHaveLength(0);
  });

  it("rejeita nome vazio", async () => {
    const dto = plainToInstance(CriarClienteDto, { nome: "", telefone: "(83) 99999-9999" });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "nome")).toBe(true);
  });

  it("Item 3 — nome só com espaços é recusado no DTO (antes virava 500 no Mongoose) e o nome válido chega aparado", async () => {
    const vazio = plainToInstance(CriarClienteDto, { nome: "   ", telefone: "(83) 99999-9999" });
    expect((await validate(vazio)).some((erro) => erro.property === "nome")).toBe(true);
    const comEspacos = plainToInstance(CriarClienteDto, { nome: "  Maria Souza  ", telefone: "(83) 99999-9999" });
    expect(await validate(comEspacos)).toHaveLength(0);
    expect(comEspacos.nome).toBe("Maria Souza");
  });

  it("rejeita telefone ausente", async () => {
    const dto = plainToInstance(CriarClienteDto, { nome: "Maria Souza" });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "telefone")).toBe(true);
  });

  it("rejeita data de nascimento em formato inválido", async () => {
    const dto = plainToInstance(CriarClienteDto, {
      nome: "Maria Souza",
      telefone: "(83) 99999-9999",
      dataNascimento: "20/05/1998",
    });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "dataNascimento")).toBe(true);
  });

  it("aceita data de nascimento em ISO (YYYY-MM-DD)", async () => {
    const dto = plainToInstance(CriarClienteDto, {
      nome: "Maria Souza",
      telefone: "(83) 99999-9999",
      dataNascimento: "1998-05-20",
    });
    const erros = await validate(dto);
    expect(erros).toHaveLength(0);
  });

  it("rejeita nome acima de 120 caracteres", async () => {
    const dto = plainToInstance(CriarClienteDto, {
      nome: "A".repeat(121),
      telefone: "(83) 99999-9999",
    });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "nome")).toBe(true);
  });
});

describe("CriarClienteDto — endereço (Etapa 6.1)", () => {
  const base = { nome: "Maria Souza", telefone: "(83) 99999-9999" };

  /** Caminhos `endereco.<campo>` dos erros (mesmo achatamento do `validationExceptionFactory`). */
  async function camposComErro(payload: Record<string, unknown>): Promise<string[]> {
    const erros = await validate(plainToInstance(CriarClienteDto, payload));
    return erros.flatMap((erro) =>
      erro.property === "endereco"
        ? [
            ...(erro.constraints ? ["endereco"] : []),
            ...(erro.children ?? []).map((filho) => `endereco.${filho.property}`),
          ]
        : [erro.property],
    );
  }

  it("cliente sem endereço (ausente ou null) é válido", async () => {
    expect(await camposComErro(base)).toEqual([]);
    expect(await camposComErro({ ...base, endereco: null })).toEqual([]);
  });

  it("aceita endereço completo", async () => {
    const endereco = {
      cidade: "João Pessoa",
      estado: "PB",
      bairro: "Tambaú",
      logradouro: "Av. Almirante Tamandaré",
      numero: "100",
      cep: "58039-010",
      complemento: "Apto 201",
    };
    expect(await camposComErro({ ...base, endereco })).toEqual([]);
  });

  it("aceita somente cidade e estado; opcionais vazios ou null contam como não informados", async () => {
    expect(await camposComErro({ ...base, endereco: { cidade: "Recife", estado: "PE" } })).toEqual([]);
    expect(
      await camposComErro({ ...base, endereco: { cidade: "Recife", estado: "PE", cep: "", bairro: null, numero: "" } }),
    ).toEqual([]);
  });

  it("rejeita cidade sem estado", async () => {
    expect(await camposComErro({ ...base, endereco: { cidade: "Recife" } })).toEqual(["endereco.estado"]);
  });

  it("rejeita estado sem cidade (inclusive cidade só com espaços)", async () => {
    expect(await camposComErro({ ...base, endereco: { estado: "PE" } })).toEqual(["endereco.cidade"]);
    expect(await camposComErro({ ...base, endereco: { cidade: "   ", estado: "PE" } })).toEqual(["endereco.cidade"]);
  });

  it("rejeita objeto de endereço vazio: cidade e estado passam a ser obrigatórios", async () => {
    expect((await camposComErro({ ...base, endereco: {} })).sort()).toEqual(["endereco.cidade", "endereco.estado"]);
  });

  it("UF: aceita qualquer das 27 siglas, inclusive em minúsculas; rejeita sigla inexistente", async () => {
    expect(await camposComErro({ ...base, endereco: { cidade: "Brasília", estado: "df" } })).toEqual([]);
    expect(await camposComErro({ ...base, endereco: { cidade: "Natal", estado: " rn " } })).toEqual([]);
    for (const estado of ["XX", "Paraíba", "P", "BR"]) {
      expect(await camposComErro({ ...base, endereco: { cidade: "X", estado } })).toEqual(["endereco.estado"]);
    }
  });

  it("CEP: aceita 8 dígitos com ou sem hífen; rejeita outros formatos", async () => {
    for (const cep of ["58000-000", "58000000", " 58000-000 "]) {
      expect(await camposComErro({ ...base, endereco: { cidade: "X", estado: "PB", cep } })).toEqual([]);
    }
    for (const cep of ["5800-000", "580000000", "58.000-000", "abcde-fgh", "58000-00"]) {
      expect(await camposComErro({ ...base, endereco: { cidade: "X", estado: "PB", cep } })).toEqual(["endereco.cep"]);
    }
  });

  it("rejeita endereço que não é objeto e campos acima do limite", async () => {
    expect(await camposComErro({ ...base, endereco: "Rua A, 10" })).toContain("endereco");
    expect(
      await camposComErro({ ...base, endereco: { cidade: "C".repeat(81), estado: "PB", logradouro: "L".repeat(161) } }),
    ).toEqual(["endereco.cidade", "endereco.logradouro"]);
  });
});

describe("ListarClientesQueryDto", () => {
  it("aplica os defaults quando nada é informado", async () => {
    const dto = plainToInstance(ListarClientesQueryDto, {});
    const erros = await validate(dto);
    expect(erros).toHaveLength(0);
    expect(dto.ordenarPor).toBe("nome");
    expect(dto.ordem).toBe("asc");
    expect(dto.page).toBe(1);
    expect(dto.limit).toBe(20);
    expect(dto.recencia).toEqual([]);
  });

  it("rejeita ordenarPor fora da whitelist", async () => {
    const dto = plainToInstance(ListarClientesQueryDto, { ordenarPor: "cpf" });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "ordenarPor")).toBe(true);
  });

  it("transforma CSV de facetas em lista", async () => {
    const dto = plainToInstance(ListarClientesQueryDto, { historico: "com,recorrente" });
    expect(dto.historico).toEqual(["com", "recorrente"]);
  });

  it("rejeita limit acima do máximo permitido", async () => {
    const dto = plainToInstance(ListarClientesQueryDto, { limit: "500" });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "limit")).toBe(true);
  });
});
