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
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { AuthService } from "../auth/auth.service.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";

/**
 * Sobe a aplicação HTTP DE VERDADE (mesmos guards, mesmo pipeline de
 * exceções, mesmo prefixo global) — mesmo padrão de `adquirentes.http.e2e.spec.ts`.
 *
 * Escopo (Etapa 12.2): validar a FRONTEIRA HTTP → Guard → ValidationPipe →
 * Controller → Service → MongoDB → serialização. A regra de negócio em si
 * (cálculo de margem, normalização de cor/tamanho, derivação de
 * quantidade…) já está exaustivamente coberta em `produtos.service.spec.ts`
 * — não duplicada aqui.
 */
describe("HTTP — Produtos (integração — servidor real)", () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let connection: Connection;
  let adminAccessToken: string;

  function jsonHeaders(token?: string): Record<string, string> {
    return { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  }

  function payloadProduto(extra: Record<string, unknown> = {}) {
    return {
      nome: `Produto HTTP ${Date.now()}-${Math.random()}`,
      categoria: "Vestidos",
      
      precoVenda: 100,
      ehNovidade: false,
      ...extra,
    };
  }

  async function criarProdutoViaHttp(extra: Record<string, unknown> = {}) {
    const resposta = await fetch(`${baseUrl}/api/v1/produtos`, {
      method: "POST",
      headers: jsonHeaders(adminAccessToken),
      body: JSON.stringify(payloadProduto(extra)),
    });
    const corpo = (await resposta.json()) as { data: { id: string; codProduto: string } };
    return corpo.data;
  }

  async function adicionarVarianteViaHttp(produtoId: string, extra: Record<string, unknown> = {}) {
    const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produtoId}/variantes`, {
      method: "POST",
      headers: jsonHeaders(adminAccessToken),
      body: JSON.stringify({ cor: "Preto", ...extra }),
    });
    const corpo = (await resposta.json()) as { data: { id: string } };
    return corpo.data;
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
    const email = `teste.http.produtos.${Date.now()}@mariela.dev`;
    await authService.criarAdminSeed({ nome: "HTTP Produtos", email, senha: "senha-forte-123" });
    const login = await authService.login({ usuario: email, senha: "senha-forte-123" }, { ip: null, userAgent: null });
    adminAccessToken = login.accessToken;

    // Fase 54.2 — pré-requisito: toda cor/tamanho usado neste arquivo precisa
    // existir em `configuracoes.cores`/`tamanhos` antes de `POST /variantes`.
    const configuracoesService = app.get(ConfiguracoesService);
    const cores = [
      "Azul Marinho", "Bege", "Branco", "Cinza Chumbo", "Cinza", "Dourado", "Grafite",
      "Marrom", "Prata", "Preto", "Rosa Claro", "Rosa", "Roxo", "Turquesa", "Verde", "Vermelho",
    ];
    for (const cor of cores) await garantirItemConfiguracao(configuracoesService, "cores", cor);
    for (const tamanho of ["G", "M", "P"]) await garantirItemConfiguracao(configuracoesService, "tamanhos", tamanho);
    await garantirItemConfiguracao(configuracoesService, "categorias", "Vestidos");
  });

  afterAll(async () => {
    await connection.collection("produtos").deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: { $in: ["produto", "usuario"] } });
    await connection.collection("usuarios").deleteMany({});
    await connection.collection("refresh_tokens").deleteMany({});
    await app.close();
  });

  describe("autenticação", () => {
    it("GET /produtos SEM token retorna 401", async () => {
      const resposta = await fetch(`${baseUrl}/api/v1/produtos`, { headers: jsonHeaders() });
      expect(resposta.status).toBe(401);
    });

    it("POST /produtos SEM token retorna 401", async () => {
      const resposta = await fetch(`${baseUrl}/api/v1/produtos`, { method: "POST", headers: jsonHeaders(), body: "{}" });
      expect(resposta.status).toBe(401);
    });
  });

  describe("POST /produtos", () => {
    it("cria o produto e devolve a resposta serializada, com código gerado pelo backend", async () => {
      const resposta = await fetch(`${baseUrl}/api/v1/produtos`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify(payloadProduto({ nome: "Vestido Serialização" })),
      });
      expect(resposta.status).toBe(201);
      const corpo = (await resposta.json()) as { data: Record<string, unknown> };
      expect(corpo.data["codProduto"]).toMatch(/^PROD-\d{4}$/);
      // Aquisições — sem custo único nem margem no cadastro; o lote nasce sem aquisição e com custo desconhecido.
      expect(corpo.data["margemLucro"]).toBeUndefined();
      expect(corpo.data["precoCusto"]).toBeUndefined();
      expect(corpo.data["aquisicaoId"]).toBeNull();
      expect(corpo.data["custo"]).toEqual({ unitario: null, classificacao: "desconhecido", definidoEm: null });
      expect(corpo.data["quantidadeTotal"]).toBe(0);
      expect(corpo.data["variantes"]).toEqual([]);
      expect(corpo.data["id"]).toBeTruthy();
      // Nunca vaza campos internos.
      expect(corpo.data["excluidoEm"]).toBeUndefined();
      expect(corpo.data["_id"]).toBeUndefined();
      expect(corpo.data["__v"]).toBeUndefined();
    });

    it("DTO inválido (sem nome) retorna 400", async () => {
      const { nome: _nome, ...semNome } = payloadProduto();
      const resposta = await fetch(`${baseUrl}/api/v1/produtos`, { method: "POST", headers: jsonHeaders(adminAccessToken), body: JSON.stringify(semNome) });
      expect(resposta.status).toBe(400);
    });

    it("campos calculados/protegidos no payload são rejeitados (400) pelo whitelist global — nunca usados como autoridade", async () => {
      for (const campoExtra of [
        { codProduto: "PROD-9999" },
        { margemLucro: 999 },
        { precoCusto: 50 },
        { custo: { unitario: 10, classificacao: "real" } },
        { aquisicaoId: "6b2aa577975d461ef20e70df" },
        { quantidadeTotal: 100 },
        { ehPromocao: true },
        { precoPromocional: 1 },
      ]) {
        const resposta = await fetch(`${baseUrl}/api/v1/produtos`, {
          method: "POST",
          headers: jsonHeaders(adminAccessToken),
          body: JSON.stringify(payloadProduto(campoExtra)),
        });
        expect(resposta.status).toBe(400);
      }
    });

    it("Fase 55.1 — categoria não cadastrada em configuracoes retorna 400 com a mensagem de negócio exata", async () => {
      const resposta = await fetch(`${baseUrl}/api/v1/produtos`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify(payloadProduto({ categoria: `CategoriaHttpNuncaCadastrada-${Date.now()}` })),
      });
      expect(resposta.status).toBe(400);
      const corpo = (await resposta.json()) as { message: string };
      expect(corpo.message).toBe(
        "Esta categoria não está cadastrada nas configurações da loja. Cadastre a categoria antes de utilizá-la em um produto.",
      );
    });
  });

  describe("GET /produtos e /produtos/:id", () => {
    it("lista produtos com meta/facets e encontra pela busca", async () => {
      const nomeUnico = `Busca Única ${Date.now()}`;
      await criarProdutoViaHttp({ nome: nomeUnico });

      const resposta = await fetch(`${baseUrl}/api/v1/produtos?busca=${encodeURIComponent(nomeUnico)}`, { headers: jsonHeaders(adminAccessToken) });
      expect(resposta.status).toBe(200);
      const corpo = (await resposta.json()) as { data: { nome: string }[]; meta: { total: number }; facets: Record<string, unknown> };
      expect(corpo.data).toHaveLength(1);
      expect(corpo.data[0]?.nome).toBe(nomeUnico);
      expect(corpo.meta.total).toBe(1);
      expect(corpo.facets["categorias"]).toBeTruthy();
    });

    it("GET /produtos/:id inexistente retorna 404", async () => {
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/65f1a2b3c4d5e6f7a8b9c0d1`, { headers: jsonHeaders(adminAccessToken) });
      expect(resposta.status).toBe(404);
    });
  });

  describe("GET /produtos: contrato duplo (Etapa 20.01A)", () => {
    it("SEM page/limit: devolve TODOS os produtos que casam o filtro, nunca truncados pelo limite padrão (20)", async () => {
      const marcador = `Contrato20_01A_${Date.now()}`;
      const quantidade = 22;
      for (let indice = 0; indice < quantidade; indice += 1) {
        await criarProdutoViaHttp({ nome: `${marcador} ${indice}` });
      }

      // Continua enviando `busca`/`ordenarPor`/`ordem` (como o Backoffice sempre
      // faz, via `produtosApi.listar`) — só NÃO envia page/limit.
      const resposta = await fetch(
        `${baseUrl}/api/v1/produtos?busca=${encodeURIComponent(marcador)}&ordenarPor=nome&ordem=asc`,
        { headers: jsonHeaders(adminAccessToken) },
      );
      expect(resposta.status).toBe(200);
      const corpo = (await resposta.json()) as {
        data: { nome: string }[];
        meta: { total: number; page: number; limit: number; totalPages: number };
        facets: Record<string, unknown>;
      };
      expect(corpo.data).toHaveLength(quantidade);
      expect(corpo.meta.total).toBe(quantidade);
      expect(corpo.meta.limit).toBe(quantidade);
      expect(corpo.meta.page).toBe(1);
      expect(corpo.meta.totalPages).toBe(1);
      expect(corpo.facets["categorias"]).toBeTruthy();
    });

    it("COM page/limit explícitos: preserva o contrato paginado existente, truncando de verdade", async () => {
      const marcador = `Contrato20_01A_Paginado_${Date.now()}`;
      for (let indice = 0; indice < 3; indice += 1) {
        await criarProdutoViaHttp({ nome: `${marcador} ${indice}` });
      }

      const resposta = await fetch(
        `${baseUrl}/api/v1/produtos?busca=${encodeURIComponent(marcador)}&page=1&limit=2`,
        { headers: jsonHeaders(adminAccessToken) },
      );
      expect(resposta.status).toBe(200);
      const corpo = (await resposta.json()) as {
        data: unknown[];
        meta: { total: number; page: number; limit: number; totalPages: number };
      };
      expect(corpo.data).toHaveLength(2);
      expect(corpo.meta.total).toBe(3);
      expect(corpo.meta.page).toBe(1);
      expect(corpo.meta.limit).toBe(2);
      expect(corpo.meta.totalPages).toBe(2);
    });

    it("COM apenas `limit` (sem `page`): já ativa o contrato paginado — nunca o legado", async () => {
      const marcador = `Contrato20_01A_SoLimit_${Date.now()}`;
      for (let indice = 0; indice < 3; indice += 1) {
        await criarProdutoViaHttp({ nome: `${marcador} ${indice}` });
      }

      const resposta = await fetch(`${baseUrl}/api/v1/produtos?busca=${encodeURIComponent(marcador)}&limit=2`, {
        headers: jsonHeaders(adminAccessToken),
      });
      const corpo = (await resposta.json()) as { data: unknown[]; meta: { total: number; limit: number } };
      expect(corpo.data).toHaveLength(2);
      expect(corpo.meta.total).toBe(3);
    });
  });

  describe("PUT /produtos/:id", () => {
    it("atualiza os dados cadastrais", async () => {
      const produto = await criarProdutoViaHttp({ precoVenda: 100 });
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}`, {
        method: "PUT",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify(payloadProduto({ precoVenda: 120 })),
      });
      expect(resposta.status).toBe(200);
      const corpo = (await resposta.json()) as { data: { precoVenda: number; margemLucro: number } };
      expect(corpo.data.precoVenda).toBe(120);
    });

    it("reduzir o preço de venda abaixo da promoção ativa retorna 400 (nunca desativa a promoção silenciosamente)", async () => {
      const produto = await criarProdutoViaHttp({ precoVenda: 100 });
      await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/promocao`, {
        method: "PATCH",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ ehPromocao: true, precoPromocional: 80 }),
      });

      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}`, {
        method: "PUT",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify(payloadProduto({ precoVenda: 70 })),
      });
      expect(resposta.status).toBe(400);
    });

    it("PUT em produto inexistente retorna 404", async () => {
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/65f1a2b3c4d5e6f7a8b9c0d1`, {
        method: "PUT",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify(payloadProduto()),
      });
      expect(resposta.status).toBe(404);
    });
  });

  describe("Item 2 — publicação no Instagram (instagramUrl + instagramStatus)", () => {
    const LINK = "https://www.instagram.com/p/HttpItem2a/";
    const LINK_NOVO = "https://www.instagram.com/p/HttpItem2b/";

    async function enviar(metodo: "POST" | "PUT", caminho: string, corpo: Record<string, unknown>) {
      const resposta = await fetch(`${baseUrl}/api/v1${caminho}`, { method: metodo, headers: jsonHeaders(adminAccessToken), body: JSON.stringify(corpo) });
      return { status: resposta.status, corpo: (await resposta.json()) as { data: Record<string, unknown>; errors?: { field: string }[] } };
    }

    async function obter(id: string) {
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${id}`, { headers: jsonHeaders(adminAccessToken) });
      return ((await resposta.json()) as { data: Record<string, unknown> }).data;
    }

    it("POST sem os campos: 201 com instagramUrl null e NAO_PUBLICADO; GET devolve o mesmo", async () => {
      const { status, corpo } = await enviar("POST", "/produtos", payloadProduto());
      expect(status).toBe(201);
      expect(corpo.data).toMatchObject({ instagramUrl: null, instagramStatus: "NAO_PUBLICADO" });
      expect(await obter(String(corpo.data["id"]))).toMatchObject({ instagramUrl: null, instagramStatus: "NAO_PUBLICADO" });
    });

    it("POST com link válido e status PUBLICADO: persiste e volta no GET por id e na listagem", async () => {
      const nome = `Instagram HTTP ${Date.now()}`;
      const { status, corpo } = await enviar("POST", "/produtos", payloadProduto({ nome, instagramUrl: LINK, instagramStatus: "PUBLICADO" }));
      expect(status).toBe(201);
      expect(corpo.data).toMatchObject({ instagramUrl: LINK, instagramStatus: "PUBLICADO" });
      expect(await obter(String(corpo.data["id"]))).toMatchObject({ instagramUrl: LINK, instagramStatus: "PUBLICADO" });

      const lista = await fetch(`${baseUrl}/api/v1/produtos?busca=${encodeURIComponent(nome)}`, { headers: jsonHeaders(adminAccessToken) });
      const corpoLista = (await lista.json()) as { data: Record<string, unknown>[] };
      expect(corpoLista.data).toHaveLength(1);
      expect(corpoLista.data[0]).toMatchObject({ instagramUrl: LINK, instagramStatus: "PUBLICADO" });
    });

    it("PUT: altera o link, remove com null e com \"\", alterna o status; sem os campos mantém o gravado", async () => {
      const criado = await enviar("POST", "/produtos", payloadProduto({ instagramUrl: LINK }));
      const id = String(criado.corpo.data["id"]);
      const nome = String(criado.corpo.data["nome"]);

      const alterado = await enviar("PUT", `/produtos/${id}`, payloadProduto({ nome, instagramUrl: LINK_NOVO, instagramStatus: "PUBLICADO" }));
      expect(alterado.status).toBe(200);
      expect(alterado.corpo.data).toMatchObject({ instagramUrl: LINK_NOVO, instagramStatus: "PUBLICADO" });

      const semCampos = await enviar("PUT", `/produtos/${id}`, payloadProduto({ nome, precoVenda: 140 }));
      expect(semCampos.status).toBe(200);
      expect(semCampos.corpo.data).toMatchObject({ precoVenda: 140, instagramUrl: LINK_NOVO, instagramStatus: "PUBLICADO" });

      const removidoNull = await enviar("PUT", `/produtos/${id}`, payloadProduto({ nome, instagramUrl: null, instagramStatus: "NAO_PUBLICADO" }));
      expect(removidoNull.corpo.data).toMatchObject({ instagramUrl: null, instagramStatus: "NAO_PUBLICADO" });

      await enviar("PUT", `/produtos/${id}`, payloadProduto({ nome, instagramUrl: LINK }));
      const removidoVazio = await enviar("PUT", `/produtos/${id}`, payloadProduto({ nome, instagramUrl: "", instagramStatus: "PUBLICADO" }));
      expect(removidoVazio.corpo.data).toMatchObject({ instagramUrl: null, instagramStatus: "PUBLICADO" });
      expect(await obter(id)).toMatchObject({ instagramUrl: null, instagramStatus: "PUBLICADO" });
    });

    it("status inválido → 400 (POST e PUT), apontando instagramStatus; nada é gravado", async () => {
      const criado = await enviar("POST", "/produtos", payloadProduto());
      const id = String(criado.corpo.data["id"]);
      for (const instagramStatus of ["AGENDADO", "publicado", "", null]) {
        const post = await enviar("POST", "/produtos", payloadProduto({ instagramStatus }));
        expect(post.status).toBe(400);
        expect(post.corpo.errors?.map((erro) => erro.field)).toContain("instagramStatus");
        const put = await enviar("PUT", `/produtos/${id}`, payloadProduto({ instagramStatus }));
        expect(put.status).toBe(400);
      }
      expect(await obter(id)).toMatchObject({ instagramStatus: "NAO_PUBLICADO" });
    });

    it("URL inválida ou protocolo não permitido → 400 (POST e PUT), apontando instagramUrl; o link gravado não muda", async () => {
      const criado = await enviar("POST", "/produtos", payloadProduto({ instagramUrl: LINK }));
      const id = String(criado.corpo.data["id"]);
      for (const instagramUrl of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "ftp://instagram.com/p/x", "instagram.com/p/x", "não é link"]) {
        const post = await enviar("POST", "/produtos", payloadProduto({ instagramUrl }));
        expect(post.status).toBe(400);
        expect(post.corpo.errors?.map((erro) => erro.field)).toContain("instagramUrl");
        const put = await enviar("PUT", `/produtos/${id}`, payloadProduto({ instagramUrl }));
        expect(put.status).toBe(400);
      }
      expect(await obter(id)).toMatchObject({ instagramUrl: LINK });
    });

    it("produto antigo sem os campos no banco: GET devolve null/NAO_PUBLICADO e o PUT sem os campos continua 200", async () => {
      const criado = await enviar("POST", "/produtos", payloadProduto());
      const id = String(criado.corpo.data["id"]);
      const nome = String(criado.corpo.data["nome"]);
      await connection.collection("produtos").updateOne({ codProduto: criado.corpo.data["codProduto"] }, { $unset: { instagramUrl: "", instagramStatus: "" } });

      expect(await obter(id)).toMatchObject({ instagramUrl: null, instagramStatus: "NAO_PUBLICADO" });
      const put = await enviar("PUT", `/produtos/${id}`, payloadProduto({ nome, precoVenda: 115 }));
      expect(put.status).toBe(200);
      expect(put.corpo.data).toMatchObject({ precoVenda: 115, instagramUrl: null, instagramStatus: "NAO_PUBLICADO" });
    });
  });

  describe("DELETE /produtos/:id", () => {
    it("Aquisições — exclusão FÍSICA: antes de 7 dias → 409; depois some da API e do banco", async () => {
      const produto = await criarProdutoViaHttp();
      const cedo = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}`, { method: "DELETE", headers: jsonHeaders(adminAccessToken) });
      expect(cedo.status).toBe(409);
      await connection.collection("produtos").updateOne({ codProduto: produto.codProduto }, { $set: { criadoEm: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) } });
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}`, { method: "DELETE", headers: jsonHeaders(adminAccessToken) });
      expect(resposta.status).toBe(200);

      const detalhe = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}`, { headers: jsonHeaders(adminAccessToken) });
      expect(detalhe.status).toBe(404);

      expect(await connection.collection("produtos").findOne({ codProduto: produto.codProduto })).toBeNull();
    });

    it("Fase 8.1 (DT-01) — com saldo: 409 PRODUCT_HAS_STOCK no envelope padrão (campo produtoId); o produto continua ativo", async () => {
      const produto = await criarProdutoViaHttp();
      const variante = await adicionarVarianteViaHttp(produto.id);
      const tamanho = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}/tamanhos`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ tamanho: "M", quantidade: 4 }),
      });
      expect(tamanho.status).toBe(201);

      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}`, { method: "DELETE", headers: jsonHeaders(adminAccessToken) });
      expect(resposta.status).toBe(409);
      const corpo = (await resposta.json()) as { statusCode: number; code: string; message: string; errors: { field: string; message: string }[] };
      expect(corpo).toMatchObject({ statusCode: 409, code: "PRODUCT_HAS_STOCK" });
      expect(corpo.message).toContain("estoque");
      expect(corpo.errors).toEqual([{ field: "produtoId", message: corpo.message }]);

      const detalhe = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}`, { headers: jsonHeaders(adminAccessToken) });
      expect(detalhe.status).toBe(200);
    });
  });

  describe("Fase 8.1 (DT-02) — POST /produtos com idempotencyKey", () => {
    async function postar(corpo: Record<string, unknown>) {
      const resposta = await fetch(`${baseUrl}/api/v1/produtos`, { method: "POST", headers: jsonHeaders(adminAccessToken), body: JSON.stringify(corpo) });
      return { status: resposta.status, corpo: (await resposta.json()) as Record<string, unknown> & { data?: Record<string, unknown>; code?: string } };
    }

    it("repetição com a mesma chave e o mesmo corpo: 201 com o MESMO produto, um só documento; chave fora da resposta", async () => {
      const chave = crypto.randomUUID();
      const corpo = payloadProduto({ idempotencyKey: chave });
      const primeira = await postar(corpo);
      const segunda = await postar(corpo);
      expect(primeira.status).toBe(201);
      expect(segunda.status).toBe(201);
      expect(segunda.corpo.data?.["id"]).toBe(primeira.corpo.data?.["id"]);
      expect(segunda.corpo.data?.["codProduto"]).toBe(primeira.corpo.data?.["codProduto"]);
      expect(primeira.corpo.data).not.toHaveProperty("idempotencyKey");
      expect(primeira.corpo.data).not.toHaveProperty("idempotencyAssinatura");
      expect(await connection.collection("produtos").countDocuments({ idempotencyKey: chave })).toBe(1);
    });

    it("mesma chave com corpo diferente: 409 IDEMPOTENCY_KEY_CONFLICT", async () => {
      const chave = crypto.randomUUID();
      const corpo = payloadProduto({ idempotencyKey: chave });
      expect((await postar(corpo)).status).toBe(201);
      const conflito = await postar({ ...corpo, precoVenda: 150 });
      expect(conflito.status).toBe(409);
      expect(conflito.corpo["code"]).toBe("IDEMPOTENCY_KEY_CONFLICT");
    });

    it("requisições HTTP simultâneas com a mesma chave: todas 201, um só produto", async () => {
      const chave = crypto.randomUUID();
      const corpo = payloadProduto({ idempotencyKey: chave });
      const respostas = await Promise.all(Array.from({ length: 4 }, () => postar(corpo)));
      expect(respostas.map((r) => r.status)).toEqual([201, 201, 201, 201]);
      expect(new Set(respostas.map((r) => r.corpo.data?.["id"])).size).toBe(1);
      expect(await connection.collection("produtos").countDocuments({ idempotencyKey: chave })).toBe(1);
    });

    it("chave que não é UUID: 400 VALIDATION_ERROR no campo idempotencyKey; nada criado", async () => {
      const nome = `Chave inválida ${Date.now()}`;
      const resposta = await postar(payloadProduto({ nome, idempotencyKey: "nao-e-uuid" }));
      expect(resposta.status).toBe(400);
      expect(resposta.corpo["code"]).toBe("VALIDATION_ERROR");
      expect(JSON.stringify(resposta.corpo["errors"])).toContain("idempotencyKey");
      expect(await connection.collection("produtos").countDocuments({ nome })).toBe(0);
    });

    it("PUT /produtos/:id não aceita idempotencyKey (400 pelo whitelist) — a chave só existe na criação", async () => {
      const produto = await criarProdutoViaHttp();
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}`, {
        method: "PUT",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify(payloadProduto({ idempotencyKey: crypto.randomUUID() })),
      });
      expect(resposta.status).toBe(400);
    });
  });

  describe("PATCH /produtos/:id/novidade", () => {
    it("marca e desmarca novidade", async () => {
      const produto = await criarProdutoViaHttp();
      const marca = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/novidade`, {
        method: "PATCH",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ ehNovidade: true }),
      });
      expect(marca.status).toBe(200);
      expect(((await marca.json()) as { data: { ehNovidade: boolean } }).data.ehNovidade).toBe(true);

      const desmarca = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/novidade`, {
        method: "PATCH",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ ehNovidade: false }),
      });
      expect(((await desmarca.json()) as { data: { ehNovidade: boolean } }).data.ehNovidade).toBe(false);
    });
  });

  describe("PATCH /produtos/:id/promocao", () => {
    it("ativa a promoção com preço válido", async () => {
      const produto = await criarProdutoViaHttp({ precoVenda: 100 });
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/promocao`, {
        method: "PATCH",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ ehPromocao: true, precoPromocional: 80 }),
      });
      expect(resposta.status).toBe(200);
      const corpo = (await resposta.json()) as { data: { ehPromocao: boolean; precoPromocional: number; margemLucro: number } };
      expect(corpo.data.ehPromocao).toBe(true);
      expect(corpo.data.precoPromocional).toBe(80);
    });

    it("preço promocional maior ou igual ao preço de venda retorna 400", async () => {
      const produto = await criarProdutoViaHttp({ precoVenda: 100 });
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/promocao`, {
        method: "PATCH",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ ehPromocao: true, precoPromocional: 100 }),
      });
      expect(resposta.status).toBe(400);
    });
  });

  describe("variantes", () => {
    it("cria uma variante com código derivado do produto + cor", async () => {
      const produto = await criarProdutoViaHttp();
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ cor: "Azul Marinho" }),
      });
      expect(resposta.status).toBe(201);
      const corpo = (await resposta.json()) as { data: { codVariante: string; id: string } };
      expect(corpo.data.codVariante).toBe(`${produto.codProduto}-AZUL-MARINHO`);
      expect(corpo.data["corNormalizada" as keyof typeof corpo.data]).toBeUndefined();
    });

    it("cor duplicada no mesmo produto retorna 400 (nunca 409 — comportamento já existente do domínio)", async () => {
      const produto = await criarProdutoViaHttp();
      await adicionarVarianteViaHttp(produto.id, { cor: "Vermelho" });
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ cor: "vermelho" }),
      });
      expect(resposta.status).toBe(400);
    });

    it("codVariante no payload é rejeitado (400) pelo whitelist — sempre derivado pelo backend", async () => {
      const produto = await criarProdutoViaHttp();
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ cor: "Verde", codVariante: "FORJADO-123" }),
      });
      expect(resposta.status).toBe(400);
    });

    it("atualiza a cor de uma variante, mantendo o codVariante original; foto/vídeo no corpo são recusados (Fase 7: só pela galeria)", async () => {
      const produto = await criarProdutoViaHttp();
      const variante = await adicionarVarianteViaHttp(produto.id, { cor: "Rosa" });
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}`, {
        method: "PUT",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ cor: "Rosa Claro" }),
      });
      expect(resposta.status).toBe(200);
      const corpo = (await resposta.json()) as { data: Record<string, unknown> & { cor: string; codVariante: string } };
      expect(corpo.data.cor).toBe("Rosa Claro");
      expect(corpo.data.codVariante).toBe(`${produto.codProduto}-ROSA`); // imutável, gerado na criação
      expect(corpo.data["midiaPrincipalId"]).toBeNull();
      expect(corpo.data).not.toHaveProperty("foto");
      expect(corpo.data).not.toHaveProperty("video");

      const comFoto = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}`, {
        method: "PUT",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ cor: "Rosa Claro", foto: "https://cdn.mariela.com/rosa-claro.jpg" }),
      });
      expect(comFoto.status).toBe(400);
    });
    it("PUT em variante inexistente retorna 404", async () => {
      const produto = await criarProdutoViaHttp();
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/65f1a2b3c4d5e6f7a8b9c0d1`, {
        method: "PUT",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ cor: "Cinza" }),
      });
      expect(resposta.status).toBe(404);
    });

    it("remove uma variante e recalcula quantidadeTotal", async () => {
      const produto = await criarProdutoViaHttp();
      const variante = await adicionarVarianteViaHttp(produto.id, { cor: "Bege" });
      const criado = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}/tamanhos`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ tamanho: "M", quantidade: 5 }),
      });
      const tamanhoId = ((await criado.json()) as { data: { tamanhos: { id: string }[] } }).data.tamanhos[0]!.id;

      // Fase 22.3 — com saldo, a remoção é recusada (422) e nada muda; a saída explícita (com motivo) zera o saldo antes.
      const recusada = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}`, { method: "DELETE", headers: jsonHeaders(adminAccessToken) });
      expect(recusada.status).toBe(422);
      const saida = await fetch(`${baseUrl}/api/v1/estoque/saida`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ produtoId: produto.id, varianteId: variante.id, tamanhoId, quantidade: 5, motivo: "Zerar antes de remover a variante" }),
      });
      expect(saida.status).toBe(201);

      const remocao = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}`, { method: "DELETE", headers: jsonHeaders(adminAccessToken) });
      expect(remocao.status).toBe(200);

      const detalhe = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}`, { headers: jsonHeaders(adminAccessToken) });
      const corpo = (await detalhe.json()) as { data: { quantidadeTotal: number; variantes: unknown[] } };
      expect(corpo.data.variantes).toHaveLength(0);
      expect(corpo.data.quantidadeTotal).toBe(0);
    });
  });

  describe("tamanhos", () => {
    it("adiciona um tamanho com quantidade inicial e reflete nos derivados", async () => {
      const produto = await criarProdutoViaHttp();
      const variante = await adicionarVarianteViaHttp(produto.id, { cor: "Branco" });
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}/tamanhos`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ tamanho: " p ", quantidade: 4 }),
      });
      expect(resposta.status).toBe(201);
      const corpo = (await resposta.json()) as { data: { quantidadeVariante: number; tamanhos: { tamanho: string; quantidade: number }[] } };
      expect(corpo.data.tamanhos[0]?.tamanho).toBe("P"); // normalizado
      expect(corpo.data.quantidadeVariante).toBe(4);
    });

    it("tamanho duplicado na mesma variante retorna 400", async () => {
      const produto = await criarProdutoViaHttp();
      const variante = await adicionarVarianteViaHttp(produto.id, { cor: "Cinza Chumbo" });
      await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}/tamanhos`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ tamanho: "G", quantidade: 1 }),
      });
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}/tamanhos`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ tamanho: "g", quantidade: 1 }),
      });
      expect(resposta.status).toBe(400);
    });

    it("quantidadeVariante/quantidadeTotal no payload de tamanho são rejeitados (400) pelo whitelist", async () => {
      const produto = await criarProdutoViaHttp();
      const variante = await adicionarVarianteViaHttp(produto.id, { cor: "Marrom" });
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}/tamanhos`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ tamanho: "M", quantidade: 1, quantidadeVariante: 999 }),
      });
      expect(resposta.status).toBe(400);
    });

    it("remove um tamanho e recalcula os derivados", async () => {
      const produto = await criarProdutoViaHttp();
      const variante = await adicionarVarianteViaHttp(produto.id, { cor: "Roxo" });
      const criado = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}/tamanhos`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ tamanho: "M", quantidade: 6 }),
      });
      const tamanho = ((await criado.json()) as { data: { tamanhos: { id: string }[] } }).data.tamanhos[0]!;

      // Fase 22.3 — com saldo, a remoção é recusada (422) e nada muda; a saída explícita (com motivo) zera o saldo antes.
      const recusada = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}/tamanhos/${tamanho.id}`, {
        method: "DELETE",
        headers: jsonHeaders(adminAccessToken),
      });
      expect(recusada.status).toBe(422);
      const saida = await fetch(`${baseUrl}/api/v1/estoque/saida`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ produtoId: produto.id, varianteId: variante.id, tamanhoId: tamanho.id, quantidade: 6, motivo: "Zerar antes de remover o tamanho" }),
      });
      expect(saida.status).toBe(201);

      const remocao = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}/tamanhos/${tamanho.id}`, {
        method: "DELETE",
        headers: jsonHeaders(adminAccessToken),
      });
      expect(remocao.status).toBe(200);

      const detalhe = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}`, { headers: jsonHeaders(adminAccessToken) });
      const corpo = (await detalhe.json()) as { data: { quantidadeTotal: number } };
      expect(corpo.data.quantidadeTotal).toBe(0);
    });

    it("remover tamanho inexistente retorna 404", async () => {
      const produto = await criarProdutoViaHttp();
      const variante = await adicionarVarianteViaHttp(produto.id, { cor: "Dourado" });
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes/${variante.id}/tamanhos/65f1a2b3c4d5e6f7a8b9c0d1`, {
        method: "DELETE",
        headers: jsonHeaders(adminAccessToken),
      });
      expect(resposta.status).toBe(404);
    });
  });

  describe("Fase 7 — foto principal só pela galeria da variante", () => {
    it("PATCH /produtos/:id/foto-principal foi removido (404) e o produto não expõe fotoPrincipalVarianteId", async () => {
      const produto = await criarProdutoViaHttp();
      const variante = await adicionarVarianteViaHttp(produto.id, { cor: "Prata" });
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}/foto-principal`, {
        method: "PATCH",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ varianteId: variante.id }),
      });
      expect(resposta.status).toBe(404);
      const obtido = (await (await fetch(`${baseUrl}/api/v1/produtos/${produto.id}`, { headers: jsonHeaders(adminAccessToken) })).json()) as { data: Record<string, unknown> };
      expect(obtido.data).not.toHaveProperty("fotoPrincipalVarianteId");
      expect(obtido.data).not.toHaveProperty("midiaPrincipalId");
    });
  });

  /**
   * Etapa 18.7 — concorrência REAL na fronteira HTTP (requisições `fetch`
   * genuinamente concorrentes, não apenas chamadas de função em paralelo):
   * prova que a geração de código sequencial e a inserção atômica de
   * variante seguram sob concorrência mesmo passando por todo o pipeline
   * (Guard → ValidationPipe → Controller → Service → MongoDB).
   */
  describe("concorrência real via HTTP (Etapa 18.7)", () => {
    it("10 POST /produtos genuinamente concorrentes nunca colidem em codProduto", async () => {
      const respostas = await Promise.all(
        Array.from({ length: 10 }, () =>
          fetch(`${baseUrl}/api/v1/produtos`, {
            method: "POST",
            headers: jsonHeaders(adminAccessToken),
            body: JSON.stringify(payloadProduto()),
          }),
        ),
      );
      expect(respostas.every((r) => r.status === 201)).toBe(true);

      const corpos = (await Promise.all(respostas.map((r) => r.json()))) as { data: { codProduto: string } }[];
      const codigos = corpos.map((c) => c.data.codProduto);
      expect(new Set(codigos).size).toBe(10);
    });

    it("2 POST /produtos/:id/variantes concorrentes com a MESMA cor: só um 201, o outro 400 (nunca duas variantes iguais)", async () => {
      const produto = await criarProdutoViaHttp();

      const respostas = await Promise.all([
        fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes`, {
          method: "POST",
          headers: jsonHeaders(adminAccessToken),
          body: JSON.stringify({ cor: "Turquesa" }),
        }),
        fetch(`${baseUrl}/api/v1/produtos/${produto.id}/variantes`, {
          method: "POST",
          headers: jsonHeaders(adminAccessToken),
          body: JSON.stringify({ cor: "turquesa" }),
        }),
      ]);
      const status = respostas.map((r) => r.status).sort();
      expect(status).toEqual([201, 400]);

      const detalhe = await fetch(`${baseUrl}/api/v1/produtos/${produto.id}`, { headers: jsonHeaders(adminAccessToken) });
      const corpoDetalhe = (await detalhe.json()) as { data: { variantes: unknown[] } };
      expect(corpoDetalhe.data.variantes).toHaveLength(1);
    });
  });

  describe("Fase 8.6 (F-08) — X-Request-Id em toda resposta (middleware registrado no AppModule)", () => {
    it("rota protegida (401), rota de negócio (200) e /health devolvem X-Request-Id; um id seguro recebido é reaproveitado", async () => {
      const semToken = await fetch(`${baseUrl}/api/v1/produtos`);
      expect(semToken.status).toBe(401);
      expect(semToken.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
      const comId = await fetch(`${baseUrl}/api/v1/produtos`, { headers: { ...jsonHeaders(adminAccessToken), "X-Request-Id": "teste-86-abcdef" } });
      expect(comId.status).toBe(200);
      expect(comId.headers.get("x-request-id")).toBe("teste-86-abcdef");
      const saude = await fetch(`${baseUrl}/health`);
      expect(saude.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    });
  });

  describe("Fase 8.6 (A-03) — POST /produtos/:id/variantes/:varianteId/tamanhos/lote", () => {
    const urlLote = (produtoId: string, varianteId: string) =>
      `${baseUrl}/api/v1/produtos/${produtoId}/variantes/${varianteId}/tamanhos/lote`;

    it("201: cria todos os tamanhos e devolve a variante", async () => {
      const produto = await criarProdutoViaHttp();
      const variante = await adicionarVarianteViaHttp(produto.id);
      const resposta = await fetch(urlLote(produto.id, variante.id), {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ tamanhos: [{ tamanho: "P", quantidade: 1 }, { tamanho: "M", quantidade: 2 }, { tamanho: "G", quantidade: 0 }] }),
      });
      expect(resposta.status).toBe(201);
      const corpo = (await resposta.json()) as { data: { tamanhos: { tamanho: string; quantidade: number }[] } };
      expect(corpo.data.tamanhos.map((t) => [t.tamanho, t.quantidade])).toEqual([["P", 1], ["M", 2], ["G", 0]]);
    });

    it("400: lista vazia, item sem tamanho, quantidade negativa ou campo desconhecido — com o campo do item", async () => {
      const produto = await criarProdutoViaHttp();
      const variante = await adicionarVarianteViaHttp(produto.id);
      for (const [corpo, campo] of [
        [{ tamanhos: [] }, "tamanhos"],
        [{ tamanhos: [{ quantidade: 1 }] }, "tamanhos.0.tamanho"],
        [{ tamanhos: [{ tamanho: "P", quantidade: -1 }] }, "tamanhos.0.quantidade"],
        [{ tamanhos: [{ tamanho: "P", quantidade: 1, extra: true }] }, "tamanhos.0.extra"],
      ] as const) {
        const resposta = await fetch(urlLote(produto.id, variante.id), {
          method: "POST",
          headers: jsonHeaders(adminAccessToken),
          body: JSON.stringify(corpo),
        });
        expect(resposta.status).toBe(400);
        const erro = (await resposta.json()) as { errors: { field: string }[] };
        expect(erro.errors.map((e) => e.field)).toContain(campo);
      }
    });

    it("401 sem token", async () => {
      const resposta = await fetch(urlLote("x", "y"), { method: "POST", headers: jsonHeaders(), body: "{}" });
      expect(resposta.status).toBe(401);
    });
  });
});
