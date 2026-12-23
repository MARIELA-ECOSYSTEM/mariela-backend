import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { fileURLToPath } from "node:url";
import { ValidationPipe } from "@nestjs/common";
import { getConnectionToken } from "@nestjs/mongoose";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import type { AddressInfo } from "node:net";
import { Types, type Connection } from "mongoose";
import { AppModule } from "../../app.module.js";
import { HttpExceptionFilter } from "../../common/filters/http-exception.filter.js";
import { ResponseInterceptor } from "../../common/interceptors/response.interceptor.js";
import { validationExceptionFactory } from "../../common/pipes/validation-exception-factory.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { arquivoDoFormato, fixtureDeMidia, FIXTURES_MIDIA, inserirMidiaDiretamente, MediaStorageFalso } from "../../test-utils/media-storage-falso.util.js";
import { MONGODB_URI_TESTE } from "../../test-utils/mongo-teste.util.js";
import { AuthService } from "../auth/auth.service.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import { VendedoresService } from "../vendedores/vendedores.service.js";
import { LimiteUploadMidiaService } from "./limite-upload-midia.js";
import { LIMITE_MIDIAS_GALERIA, MEDIA_STORAGE } from "./media.constants.js";
import { ValidadorMidiaService } from "./validacao/validador-midia.service.js";

const BASE_PUBLICA = "https://midia.exemplo.com";
const SECRET_FICTICIO = "segredo-ficticio-que-nunca-pode-aparecer-em-resposta";
const VARIAVEIS_R2: Record<string, string> = {
  R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  R2_ACCESS_KEY_ID: "AKIAFICTICIOACCESSKEY",
  R2_SECRET_ACCESS_KEY: SECRET_FICTICIO,
  R2_BUCKET_NAME: "mariela-midia",
  R2_PUBLIC_BASE_URL: BASE_PUBLICA,
};

interface Resposta {
  status: number;
  json: Record<string, unknown>;
}
interface MidiaJson {
  id: string;
  tipo: string;
  url: string;
  ordem: number;
  varianteId: string | null;
  [campo: string]: unknown;
}
interface GaleriaJson {
  midias: MidiaJson[];
  variantes: { varianteId: string; midiaPrincipalId: string | null }[];
  arquivoPendente?: boolean;
}

/** `data` de uma resposta de sucesso, com o tipo esperado pelo teste. */
function dados<T>(resposta: Resposta): T {
  return resposta.json["data"] as T;
}

/**
 * Aplicação HTTP DE VERDADE (mesmos guards, pipes, filtro e interceptor) com o storage substituído pelo falso
 * (`overrideProvider(MEDIA_STORAGE)`): nenhum teste fala com o R2. Fase 7 — galeria POR VARIANTE.
 */
