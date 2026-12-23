import "reflect-metadata";
import { describe, expect, it } from "bun:test";
import { validateEnv } from "../../config/env.validation.js";
import { ChaveR2ForaDoEscopoError, ChavesR2, chaveBemFormada, normalizarPrefixoChaves, PrefixoChavesInvalidoError } from "./chaves-r2.js";

/** Fase 7.6.2 — resolução única das chaves do R2 com prefixo de ambiente. Puro: nenhuma rede, nenhum banco. */

const PRODUTO = "64b0f0f0f0f0f0f0f0f0f0f0";
const UPLOAD = "11111111-2222-3333-4444-555555555555";
const VENDA = "65a1a1a1a1a1a1a1a1a1a1a1";
const ITEM = "65b2b2b2b2b2b2b2b2b2b2b2";
const HOMOLOGACAO = "homologacao-fase76";

describe("produção (sem prefixo): chaves EXATAMENTE como antes", () => {
  const chaves = new ChavesR2();

  it("galeria e foto histórica sem nenhum prefixo", () => {
    expect(chaves.prefixo).toBe("");
    expect(chaves.raiz).toBe("");
    expect(chaves.chaveDaGaleria(PRODUTO, UPLOAD, "jpg")).toBe(`products/${PRODUTO}/${UPLOAD}.jpg`);
    expect(chaves.chaveDaFotoHistorica(PRODUTO, 3, "0123456789abcdef")).toBe(`historico/${PRODUTO}-v3-0123456789abcdef.webp`);
    expect(chaves.pertenceAoHistoricoDoProduto(`historico/${PRODUTO}-v3-0123456789abcdef.webp`, PRODUTO)).toBe(true);
    // Formato anterior (sem tentativa) continua reconhecido, para a limpeza de registros antigos.
    expect(chaves.pertenceAoHistoricoDoProduto(`historico/${PRODUTO}-v3.webp`, PRODUTO)).toBe(true);
    expect(chaves.pertenceAoHistoricoDoProduto(`historico/${PRODUTO}-v3.webp/x`, PRODUTO)).toBe(false);
    expect(chaves.pertenceAoHistoricoDoProduto(`historico/${PRODUTO}-v3-XYZ.webp`, PRODUTO)).toBe(false);
    expect(chaves.pertenceAoHistoricoDoProduto(`historico/${PRODUTO}-v3-0123456789abcdef0.webp`, PRODUTO)).toBe(false);
    expect(chaves.pertenceAoHistoricoDoProduto(`products/${PRODUTO}/x.webp`, PRODUTO)).toBe(false);
    expect(chaves.diretorioDoProduto(PRODUTO)).toBe(`products/${PRODUTO}/`);
  });

  it("ausente, vazio e só espaços equivalem a produção", () => {
    for (const valor of [undefined, null, "", "   "]) {
      expect(new ChavesR2(valor).chaveDaGaleria(PRODUTO, UPLOAD, "png")).toBe(`products/${PRODUTO}/${UPLOAD}.png`);
    }
  });

  it("escopo: qualquer chave bem formada (as chaves de produção continuam válidas)", () => {
    expect(chaves.noEscopo(`products/${PRODUTO}/${UPLOAD}.jpg`)).toBe(true);
    expect(chaves.noEscopo(`sales-snapshots/${VENDA}/${ITEM}.webp`)).toBe(true);
    expect(chaves.pertenceAoProduto(`products/${PRODUTO}/${UPLOAD}.jpg`, PRODUTO)).toBe(true);
    expect(chaves.pertenceAoProduto(`products/outro/${UPLOAD}.jpg`, PRODUTO)).toBe(false);
  });
});

