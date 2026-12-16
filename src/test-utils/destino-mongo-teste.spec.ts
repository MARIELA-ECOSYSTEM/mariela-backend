import { describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import {
  avaliarUriMongoTeste,
  destinoDaUri,
  DestinoMongoTesteRecusadoErro,
  exigirUriMongoTeste,
  VARIAVEL_HOSTS_CI,
} from "./destino-mongo-teste.js";
import { MONGODB_URI_TESTE } from "./mongo-teste.util.js";

/**
 * Fase 8.1 (DT-05) — isolamento obrigatório dos testes MongoDB: regras do destino (host, porta, esquema, credenciais,
 * banco, ambiente) e a guarda global instalada pelo `bunfig.toml` no driver (`connect` e `dropDatabase`).
 */

const LOCAL = { NODE_ENV: "test" };
const motivo = (uri: string, ambiente: Record<string, string | undefined> = LOCAL) => {
  const resultado = avaliarUriMongoTeste(uri, ambiente);
  return resultado.ok ? null : resultado.motivo;
};

describe("destino MongoDB de teste — regras", () => {
  it("variável ausente (ou vazia): falha imediata, com mensagem clara e sem destino padrão", () => {
    for (const ambiente of [{ NODE_ENV: "test" }, { NODE_ENV: "test", MONGODB_URI_TESTE: "   " }]) {
      let erro: unknown;
      try {
        exigirUriMongoTeste("MONGODB_URI_TESTE", ambiente);
      } catch (e) {
        erro = e;
      }
      expect(erro).toBeInstanceOf(DestinoMongoTesteRecusadoErro);
      expect((erro as Error).message).toMatch(/MONGODB_URI_TESTE não está definida/);
      expect((erro as Error).message).toMatch(/27017/); // explica que a 27017 não é aceita
    }
  });

  it("porta 27017 recusada — explícita, implícita (sem porta) e em qualquer host de um replica set", () => {
    expect(motivo("mongodb://127.0.0.1:27017/mariela_test?replicaSet=rs0")).toMatch(/porta 27017 recusada/);
    expect(motivo("mongodb://localhost/mariela_test")).toMatch(/porta 27017 recusada/);
    expect(motivo("mongodb://127.0.0.1:27417,127.0.0.1:27017/mariela_test?replicaSet=rs")).toMatch(/porta 27017 recusada/);
  });

  it("produção / Atlas recusados: mongodb+srv, *.mongodb.net, credenciais e o banco marielaDB", () => {
    expect(motivo("mongodb+srv://cluster0.abcde.mongodb.net/mariela_test")).toMatch(/mongodb\+srv/);
    expect(motivo("mongodb://cluster0-shard-00-00.abcde.mongodb.net:27018/mariela_test")).toMatch(/Atlas/);
    expect(motivo("mongodb://usuario:senha@127.0.0.1:27417/mariela_test")).toMatch(/usuário\/senha/);
    expect(motivo("mongodb://127.0.0.1:27417/marielaDB")).toMatch(/fora dos nomes permitidos/);
  });

  it("host externo NÃO autorizado é recusado mesmo com nome de banco permitido", () => {
    expect(motivo("mongodb://10.0.0.5:27418/mariela_test")).toMatch(/host não local e não autorizado/);
    expect(motivo("mongodb://db.exemplo.com:27418/mariela_ci_x")).toMatch(/host não local e não autorizado/);
  });

  it("nome de banco não permitido é recusado mesmo em host local e porta válida", () => {
    for (const banco of ["mariela", "mariela_dev", "mariela_dev_local", "test", "Mariela_test", "mariela_ci_", "mariela_teste.x"]) {
      expect(motivo(`mongodb://127.0.0.1:27417/${banco}`)).toMatch(/fora dos nomes permitidos/);
    }
    expect(motivo("mongodb://127.0.0.1:27417/")).toMatch(/precisa nomear o banco/);
    expect(motivo("mongodb://127.0.0.1:27417")).toMatch(/precisa nomear o banco/);
  });

  it("ambiente: NODE_ENV diferente de test é recusado", () => {
    expect(motivo("mongodb://127.0.0.1:27417/mariela_test", { NODE_ENV: "production" })).toMatch(/NODE_ENV/);
    expect(motivo("mongodb://127.0.0.1:27417/mariela_test", {})).toMatch(/NODE_ENV/);
  });

  it("MongoDB descartável local com replica set é aceito (nomes mariela_test*, mariela_ci_*, mariela_e2e_*)", () => {
    for (const uri of [
      "mongodb://127.0.0.1:27417/mariela_test?replicaSet=rs0tmp",
      "mongodb://localhost:27418/mariela_test_galeria",
      "mongodb://[::1]:27419/mariela_ci_prova_transacao?replicaSet=rs0",
      "mongodb://127.0.0.1:27018/mariela_e2e_f04?replicaSet=rs0",
    ]) {
      expect(motivo(uri)).toBeNull();
    }
  });

  it("serviço de CI autorizado: só com CI=true E o host listado em MONGODB_TESTE_HOSTS_AUTORIZADOS", () => {
    const uri = "mongodb://mongo-ci:27018/mariela_test?replicaSet=rs0";
    expect(motivo(uri, { NODE_ENV: "test", CI: "true", [VARIAVEL_HOSTS_CI]: "mongo-ci" })).toBeNull();
    expect(motivo(uri, { NODE_ENV: "test", [VARIAVEL_HOSTS_CI]: "mongo-ci" })).toMatch(/não autorizado/); // sem CI=true
    expect(motivo(uri, { NODE_ENV: "test", CI: "true" })).toMatch(/não autorizado/); // host não declarado
    expect(motivo(uri, { NODE_ENV: "test", CI: "true", [VARIAVEL_HOSTS_CI]: "outro-host" })).toMatch(/não autorizado/);
    // Mesmo autorizado, o serviço de CI não pode usar a 27017 nem um banco fora do padrão.
    expect(motivo("mongodb://mongo-ci:27017/mariela_test", { NODE_ENV: "test", CI: "true", [VARIAVEL_HOSTS_CI]: "mongo-ci" })).toMatch(/27017/);
    expect(motivo("mongodb://mongo-ci:27018/mariela", { NODE_ENV: "test", CI: "true", [VARIAVEL_HOSTS_CI]: "mongo-ci" })).toMatch(/nomes permitidos/);
  });

  it("formato não reconhecido é recusado; a mensagem nunca contém a URI", () => {
    expect(motivo("http://127.0.0.1:27417/mariela_test")).toMatch(/formato não reconhecido/);
    const comSegredo = "mongodb://operador:SenhaSecreta123@db.remoto:27017/marielaDB";
    let mensagem = "";
    try {
      exigirUriMongoTeste("X", { NODE_ENV: "test", X: comSegredo });
    } catch (e) {
      mensagem = (e as Error).message;
    }
    expect(mensagem).not.toContain("SenhaSecreta123");
    expect(mensagem).not.toContain("db.remoto");
    expect(destinoDaUri("mongodb://[::1]:27419/x")).toEqual({ esquema: "mongodb", hosts: [{ host: "::1", porta: 27419 }], banco: "x", temCredenciais: false });
  });

  it("a URI desta execução passou pela mesma conferência (MONGODB_URI_TESTE válida e fora da 27017)", () => {
    expect(avaliarUriMongoTeste(MONGODB_URI_TESTE)).toEqual({ ok: true });
    expect(destinoDaUri(MONGODB_URI_TESTE)!.hosts.every((h) => h.porta !== 27017)).toBe(true);
  });
});

describe("guarda global no driver (bunfig.toml → guarda-mongo-teste.preload.ts)", () => {
  it("está instalada neste processo de testes", () => {
    expect((mongoose.mongo.MongoClient.prototype as unknown as Record<symbol, unknown>)[Symbol.for("mariela.guarda-mongo-teste")]).toBe(true);
  });

  it("MongoClient na porta 27017 é recusado ANTES de abrir conexão", async () => {
    const cliente = new mongoose.mongo.MongoClient("mongodb://127.0.0.1:27017/mariela_test", { serverSelectionTimeoutMS: 60_000 });
    const inicio = Date.now();
    await expect(cliente.connect()).rejects.toBeInstanceOf(DestinoMongoTesteRecusadoErro);
    expect(Date.now() - inicio).toBeLessThan(1_000); // recusa local, sem esperar seleção de servidor
    expect((cliente as unknown as { topology?: unknown }).topology).toBeUndefined(); // nenhuma topologia (conexão) criada
  });

  it("mongoose.createConnection para host externo (mesmo com banco permitido) é recusado", async () => {
    const conexao = mongoose.createConnection("mongodb://db.exemplo.invalid:27418/mariela_test", { serverSelectionTimeoutMS: 60_000 });
    await expect(conexao.asPromise()).rejects.toBeInstanceOf(DestinoMongoTesteRecusadoErro);
    await conexao.close().catch(() => undefined);
  });

  it("operação que se autoconecta também passa pela guarda (Atlas recusado)", async () => {
    const cliente = new mongoose.mongo.MongoClient("mongodb://cluster0-shard-00-00.abcde.mongodb.net:27018/mariela_test", { serverSelectionTimeoutMS: 60_000 });
    await expect(cliente.db("mariela_test").collection("x").findOne({})).rejects.toBeInstanceOf(DestinoMongoTesteRecusadoErro);
  });

  it("dropDatabase: no destino válido, banco fora do padrão é recusado; banco descartável permitido é apagado", async () => {
    const cliente = new mongoose.mongo.MongoClient(MONGODB_URI_TESTE);
    await cliente.connect();
    try {
      await expect(cliente.db("marielaDB").dropDatabase()).rejects.toBeInstanceOf(DestinoMongoTesteRecusadoErro);
      await expect(cliente.db("mariela").dropDatabase()).rejects.toBeInstanceOf(DestinoMongoTesteRecusadoErro);
      // Nenhum dos dois foi tocado: a recusa vem antes do comando.
      const nomes = (await cliente.db("admin").admin().listDatabases({ nameOnly: true })).databases.map((d) => d.name);
      expect(nomes).not.toContain("marielaDB");

      const descartavel = cliente.db(`mariela_test_guarda_${Date.now()}`);
      await descartavel.collection("marca").insertOne({ ok: true });
      expect(await descartavel.dropDatabase()).toBe(true);
    } finally {
      await cliente.close();
    }
  });

  it("variável ausente: um arquivo que importa mongo-teste.util falha imediatamente (subprocesso, sem conectar)", async () => {
    const ambiente: Record<string, string> = {};
    for (const [nome, valor] of Object.entries(process.env)) {
      if (valor !== undefined && !nome.startsWith("MONGODB_URI")) ambiente[nome] = valor;
    }
    ambiente["NODE_ENV"] = "test";
    const modulo = fileURLToPath(new URL("./mongo-teste.util.ts", import.meta.url));
    const processo = Bun.spawn(["bun", "--no-env-file", "-e", `await import(${JSON.stringify(modulo)})`], { env: ambiente, stdout: "pipe", stderr: "pipe" });
    const [codigo, erro] = await Promise.all([processo.exited, new Response(processo.stderr).text()]);
    expect(codigo).not.toBe(0);
    expect(erro).toContain("MONGODB_URI_TESTE não está definida");
  });
});
