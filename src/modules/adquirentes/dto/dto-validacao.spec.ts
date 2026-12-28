import "reflect-metadata";
import { describe, expect, it } from "bun:test";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { AtualizarAdquirenteDto } from "./atualizar-adquirente.dto.js";
import { CriarAdquirenteDto } from "./criar-adquirente.dto.js";
import { ListarAdquirentesQueryDto } from "./listar-adquirentes-query.dto.js";
import { TarifaConfigDto, TarifaPixDto } from "./tarifa-config.dto.js";

describe("CriarAdquirenteDto", () => {
  it("aceita um payload válido mínimo (só nome)", async () => {
    const dto = plainToInstance(CriarAdquirenteDto, { nome: "Cielo" });
    const erros = await validate(dto);
    expect(erros).toHaveLength(0);
  });

  it("rejeita nome vazio", async () => {
    const dto = plainToInstance(CriarAdquirenteDto, { nome: "" });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "nome")).toBe(true);
  });

  it("rejeita nome acima de 120 caracteres", async () => {
    const dto = plainToInstance(CriarAdquirenteDto, { nome: "A".repeat(121) });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "nome")).toBe(true);
  });

  it("aceita ativo/observacao/tabelaTarifas ausentes", async () => {
    const dto = plainToInstance(CriarAdquirenteDto, { nome: "Stone" });
    const erros = await validate(dto);
    expect(erros).toHaveLength(0);
  });

  it("aceita tabelaTarifas com entradas válidas", async () => {
    const dto = plainToInstance(CriarAdquirenteDto, {
      nome: "Rede",
      tabelaTarifas: [
        { modalidade: "debito", parcelas: 1, percentual: 1.99 },
        { modalidade: "credito", parcelas: 6, percentual: 5.99 },
      ],
    });
    const erros = await validate(dto);
    expect(erros).toHaveLength(0);
  });

  it("rejeita entrada de tabelaTarifas com modalidade inválida", async () => {
    const dto = plainToInstance(CriarAdquirenteDto, {
      nome: "Getnet",
      tabelaTarifas: [{ modalidade: "boleto", parcelas: 1, percentual: 1 }],
    });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "tabelaTarifas")).toBe(true);
  });
});

describe("TarifaConfigDto", () => {
  it("aceita crédito de 1x", async () => {
    const dto = plainToInstance(TarifaConfigDto, { modalidade: "credito", parcelas: 1, percentual: 3.49 });
    expect(await validate(dto)).toHaveLength(0);
  });

  it("Item 4 — aceita crédito de 12x (teto)", async () => {
    const dto = plainToInstance(TarifaConfigDto, { modalidade: "credito", parcelas: 12, percentual: 9.99 });
    expect(await validate(dto)).toHaveLength(0);
  });

  it("Item 4 — rejeita crédito com 13x (e 24x)", async () => {
    for (const parcelas of [13, 24]) {
      const erros = await validate(plainToInstance(TarifaConfigDto, { modalidade: "credito", parcelas, percentual: 9.99 }));
      expect(erros.some((erro) => erro.property === "parcelas")).toBe(true);
    }
  });

  it("Item 4 — percentual de 0 a 100: 100 aceito, 100,01 recusado", async () => {
    expect(await validate(plainToInstance(TarifaConfigDto, { modalidade: "credito", parcelas: 1, percentual: 100 }))).toHaveLength(0);
    const erros = await validate(plainToInstance(TarifaConfigDto, { modalidade: "credito", parcelas: 1, percentual: 100.01 }));
    expect(erros.map((erro) => erro.property)).toEqual(["percentual"]);
  });

  it("Item 4 — bandeira: as cinco da lista fixa ou ausente/null (padrão); qualquer outra é recusada", async () => {
    for (const bandeira of ["VISA", "MASTERCARD", "ELO", "HIPERCARD", "AMERICAN_EXPRESS", null, undefined]) {
      expect(await validate(plainToInstance(TarifaConfigDto, { modalidade: "credito", parcelas: 2, percentual: 3, bandeira }))).toHaveLength(0);
    }
    for (const bandeira of ["visa", "DINERS", "", 1]) {
      const erros = await validate(plainToInstance(TarifaConfigDto, { modalidade: "credito", parcelas: 2, percentual: 3, bandeira }));
      expect(erros.map((erro) => erro.property)).toEqual(["bandeira"]);
    }
  });

  it("rejeita 0 parcelas", async () => {
    const dto = plainToInstance(TarifaConfigDto, { modalidade: "credito", parcelas: 0, percentual: 1 });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "parcelas")).toBe(true);
  });

  it("rejeita percentual negativo", async () => {
    const dto = plainToInstance(TarifaConfigDto, { modalidade: "debito", parcelas: 1, percentual: -1 });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "percentual")).toBe(true);
  });

  it("aceita percentual zero", async () => {
    const dto = plainToInstance(TarifaConfigDto, { modalidade: "debito", parcelas: 1, percentual: 0 });
    expect(await validate(dto)).toHaveLength(0);
  });
});

describe("TarifaPixDto (Item 4)", () => {
  it("formato: tipo da lista; percentual 0–100 e valor fixo ≥ 0, ambos com até 2 casas", async () => {
    for (const pix of [{ tipo: "ISENTO" }, { tipo: "PERCENTUAL", percentual: 0.99 }, { tipo: "FIXO", valorFixo: 0.5 }, { tipo: "PERCENTUAL", percentual: 100 }]) {
      expect(await validate(plainToInstance(TarifaPixDto, pix))).toHaveLength(0);
    }
    for (const [pix, campo] of [
      [{ tipo: "OUTRO" }, "tipo"],
      [{ tipo: "PERCENTUAL", percentual: 100.01 }, "percentual"],
      [{ tipo: "PERCENTUAL", percentual: -1 }, "percentual"],
      [{ tipo: "FIXO", valorFixo: -0.01 }, "valorFixo"],
      [{ tipo: "FIXO", valorFixo: 0.505 }, "valorFixo"],
    ] as const) {
      const erros = await validate(plainToInstance(TarifaPixDto, pix));
      expect(erros.map((erro) => erro.property)).toContain(campo);
    }
  });
});

describe("AtualizarAdquirenteDto", () => {
  it("aceita payload vazio (nada a atualizar)", async () => {
    const dto = plainToInstance(AtualizarAdquirenteDto, {});
    expect(await validate(dto)).toHaveLength(0);
  });

  it("aceita atualizar só o campo ativo", async () => {
    const dto = plainToInstance(AtualizarAdquirenteDto, { ativo: false });
    expect(await validate(dto)).toHaveLength(0);
  });

  it("rejeita nome vazio quando informado", async () => {
    const dto = plainToInstance(AtualizarAdquirenteDto, { nome: "" });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "nome")).toBe(true);
  });
});

describe("ListarAdquirentesQueryDto", () => {
  it("aplica os defaults quando nada é informado", async () => {
    const dto = plainToInstance(ListarAdquirentesQueryDto, {});
    const erros = await validate(dto);
    expect(erros).toHaveLength(0);
    expect(dto.page).toBe(1);
    expect(dto.limit).toBe(20);
  });

  it("rejeita limit acima do máximo", async () => {
    const dto = plainToInstance(ListarAdquirentesQueryDto, { limit: 999 });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "limit")).toBe(true);
  });
});