describe("homologação (R2_KEY_PREFIX=homologacao-fase76): tudo sob homologacao-fase76/", () => {
  const chaves = new ChavesR2(HOMOLOGACAO);

  it("galeria (imagem de variante) e foto histórica ficam sob o prefixo", () => {
    expect(chaves.raiz).toBe("homologacao-fase76/");
    expect(chaves.chaveDaGaleria(PRODUTO, UPLOAD, "jpg")).toBe(`homologacao-fase76/products/${PRODUTO}/${UPLOAD}.jpg`);
    expect(chaves.chaveDaFotoHistorica(PRODUTO, 0, "ffffffffffffffff")).toBe(`homologacao-fase76/historico/${PRODUTO}-v0-ffffffffffffffff.webp`);
    expect(chaves.pertenceAoHistoricoDoProduto(`historico/${PRODUTO}-v0-ffffffffffffffff.webp`, PRODUTO)).toBe(false);
  });

  it("escopo: só chaves sob o prefixo; as de produção ficam FORA", () => {
    expect(chaves.noEscopo(`homologacao-fase76/products/${PRODUTO}/${UPLOAD}.jpg`)).toBe(true);
    expect(chaves.noEscopo(`homologacao-fase76/sales-snapshots/${VENDA}/${ITEM}.webp`)).toBe(true);
    for (const fora of [
      `products/${PRODUTO}/${UPLOAD}.jpg`,
      `sales-snapshots/${VENDA}/${ITEM}.webp`,
      "homologacao-fase76",
      "homologacao-fase76/",
      `homologacao-fase76x/products/${PRODUTO}/${UPLOAD}.jpg`,
      `homologacao-fase71/products/${PRODUTO}/${UPLOAD}.jpg`,
    ]) {
      expect(chaves.noEscopo(fora)).toBe(false);
      expect(() => chaves.exigirNoEscopo(fora)).toThrow(ChaveR2ForaDoEscopoError);
    }
  });

  it("pertence ao produto: só o diretório do PRÓPRIO produto, um nível, dentro do prefixo", () => {
    const propria = `homologacao-fase76/products/${PRODUTO}/${UPLOAD}.jpg`;
    expect(chaves.pertenceAoProduto(propria, PRODUTO)).toBe(true);
    expect(chaves.pertenceAoProduto(`products/${PRODUTO}/${UPLOAD}.jpg`, PRODUTO)).toBe(false);
    expect(chaves.pertenceAoProduto(propria, "64b0f0f0f0f0f0f0f0f0f0f1")).toBe(false);
    expect(chaves.pertenceAoProduto(`homologacao-fase76/products/${PRODUTO}/sub/${UPLOAD}.jpg`, PRODUTO)).toBe(false);
    expect(chaves.pertenceAoProduto(`homologacao-fase76/products/${PRODUTO}/`, PRODUTO)).toBe(false);
    expect(chaves.pertenceAoProduto(`homologacao-fase76/sales-snapshots/${VENDA}/${ITEM}.webp`, PRODUTO)).toBe(false);
    expect(chaves.pertenceAoProduto(propria, "../x")).toBe(false);
  });

  it("IDs de produto, upload, venda ou item NUNCA alteram o prefixo (traversal e separadores recusados)", () => {
    for (const malicioso of ["..", ".", "../outro", "a/b", "a\\b", "", " x", "x ", "%2e%2e", `${PRODUTO}/../..`]) {
      expect(() => chaves.chaveDaGaleria(malicioso, UPLOAD, "jpg")).toThrow(ChaveR2ForaDoEscopoError);
      expect(() => chaves.chaveDaGaleria(PRODUTO, malicioso, "jpg")).toThrow(ChaveR2ForaDoEscopoError);
      expect(() => chaves.chaveDaFotoHistorica(malicioso, 1, "0123456789abcdef")).toThrow(ChaveR2ForaDoEscopoError);
      expect(() => chaves.chaveDaFotoHistorica(PRODUTO, 1, malicioso)).toThrow(ChaveR2ForaDoEscopoError);
    }
    for (const tentativa of ["0123456789ABCDEF", "0123456789abcde", "0123456789abcdef0", "../0123456789abcd"]) {
      expect(() => chaves.chaveDaFotoHistorica(PRODUTO, 1, tentativa)).toThrow(ChaveR2ForaDoEscopoError);
    }
    for (const extensao of ["", "j/pg", "../x", "JPG", "jpegxyz"]) {
      expect(() => chaves.chaveDaGaleria(PRODUTO, UPLOAD, extensao)).toThrow(ChaveR2ForaDoEscopoError);
    }
  });

  it("listagem: só a raiz do ambiente ou um diretório dentro dela; produção nunca lista", () => {
    expect(chaves.prefixoDeListagemPermitido("homologacao-fase76/")).toBe(true);
    expect(chaves.prefixoDeListagemPermitido(`homologacao-fase76/products/${PRODUTO}/`)).toBe(true);
    for (const recusado of ["", "/", "homologacao-fase76", "products/", "homologacao-fase7/", "homologacao-fase76/../", "homologacao-fase76//"]) {
      expect(chaves.prefixoDeListagemPermitido(recusado)).toBe(false);
    }
    expect(new ChavesR2().prefixoDeListagemPermitido("products/")).toBe(false);
    expect(new ChavesR2().prefixoDeListagemPermitido("")).toBe(false);
  });

  it("chaves com traversal ficam fora do escopo mesmo começando pelo prefixo", () => {
    for (const chave of [
      `homologacao-fase76/../products/${PRODUTO}/${UPLOAD}.jpg`,
      `homologacao-fase76/./products/${PRODUTO}/${UPLOAD}.jpg`,
      `homologacao-fase76//products/${PRODUTO}/${UPLOAD}.jpg`,
      `homologacao-fase76/products\\${PRODUTO}`,
      `/homologacao-fase76/products/${PRODUTO}/${UPLOAD}.jpg`,
      `homologacao-fase76/products/${PRODUTO}/\u0000.jpg`,
    ]) {
      expect(chaves.noEscopo(chave)).toBe(false);
    }
  });
});

