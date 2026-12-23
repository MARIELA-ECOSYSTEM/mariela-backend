import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { getConnectionToken } from "@nestjs/mongoose";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Connection } from "mongoose";
import { AppModule } from "../../app.module.js";
import { HttpExceptionFilter } from "../../common/filters/http-exception.filter.js";
import { ResponseInterceptor } from "../../common/interceptors/response.interceptor.js";
import { validationExceptionFactory } from "../../common/pipes/validation-exception-factory.js";
import { MONGODB_URI_TESTE } from "../../test-utils/mongo-teste.util.js";
import { AuthService } from "./auth.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import { capturarEventosSeguranca } from "../../test-utils/eventos-seguranca.util.js";

// Aquisições (spec v3, seção 14) — eventos de segurança vão para o log técnico; os testes observam o destino.
let seg: ReturnType<typeof capturarEventosSeguranca>;
beforeAll(() => {
  seg = capturarEventosSeguranca();
});
afterAll(() => {
  seg.restaurar();
});

/**
 * Diferente de `auth.service.spec.ts` (chama o service diretamente), este
 * teste sobe a aplicação HTTP DE VERDADE — mesmos guards, mesmo pipeline de
 * exceções, mesmo prefixo global — usando `fetch()` nativo (Bun/Node 18+),
 * sem adicionar `supertest` como dependência.
 */
