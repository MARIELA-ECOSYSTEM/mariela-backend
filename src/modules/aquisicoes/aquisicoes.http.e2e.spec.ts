import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { getConnectionToken } from "@nestjs/mongoose";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { AddressInfo } from "node:net";
import type { Connection } from "mongoose";
import { AppModule } from "../../app.module.js";
import { HttpExceptionFilter } from "../../common/filters/http-exception.filter.js";
import { ResponseInterceptor } from "../../common/interceptors/response.interceptor.js";
import { validationExceptionFactory } from "../../common/pipes/validation-exception-factory.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { MONGODB_URI_TESTE } from "../../test-utils/mongo-teste.util.js";
import { AuthService } from "../auth/auth.service.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";

/** Aquisições — fronteira HTTP (guard ADMIN, ValidationPipe com whitelist, envelope de erro). Regra coberta no service. */
describe("HTTP — Aquisições (integração — servidor real)", () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let connection: Connection;
  let token: string;

  const headers = (comToken = true): Record<string, string> => ({ "content-type": "application/json", ...(comToken ? { authorization: `Bearer ${token}` } : {}) });
  const url = (caminho = "") => `${baseUrl}/api/v1/aquisicoes${caminho}`;

  beforeAll(async () => {
    process.env["MONGODB_URI"] = MONGODB_URI_TESTE;
    app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, exceptionFactory: validationExceptionFactory }));
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new ResponseInterceptor());
    app.setGlobalPrefix("api/v1", { exclude: ["health", "docs"] });
    await app.init();
    await app.listen(0);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    connection = app.get(getConnectionToken());
    const auth = app.get(AuthService);
    const email = `teste.http.aquisicoes.${Date.now()}@mariela.dev`;
    await auth.criarAdminSeed({ nome: "HTTP Aquisições", email, senha: "senha-forte-123" });
    token = (await auth.login({ usuario: email, senha: "senha-forte-123" }, { ip: null, userAgent: null })).accessToken;
    const configuracoes = app.get(ConfiguracoesService);
    await garantirItemConfiguracao(configuracoes, "cores", "Preto");
    await garantirItemConfiguracao(configuracoes, "tamanhos", "M");
    await garantirItemConfiguracao(configuracoes, "categorias", "Vestido");
  });

  afterAll(async () => {
    for (const colecao of ["aquisicoes", "produtos", "movimentacoes_estoque", "usuarios", "refresh_tokens"]) await connection.collection(colecao).deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: { $in: ["produto", "usuario", "aquisicao"] } });
    await app.close();
  });

  it("sem token → 401", async () => {
    expect((await fetch(url(), { headers: headers(false) })).status).toBe(401);
  });

  it("DTO: UF inválida, campo extra (fornecedorId) e data mal formatada → 400", async () => {
    const base = { data: "2026-12-10", local: "Brás", cidade: "São Paulo", uf: "SP", idempotencyKey: randomUUID() };
    for (const corpo of [{ ...base, uf: "XX" }, { ...base, fornecedorId: "abc" }, { ...base, data: "10/12/2026" }]) {
      const resposta = await fetch(url(), { method: "POST", headers: headers(), body: JSON.stringify(corpo) });
      expect(resposta.status).toBe(400);
    }
  });

  it("fluxo: cria rascunho (201) → item (200) → confirma (200) → detalhe e lista; prévia de preço", async () => {
    const criada = await fetch(url(), {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ data: "2026-12-10", local: "Brás", cidade: "São Paulo", uf: "sp", valorOperacional: 800, idempotencyKey: randomUUID() }),
    });
    expect(criada.status).toBe(201);
    const aquisicao = ((await criada.json()) as { data: { id: string; versao: number; codAquisicao: string } }).data;
    expect(aquisicao.versao).toBe(0);
    expect(aquisicao.codAquisicao).toMatch(/^AQ-\d{6}$/);

    const produto = await app.get(ProdutosService).criar({ nome: `Vestido HTTP ${randomUUID()}`, categoria: "Vestido", precoVenda: 150 });
    const comItem = await fetch(url(`/${aquisicao.id}/itens/${produto.id}`), {
      method: "PUT",
      headers: headers(),
      body: JSON.stringify({ custoUnitario: 60, modoPreco: "percentual", percentualAcrescimo: 160, combinacoes: [{ cor: "Preto", tamanho: "M", quantidade: 3 }], versao: 0 }),
    });
    expect(comItem.status).toBe(200);
    const corpoItem = (await comItem.json()) as { data: { totalMercadorias: number; desembolsoTotal: number } };
    expect(corpoItem.data).toMatchObject({ totalMercadorias: 180, desembolsoTotal: 980 });

    const detalheAntes = (await (await fetch(url(`/${aquisicao.id}`), { headers: headers() })).json()) as { data: { versao: number } };
    expect(detalheAntes.data.versao).toBe(1);
    const confirmada = await fetch(url(`/${aquisicao.id}/confirmar`), { method: "POST", headers: headers(), body: JSON.stringify({ versao: detalheAntes.data.versao }) });
    expect(confirmada.status).toBe(200);
    expect(((await confirmada.json()) as { data: { situacao: string } }).data.situacao).toBe("confirmada");

    const detalhe = (await (await fetch(url(`/${aquisicao.id}`), { headers: headers() })).json()) as { data: { itens: Record<string, unknown>[] } };
    expect(detalhe.data.itens[0]).toMatchObject({ produtoExiste: true, estoqueAtual: 3, precoSugerido: 156 });
    expect(detalhe.data.itens[0]).not.toHaveProperty("nomeNormalizado");

    const lista = (await (await fetch(url("?situacao=confirmada&busca=br"), { headers: headers() })).json()) as { data: { id: string }[]; meta: { total: number } };
    expect(lista.data.some((a) => a.id === aquisicao.id)).toBe(true);

    const previa = await fetch(url("/previa-preco"), { method: "POST", headers: headers(), body: JSON.stringify({ custoUnitario: 18, modoPreco: "preco", precoSugerido: 49.9 }) });
    expect(previa.status).toBe(200);
    expect(((await previa.json()) as { data: { percentualAcrescimo: number } }).data.percentualAcrescimo).toBe(177.22);

    const descarte = await fetch(url(`/${aquisicao.id}`), { method: "DELETE", headers: headers() });
    expect(descarte.status).toBe(409);
  });
});
