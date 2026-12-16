import { beforeEach, describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { MediaStorageFalso } from "../test-utils/media-storage-falso.util.js";
import type { AmbienteDeExecucao } from "./comando-local.util.js";
import { CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO, executarLimpezaPrefixo, type DependenciasLimpezaPrefixo } from "./limpar-prefixo-r2.comando.js";

/**
 * Fase 7.6.2 — limpeza dos objetos sintéticos sob o prefixo de ambiente. Storage FALSO (mesma trava de escopo do
 * provider R2): nenhum teste fala com o R2 real.
 */

const PREFIXO = "homologacao-fase76";
const R2_FICTICIO = {
  R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  R2_ACCESS_KEY_ID: "AKIAFICTICIO",
  R2_SECRET_ACCESS_KEY: "segredo-ficticio",
  R2_BUCKET_NAME: "mariela-midia",
  R2_PUBLIC_BASE_URL: "https://midia.exemplo.com",
};
const EXECUCAO_LOCAL: AmbienteDeExecucao = {
  arquivoDeEntrada: fileURLToPath(new URL("./limpar-prefixo-r2.ts", import.meta.url)),
  variaveis: {},
  existeArquivo: () => false,
};

const GALERIA = `${PREFIXO}/products/64b0f0f0f0f0f0f0f0f0f0f0/11111111-2222-3333-4444-555555555555.jpg`;
const FOTO_VENDA = `${PREFIXO}/sales-snapshots/65a1a1a1a1a1a1a1a1a1a1a1/65b2b2b2b2b2b2b2b2b2b2b2.webp`;
const PRODUCAO_GALERIA = "products/64b0f0f0f0f0f0f0f0f0f0f0/99999999-2222-3333-4444-555555555555.jpg";
const PRODUCAO_VENDA = "sales-snapshots/65a1a1a1a1a1a1a1a1a1a1a1/65b2b2b2b2b2b2b2b2b2b2b2.webp";
const OUTRO_AMBIENTE = "homologacao-fase71/products/64b0f0f0f0f0f0f0f0f0f0f0/x.jpg";

describe("midias:limpar-prefixo", () => {
  let storage: MediaStorageFalso;
  let saida: string[];

  beforeEach(() => {
    storage = new MediaStorageFalso({ prefixoChaves: PREFIXO });
    saida = [];
    // Objetos sintéticos do ambiente + objetos de PRODUÇÃO e de OUTRO ambiente que nunca podem ser tocados.
    for (const chave of [GALERIA, FOTO_VENDA, PRODUCAO_GALERIA, PRODUCAO_VENDA, OUTRO_AMBIENTE]) storage.enviar(chave, new Uint8Array([1, 2, 3]), "image/jpeg");
  });

  const executar = (argv: string[], variaveis: Record<string, string | undefined> = { ...R2_FICTICIO, R2_KEY_PREFIX: PREFIXO }, extra: Partial<DependenciasLimpezaPrefixo> = {}) =>
    executarLimpezaPrefixo({ argv, variaveis, escrever: (linha) => saida.push(linha), execucao: EXECUCAO_LOCAL, criarStorage: () => storage as never, ...extra });

  const restantes = () => [...storage.objetos.keys()].sort();

  it("dry-run: lista o que está sob o prefixo e não exclui nada", async () => {
    expect(await executar(["--prefixo", PREFIXO])).toBe(CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.sucesso);
    expect(saida).toContain('Objetos encontrados sob "homologacao-fase76/": 2');
    expect(saida).toContain(`  - ${GALERIA}`);
    expect(saida).toContain(`  - ${FOTO_VENDA}`);
    expect(storage.exclusoes).toEqual([]);
  });

  it("--apply: exclui SÓ os objetos do prefixo (galeria e cópias das vendas) e confirma que nada restou", async () => {
    expect(await executar(["--prefixo", PREFIXO, "--apply"])).toBe(CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.sucesso);
    expect(storage.exclusoes.sort()).toEqual([GALERIA, FOTO_VENDA].sort());
    expect(restantes()).toEqual([OUTRO_AMBIENTE, PRODUCAO_GALERIA, PRODUCAO_VENDA].sort());
    expect(saida).toContain(`[EXCLUIDO] ${FOTO_VENDA}`);
    expect(saida.some((l) => l.startsWith("Resumo: encontrados 2 · excluídos 2 · falhas 0 · recusados 0 · restantes 0"))).toBe(true);
    expect(saida).toContain('Prefixo "homologacao-fase76/" vazio: limpeza confirmada.');
  });

  it("idempotente: a segunda execução não encontra nada e termina com sucesso sem excluir", async () => {
    await executar(["--prefixo", PREFIXO, "--apply"]);
    storage.exclusoes.length = 0;
    saida = [];
    expect(await executar(["--prefixo", PREFIXO, "--apply"])).toBe(CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.sucesso);
    expect(storage.exclusoes).toEqual([]);
    expect(saida).toContain('Objetos encontrados sob "homologacao-fase76/": 0');
  });

  it("falha de exclusão: relatada, o objeto continua e o comando NÃO declara sucesso", async () => {
    storage.falhasDeExclusaoEm.add(FOTO_VENDA);
    expect(await executar(["--prefixo", PREFIXO, "--apply"])).toBe(CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.falha);
    expect(restantes()).toContain(FOTO_VENDA);
    expect(restantes()).not.toContain(GALERIA);
    expect(saida.some((l) => l.startsWith(`[FALHA] ${FOTO_VENDA}`))).toBe(true);
    expect(saida.some((l) => l.includes("restantes 1"))).toBe(true);
    expect(saida).toContain("Limpeza INCOMPLETA: verifique os itens acima (nada foi declarado como sucesso).");
    // Nova execução depois da falha conclui (idempotente).
    storage.falhasDeExclusaoEm.clear();
    expect(await executar(["--prefixo", PREFIXO, "--apply"])).toBe(CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.sucesso);
    expect(restantes()).not.toContain(FOTO_VENDA);
  });

  it("falha de listagem: nada é excluído e o comando falha", async () => {
    storage.falhasDeListagem.ativa = true;
    expect(await executar(["--prefixo", PREFIXO, "--apply"])).toBe(CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.falha);
    expect(storage.exclusoes).toEqual([]);
  });

  it("chave fora do prefixo devolvida pela listagem é RECUSADA, não excluída", async () => {
    const listarOriginal = storage.listarObjetos.bind(storage);
    let primeira = true;
    storage.listarObjetos = async (prefixo: string) => {
      const chaves = await listarOriginal(prefixo);
      if (primeira) {
        primeira = false;
        return [...chaves, PRODUCAO_GALERIA, `${PREFIXO}/../${PRODUCAO_VENDA}`];
      }
      return chaves;
    };
    expect(await executar(["--prefixo", PREFIXO, "--apply"])).toBe(CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.falha);
    expect(storage.exclusoes.sort()).toEqual([GALERIA, FOTO_VENDA].sort());
    expect(restantes()).toContain(PRODUCAO_GALERIA);
    expect(restantes()).toContain(PRODUCAO_VENDA);
    expect(saida.some((l) => l.startsWith(`[RECUSADO] ${PRODUCAO_GALERIA}`))).toBe(true);
  });

  describe("recusas ANTES de qualquer listagem ou exclusão", () => {
    const casos: [string, string[], Record<string, string | undefined>, RegExp][] = [
      ["sem R2_KEY_PREFIX (produção)", ["--prefixo", PREFIXO, "--apply"], { ...R2_FICTICIO }, /não está configurado/],
      ["R2_KEY_PREFIX vazio", ["--prefixo", PREFIXO, "--apply"], { ...R2_FICTICIO, R2_KEY_PREFIX: "" }, /não está configurado/],
      ["--prefixo diferente do configurado", ["--prefixo", "homologacao-fase71", "--apply"], { ...R2_FICTICIO, R2_KEY_PREFIX: PREFIXO }, /diferente/],
      ["--prefixo vazio", ["--prefixo", "", "--apply"], { ...R2_FICTICIO, R2_KEY_PREFIX: PREFIXO }, /exige um valor/],
      ["--prefixo ausente", ["--apply"], { ...R2_FICTICIO, R2_KEY_PREFIX: PREFIXO }, /obrigatório/],
      ["--prefixo com traversal", ["--prefixo", "../homologacao-fase76", "--apply"], { ...R2_FICTICIO, R2_KEY_PREFIX: PREFIXO }, /R2_KEY_PREFIX inválido/],
      ["--prefixo = raiz /", ["--prefixo", "/", "--apply"], { ...R2_FICTICIO, R2_KEY_PREFIX: PREFIXO }, /R2_KEY_PREFIX inválido/],
      ["R2_KEY_PREFIX inválido", ["--prefixo", "products", "--apply"], { ...R2_FICTICIO, R2_KEY_PREFIX: "products" }, /reservado/],
      ["storage não configurado", ["--prefixo", PREFIXO], { R2_KEY_PREFIX: PREFIXO }, /storage não está configurado/],
      ["parâmetro desconhecido", ["--prefixo", PREFIXO, "--tudo"], { ...R2_FICTICIO, R2_KEY_PREFIX: PREFIXO }, /desconhecido/],
    ];
    for (const [nome, argv, variaveis, mensagem] of casos) {
      it(nome, async () => {
        expect(await executar(argv, variaveis)).toBe(CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.recusado);
        expect(saida.join("\n")).toMatch(mensagem);
        expect(storage.exclusoes).toEqual([]);
        expect(restantes()).toHaveLength(5);
      });
    }

    it("ambiente implantado (NODE_ENV=production) e artefato compilado são recusados", async () => {
      const producao = { ...EXECUCAO_LOCAL, variaveis: { NODE_ENV: "production" } };
      expect(await executar(["--prefixo", PREFIXO, "--apply"], undefined, { execucao: producao })).toBe(CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.recusado);
      const compilado = { ...EXECUCAO_LOCAL, arquivoDeEntrada: "/app/dist/scripts/limpar-prefixo-r2.js" };
      expect(await executar(["--prefixo", PREFIXO, "--apply"], undefined, { execucao: compilado })).toBe(CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.recusado);
      expect(storage.exclusoes).toEqual([]);
    });
  });
});
