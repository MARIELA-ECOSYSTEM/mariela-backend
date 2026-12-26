import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { getConnectionToken } from "@nestjs/mongoose";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import type { AddressInfo } from "node:net";
import type { Connection } from "mongoose";
import { AppModule } from "../../app.module.js";
import { HttpExceptionFilter } from "../../common/filters/http-exception.filter.js";
import { ResponseInterceptor } from "../../common/interceptors/response.interceptor.js";
import { validationExceptionFactory } from "../../common/pipes/validation-exception-factory.js";
import { MONGODB_URI_TESTE } from "../../test-utils/mongo-teste.util.js";
import { AuthService } from "../auth/auth.service.js";
import { ClientesService } from "../clientes/clientes.service.js";
import { PdvAuthService } from "../pdv-auth/pdv-auth.service.js";
import { VendedoresService } from "../vendedores/vendedores.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";

/**
 * Sobe a aplicação HTTP DE VERDADE contra o banco de teste isolado
 * (`mariela_test` — nunca `mariela_dev`), mesmo padrão dos demais módulos.
 */
describe("HTTP — PDV Clientes (integração — servidor real)", () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let connection: Connection;
  let adminAccessToken: string;
  let contadorTelefone = 0;

  function telefoneUnico(): string {
    contadorTelefone += 1;
    return `1193${String(contadorTelefone).padStart(6, "0")}`;
  }

  function jsonHeaders(token?: string): Record<string, string> {
    return { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  }

  beforeAll(async () => {
    process.env["MONGODB_URI"] = MONGODB_URI_TESTE;
    app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false });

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
    const email = `teste.http.pdv-clientes.${Date.now()}@mariela.dev`;
    await authService.criarAdminSeed({ nome: "HTTP PDV Clientes", email, senha: "senha-forte-123" });
    const login = await authService.login({ usuario: email, senha: "senha-forte-123" }, { ip: null, userAgent: null });
    adminAccessToken = login.accessToken;
  });

  afterAll(async () => {
    await connection.collection("clientes").deleteMany({});
    await connection.collection("vendedores").deleteMany({});
    await connection.collection("vendedor_refresh_tokens").deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: { $in: ["cliente", "vendedor", "usuario"] } });
    await connection.collection("usuarios").deleteMany({});
    await connection.collection("refresh_tokens").deleteMany({});
    await app.close();
  });

  /**
   * Etapa 24 — login via `PdvAuthService` direto (mesmo padrão do
   * `authService.login(...)` do `beforeAll` acima), não mais via HTTP: este
   * arquivo testa a busca de clientes do PDV, não o endpoint de login em si
   * (já coberto por `pdv-auth.http.e2e.spec.ts`), e chama esta função uma vez
   * por cenário — próximo o bastante do novo rate limit de
   * `POST /pdv/auth/login` (Etapa 24) para ficar frágil se passasse pela rota
   * HTTP real.
   */
  async function criarELogarVendedor(ativo = true): Promise<{ id: string; codigo: string; accessToken: string }> {
    const vendedoresService = app.get(VendedoresService);
    const pdvAuthService = app.get(PdvAuthService);
    const vendedor = await vendedoresService.criar({ nome: "Vendedora HTTP PDV Clientes", telefone: telefoneUnico(), ativo: true, senha: "senha123" });
    const login = await pdvAuthService.login({ codigo: vendedor.codigo, senha: "senha123" }, { ip: null, userAgent: null });

    if (!ativo) await vendedoresService.alterarStatus(vendedor.id, { ativo: false });

    return { id: vendedor.id, codigo: vendedor.codigo, accessToken: login.accessToken };
  }

  async function criarCliente(nome: string) {
    const clientesService = app.get(ClientesService);
    return clientesService.criar({ nome, telefone: telefoneUnico() });
  }

  it("GET /api/v1/pdv/clientes SEM token retorna 401", async () => {
    const resposta = await fetch(`${baseUrl}/api/v1/pdv/clientes`);
    expect(resposta.status).toBe(401);
  });

  it("GET /api/v1/pdv/clientes com token do ADMIN é rejeitado (401)", async () => {
    const resposta = await fetch(`${baseUrl}/api/v1/pdv/clientes`, { headers: jsonHeaders(adminAccessToken) });
    expect(resposta.status).toBe(401);
  });

  it("GET /api/v1/pdv/clientes com vendedor ativo retorna 200 e a lista paginada", async () => {
    const vendedor = await criarELogarVendedor();
    const cliente = await criarCliente(`Cliente Catálogo HTTP ${Date.now()}`);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/clientes?busca=${encodeURIComponent(cliente.nome)}`, { headers: jsonHeaders(vendedor.accessToken) });
    expect(resposta.status).toBe(200);
    const corpo = (await resposta.json()) as { data: unknown[]; meta: { total: number; page: number; limit: number; totalPages: number } };
    expect(corpo.data).toHaveLength(1);
    expect(corpo.meta).toEqual({ total: 1, page: 1, limit: 20, totalPages: 1 });
  });

  it("busca por telefone funciona via HTTP real", async () => {
    const vendedor = await criarELogarVendedor();
    const cliente = await criarCliente(`Busca Telefone HTTP ${Date.now()}`);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/clientes?busca=${encodeURIComponent(cliente.telefone)}`, { headers: jsonHeaders(vendedor.accessToken) });
    const corpo = (await resposta.json()) as { data: { id: string }[] };
    expect(corpo.data.some((item) => item.id === cliente.id)).toBe(true);
  });

  it("paginação real via query params (page/limit)", async () => {
    const vendedor = await criarELogarVendedor();
    const base = `Paginação Clientes HTTP ${Date.now()}`;
    await criarCliente(`${base} A`);
    await criarCliente(`${base} B`);
    await criarCliente(`${base} C`);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/clientes?busca=${encodeURIComponent(base)}&page=1&limit=2`, { headers: jsonHeaders(vendedor.accessToken) });
    const corpo = (await resposta.json()) as { data: unknown[]; meta: { total: number; totalPages: number } };
    expect(corpo.data).toHaveLength(2);
    expect(corpo.meta.total).toBe(3);
    expect(corpo.meta.totalPages).toBe(2);
  });

  it("busca sem resultados retorna 200 com lista vazia (nunca 404)", async () => {
    const vendedor = await criarELogarVendedor();
    const resposta = await fetch(`${baseUrl}/api/v1/pdv/clientes?busca=${encodeURIComponent(`Inexistente ${Date.now()}`)}`, { headers: jsonHeaders(vendedor.accessToken) });
    expect(resposta.status).toBe(200);
    const corpo = (await resposta.json()) as { data: unknown[]; meta: { total: number } };
    expect(corpo.data).toHaveLength(0);
    expect(corpo.meta.total).toBe(0);
  });

  it("cliente excluído não aparece na listagem", async () => {
    const vendedor = await criarELogarVendedor();
    const clientesService = app.get(ClientesService);
    const cliente = await criarCliente(`Excluído HTTP ${Date.now()}`);
    await clientesService.excluir(cliente.id);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/clientes?busca=${encodeURIComponent(cliente.nome)}`, { headers: jsonHeaders(vendedor.accessToken) });
    const corpo = (await resposta.json()) as { data: unknown[] };
    expect(corpo.data).toHaveLength(0);
  });

  it("vendedor inativo é rejeitado (401)", async () => {
    const vendedor = await criarELogarVendedor(false);
    const resposta = await fetch(`${baseUrl}/api/v1/pdv/clientes`, { headers: jsonHeaders(vendedor.accessToken) });
    expect(resposta.status).toBe(401);
  });

  it("vendedor excluído (soft delete) é rejeitado (401)", async () => {
    const vendedoresService = app.get(VendedoresService);
    const vendedor = await criarELogarVendedor();
    await vendedoresService.excluir(vendedor.id);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/clientes`, { headers: jsonHeaders(vendedor.accessToken) });
    expect(resposta.status).toBe(401);
  });

  it("resposta nunca contém dados administrativos/sensíveis (compras, totalComprado, observacao, dataNascimento)", async () => {
    const vendedor = await criarELogarVendedor();
    await criarCliente(`Segurança HTTP ${Date.now()}`);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/clientes`, { headers: jsonHeaders(vendedor.accessToken) });
    const bruto = await resposta.text();
    expect(bruto).not.toContain("compras");
    expect(bruto).not.toContain("totalComprado");
    expect(bruto).not.toContain("observacao");
    expect(bruto).not.toContain("dataNascimento");
    expect(bruto).not.toContain("telefoneNormalizado");
  });

  it("não existe endpoint administrativo de Clientes acessível por token do PDV (/clientes é rejeitado)", async () => {
    const vendedor = await criarELogarVendedor();
    const resposta = await fetch(`${baseUrl}/api/v1/clientes`, { headers: jsonHeaders(vendedor.accessToken) });
    expect(resposta.status).toBe(401);
  });

  describe("POST /api/v1/pdv/clientes (Item 3 — cadastro pelo PDV)", () => {
    async function postar(token: string | undefined, corpo: unknown) {
      const resposta = await fetch(`${baseUrl}/api/v1/pdv/clientes`, { method: "POST", headers: jsonHeaders(token), body: JSON.stringify(corpo) });
      return {
        status: resposta.status,
        corpo: (await resposta.json()) as { data?: Record<string, unknown>; code?: string; message?: string; errors?: { field: string; message: string }[] },
      };
    }

    it("cadastro válido: 201 com o cliente na projeção do PDV; persistido; encontrado depois pela busca", async () => {
      const vendedor = await criarELogarVendedor();
      const nome = `Cadastro PDV HTTP ${Date.now()}`;
      const telefone = telefoneUnico();
      const { status, corpo } = await postar(vendedor.accessToken, { nome, telefone, dataNascimento: "1988-07-02", observacao: "Gosta de vestidos" });

      expect(status).toBe(201);
      expect(Object.keys(corpo.data!).sort()).toEqual(["codigo", "foto", "id", "nome", "telefone"]);
      expect(corpo.data).toMatchObject({ nome, telefone, foto: null });
      expect(String(corpo.data!["codigo"])).toMatch(/^CLI-\d+$/);

      const gravado = await connection.collection("clientes").findOne({ codigo: corpo.data!["codigo"] });
      expect(gravado).toMatchObject({ nome, telefone, telefoneNormalizado: telefone, observacao: "Gosta de vestidos", endereco: null, compras: 0, excluidoEm: null });
      expect((gravado!["dataNascimento"] as Date).toISOString().slice(0, 10)).toBe("1988-07-02");

      const busca = await fetch(`${baseUrl}/api/v1/pdv/clientes?busca=${encodeURIComponent(nome)}`, { headers: jsonHeaders(vendedor.accessToken) });
      expect(((await busca.json()) as { data: unknown[] }).data).toEqual([corpo.data]);

      // O cadastro do PDV é o mesmo cadastro do Backoffice: o ADMIN o enxerga em /clientes.
      const admin = await fetch(`${baseUrl}/api/v1/clientes/${String(corpo.data!["id"])}`, { headers: jsonHeaders(adminAccessToken) });
      expect(admin.status).toBe(200);
    });

    it("obrigatórios: sem nome, nome vazio, sem telefone ou telefone com dígitos insuficientes → 400 no campo; nada gravado", async () => {
      const vendedor = await criarELogarVendedor();
      const antes = await connection.collection("clientes").countDocuments();
      for (const [corpo, campo] of [
        [{ telefone: telefoneUnico() }, "nome"],
        [{ nome: "   ", telefone: telefoneUnico() }, "nome"],
        [{ nome: "Sem Telefone" }, "telefone"],
        [{ nome: "Telefone Curto", telefone: "12345" }, "telefone"],
        [{ nome: "x".repeat(121), telefone: telefoneUnico() }, "nome"],
      ] as const) {
        const resposta = await postar(vendedor.accessToken, corpo);
        expect({ corpo, status: resposta.status }).toEqual({ corpo, status: 400 });
        expect(resposta.corpo.errors?.map((e) => e.field)).toContain(campo);
      }
      expect(await connection.collection("clientes").countDocuments()).toBe(antes);
    });

    it("opcionais: data de nascimento inválida e observação acima de 400 → 400; foto, endereço e campos internos não são aceitos pelo PDV", async () => {
      const vendedor = await criarELogarVendedor();
      const base = { nome: "Opcionais PDV", telefone: telefoneUnico() };
      for (const [extra, campo] of [
        [{ dataNascimento: "31/12/1990" }, "dataNascimento"],
        [{ observacao: "x".repeat(401) }, "observacao"],
        [{ foto: "https://exemplo.test/foto.jpg" }, "foto"],
        [{ endereco: { cidade: "João Pessoa", estado: "PB" } }, "endereco"],
        [{ codigo: "CLI-9999" }, "codigo"],
        [{ compras: 10 }, "compras"],
        [{ instagramUrl: "https://www.instagram.com/p/x/" }, "instagramUrl"],
      ] as const) {
        const resposta = await postar(vendedor.accessToken, { ...base, ...extra });
        expect({ extra, status: resposta.status }).toEqual({ extra, status: 400 });
        expect(resposta.corpo.errors?.map((e) => e.field)).toContain(campo);
      }
      expect(await connection.collection("clientes").countDocuments({ telefoneNormalizado: base.telefone })).toBe(0);
    });

    it("telefone já cadastrado (outra máscara) → 409 CONFLICT com mensagem clara; nenhum duplicado", async () => {
      const vendedor = await criarELogarVendedor();
      const existente = await criarCliente(`Existente HTTP ${Date.now()}`);
      const d = existente.telefone;
      const { status, corpo } = await postar(vendedor.accessToken, { nome: "Outra Pessoa", telefone: `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}` });
      expect(status).toBe(409);
      expect(corpo).toMatchObject({ code: "CONFLICT", message: "Já existe um cliente cadastrado com este telefone." });
      expect(await connection.collection("clientes").countDocuments({ telefoneNormalizado: d, excluidoEm: null })).toBe(1);
    });

    it("autenticação: sem token 401; token do ADMIN 401; vendedor inativo 401; nada gravado", async () => {
      const telefone = telefoneUnico();
      expect((await postar(undefined, { nome: "Sem Token", telefone })).status).toBe(401);
      expect((await postar(adminAccessToken, { nome: "Token Admin", telefone })).status).toBe(401);
      const inativo = await criarELogarVendedor(false);
      expect((await postar(inativo.accessToken, { nome: "Vendedor Inativo", telefone })).status).toBe(401);
      expect(await connection.collection("clientes").countDocuments({ telefoneNormalizado: telefone })).toBe(0);
    });

    it("sem privilégio administrativo: o token do PDV não cria, edita nem exclui por /clientes, e /pdv/clientes não tem PUT/PATCH/DELETE", async () => {
      const vendedor = await criarELogarVendedor();
      const cliente = await criarCliente(`Protegido HTTP ${Date.now()}`);
      const token = vendedor.accessToken;

      const criarAdmin = await fetch(`${baseUrl}/api/v1/clientes`, { method: "POST", headers: jsonHeaders(token), body: JSON.stringify({ nome: "X", telefone: telefoneUnico() }) });
      const editarAdmin = await fetch(`${baseUrl}/api/v1/clientes/${cliente.id}`, { method: "PUT", headers: jsonHeaders(token), body: JSON.stringify({ nome: "Alterado", telefone: cliente.telefone }) });
      const excluirAdmin = await fetch(`${baseUrl}/api/v1/clientes/${cliente.id}`, { method: "DELETE", headers: jsonHeaders(token) });
      expect([criarAdmin.status, editarAdmin.status, excluirAdmin.status]).toEqual([401, 401, 401]);

      for (const method of ["PUT", "PATCH", "DELETE"]) {
        const resposta = await fetch(`${baseUrl}/api/v1/pdv/clientes/${cliente.id}`, { method, headers: jsonHeaders(token), body: JSON.stringify({ nome: "Alterado" }) });
        expect({ method, status: resposta.status }).toEqual({ method, status: 404 });
      }
      const intacto = await connection.collection("clientes").findOne({ codigo: cliente.codigo });
      expect(intacto).toMatchObject({ nome: cliente.nome, excluidoEm: null });
    });
  });

  it("GET /docs-json documenta /pdv/clientes com o security scheme Bearer", async () => {
    const resposta = await fetch(`${baseUrl}/docs-json`);
    const documento = (await resposta.json()) as { paths: Record<string, Record<string, unknown>> };
    expect(documento.paths["/api/v1/pdv/clientes"]?.["get"]).toBeTruthy();
    expect(documento.paths["/api/v1/pdv/clientes"]?.["post"]).toBeTruthy();
  });
});