describe("HTTP — autenticação e proteção de rotas (integração — servidor real)", () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let connection: Connection;
  let accessToken: string;

  beforeAll(async () => {
    process.env["MONGODB_URI"] = MONGODB_URI_TESTE;
    app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false });

    // Mesmo pipeline de `main.ts` — o teste teria valor limitado se não
    // exercitasse a configuração real de validação/erro/envelope.
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        exceptionFactory: validationExceptionFactory,
      }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new ResponseInterceptor());
    app.setGlobalPrefix("api/v1", { exclude: ["health", "docs"] });

    const swaggerConfig = new DocumentBuilder().setTitle("MARIELA API").addBearerAuth().build();
    SwaggerModule.setup("docs", app, SwaggerModule.createDocument(app, swaggerConfig));

    await app.init();
    await app.listen(0);
    const endereco = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${endereco.port}`;
    connection = app.get(getConnectionToken());

    const authService = app.get(AuthService);
    const email = `teste.http.${Date.now()}@mariela.dev`;
    await authService.criarAdminSeed({ nome: "HTTP", email, senha: "senha-forte-123" });
    const login = await authService.login({ usuario: email, senha: "senha-forte-123" }, { ip: null, userAgent: null });
    accessToken = login.accessToken;
  });

  afterAll(async () => {
    await connection.collection("usuarios").deleteMany({});
    await connection.collection("refresh_tokens").deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: "usuario" });
    await app.close();
  });

  it("GET /health responde 200 sem token", async () => {
    const resposta = await fetch(`${baseUrl}/health`);
    expect(resposta.status).toBe(200);
  });

  describe("Fase 8.1 (DT-06) — GET /health com versão e commit", () => {
    const versaoDoPackage = (JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string }).version;
    type CorpoSaude = { data: Record<string, unknown> };

    async function saude(): Promise<CorpoSaude["data"]> {
      const resposta = await fetch(`${baseUrl}/health`);
      expect(resposta.status).toBe(200);
      return ((await resposta.json()) as CorpoSaude).data;
    }

    it("sem RENDER_GIT_COMMIT: versao do package.json e commit null; nenhuma outra chave nova", async () => {
      const anterior = process.env["RENDER_GIT_COMMIT"];
      delete process.env["RENDER_GIT_COMMIT"];
      try {
        const corpo = await saude();
        expect(corpo["versao"]).toBe(versaoDoPackage);
        expect(corpo["commit"]).toBeNull();
        expect(Object.keys(corpo).sort()).toEqual(["commit", "database", "midia", "status", "timestamp", "uptime", "versao"]);
        // Fase 8.6 — só se a mídia está configurada e a ORIGEM pública (nunca conta, bucket ou credencial).
        expect(Object.keys(corpo["midia"] as object).sort()).toEqual(["configurada", "origemPublica"]);
      } finally {
        if (anterior !== undefined) process.env["RENDER_GIT_COMMIT"] = anterior;
      }
    });

    it("com RENDER_GIT_COMMIT (SHA): commit em minúsculas; valor fora do formato vira null; nada mais do ambiente aparece", async () => {
      const anterior = process.env["RENDER_GIT_COMMIT"];
      try {
        process.env["RENDER_GIT_COMMIT"] = "CA6FFC93D9A24C8B6C6E3BB5658F79067F09078E";
        const comCommit = await saude();
        expect(comCommit["commit"]).toBe("ca6ffc93d9a24c8b6c6e3bb5658f79067f09078e");
        expect(comCommit["versao"]).toBe(versaoDoPackage);

        process.env["RENDER_GIT_COMMIT"] = "mongodb://usuario:senha@host/db";
        const invalido = await saude();
        expect(invalido["commit"]).toBeNull();
        const texto = JSON.stringify(invalido);
        for (const proibido of ["mongodb://", "senha", "JWT", process.env["JWT_ACCESS_SECRET"] ?? "<sem-segredo>"]) expect(texto).not.toContain(proibido);
      } finally {
        if (anterior === undefined) delete process.env["RENDER_GIT_COMMIT"];
        else process.env["RENDER_GIT_COMMIT"] = anterior;
      }
    });
  });

  it("GET /api/v1/produtos SEM token retorna 401 no envelope de erro", async () => {
    const resposta = await fetch(`${baseUrl}/api/v1/produtos`);
    const corpo = (await resposta.json()) as { statusCode: number; code: string };
    expect(resposta.status).toBe(401);
    expect(corpo.code).toBeTruthy();
  });

  it("GET /api/v1/estoque SEM token retorna 401", async () => {
    const resposta = await fetch(`${baseUrl}/api/v1/estoque`);
    expect(resposta.status).toBe(401);
  });

  it("GET /api/v1/produtos COM token válido retorna 200", async () => {
    const resposta = await fetch(`${baseUrl}/api/v1/produtos`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(resposta.status).toBe(200);
  });

  it("GET /api/v1/estoque COM token válido retorna 200", async () => {
    const resposta = await fetch(`${baseUrl}/api/v1/estoque`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(resposta.status).toBe(200);
  });

  it("Etapa 18.20 — GET /api/v1/produtos com token ADULTERADO (assinatura inválida) retorna 401", async () => {
    // Altera o último caractere da assinatura (3ª parte do JWT) — payload
    // continua decodificável, mas a assinatura não bate mais com o segredo.
    const partes = accessToken.split(".");
    const assinaturaAdulterada = partes[2]!.slice(0, -1) + (partes[2]!.endsWith("A") ? "B" : "A");
    const tokenAdulterado = `${partes[0]}.${partes[1]}.${assinaturaAdulterada}`;

    const resposta = await fetch(`${baseUrl}/api/v1/produtos`, {
      headers: { authorization: `Bearer ${tokenAdulterado}` },
    });
    expect(resposta.status).toBe(401);
  });

  it("Etapa 18.20 — GET /api/v1/produtos com token malformado (não é um JWT) retorna 401", async () => {
    const resposta = await fetch(`${baseUrl}/api/v1/produtos`, {
      headers: { authorization: "Bearer isto-nao-e-um-jwt-valido" },
    });
    expect(resposta.status).toBe(401);
  });

  it("POST /api/v1/auth/login com credenciais corretas devolve tokens no envelope padrão", async () => {
    const email = `teste.http.login.${Date.now()}@mariela.dev`;
    const authService = app.get(AuthService);
    await authService.criarAdminSeed({ nome: "Login HTTP", email, senha: "senha-forte-123" });

    const resposta = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ usuario: email, senha: "senha-forte-123" }),
    });
    const corpo = (await resposta.json()) as { data: { accessToken: string; refreshToken: string; usuario: unknown } };

    expect(resposta.status).toBe(201); // POST sem @HttpCode = 201 (padrão do Nest)
    expect(corpo.data.accessToken).toBeTruthy();
    expect(corpo.data.refreshToken).toBeTruthy();
    expect(JSON.stringify(corpo.data)).not.toContain("senhaHash");
  });

  describe("Fase 8.6 (D-10) — POST /auth/senha: o ADMIN troca a própria senha", () => {
    const json = { "content-type": "application/json" };
    async function entrar(email: string, senha: string) {
      const r = await fetch(`${baseUrl}/api/v1/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ usuario: email, senha }) });
      return { status: r.status, corpo: r.status === 201 ? ((await r.json()) as { data: { accessToken: string; refreshToken: string } }).data : null };
    }
    const trocar = (token: string | null, corpo: unknown) =>
      fetch(`${baseUrl}/api/v1/auth/senha`, {
        method: "POST",
        headers: { ...json, ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(corpo),
      });

    it("401 sem token; 400 com senha atual errada, nova curta ou igual à atual — nada muda", async () => {
      const email = `teste.http.senha.a.${Date.now()}@mariela.dev`;
      await app.get(AuthService).criarAdminSeed({ nome: "Senha A", email, senha: "senha-forte-123" });
      const { corpo } = await entrar(email, "senha-forte-123");
      expect((await trocar(null, { senhaAtual: "senha-forte-123", novaSenha: "outra-senha-456" })).status).toBe(401);
      for (const [pedido, campo] of [
        [{ senhaAtual: "errada-000000", novaSenha: "outra-senha-456" }, "senhaAtual"],
        [{ senhaAtual: "senha-forte-123", novaSenha: "curta" }, "novaSenha"],
        [{ senhaAtual: "senha-forte-123", novaSenha: "senha-forte-123" }, "novaSenha"],
      ] as const) {
        const r = await trocar(corpo!.accessToken, pedido);
        expect(r.status).toBe(400);
        const erro = (await r.json()) as { errors: { field: string }[] };
        expect(erro.errors.map((e) => e.field)).toContain(campo);
      }
      expect((await entrar(email, "senha-forte-123")).status).toBe(201); // a senha original continua valendo
    });

    it("200: senha nova passa a valer, a antiga não; TODAS as sessões são revogadas; evento sem dados sensíveis", async () => {
      const email = `teste.http.senha.b.${Date.now()}@mariela.dev`;
      await app.get(AuthService).criarAdminSeed({ nome: "Senha B", email, senha: "senha-forte-123" });
      const primeira = (await entrar(email, "senha-forte-123")).corpo!;
      const segunda = (await entrar(email, "senha-forte-123")).corpo!;
      const r = await trocar(primeira.accessToken, { senhaAtual: "senha-forte-123", novaSenha: "nova-senha-789" });
      expect(r.status).toBe(200);
      expect(((await r.json()) as { data: { sessoesRevogadas: number } }).data.sessoesRevogadas).toBeGreaterThanOrEqual(2);
      for (const sessao of [primeira, segunda]) {
        const refresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, { method: "POST", headers: json, body: JSON.stringify({ refreshToken: sessao.refreshToken }) });
        expect(refresh.status).toBe(401);
      }
      expect((await entrar(email, "senha-forte-123")).status).toBe(401);
      expect((await entrar(email, "nova-senha-789")).status).toBe(201);
      const usuario = await connection.collection("usuarios").findOne({ email });
      const eventos = seg.de(usuario!["_id"], "ADMIN_PASSWORD_CHANGED");
      expect(eventos).toHaveLength(1);
      const texto = JSON.stringify(eventos);
      for (const proibido of ["senha-forte-123", "nova-senha-789", "senhaHash", primeira.refreshToken]) expect(texto).not.toContain(proibido);
    });
  });

  it("POST /api/v1/auth/login com senha errada retorna 401 sem revelar a causa", async () => {
    const resposta = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ usuario: "ninguem@mariela.dev", senha: "errada" }),
    });
    expect(resposta.status).toBe(401);
  });

  it("GET /api/v1/auth/me com o token emitido no login devolve o usuário sem senha", async () => {
    const resposta = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const corpo = (await resposta.json()) as { data: Record<string, unknown> };
    expect(resposta.status).toBe(200);
    expect(corpo.data["senhaHash"]).toBeUndefined();
  });

  it("GET /docs (Swagger) continua acessível", async () => {
    const resposta = await fetch(`${baseUrl}/docs`);
    expect(resposta.status).toBe(200);
  });

  it("GET /docs-json documenta as rotas de auth e exige BearerAuth em Produtos", async () => {
    const resposta = await fetch(`${baseUrl}/docs-json`);
    const documento = (await resposta.json()) as {
      paths: Record<string, unknown>;
      components?: { securitySchemes?: Record<string, unknown> };
    };
    expect(Object.keys(documento.paths)).toEqual(
      expect.arrayContaining([
        "/api/v1/auth/login",
        "/api/v1/auth/refresh",
        "/api/v1/auth/logout",
        "/api/v1/auth/me",
      ]),
    );
    expect(documento.components?.securitySchemes).toBeTruthy();
  });
});
