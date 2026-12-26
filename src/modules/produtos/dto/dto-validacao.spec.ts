import "reflect-metadata";
import { describe, expect, it } from "bun:test";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { AdicionarTamanhoDto } from "./adicionar-tamanho.dto.js";
import { AtualizarProdutoDto } from "./atualizar-produto.dto.js";
import { CriarProdutoDto } from "./criar-produto.dto.js";
import { ListarProdutosQueryDto } from "./listar-produtos-query.dto.js";
import { EntradaEstoqueDto } from "../../estoque/dto/entrada-estoque.dto.js";

describe("AdicionarTamanhoDto", () => {
  it("rejeita quantidade negativa", async () => {
    const dto = plainToInstance(AdicionarTamanhoDto, { tamanho: "M", quantidade: -1 });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "quantidade")).toBe(true);
  });

  it("aceita quantidade zero", async () => {
    const dto = plainToInstance(AdicionarTamanhoDto, { tamanho: "M", quantidade: 0 });
    const erros = await validate(dto);
    expect(erros).toHaveLength(0);
  });
});

describe("CriarProdutoDto", () => {

  it("rejeita nome vazio", async () => {
    const dto = plainToInstance(CriarProdutoDto, {
      nome: "",
      categoria: "Vestidos",
      
      precoVenda: 20,
    });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "nome")).toBe(true);
  });

  it("aceita um payload válido completo", async () => {
    const dto = plainToInstance(CriarProdutoDto, {
      nome: "Vestido Midi",
      categoria: "Vestidos",
      
      precoVenda: 259.9,
      ehNovidade: true,
    });
    const erros = await validate(dto);
    expect(erros).toHaveLength(0);
  });
});

describe("CriarProdutoDto / AtualizarProdutoDto — Item 2 (Instagram)", () => {
  const base = { nome: "Vestido Midi", categoria: "Vestidos", precoVenda: 100 };

  async function errosDe(classe: typeof CriarProdutoDto | typeof AtualizarProdutoDto, extra: Record<string, unknown>) {
    return validate(plainToInstance(classe, { ...base, ...extra }), { whitelist: true, forbidNonWhitelisted: true });
  }

  it("aceita os campos ausentes, link http/https válido, link null/\"\" (remoção) e os dois status", async () => {
    for (const classe of [CriarProdutoDto, AtualizarProdutoDto]) {
      for (const extra of [
        {},
        { instagramUrl: "https://www.instagram.com/p/C0d1g0/" },
        { instagramUrl: "http://instagram.com/marielaloja_" },
        { instagramUrl: "  https://www.instagram.com/reel/AbC123/?igsh=xyz  " },
        { instagramUrl: null },
        { instagramUrl: "" },
        { instagramUrl: "   " },
        { instagramStatus: "PUBLICADO" },
        { instagramStatus: "NAO_PUBLICADO" },
        { instagramStatus: "PUBLICADO", instagramUrl: null },
      ]) {
        expect({ extra, erros: await errosDe(classe, extra) }).toEqual({ extra, erros: [] });
      }
    }
  });

  it("aparar: o link chega ao service sem espaços nas pontas", () => {
    const dto = plainToInstance(CriarProdutoDto, { ...base, instagramUrl: "  https://www.instagram.com/p/X/  " });
    expect(dto.instagramUrl).toBe("https://www.instagram.com/p/X/");
  });

  it("rejeita protocolos perigosos ou não http(s), URLs malformadas, sem host/TLD, não-texto e acima de 500 caracteres", async () => {
    for (const instagramUrl of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///C:/Windows/win.ini",
      "ftp://instagram.com/p/x",
      "instagram.com/p/sem-protocolo",
      "//instagram.com/p/x",
      "https://",
      "https://localhost/p/x",
      "https://instagram com/p/x",
      "não é link",
      123,
      { url: "https://instagram.com" },
      `https://www.instagram.com/p/${"a".repeat(500)}`,
    ]) {
      for (const classe of [CriarProdutoDto, AtualizarProdutoDto]) {
        const erros = await errosDe(classe, { instagramUrl });
        expect({ instagramUrl, campos: erros.map((erro) => erro.property) }).toEqual({ instagramUrl, campos: ["instagramUrl"] });
      }
    }
  });

  it("rejeita status fora de PUBLICADO/NAO_PUBLICADO (inclusive minúsculas, vazio e null)", async () => {
    for (const instagramStatus of ["publicado", "AGENDADO", "RASCUNHO", "", " PUBLICADO", null, 1, true]) {
      for (const classe of [CriarProdutoDto, AtualizarProdutoDto]) {
        const erros = await errosDe(classe, { instagramStatus });
        expect({ instagramStatus, campos: erros.map((erro) => erro.property) }).toEqual({ instagramStatus, campos: ["instagramStatus"] });
      }
    }
  });
});

describe("ListarProdutosQueryDto", () => {
  it("aplica os defaults quando nada é informado", async () => {
    const dto = plainToInstance(ListarProdutosQueryDto, {});
    const erros = await validate(dto);
    expect(erros).toHaveLength(0);
    expect(dto.ordenarPor).toBe("nome");
    expect(dto.ordem).toBe("asc");
    expect(dto.page).toBe(1);
    expect(dto.limit).toBe(20);
  });

  it("Fase 29B.2 — rejeita limit acima do máximo permitido (100)", async () => {
    const dto = plainToInstance(ListarProdutosQueryDto, { limit: "500" });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "limit")).toBe(true);
  });

  it("Fase 29B.2 — rejeita page menor que 1", async () => {
    const dto = plainToInstance(ListarProdutosQueryDto, { page: "0" });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "page")).toBe(true);
  });
});

describe("EntradaEstoqueDto", () => {
  it("rejeita quantidade zero ou negativa", async () => {
    const dto = plainToInstance(EntradaEstoqueDto, {
      produtoId: "65f1a2b3c4d5e6f7a8b9c0d1",
      varianteId: "65f1a2b3c4d5e6f7a8b9c0d2",
      quantidade: 0,
    });
    const erros = await validate(dto);
    expect(erros.some((erro) => erro.property === "quantidade")).toBe(true);
  });
});