describe("HTTP — Galeria de mídia do produto (integração — servidor real, storage falso)", () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let connection: Connection;
  let adminToken: string;
  let tokenPdv: string;
  let produtosService: ProdutosService;
  const storage = new MediaStorageFalso();
  const originais: Record<string, string | undefined> = {};
  let contador = 0;
  /** Variante padrão ("Azul") criada com cada produto. */
  const variantePadrao = new Map<string, string>();

  async function chamar(metodo: string, caminho: string, token: string | undefined, corpo?: unknown): Promise<Resposta> {
    const resposta = await fetch(`${baseUrl}/api/v1${caminho}`, {
      method: metodo,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
    // Rota inexistente responde com o 404 padrão do Express (HTML): o corpo não é JSON e o teste olha só o status.
    const texto = await resposta.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(texto) as Record<string, unknown>;
    } catch {
      json = {};
    }
    return { status: resposta.status, json };
  }

  async function novoProduto(): Promise<string> {
    contador += 1;
    const id = (await produtosService.criar({ nome: `Produto Galeria HTTP ${contador}`, categoria: "Vestidos", precoVenda: 100, ehNovidade: false })).id;
    variantePadrao.set(id, String((await produtosService.adicionarVariante(id, { cor: "Azul" }))._id));
    return id;
  }
  const variante = (produtoId: string) => variantePadrao.get(produtoId)!;
  const corpoUpload = (extra: Record<string, unknown> = {}) => ({ fileName: "foto.jpg", contentType: "image/jpeg", kind: "image", size: 1024, ...extra });
  /** Corpo de uma IMAGEM da variante padrão do produto. */
  const corpoImagem = (produtoId: string, extra: Record<string, unknown> = {}) => corpoUpload({ varianteId: variante(produtoId), ...extra });
  const corpoVideo = () => corpoUpload({ fileName: "v.mp4", contentType: "video/mp4", kind: "video" });

  /** Solicita pelo HTTP, simula o PUT no storage e confirma pelo HTTP. */
  async function midiaConfirmada(produtoId: string, corpoConfirmacao: Record<string, unknown> = {}, formato = "image/jpeg", varianteId?: string): Promise<string> {
    const video = formato === "video/mp4";
    const corpo = video ? corpoVideo() : corpoImagem(produtoId, varianteId ? { varianteId } : {});
    const solicitado = await chamar("POST", `/produtos/${produtoId}/midias/uploads`, adminToken, corpo);
    const { uploadId } = dados<{ uploadId: string }>(solicitado);
    storage.enviar(storage.ultimaChave(), arquivoDoFormato(formato, 1024), formato);
    const confirmado = await chamar("POST", `/produtos/${produtoId}/midias/uploads/${uploadId}/confirmacao`, adminToken, corpoConfirmacao);
    expect(confirmado.status).toBe(201);
    return uploadId;
  }

  beforeAll(async () => {
    process.env["MONGODB_URI"] = MONGODB_URI_TESTE;
    for (const [nome, valor] of Object.entries(VARIAVEIS_R2)) {
      originais[nome] = process.env[nome];
      process.env[nome] = valor;
    }
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(MEDIA_STORAGE).useValue(storage).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, exceptionFactory: validationExceptionFactory }));
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new ResponseInterceptor());
    app.setGlobalPrefix("api/v1", { exclude: ["health", "docs"] });
    await app.init();
    await app.listen(0);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    connection = app.get(getConnectionToken());
    produtosService = app.get(ProdutosService);

    const authService = app.get(AuthService);
    const email = `teste.http.galeria.${Date.now()}@mariela.dev`;
    await authService.criarAdminSeed({ nome: "HTTP Galeria", email, senha: "senha-forte-123" });
    adminToken = (await authService.login({ usuario: email, senha: "senha-forte-123" }, { ip: null, userAgent: null })).accessToken;
    await garantirItemConfiguracao(app.get(ConfiguracoesService), "categorias", "Vestidos");
    for (const cor of ["Azul", "Preto"]) await garantirItemConfiguracao(app.get(ConfiguracoesService), "cores", cor);

    const vendedor = await app.get(VendedoresService).criar({ nome: "Vendedora Galeria", telefone: `1193${String(Date.now()).slice(-6)}`, ativo: true, senha: "senha123" });
    const login = await chamar("POST", "/pdv/auth/login", undefined, { codigo: vendedor.codigo, senha: "senha123" });
    tokenPdv = dados<{ accessToken: string }>(login).accessToken;
  });

  // A cota de upload por ADMIN (30/min) tem testes próprios (`limite-upload-midia.http.e2e.spec.ts`); aqui cada teste
  // começa com a cota zerada para não depender da quantidade de requisições dos testes anteriores.
  beforeEach(() => {
    storage.reiniciar();
    app.get(LimiteUploadMidiaService).reiniciar();
  });

  afterAll(async () => {
    await connection.collection("produtos").deleteMany({});
    await connection.collection("uploads_midia").deleteMany({});
    await connection.collection("vendedores").deleteMany({});
    await connection.collection("vendedor_refresh_tokens").deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: { $in: ["produto", "vendedor", "usuario"] } });
    await connection.collection("usuarios").deleteMany({});
    await connection.collection("refresh_tokens").deleteMany({});
    await app.close();
    for (const [nome, valor] of Object.entries(originais)) {
      if (valor === undefined) delete process.env[nome];
      else process.env[nome] = valor;
    }
  });

  describe("autenticação e autorização (todas as rotas exigem ADMIN do Backoffice)", () => {
    it("sem token, token inválido e token do PDV retornam 401 em todos os endpoints da galeria", async () => {
      const produtoId = await novoProduto();
      const uploadId = "00000000-0000-0000-0000-000000000000";
      const rotas: [string, string, unknown][] = [
        ["POST", `/produtos/${produtoId}/midias/uploads`, corpoImagem(produtoId)],
        ["POST", `/produtos/${produtoId}/midias/uploads/${uploadId}/confirmacao`, {}],
        ["GET", `/produtos/${produtoId}/midias`, undefined],
        ["PUT", `/produtos/${produtoId}/midias/principal`, { midiaId: uploadId }],
        ["PUT", `/produtos/${produtoId}/midias/ordem`, { varianteId: variante(produtoId), midiaIds: [] }],
        ["DELETE", `/produtos/${produtoId}/midias/${uploadId}`, undefined],
      ];
      expect(tokenPdv).toBeTruthy();
      for (const [metodo, caminho, corpo] of rotas) {
        for (const token of [undefined, "token.invalido.qualquer", tokenPdv]) {
          expect((await chamar(metodo, caminho, token, corpo)).status).toBe(401);
        }
      }
      expect(storage.assinaturas).toHaveLength(0);
      expect(storage.exclusoes).toHaveLength(0);
      expect(await connection.collection("uploads_midia").countDocuments({ produtoId: new Types.ObjectId(produtoId) })).toBe(0);
    });

    it("Fase 7 — rotas legadas removidas: PATCH de associação, POST /media/presigned-upload e PATCH foto-principal respondem 404", async () => {
      const produtoId = await novoProduto();
      const imagem = await midiaConfirmada(produtoId);
      expect((await chamar("PATCH", `/produtos/${produtoId}/midias/${imagem}`, adminToken, { varianteId: null })).status).toBe(404);
      expect((await chamar("POST", "/media/presigned-upload", adminToken, { ...corpoUpload(), produtoId })).status).toBe(404);
      expect((await chamar("PATCH", `/produtos/${produtoId}/foto-principal`, adminToken, { varianteId: variante(produtoId) })).status).toBe(404);
    });
  });

  describe("POST /produtos/:id/midias/uploads", () => {
    it("200 { data: { uploadId, uploadUrl, method, headers, expiresIn } }, sem credenciais nem URL pública", async () => {
      const produtoId = await novoProduto();
      const resposta = await chamar("POST", `/produtos/${produtoId}/midias/uploads`, adminToken, corpoImagem(produtoId));
      expect(resposta.status).toBe(200);
      const d = dados<Record<string, unknown>>(resposta);
      expect(Object.keys(d).sort()).toEqual(["expiresIn", "headers", "method", "uploadId", "uploadUrl"]);
      expect(d["headers"]).toEqual({ "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=300" });
      expect(d["expiresIn"]).toBe(600);
      expect(JSON.stringify(resposta.json)).not.toContain(SECRET_FICTICIO);
    });

    it("validação: campos não permitidos (produtoId, key, url) e valores inválidos retornam 400; produto inexistente 404", async () => {
      const produtoId = await novoProduto();
      const caminho = `/produtos/${produtoId}/midias/uploads`;
      for (const extra of [{ produtoId }, { key: "products/x/y.jpg" }, { url: "https://x" }, { size: "grande" }, { kind: "audio" }, { contentType: "image/svg+xml", fileName: "a.svg" }]) {
        const resposta = await chamar("POST", caminho, adminToken, corpoImagem(produtoId, extra));
        expect(resposta.status).toBe(400);
        expect(resposta.json["code"]).toBe("VALIDATION_ERROR");
      }
      expect((await chamar("POST", `/produtos/${new Types.ObjectId().toHexString()}/midias/uploads`, adminToken, corpoImagem(produtoId))).status).toBe(404);
      expect((await chamar("POST", `/produtos/nao-e-um-id/midias/uploads`, adminToken, corpoImagem(produtoId))).status).toBe(404);
    });

    it("Fase 7 — imagem sem variante, com id inválido, de outra variante inexistente ou de outro produto: 400 (campo varianteId); vídeo com variante: 400", async () => {
      const produtoId = await novoProduto();
      const outro = await novoProduto();
      const caminho = `/produtos/${produtoId}/midias/uploads`;
      for (const corpo of [corpoUpload(), corpoUpload({ varianteId: "nao-e-id" }), corpoUpload({ varianteId: new Types.ObjectId().toHexString() }), corpoImagem(outro)]) {
        const resposta = await chamar("POST", caminho, adminToken, corpo);
        expect(resposta.status).toBe(400);
        expect((resposta.json["errors"] as { field: string }[]).map((e) => e.field)).toContain("varianteId");
      }
      const video = await chamar("POST", caminho, adminToken, { ...corpoVideo(), varianteId: variante(produtoId) });
      expect(video.status).toBe(400);
      expect(storage.assinaturas).toHaveLength(0);
      expect((await chamar("POST", caminho, adminToken, corpoVideo())).status).toBe(200);
    });

    it("storage indisponível: 503 com o envelope de erro padrão e code STORAGE_UNAVAILABLE", async () => {
      const produtoId = await novoProduto();
      storage.falhas.assinar = true;
      const resposta = await chamar("POST", `/produtos/${produtoId}/midias/uploads`, adminToken, corpoImagem(produtoId));
      expect(resposta.status).toBe(503);
      expect(resposta.json["code"]).toBe("STORAGE_UNAVAILABLE");
      expect(resposta.json["statusCode"]).toBe(503);
      expect(typeof resposta.json["message"]).toBe("string");
    });
  });

  describe("confirmação e gerenciamento (contrato HTTP)", () => {
    it("confirmação 201 { data: { midia, midias, variantes } } com `id` (nunca `_id`); repetida também 201, sem duplicar", async () => {
      const produtoId = await novoProduto();
      const solicitado = dados<{ uploadId: string }>(await chamar("POST", `/produtos/${produtoId}/midias/uploads`, adminToken, corpoImagem(produtoId)));
      const chave = storage.ultimaChave();
      storage.enviar(chave, arquivoDoFormato("image/jpeg"), "image/jpeg");
      const caminho = `/produtos/${produtoId}/midias/uploads/${solicitado.uploadId}/confirmacao`;

      const primeira = await chamar("POST", caminho, adminToken, {});
      expect(primeira.status).toBe(201);
      const d = dados<GaleriaJson & { midia: MidiaJson }>(primeira);
      expect(d.midia.id).toBe(solicitado.uploadId);
      expect(d.midia).not.toHaveProperty("_id");
      expect(d.midia).not.toHaveProperty("origem");
      expect(d.midia.url).toBe(`${BASE_PUBLICA}/${chave}`);
      expect(d.midia.varianteId).toBe(variante(produtoId));
      expect(d.midias.map((midia) => midia.id)).toEqual([solicitado.uploadId]);
      expect(d.variantes).toEqual([{ varianteId: variante(produtoId), midiaPrincipalId: solicitado.uploadId }]);

      const segunda = await chamar("POST", caminho, adminToken, {});
      expect(segunda.status).toBe(201);
      expect(dados<GaleriaJson>(segunda).midias).toHaveLength(1);
    });

    it("confirmação: URL/chave/variante no corpo são rejeitadas (400) — a associação é só pela solicitação; objeto ausente 400; upload de outro produto 404", async () => {
      const produtoA = await novoProduto();
      const produtoB = await novoProduto();
      const { uploadId } = dados<{ uploadId: string }>(await chamar("POST", `/produtos/${produtoA}/midias/uploads`, adminToken, corpoImagem(produtoA)));
      const caminho = `/produtos/${produtoA}/midias/uploads/${uploadId}/confirmacao`;
      expect((await chamar("POST", caminho, adminToken, { url: "https://evil.exemplo.com/x.jpg" })).status).toBe(400);
      expect((await chamar("POST", caminho, adminToken, { chave: "products/outro/x.jpg" })).status).toBe(400);
      expect((await chamar("POST", caminho, adminToken, { varianteId: variante(produtoA) })).status).toBe(400);
      expect((await chamar("POST", caminho, adminToken, {})).status).toBe(400); // ainda não enviado
      expect((await chamar("POST", `/produtos/${produtoB}/midias/uploads/${uploadId}/confirmacao`, adminToken, {})).status).toBe(404);
    });

    it("GET, PUT principal, PUT ordem (por variante) e DELETE respondem 200 com { midias, variantes }; DELETE exclui o arquivo (arquivoPendente=false)", async () => {
      const produtoId = await novoProduto();
      const preta = String((await produtosService.adicionarVariante(produtoId, { cor: "Preto" }))._id);
      const a = await midiaConfirmada(produtoId);
      const b = await midiaConfirmada(produtoId);
      const p = await midiaConfirmada(produtoId, {}, "image/jpeg", preta);
      const video = await midiaConfirmada(produtoId, {}, "video/mp4");

      const consulta = await chamar("GET", `/produtos/${produtoId}/midias`, adminToken);
      expect(consulta.status).toBe(200);
      expect(dados<GaleriaJson>(consulta).midias.map((midia) => midia.id)).toEqual([a, b, p, video]);
      expect(dados<GaleriaJson>(consulta).variantes).toEqual([
        { varianteId: variante(produtoId), midiaPrincipalId: a },
        { varianteId: preta, midiaPrincipalId: p },
      ]);

      const principal = await chamar("PUT", `/produtos/${produtoId}/midias/principal`, adminToken, { midiaId: b });
      expect(principal.status).toBe(200);
      expect(dados<GaleriaJson>(principal).variantes[0]).toEqual({ varianteId: variante(produtoId), midiaPrincipalId: b });
      expect(dados<GaleriaJson>(principal).variantes[1]).toEqual({ varianteId: preta, midiaPrincipalId: p });
      expect((await chamar("PUT", `/produtos/${produtoId}/midias/principal`, adminToken, { midiaId: video })).status).toBe(400);

      const ordem = await chamar("PUT", `/produtos/${produtoId}/midias/ordem`, adminToken, { varianteId: variante(produtoId), midiaIds: [b, a] });
      expect(ordem.status).toBe(200);
      expect(dados<GaleriaJson>(ordem).midias.map((midia) => midia.id)).toEqual([b, a, p, video]);
      for (const corpo of [
        { varianteId: variante(produtoId), midiaIds: [b] },
        { varianteId: variante(produtoId), midiaIds: [b, a, p] },
        { varianteId: variante(produtoId), midiaIds: "a,b" },
        { midiaIds: [b, a] },
      ]) {
        expect((await chamar("PUT", `/produtos/${produtoId}/midias/ordem`, adminToken, corpo)).status).toBe(400);
      }

      const chaveB = `products/${produtoId}/${b}.jpg`;
      const removida = await chamar("DELETE", `/produtos/${produtoId}/midias/${b}`, adminToken);
      expect(removida.status).toBe(200);
      expect(dados<GaleriaJson>(removida).arquivoPendente).toBe(false);
      expect(dados<GaleriaJson>(removida).variantes[0]).toEqual({ varianteId: variante(produtoId), midiaPrincipalId: a });
      expect(storage.exclusoes).toEqual([chaveB]);
      // Repetir o DELETE é idempotente (200) e não exclui de novo.
      expect((await chamar("DELETE", `/produtos/${produtoId}/midias/${b}`, adminToken)).status).toBe(200);
      expect(storage.exclusoes).toEqual([chaveB]);
      expect((await chamar("DELETE", `/produtos/${produtoId}/midias/nao-existe`, adminToken)).status).toBe(404);
    });

    it("Fase 7 — falha do storage no DELETE: 200 com arquivoPendente=true (a mídia já saiu da galeria); repetir conclui", async () => {
      const produtoId = await novoProduto();
      const a = await midiaConfirmada(produtoId);
      storage.falhas.excluir = true;
      const falha = await chamar("DELETE", `/produtos/${produtoId}/midias/${a}`, adminToken);
      expect(falha.status).toBe(200);
      expect(dados<GaleriaJson>(falha).arquivoPendente).toBe(true);
      expect(dados<GaleriaJson>(falha).midias).toEqual([]);
      storage.falhas.excluir = false;
      const retomada = await chamar("DELETE", `/produtos/${produtoId}/midias/${a}`, adminToken);
      expect(retomada.status).toBe(200);
      expect(dados<GaleriaJson>(retomada).arquivoPendente).toBe(false);
      expect(storage.exclusoes).toEqual([`products/${produtoId}/${a}.jpg`]);
    });

    it("Fase 7 — remover variante com fotos pelo HTTP: 422 VALIDATION_ERROR; sem fotos, 200", async () => {
      const produtoId = await novoProduto();
      const a = await midiaConfirmada(produtoId);
      const comFotos = await chamar("DELETE", `/produtos/${produtoId}/variantes/${variante(produtoId)}`, adminToken);
      expect(comFotos.status).toBe(422);
      expect(comFotos.json["code"]).toBe("VALIDATION_ERROR");
      await chamar("DELETE", `/produtos/${produtoId}/midias/${a}`, adminToken);
      expect((await chamar("DELETE", `/produtos/${produtoId}/variantes/${variante(produtoId)}`, adminToken)).status).toBeLessThan(300);
    });
  });

  describe("substituição com a galeria cheia", () => {
    it("galeria da variante cheia: upload novo 409; com substituiMidiaId do mesmo tipo 200; confirmação sem corpo 201 herdando a ordem; arquivo antigo excluído", async () => {
      const produtoId = await novoProduto();
      const ids: string[] = [];
      for (let i = 0; i < LIMITE_MIDIAS_GALERIA.image; i += 1) ids.push(await inserirMidiaDiretamente(connection, produtoId, { ordem: i }));
      const caminho = `/produtos/${produtoId}/midias/uploads`;
      const cheia = await chamar("POST", caminho, adminToken, corpoImagem(produtoId));
      expect(cheia.status).toBe(409);
      expect(cheia.json["code"]).toBe("CONFLICT");

      const autorizado = await chamar("POST", caminho, adminToken, corpoImagem(produtoId, { substituiMidiaId: ids[4] }));
      expect(autorizado.status).toBe(200);
      const { uploadId } = dados<{ uploadId: string }>(autorizado);
      storage.enviar(storage.ultimaChave(), arquivoDoFormato("image/jpeg"), "image/jpeg");

      const confirmado = await chamar("POST", `${caminho}/${uploadId}/confirmacao`, adminToken, {});
      expect(confirmado.status).toBe(201);
      const d = dados<GaleriaJson & { midia: MidiaJson }>(confirmado);
      expect(d.midias).toHaveLength(LIMITE_MIDIAS_GALERIA.image);
      expect(d.midia.ordem).toBe(4);
      expect(d.midias.map((midia) => midia.id)).not.toContain(ids[4]);
      expect(storage.exclusoes).toEqual([`products/${produtoId}/${ids[4]}.jpg`]);
    });

    it("solicitação: alvo inexistente/de outro produto 404; tipo diferente 400; substituiMidiaId vazio 400", async () => {
      const produtoId = await novoProduto();
      const outro = await novoProduto();
      const deOutro = await inserirMidiaDiretamente(connection, outro);
      const video = await inserirMidiaDiretamente(connection, produtoId, { tipo: "video" });
      const caminho = `/produtos/${produtoId}/midias/uploads`;
      expect((await chamar("POST", caminho, adminToken, corpoImagem(produtoId, { substituiMidiaId: "nao-existe" }))).status).toBe(404);
      expect((await chamar("POST", caminho, adminToken, corpoImagem(produtoId, { substituiMidiaId: deOutro }))).status).toBe(404);
      const tipo = await chamar("POST", caminho, adminToken, corpoImagem(produtoId, { substituiMidiaId: video }));
      expect(tipo.status).toBe(400);
      expect(tipo.json["code"]).toBe("VALIDATION_ERROR");
      expect((await chamar("POST", caminho, adminToken, corpoImagem(produtoId, { substituiMidiaId: "" }))).status).toBe(400);
      expect(storage.assinaturas).toHaveLength(0);
    });

    it("confirmação com substituiMidiaId diferente do registrado (ou introduzido) responde 409 e não altera a galeria", async () => {
      const produtoId = await novoProduto();
      const a = await midiaConfirmada(produtoId);
      const b = await midiaConfirmada(produtoId);
      const caminho = `/produtos/${produtoId}/midias/uploads`;
      const { uploadId: comAlvo } = dados<{ uploadId: string }>(await chamar("POST", caminho, adminToken, corpoImagem(produtoId, { substituiMidiaId: a })));
      storage.enviar(storage.ultimaChave(), arquivoDoFormato("image/jpeg"), "image/jpeg");
      const { uploadId: semAlvo } = dados<{ uploadId: string }>(await chamar("POST", caminho, adminToken, corpoImagem(produtoId)));
      storage.enviar(storage.ultimaChave(), arquivoDoFormato("image/jpeg"), "image/jpeg");

      const trocado = await chamar("POST", `${caminho}/${comAlvo}/confirmacao`, adminToken, { substituiMidiaId: b });
      expect(trocado.status).toBe(409);
      expect(trocado.json["code"]).toBe("CONFLICT");
      expect((await chamar("POST", `${caminho}/${semAlvo}/confirmacao`, adminToken, { substituiMidiaId: a })).status).toBe(409);
      expect(dados<GaleriaJson>(await chamar("GET", `/produtos/${produtoId}/midias`, adminToken)).midias.map((midia) => midia.id)).toEqual([a, b]);

      expect((await chamar("POST", `${caminho}/${comAlvo}/confirmacao`, adminToken, { substituiMidiaId: a })).status).toBe(201);
    });
  });

  describe("regressão dos contratos existentes", () => {
    it("Fase 7 — GET /produtos/:id traz midias e a principal na variante; sem campos legados (variantes[].foto/video, fotoPrincipalVarianteId, midiaPrincipalId do produto)", async () => {
      const produtoId = await novoProduto();
      const imagem = await midiaConfirmada(produtoId, { principal: true });
      const resposta = await chamar("GET", `/produtos/${produtoId}`, adminToken);
      expect(resposta.status).toBe(200);
      const produto = dados<Record<string, unknown> & { midias: MidiaJson[]; variantes: Record<string, unknown>[] }>(resposta);
      expect(produto.midias.map((midia) => midia.id)).toEqual([imagem]);
      expect(produto.variantes[0]!["midiaPrincipalId"]).toBe(imagem);
      for (const campo of ["foto", "video"]) expect(produto.variantes[0]).not.toHaveProperty(campo);
      for (const campo of ["fotoPrincipalVarianteId", "midiaPrincipalId"]) expect(produto).not.toHaveProperty(campo);
    });

    it("Fase 7 — criar/editar variante com foto/video é recusado (400): imagem só entra pela galeria", async () => {
      const produtoId = await novoProduto();
      const criar = await chamar("POST", `/produtos/${produtoId}/variantes`, adminToken, { cor: "Preto", foto: "https://externo.exemplo.com/x.jpg" });
      expect(criar.status).toBe(400);
      const editar = await chamar("PUT", `/produtos/${produtoId}/variantes/${variante(produtoId)}`, adminToken, { cor: "Azul", video: "https://externo.exemplo.com/x.mp4" });
      expect(editar.status).toBe(400);
    });

    it("DELETE /produtos/:id (exclusão física, Aquisições): recusa antes de 7 dias (409); depois exclui e a galeria fica inacessível (404)", async () => {
      const produtoId = await novoProduto();
      await midiaConfirmada(produtoId);
      const cedo = await fetch(`${baseUrl}/api/v1/produtos/${produtoId}`, { method: "DELETE", headers: { authorization: `Bearer ${adminToken}` } });
      expect(cedo.status).toBe(409);
      await connection.collection("produtos").updateOne({ _id: new Types.ObjectId(produtoId) }, { $set: { criadoEm: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) } });
      const resposta = await fetch(`${baseUrl}/api/v1/produtos/${produtoId}`, { method: "DELETE", headers: { authorization: `Bearer ${adminToken}` } });
      expect(resposta.status).toBeLessThan(300);
      expect((await chamar("GET", `/produtos/${produtoId}/midias`, adminToken)).status).toBe(404);
    });
  });

  describe("validação estrutural na confirmação (Fase 60.4.3.4.1) — contrato HTTP", () => {
    async function solicitarEEnviar(produtoId: string, conteudo: Uint8Array): Promise<string> {
      const solicitado = await chamar("POST", `/produtos/${produtoId}/midias/uploads`, adminToken, corpoImagem(produtoId, { size: conteudo.length }));
      expect(solicitado.status).toBe(200);
      storage.enviar(storage.ultimaChave(), conteudo, "image/jpeg");
      return dados<{ uploadId: string }>(solicitado).uploadId;
    }

    it("N8 pelo HTTP: 400 VALIDATION_ERROR com a mensagem pública (sem detalhe interno nem stack) e a galeria continua vazia", async () => {
      const produtoId = await novoProduto();
      const uploadId = await solicitarEEnviar(produtoId, fixtureDeMidia(FIXTURES_MIDIA.n8));
      const resposta = await chamar("POST", `/produtos/${produtoId}/midias/uploads/${uploadId}/confirmacao`, adminToken, {});
      expect(resposta.status).toBe(400);
      expect(resposta.json["code"]).toBe("VALIDATION_ERROR");
      expect(resposta.json["errors"]).toEqual([{ field: "arquivo", message: "O arquivo está corrompido ou incompleto." }]);
      const corpo = JSON.stringify(resposta.json);
      for (const proibido of ["offset", "stack", "JPEG:", "Bun.Image"]) expect(corpo).not.toContain(proibido);
      expect(dados<GaleriaJson>(await chamar("GET", `/produtos/${produtoId}/midias`, adminToken)).midias).toHaveLength(0);
    });

    it("validador indisponível pelo HTTP: 503 MEDIA_VALIDATION_UNAVAILABLE, sem stack; depois confirma normalmente", async () => {
      const produtoId = await novoProduto();
      const uploadId = await solicitarEEnviar(produtoId, arquivoDoFormato("image/jpeg", 1024));
      const quebrado = new ValidadorMidiaService({ script: fileURLToPath(new URL("../../test-utils/validador-midia-falso/processo-quebrado.ts", import.meta.url)) });
      const espiao = spyOn(app.get(ValidadorMidiaService), "validar").mockImplementation((contentType: string, bytes: Uint8Array) => quebrado.validar(contentType, bytes));
      try {
        const resposta = await chamar("POST", `/produtos/${produtoId}/midias/uploads/${uploadId}/confirmacao`, adminToken, {});
        expect(resposta.status).toBe(503);
        expect(resposta.json["code"]).toBe("MEDIA_VALIDATION_UNAVAILABLE");
        expect(JSON.stringify(resposta.json)).not.toContain("stack");
        expect(JSON.stringify(resposta.json)).not.toContain("decodificador");
      } finally {
        espiao.mockRestore();
      }
      expect((await chamar("POST", `/produtos/${produtoId}/midias/uploads/${uploadId}/confirmacao`, adminToken, {})).status).toBe(201);
    });
  });
});