describe("normalização e validação do prefixo", () => {
  it("normaliza só a barra final; aceita até 3 segmentos", () => {
    expect(normalizarPrefixoChaves("homologacao-fase76/")).toBe(HOMOLOGACAO);
    expect(normalizarPrefixoChaves("  homologacao-fase76  ")).toBe(HOMOLOGACAO);
    expect(normalizarPrefixoChaves("ambientes/homologacao/fase76")).toBe("ambientes/homologacao/fase76");
  });

  it("recusa prefixos inválidos, perigosos ou reservados", () => {
    for (const invalido of [
      "/",
      "/homologacao",
      "homologacao//fase76",
      "homologacao/../producao",
      "..",
      ".",
      "homologacao/.",
      "Homologacao",
      "homologação",
      "homologacao fase76",
      "homologacao_fase76",
      "-homologacao",
      "homologacao-",
      "a/b/c/d",
      "homologacao\\fase76",
      "products",
      "products/homologacao",
      "sales-snapshots",
      "homologacao-fase76//",
      "a".repeat(64),
    ]) {
      expect(() => normalizarPrefixoChaves(invalido)).toThrow(PrefixoChavesInvalidoError);
    }
  });

  it("chaveBemFormada: recusa vazia, absoluta, //, \\, controle, . e ..", () => {
    expect(chaveBemFormada("products/a/b.jpg")).toBe(true);
    for (const chave of ["", "/a", "a//b", "a\\b", "a/./b", "a/../b", "..", "a/\u0007b", " a", "a ", "x".repeat(1025)]) {
      expect(chaveBemFormada(chave)).toBe(false);
    }
  });
});

describe("validação de ambiente: R2_KEY_PREFIX", () => {
  const base = {
    MONGODB_URI: "mongodb://localhost:27017/mariela",
    JWT_ACCESS_SECRET: "segredo-de-teste-123",
    JWT_REFRESH_SECRET: "segredo-de-teste-456",
    PDV_JWT_ACCESS_SECRET: "segredo-de-teste-789",
    PDV_JWT_REFRESH_SECRET: "segredo-de-teste-000",
  };

  it("ausente ou vazio: a API sobe (produção mantém as chaves)", () => {
    expect(() => validateEnv(base)).not.toThrow();
    expect(() => validateEnv({ ...base, R2_KEY_PREFIX: "" })).not.toThrow();
  });

  it("homologacao-fase76: aceito", () => {
    expect(() => validateEnv({ ...base, R2_KEY_PREFIX: HOMOLOGACAO })).not.toThrow();
  });

  it("inválido ou com traversal: a API NÃO sobe", () => {
    for (const invalido of ["../x", "a//b", "/abs", "products", "Homologacao"]) {
      expect(() => validateEnv({ ...base, R2_KEY_PREFIX: invalido })).toThrow(/R2_KEY_PREFIX inválido/);
    }
  });
});
