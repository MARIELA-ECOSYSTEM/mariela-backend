import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { ConfigModule } from "@nestjs/config";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { Types, type Connection } from "mongoose";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { liberarTudo, novoPonto } from "../../test-utils/barreira.util.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { erroDe, executarComConflitosDeVersao } from "../../test-utils/conflito-versao.util.js";
import { fileURLToPath } from "node:url";
import { arquivoDoFormato, chunkPng, fixtureDeMidia, FIXTURES_MIDIA, inserirMidiaDiretamente, MediaStorageFalso } from "../../test-utils/media-storage-falso.util.js";
import { mp4Sintetico } from "../../test-utils/mp4-sintetico.util.js";
import { ValidadorMidiaService } from "./validacao/validador-midia.service.js";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import { ProdutosRepository } from "../produtos/produtos.repository.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import type { ConfirmarUploadDto, SolicitarUploadGaleriaDto } from "./dto/galeria.dto.js";
import { GaleriaService } from "./galeria.service.js";
import { CACHE_CONTROL_MIDIA, LIMITE_MIDIAS_GALERIA, MEDIA_STORAGE } from "./media.constants.js";
import { MediaModule } from "./media.module.js";
import { UploadsMidiaRepository } from "./uploads/uploads-midia.repository.js";

const JWT_MODULO_DE_TESTE = JwtModule.register({ global: true, secret: "segredo-de-teste", signOptions: { expiresIn: "15m" } });
/** Os testes seguem a constante: 10 imagens POR VARIANTE (Fase 7) e 1 vídeo por produto. */
const LIMITE_IMAGENS = LIMITE_MIDIAS_GALERIA.image;
const LIMITE_VIDEOS = LIMITE_MIDIAS_GALERIA.video;
const BASE_PUBLICA = "https://midia.exemplo.com";
// Credenciais FICTÍCIAS: o storage é o falso (`MediaStorageFalso`); o R2 real nunca é chamado.
const CONFIG_DE_TESTE = () => ({
  storage: { r2: { accountId: "0123456789abcdef0123456789abcdef", accessKeyId: "AKIAFICTICIO", secretAccessKey: "segredo-ficticio", bucketName: "mariela-midia", publicBaseUrl: BASE_PUBLICA } },
});
const NOME_POR_FORMATO: Record<string, string> = {
  "image/jpeg": "foto.jpg",
  "image/png": "foto.png",
  "image/gif": "foto.gif",
  "image/webp": "foto.webp",
  "video/mp4": "video.mp4",
};

interface RegistroUpload {
  _id: string;
  produtoId: Types.ObjectId;
  chave: string;
  estado: string;
  substituiMidiaId?: string | null;
  criadoEm: Date;
  urlExpiraEm: Date;
  limpezaApos: Date;
  confirmadoEm: Date | null;
  removidoEm: Date | null;
  varianteId?: Types.ObjectId | null;
  objetoExcluidoEm?: Date | null;
}
interface ProdutoBruto {
  _id: Types.ObjectId;
  __v: number;
  excluidoEm: Date | null;
  variantes: { _id: Types.ObjectId; midiaPrincipalId?: string | null }[];
  midias?: { _id: string; ordem: number; varianteId: Types.ObjectId | null }[];
}

async function erroApi(promessa: Promise<unknown>): Promise<ApiException> {
  try {
    await promessa;
  } catch (erro) {
    if (erro instanceof ApiException) return erro;
    throw erro;
  }
  throw new Error("Esperava uma ApiException, mas a operação concluiu com sucesso.");
}

describe("GaleriaService (integração — MongoDB real, storage falso)", () => {
  let moduleRef: TestingModule;
  let galeria: GaleriaService;
  let produtosService: ProdutosService;
  let produtosRepository: ProdutosRepository;
  let uploadsRepository: UploadsMidiaRepository;
  let connection: Connection;
  const storage = new MediaStorageFalso();
  let contador = 0;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [CONFIG_DE_TESTE] }), MediaModule],
    })
      .overrideProvider(MEDIA_STORAGE)
      .useValue(storage)
      .compile();
    await moduleRef.init();
    galeria = moduleRef.get(GaleriaService);
    produtosService = moduleRef.get(ProdutosService);
    produtosRepository = moduleRef.get(ProdutosRepository);
    uploadsRepository = moduleRef.get(UploadsMidiaRepository);
    connection = moduleRef.get(getConnectionToken());
    const configuracoesService = moduleRef.get(ConfiguracoesService);
    await garantirItemConfiguracao(configuracoesService, "categorias", "Vestidos");
    for (const cor of ["Azul", "Preto"]) await garantirItemConfiguracao(configuracoesService, "cores", cor);
  });

  beforeEach(() => storage.reiniciar());

  afterAll(async () => {
    await connection.collection("produtos").deleteMany({});
    await connection.collection("eventos_produto").deleteMany({});
    await connection.collection("uploads_midia").deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: { $in: ["produto"] } });
    await moduleRef.close();
  });

  const uploads = () => connection.collection<RegistroUpload>("uploads_midia");
  const produtosBrutos = () => connection.collection<ProdutoBruto>("produtos");

  /** Fase 7 — variante padrão (cor "Azul") criada com cada produto: é a dona das imagens quando o teste não escolhe outra. */
  const variantePadrao = new Map<string, string>();
  async function novoProduto(): Promise<string> {
    contador += 1;
    const produto = await produtosService.criar({ nome: `Produto Galeria ${contador}`, categoria: "Vestidos", precoCusto: 50, precoVenda: 100, ehNovidade: false }, null);
    variantePadrao.set(produto.id, String((await produtosService.adicionarVariante(produto.id, { cor: "Azul" }, null))._id));
    return produto.id;
  }
  /** A variante padrão já é "Azul": novas variantes do mesmo produto usam outra cor (padrão "Preto"). */
  async function novaVariante(produtoId: string, cor = "Preto"): Promise<string> {
    return String((await produtosService.adicionarVariante(produtoId, { cor }, null))._id);
  }
  function variante(produtoId: string): string {
    const id = variantePadrao.get(produtoId);
    if (!id) throw new Error(`Produto ${produtoId} sem variante padrão.`);
    return id;
  }
  async function solicitar(produtoId: string, extra: Partial<SolicitarUploadGaleriaDto> = {}) {
    const kind = extra.kind ?? "image";
    const padrao = kind === "image" && variantePadrao.has(produtoId) ? { varianteId: variante(produtoId) } : {};
    return galeria.solicitarUpload(produtoId, { fileName: "foto.jpg", contentType: "image/jpeg", kind: "image", size: 1024, ...padrao, ...extra }, "admin-teste");
  }
  /** Solicita e "envia" (PUT simulado) um arquivo real do formato. `varianteId`: dona da imagem (padrão: a do produto). */
  async function enviado(
    produtoId: string,
    formato = "image/jpeg",
    tamanho = 1024,
    substituiMidiaId?: string,
    varianteId?: string,
  ): Promise<{ uploadId: string; chave: string }> {
    const { uploadId } = await solicitar(produtoId, {
      fileName: NOME_POR_FORMATO[formato]!,
      contentType: formato,
      kind: formato.startsWith("video") ? "video" : "image",
      size: tamanho,
      ...(substituiMidiaId ? { substituiMidiaId } : {}),
      ...(varianteId ? { varianteId } : {}),
    });
    const chave = storage.ultimaChave();
    storage.enviar(chave, arquivoDoFormato(formato, tamanho), formato);
    return { uploadId, chave };
  }
  async function confirmar(produtoId: string, uploadId: string, dto: ConfirmarUploadDto = {}) {
    return galeria.confirmarUpload(produtoId, uploadId, dto, "admin-teste");
  }
  async function confirmada(produtoId: string, dto: ConfirmarUploadDto = {}, formato = "image/jpeg", varianteId?: string): Promise<string> {
    const { uploadId } = await enviado(produtoId, formato, 1024, undefined, varianteId);
    await confirmar(produtoId, uploadId, dto);
    return uploadId;
  }
  /** Principal efetiva da variante (padrão: a do produto) na resposta da galeria. */
  function principalDe(resposta: { variantes: { varianteId: string; midiaPrincipalId: string | null }[] }, varianteId: string): string | null {
    return resposta.variantes.find((item) => item.varianteId === varianteId)?.midiaPrincipalId ?? null;
  }
  async function registro(uploadId: string): Promise<RegistroUpload> {
    const doc = await uploads().findOne({ _id: uploadId });
    if (!doc) throw new Error(`Registro ${uploadId} não existe.`);
    return doc;
  }
  async function produtoBruto(produtoId: string): Promise<ProdutoBruto> {
    const doc = await produtosBrutos().findOne({ _id: new Types.ObjectId(produtoId) });
    if (!doc) throw new Error(`Produto ${produtoId} não existe.`);
    return doc;
  }
  /**
   * Executa confirmações "ao mesmo tempo" de forma determinística: cada uma pausa logo depois de validar o objeto
   * (antes da escrita no produto) e todas só seguem quando todas chegaram — as escritas disputam o mesmo `__v`.
   */
  async function emParalelo<T>(operacoes: (() => Promise<T>)[]): Promise<PromiseSettledResult<T>[]> {
    const pontos = operacoes.map(() => novoPonto());
    let chamada = 0;
    const lerOriginal = storage.lerPrimeirosBytes.bind(storage);
    const espiao = spyOn(storage, "lerPrimeirosBytes").mockImplementation(async (key: string, quantidade: number) => {
      const ponto = pontos[chamada];
      chamada += 1;
      const bytes = await lerOriginal(key, quantidade);
      if (ponto) {
        ponto.chegou.liberar();
        await ponto.liberacao.promessa;
      }
      return bytes;
    });
    try {
      const todas = Promise.allSettled(operacoes.map((operacao) => operacao()));
      // Se alguma terminar antes de chegar à pausa, não espera para sempre: as asserções mostram o motivo.
      await Promise.race([Promise.all(pontos.map((ponto) => ponto.chegou.promessa)), todas]);
      liberarTudo(...pontos);
      return await todas;
    } finally {
      liberarTudo(...pontos);
      espiao.mockRestore();
    }
  }
  const idsDaGaleria = async (produtoId: string) => (await galeria.listar(produtoId)).midias.map((midia) => midia._id);
  /**
   * Fase 22.8.9.9 — vence a URL assinada de um upload já enviado: ele deixa de reservar vaga na SOLICITAÇÃO, mas
   * continua confirmável (o registro vale 24 h). É o único caminho legítimo para existirem mais uploads autorizados
   * do que vagas — e é a confirmação que decide.
   */
  async function vencerUrl(uploadId: string): Promise<void> {
    await uploads().updateOne({ _id: uploadId }, { $set: { urlExpiraEm: new Date(Date.now() - 1000) } });
  }

  describe("solicitação de upload", () => {
    it("válida: cria o registro pendente, assina com Content-Type, Content-Length e Cache-Control, e não altera a galeria", async () => {
      const produtoId = await novoProduto();
      const antes = await produtoBruto(produtoId);
      const inicio = Date.now();
      const resposta = await solicitar(produtoId);

      expect(Object.keys(resposta).sort()).toEqual(["expiresIn", "headers", "method", "uploadId", "uploadUrl"]);
      expect(resposta.method).toBe("PUT");
      expect(resposta.expiresIn).toBe(600);
      expect(resposta.headers).toEqual({ "Content-Type": "image/jpeg", "Cache-Control": CACHE_CONTROL_MIDIA });
      expect(resposta.uploadId).toMatch(/^[0-9a-f-]{36}$/);

      const assinatura = storage.assinaturas[0]!;
      expect(assinatura).toEqual({
        key: `products/${produtoId}/${resposta.uploadId}.jpg`,
        contentType: "image/jpeg",
        contentLength: 1024,
        expiresInSeconds: 600,
        cacheControl: "public, max-age=300",
      });

      const doc = await registro(resposta.uploadId);
      expect(doc.estado).toBe("pendente");
      expect(doc.chave).toBe(assinatura.key);
      expect(String(doc.produtoId)).toBe(produtoId);
      // Dois prazos diferentes: URL (10 min) e registro (24 h).
      expect(doc.urlExpiraEm.getTime() - doc.criadoEm.getTime()).toBe(600_000);
      expect(doc.limpezaApos.getTime() - doc.criadoEm.getTime()).toBe(24 * 60 * 60 * 1000);
      expect(doc.criadoEm.getTime()).toBeGreaterThanOrEqual(inicio - 1000);
      expect(doc.confirmadoEm).toBeNull();

      const depois = await produtoBruto(produtoId);
      expect(depois.__v).toBe(antes.__v);
      expect(depois.midias ?? []).toHaveLength(0);
    });

    it("cada solicitação gera um uploadId e uma chave novos", async () => {
      const produtoId = await novoProduto();
      const a = await solicitar(produtoId);
      const b = await solicitar(produtoId);
      expect(a.uploadId).not.toBe(b.uploadId);
      expect(storage.assinaturas[0]!.key).not.toBe(storage.assinaturas[1]!.key);
    });

    it("MIME inválido, extensão divergente e tamanho excedido retornam 400 sem criar registro", async () => {
      const produtoId = await novoProduto();
      const casos: [Partial<SolicitarUploadGaleriaDto>, string][] = [
        [{ fileName: "x.svg", contentType: "image/svg+xml" }, "contentType"],
        [{ fileName: "foto.png" }, "fileName"],
        [{ size: 5 * 1024 * 1024 + 1 }, "size"],
        [{ fileName: "v.mp4", contentType: "video/mp4", kind: "video", size: 15 * 1024 * 1024 + 1 }, "size"],
        [{ fileName: "v.mp4", contentType: "video/mp4", kind: "image" }, "kind"],
      ];
      for (const [extra, campo] of casos) {
        const erro = await erroApi(solicitar(produtoId, extra));
        expect(erro.getStatus()).toBe(400);
        expect(erro.errors.map((e) => e.field)).toContain(campo);
      }
      expect(await uploads().countDocuments({ produtoId: new Types.ObjectId(produtoId) })).toBe(0);
      expect(storage.assinaturas).toHaveLength(0);
    });

    it("produto inexistente e produto excluído retornam 404", async () => {
      expect((await erroApi(solicitar(new Types.ObjectId().toHexString()))).getStatus()).toBe(404);
      const produtoId = await novoProduto();
      await produtosService.excluir(produtoId, null);
      expect((await erroApi(solicitar(produtoId))).getStatus()).toBe(404);
      expect(storage.assinaturas).toHaveLength(0);
    });

    it("limite atingido (imagens / vídeos) retorna 409; o limite é por tipo", async () => {
      const produtoId = await novoProduto();
      for (let i = 0; i < LIMITE_IMAGENS; i += 1) await inserirMidiaDiretamente(connection, produtoId, { ordem: i });
      const erro = await erroApi(solicitar(produtoId));
      expect(erro.getStatus()).toBe(409);
      expect(erro.message).toContain(`${LIMITE_IMAGENS} imagens`);
      // Vídeo ainda cabe.
      await solicitar(produtoId, { fileName: "v.mp4", contentType: "video/mp4", kind: "video" });
      for (let i = 0; i < LIMITE_VIDEOS; i += 1) await inserirMidiaDiretamente(connection, produtoId, { tipo: "video", ordem: LIMITE_IMAGENS + i });
      expect((await erroApi(solicitar(produtoId, { fileName: "v.mp4", contentType: "video/mp4", kind: "video" }))).getStatus()).toBe(409);
    });

    it("storage indisponível ao assinar: 503 STORAGE_UNAVAILABLE e o registro vira descartado (a chave continua rastreada)", async () => {
      const produtoId = await novoProduto();
      storage.falhas.assinar = true;
      const erro = await erroApi(solicitar(produtoId));
      expect(erro.getStatus()).toBe(503);
      expect(erro.code).toBe("STORAGE_UNAVAILABLE");
      const registros = await uploads().find({ produtoId: new Types.ObjectId(produtoId) }).toArray();
      expect(registros).toHaveLength(1);
      expect(registros[0]!.estado).toBe("descartado");
    });
  });

  describe("confirmação de upload", () => {
    it("válida: inclui a mídia (id = uploadId, URL pública montada pelo backend) e marca o registro confirmado", async () => {
      const produtoId = await novoProduto();
      const { uploadId, chave } = await enviado(produtoId);
      const resposta = await confirmar(produtoId, uploadId);

      expect(resposta.midia._id).toBe(uploadId);
      expect(resposta.midia.url).toBe(`${BASE_PUBLICA}/${chave}`);
      expect(resposta.midia.chave).toBe(chave);
      expect(resposta.midia.tipo).toBe("image");
      expect(resposta.midia.contentType).toBe("image/jpeg");
      expect(resposta.midia.tamanho).toBe(1024);
      expect(resposta.midia.nomeOriginal).toBe("foto.jpg");
      expect(resposta.midia.ordem).toBe(0);
      // Fase 7 — a imagem pertence à variante registrada na solicitação.
      expect(String(resposta.midia.varianteId)).toBe(variante(produtoId));
      expect(resposta.midia.criadoPor).toBe("admin-teste");
      expect(resposta.midias.map((midia) => midia._id)).toEqual([uploadId]);
      // Sem principal marcada, a leitura usa a primeira imagem DA VARIANTE.
      expect(principalDe(resposta, variante(produtoId))).toBe(uploadId);
      expect((await produtoBruto(produtoId)).variantes[0]!.midiaPrincipalId).toBeNull();
      expect(String((await registro(uploadId)).varianteId)).toBe(variante(produtoId));

      const doc = await registro(uploadId);
      expect(doc.estado).toBe("confirmado");
      expect(doc.confirmadoEm).toBeInstanceOf(Date);
      expect(storage.exclusoes).toHaveLength(0);
    });

    it("aceita os 5 formatos pela assinatura real (JPEG, PNG, GIF, WebP, MP4) e incrementa a ordem", async () => {
      const produtoId = await novoProduto();
      const ids: string[] = [];
      for (const formato of ["image/jpeg", "image/png", "image/gif", "image/webp", "video/mp4"]) ids.push(await confirmada(produtoId, {}, formato));
      const { midias } = await galeria.listar(produtoId);
      expect(midias.map((midia) => midia._id)).toEqual(ids);
      // Fase 7 — a ordem é por escopo: as 4 imagens na galeria da variante; o vídeo (do produto) começa em 0.
      expect(midias.map((midia) => midia.ordem)).toEqual([0, 1, 2, 3, 0]);
      expect(midias[4]!.tipo).toBe("video");
    });

    it("principal: true define a imagem principal DA VARIANTE (a de outra variante não muda)", async () => {
      const produtoId = await novoProduto();
      const preta = await novaVariante(produtoId);
      const daPreta = await confirmada(produtoId, { principal: true }, "image/jpeg", preta);
      await confirmada(produtoId);
      const segunda = await confirmada(produtoId, { principal: true });
      const bruto = await produtoBruto(produtoId);
      expect(bruto.variantes.find((v) => String(v._id) === variante(produtoId))!.midiaPrincipalId).toBe(segunda);
      expect(bruto.variantes.find((v) => String(v._id) === preta)!.midiaPrincipalId).toBe(daPreta);
      const lista = await galeria.listar(produtoId);
      expect(principalDe(lista, variante(produtoId))).toBe(segunda);
      expect(principalDe(lista, preta)).toBe(daPreta);
    });

    it("objeto inexistente, tamanho divergente, Content-Type divergente e assinatura inválida retornam 400 sem gravar", async () => {
      const produtoId = await novoProduto();
      const ausente = await solicitar(produtoId);
      const erroAusente = await erroApi(confirmar(produtoId, ausente.uploadId));
      expect(erroAusente.getStatus()).toBe(400);
      expect(erroAusente.message).toContain("não foi encontrado");

      const tamanho = await solicitar(produtoId);
      storage.enviar(storage.ultimaChave(), arquivoDoFormato("image/jpeg", 2048), "image/jpeg");
      expect((await erroApi(confirmar(produtoId, tamanho.uploadId))).errors[0]!.field).toBe("size");

      const tipo = await solicitar(produtoId);
      storage.enviar(storage.ultimaChave(), arquivoDoFormato("image/jpeg"), "text/html");
      expect((await erroApi(confirmar(produtoId, tipo.uploadId))).errors[0]!.field).toBe("contentType");

      // HTML disfarçado: Content-Type e tamanho batem, o conteúdo não.
      const disfarcado = await solicitar(produtoId, { fileName: "foto.png", contentType: "image/png" });
      storage.enviar(storage.ultimaChave(), arquivoDoFormato("text/html"), "image/png");
      const erroAssinatura = await erroApi(confirmar(produtoId, disfarcado.uploadId));
      expect(erroAssinatura.getStatus()).toBe(400);
      expect(erroAssinatura.message).toContain("não corresponde ao formato");

      expect((await produtoBruto(produtoId)).midias ?? []).toHaveLength(0);
      for (const { uploadId } of [ausente, tamanho, tipo, disfarcado]) expect((await registro(uploadId)).estado).toBe("pendente");
    });

    it("Content-Type com parâmetros/caixa diferente é normalizado antes da comparação", async () => {
      const produtoId = await novoProduto();
      const { uploadId } = await solicitar(produtoId);
      storage.enviar(storage.ultimaChave(), arquivoDoFormato("image/jpeg"), "Image/JPEG; charset=binary");
      expect((await confirmar(produtoId, uploadId)).midia._id).toBe(uploadId);
    });

    it("upload expirado (limpezaApos vencido) retorna 409; URL expirada com prazo do registro vigente ainda confirma", async () => {
      const produtoId = await novoProduto();
      const expirado = await enviado(produtoId);
      await uploads().updateOne({ _id: expirado.uploadId }, { $set: { limpezaApos: new Date(Date.now() - 1000) } });
      const erro = await erroApi(confirmar(produtoId, expirado.uploadId));
      expect(erro.getStatus()).toBe(409);
      expect(erro.message).toContain("expirado");
      expect((await registro(expirado.uploadId)).estado).toBe("pendente");

      const urlVencida = await enviado(produtoId);
      await uploads().updateOne({ _id: urlVencida.uploadId }, { $set: { urlExpiraEm: new Date(Date.now() - 1000) } });
      expect((await confirmar(produtoId, urlVencida.uploadId)).midia._id).toBe(urlVencida.uploadId);
    });

    it("upload de outro produto ou inexistente retorna 404", async () => {
      const produtoA = await novoProduto();
      const produtoB = await novoProduto();
      const { uploadId } = await enviado(produtoA);
      expect((await erroApi(confirmar(produtoB, uploadId))).getStatus()).toBe(404);
      expect((await erroApi(confirmar(produtoA, "00000000-0000-0000-0000-000000000000"))).getStatus()).toBe(404);
      expect((await produtoBruto(produtoB)).midias ?? []).toHaveLength(0);
      expect((await registro(uploadId)).estado).toBe("pendente");
    });

    it("Fase 7 — solicitação de imagem: variante ausente, inexistente ou de outro produto é 400 sem registro; a da variante pedida associa", async () => {
      const produtoId = await novoProduto();
      const outro = await novoProduto();
      const preta = await novaVariante(produtoId);

      const semVariante = await erroApi(galeria.solicitarUpload(produtoId, { fileName: "foto.jpg", contentType: "image/jpeg", kind: "image", size: 1024 }, "admin-teste"));
      expect(semVariante.getStatus()).toBe(400);
      expect(semVariante.errors.map((e) => e.field)).toContain("varianteId");
      for (const varianteId of [new Types.ObjectId().toHexString(), variante(outro)]) {
        const erro = await erroApi(solicitar(produtoId, { varianteId }));
        expect(erro.getStatus()).toBe(400);
        expect(erro.errors.map((e) => e.field)).toContain("varianteId");
      }
      expect(await uploads().countDocuments({ produtoId: new Types.ObjectId(produtoId) })).toBe(0);

      const { uploadId } = await enviado(produtoId, "image/jpeg", 1024, undefined, preta);
      const resposta = await confirmar(produtoId, uploadId);
      expect(String(resposta.midia.varianteId)).toBe(preta);
    });

    it("vídeo é do produto: solicitação com variante é 400; confirmação não aceita principal (400)", async () => {
      const produtoId = await novoProduto();
      const erro = await erroApi(solicitar(produtoId, { fileName: "v.mp4", contentType: "video/mp4", kind: "video", varianteId: variante(produtoId) }));
      expect(erro.getStatus()).toBe(400);
      expect(erro.errors.map((e) => e.field)).toContain("varianteId");
      const { uploadId } = await enviado(produtoId, "video/mp4");
      expect((await erroApi(confirmar(produtoId, uploadId, { principal: true }))).getStatus()).toBe(400);
      const confirmado = await confirmar(produtoId, uploadId);
      expect(confirmado.midia.tipo).toBe("video");
      expect(confirmado.midia.varianteId).toBeNull();
    });

    it("confirmação repetida não duplica a mídia e devolve o mesmo resultado", async () => {
      const produtoId = await novoProduto();
      const { uploadId } = await enviado(produtoId);
      const primeira = await confirmar(produtoId, uploadId);
      const segunda = await confirmar(produtoId, uploadId);
      expect(segunda.midia._id).toBe(primeira.midia._id);
      expect(await idsDaGaleria(produtoId)).toEqual([uploadId]);
      expect((await registro(uploadId)).estado).toBe("confirmado");
    });

    it("duas confirmações concorrentes do mesmo upload: ambas concluem e a mídia entra uma única vez", async () => {
      const produtoId = await novoProduto();
      const { uploadId } = await enviado(produtoId);
      const pontos = [novoPonto(), novoPonto()];
      let chamada = 0;
      const lerOriginal = storage.lerPrimeirosBytes.bind(storage);
      const espiao = spyOn(storage, "lerPrimeirosBytes").mockImplementation(async (key: string, quantidade: number) => {
        const ponto = pontos[chamada];
        chamada += 1;
        const bytes = await lerOriginal(key, quantidade);
        if (ponto) {
          ponto.chegou.liberar();
          await ponto.liberacao.promessa;
        }
        return bytes;
      });
      try {
        const a = confirmar(produtoId, uploadId);
        const b = confirmar(produtoId, uploadId);
        // As duas já validaram o objeto e vão escrever ao mesmo tempo.
        await Promise.all(pontos.map((ponto) => ponto.chegou.promessa));
        liberarTudo(...pontos);
        const [ra, rb] = await Promise.all([a, b]);
        expect(ra.midia._id).toBe(uploadId);
        expect(rb.midia._id).toBe(uploadId);
      } finally {
        liberarTudo(...pontos);
        espiao.mockRestore();
      }
      expect(await idsDaGaleria(produtoId)).toEqual([uploadId]);
      expect((await registro(uploadId)).estado).toBe("confirmado");
    });

    it("falha de storage na verificação: 503 sem gravar mídia; o registro continua pendente e a nova tentativa funciona", async () => {
      const produtoId = await novoProduto();
      const { uploadId } = await enviado(produtoId);
      for (const falha of ["inspecionar", "ler"] as const) {
        storage.falhas[falha] = true;
        const erro = await erroApi(confirmar(produtoId, uploadId));
        expect(erro.code).toBe("STORAGE_UNAVAILABLE");
        storage.falhas[falha] = false;
      }
      expect((await produtoBruto(produtoId)).midias ?? []).toHaveLength(0);
      expect((await registro(uploadId)).estado).toBe("pendente");
      expect((await confirmar(produtoId, uploadId)).midia._id).toBe(uploadId);
    });

    it("falha genérica de uma implementação de storage também vira STORAGE_UNAVAILABLE", async () => {
      const produtoId = await novoProduto();
      const { uploadId } = await enviado(produtoId);
      const espiao = spyOn(storage, "inspecionarObjeto").mockImplementation(async () => {
        throw new Error("ECONNRESET");
      });
      try {
        expect((await erroApi(confirmar(produtoId, uploadId))).code).toBe("STORAGE_UNAVAILABLE");
      } finally {
        espiao.mockRestore();
      }
    });

    it("produto gravado mas falha ao marcar o registro: responde sucesso, e a nova confirmação reconcilia sem duplicar", async () => {
      const produtoId = await novoProduto();
      const { uploadId } = await enviado(produtoId);
      const espiao = spyOn(uploadsRepository, "marcarConfirmado").mockImplementationOnce(async () => {
        throw new Error("falha simulada do MongoDB");
      });
      try {
        expect((await confirmar(produtoId, uploadId)).midia._id).toBe(uploadId);
      } finally {
        espiao.mockRestore();
      }
      expect(await idsDaGaleria(produtoId)).toEqual([uploadId]);
      // Fase 60.3.1 — fica com a reserva da confirmação (`confirmando`), que a limpeza nunca toca.
      expect((await registro(uploadId)).estado).toBe("confirmando");

      // Recuperação idempotente: reconhece que o produto já referencia a mídia e só conclui o registro.
      storage.falhas.inspecionar = true; // nem precisa do storage para reconciliar
      expect((await confirmar(produtoId, uploadId)).midia._id).toBe(uploadId);
      expect(await idsDaGaleria(produtoId)).toEqual([uploadId]);
      expect((await registro(uploadId)).estado).toBe("confirmado");
    });

    it("reconciliação × remoção concorrente: o registro já removido nunca volta a confirmado", async () => {
      const produtoId = await novoProduto();
      const { uploadId } = await enviado(produtoId);
      // 1ª confirmação grava o produto mas não marca o registro (falha parcial).
      const falha = spyOn(uploadsRepository, "marcarConfirmado").mockImplementationOnce(async () => {
        throw new Error("falha simulada do MongoDB");
      });
      try {
        await confirmar(produtoId, uploadId);
      } finally {
        falha.mockRestore();
      }
      // A retomada pausa logo antes de marcar o registro; nesse intervalo a mídia é removida (registro → removido).
      const ponto = novoPonto();
      const marcarOriginal = uploadsRepository.marcarConfirmado.bind(uploadsRepository);
      const pausa = spyOn(uploadsRepository, "marcarConfirmado").mockImplementation(async (id: string, em: Date) => {
        ponto.chegou.liberar();
        await ponto.liberacao.promessa;
        return marcarOriginal(id, em);
      });
      try {
        const retomada = confirmar(produtoId, uploadId);
        await ponto.chegou.promessa;
        pausa.mockRestore();
        await galeria.remover(produtoId, uploadId);
        expect((await registro(uploadId)).estado).toBe("removido");
        ponto.liberacao.liberar();
        await retomada;
      } finally {
        liberarTudo(ponto);
        pausa.mockRestore();
      }
      expect((await registro(uploadId)).estado).toBe("removido");
      expect(await idsDaGaleria(produtoId)).toEqual([]);
    });

    it("objeto validado mas a escrita no produto falha (conflito esgotado): 409, nada gravado, registro pendente, nova tentativa funciona", async () => {
      const produtoId = await novoProduto();
      const { uploadId } = await enviado(produtoId);
      const { resultado, tentativas } = await executarComConflitosDeVersao(
        produtosRepository,
        3,
        () => confirmar(produtoId, uploadId),
        () => produtosBrutos().updateOne({ _id: new Types.ObjectId(produtoId) }, { $inc: { __v: 1 } }),
      );
      expect(tentativas).toBe(3);
      const erro = erroDe(resultado);
      expect(erro).toBeInstanceOf(ApiException);
      expect((erro as ApiException).getStatus()).toBe(409);
      expect((await produtoBruto(produtoId)).midias ?? []).toHaveLength(0);
      expect((await registro(uploadId)).estado).toBe("pendente");
      expect((await confirmar(produtoId, uploadId)).midia._id).toBe(uploadId);
    });

    it("produto excluído durante a operação: 404, nada gravado e registro pendente", async () => {
      const produtoId = await novoProduto();
      const { uploadId } = await enviado(produtoId);
      const ponto = novoPonto();
      const lerOriginal = storage.lerPrimeirosBytes.bind(storage);
      const espiao = spyOn(storage, "lerPrimeirosBytes").mockImplementation(async (key: string, quantidade: number) => {
        const bytes = await lerOriginal(key, quantidade);
        ponto.chegou.liberar();
        await ponto.liberacao.promessa;
        return bytes;
      });
      try {
        const operacao = erroApi(confirmar(produtoId, uploadId));
        await ponto.chegou.promessa;
        await produtosService.excluir(produtoId, null);
        ponto.liberacao.liberar();
        expect((await operacao).getStatus()).toBe(404);
      } finally {
        liberarTudo(ponto);
        espiao.mockRestore();
      }
      const bruto = await produtoBruto(produtoId);
      expect(bruto.excluidoEm).toBeInstanceOf(Date);
      expect(bruto.midias ?? []).toHaveLength(0);
      expect((await registro(uploadId)).estado).toBe("pendente");
    });

    it("upload removido ou descartado não pode ser confirmado (409)", async () => {
      const produtoId = await novoProduto();
      const removido = await confirmada(produtoId);
      await galeria.remover(produtoId, removido);
      expect((await erroApi(confirmar(produtoId, removido))).getStatus()).toBe(409);

      storage.falhas.assinar = true;
      await erroApi(solicitar(produtoId));
      storage.falhas.assinar = false;
      const descartado = (await uploads().findOne({ produtoId: new Types.ObjectId(produtoId), estado: "descartado" }))!;
      expect((await erroApi(confirmar(produtoId, descartado._id))).getStatus()).toBe(409);
      expect(await idsDaGaleria(produtoId)).toEqual([]);
    });

    it("limite conferido também na confirmação: dois uploads novos autorizados com uma vaga — só o primeiro entra (409, registro pendente)", async () => {
      const produtoId = await novoProduto();
      for (let i = 0; i < LIMITE_IMAGENS - 1; i += 1) await inserirMidiaDiretamente(connection, produtoId, { ordem: i });
      const a = await enviado(produtoId);
      await vencerUrl(a.uploadId); // Fase 22.8.9.9 — sem isto a 2ª solicitação já seria recusada (vaga reservada)
      const b = await enviado(produtoId);
      await confirmar(produtoId, a.uploadId); // galeria cheia
      expect((await erroApi(confirmar(produtoId, b.uploadId))).getStatus()).toBe(409);
      expect((await registro(b.uploadId)).estado).toBe("pendente");
      expect(await idsDaGaleria(produtoId)).toHaveLength(LIMITE_IMAGENS);
    });

    it("dois uploads novos CONCORRENTES com uma vaga: o limite é revalidado na mutação e só um entra", async () => {
      const produtoId = await novoProduto();
      for (let i = 0; i < LIMITE_IMAGENS - 1; i += 1) await inserirMidiaDiretamente(connection, produtoId, { ordem: i });
      const a = await enviado(produtoId);
      await vencerUrl(a.uploadId);
      const b = await enviado(produtoId);
      const resultados = await emParalelo([() => confirmar(produtoId, a.uploadId), () => confirmar(produtoId, b.uploadId)]);
      expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejeitado = resultados.find((r) => r.status === "rejected");
      expect(rejeitado?.status === "rejected" && rejeitado.reason instanceof ApiException && rejeitado.reason.getStatus()).toBe(409);
      expect(await idsDaGaleria(produtoId)).toHaveLength(LIMITE_IMAGENS);
    });
  });

  describe("substituição (Fase 60.1.1 — intenção registrada na solicitação)", () => {
    it("galeria cheia: upload novo é 409, substituição do mesmo tipo é autorizada e o registro guarda o alvo", async () => {
      const produtoId = await novoProduto();
      const ids: string[] = [];
      for (let i = 0; i < LIMITE_IMAGENS; i += 1) ids.push(await inserirMidiaDiretamente(connection, produtoId, { ordem: i }));
      expect((await erroApi(solicitar(produtoId))).getStatus()).toBe(409);

      const autorizado = await solicitar(produtoId, { substituiMidiaId: ids[3]! });
      expect(Object.keys(autorizado).sort()).toEqual(["expiresIn", "headers", "method", "uploadId", "uploadUrl"]);
      expect((await registro(autorizado.uploadId)).substituiMidiaId).toBe(ids[3]!);
      // Upload novo grava o alvo como null.
      const outroProduto = await novoProduto();
      expect((await registro((await solicitar(outroProduto)).uploadId)).substituiMidiaId).toBeNull();
    });

    it("confirmar substituição com a galeria cheia: herda a ordem e a galeria continua cheia", async () => {
      const produtoId = await novoProduto();
      const ids: string[] = [];
      for (let i = 0; i < LIMITE_IMAGENS; i += 1) ids.push(await inserirMidiaDiretamente(connection, produtoId, { ordem: i }));
      const { uploadId } = await enviado(produtoId, "image/jpeg", 1024, ids[7]!);
      const resposta = await confirmar(produtoId, uploadId); // corpo sem substituiMidiaId: vale o registrado
      expect(resposta.midias).toHaveLength(LIMITE_IMAGENS);
      expect(resposta.midia.ordem).toBe(7);
      expect(resposta.midias.map((midia) => midia._id)).not.toContain(ids[7]!);
      expect(resposta.midias[7]!._id).toBe(uploadId);
    });

    it("abaixo do limite: herda ordem, variante e principal na mesma escrita; registro antigo removido; Fase 7: arquivo antigo excluído", async () => {
      const produtoId = await novoProduto();
      const primeira = await confirmada(produtoId);
      const antiga = await confirmada(produtoId, { principal: true });
      const terceira = await confirmada(produtoId);
      const chaveAntiga = (await registro(antiga)).chave;
      const antes = await produtoBruto(produtoId);

      const { uploadId: nova } = await enviado(produtoId, "image/png", 1024, antiga);
      const resposta = await confirmar(produtoId, nova, { substituiMidiaId: antiga }); // repetir o alvo é aceito

      expect(resposta.midias.map((midia) => midia._id)).toEqual([primeira, nova, terceira]);
      expect(resposta.midia.ordem).toBe(1);
      expect(String(resposta.midia.varianteId)).toBe(variante(produtoId));
      expect(principalDe(resposta, variante(produtoId))).toBe(nova);
      const depois = await produtoBruto(produtoId);
      expect(depois.variantes[0]!.midiaPrincipalId).toBe(nova);
      expect(depois.__v).toBe(antes.__v + 1); // uma única escrita
      expect((await registro(antiga)).estado).toBe("removido");
      expect((await registro(antiga)).removidoEm).toBeInstanceOf(Date);
      expect((await registro(antiga)).objetoExcluidoEm).toBeInstanceOf(Date);
      expect((await registro(nova)).estado).toBe("confirmado");
      expect(storage.exclusoes).toEqual([chaveAntiga]);
    });

    it("Fase 7 — substituição exige a MESMA variante: alvo de outra variante é 400 na solicitação", async () => {
      const produtoId = await novoProduto();
      const preta = await novaVariante(produtoId);
      const daPreta = await confirmada(produtoId, {}, "image/jpeg", preta);
      storage.reiniciar();
      const erro = await erroApi(solicitar(produtoId, { substituiMidiaId: daPreta })); // variante padrão (Azul)
      expect(erro.getStatus()).toBe(400);
      expect(erro.errors.map((e) => e.field)).toContain("substituiMidiaId");
      expect(storage.assinaturas).toHaveLength(0);
    });

    it("vídeo por vídeo com o limite de vídeos atingido: autorizado e confirmado sem passar do limite; vídeo nunca vira principal", async () => {
      const produtoId = await novoProduto();
      const imagem = await confirmada(produtoId);
      const videos: string[] = [];
      for (let i = 0; i < LIMITE_VIDEOS; i += 1) videos.push(await confirmada(produtoId, {}, "video/mp4"));
      const alvo = videos[videos.length - 1]!;
      const { uploadId } = await enviado(produtoId, "video/mp4", 1024, alvo);
      const resposta = await confirmar(produtoId, uploadId);
      expect(resposta.midias.filter((midia) => midia.tipo === "video").map((midia) => midia._id)).toEqual([...videos.slice(0, -1), uploadId]);
      expect(principalDe(resposta, variante(produtoId))).toBe(imagem);
    });

    it("alvo de outro produto, já removido ou inexistente: 404 na solicitação, sem registro nem assinatura", async () => {
      const produtoId = await novoProduto();
      const outro = await novoProduto();
      const deOutro = await confirmada(outro);
      const removida = await confirmada(produtoId);
      await galeria.remover(produtoId, removida);
      storage.reiniciar();
      const antes = await uploads().countDocuments({ produtoId: new Types.ObjectId(produtoId) });
      for (const alvo of [deOutro, removida, "nao-existe"]) {
        expect((await erroApi(solicitar(produtoId, { substituiMidiaId: alvo }))).getStatus()).toBe(404);
      }
      expect(await uploads().countDocuments({ produtoId: new Types.ObjectId(produtoId) })).toBe(antes);
      expect(storage.assinaturas).toHaveLength(0);
    });

    it("tipos diferentes são recusados (400): imagem não substitui vídeo para liberar vaga de imagem, nem vídeo substitui imagem", async () => {
      const produtoId = await novoProduto();
      const imagens: string[] = [];
      for (let i = 0; i < LIMITE_IMAGENS; i += 1) imagens.push(await inserirMidiaDiretamente(connection, produtoId, { ordem: i }));
      const video = await inserirMidiaDiretamente(connection, produtoId, { tipo: "video", ordem: LIMITE_IMAGENS });

      const imagemPorVideo = await erroApi(solicitar(produtoId, { substituiMidiaId: video }));
      expect(imagemPorVideo.getStatus()).toBe(400);
      expect(imagemPorVideo.errors[0]!.field).toBe("substituiMidiaId");
      const videoPorImagem = await erroApi(solicitar(produtoId, { fileName: "v.mp4", contentType: "video/mp4", kind: "video", substituiMidiaId: imagens[0]! }));
      expect(videoPorImagem.getStatus()).toBe(400);
      expect(await idsDaGaleria(produtoId)).toHaveLength(LIMITE_IMAGENS + 1);
    });

    it("a confirmação não troca o alvo nem introduz substituição (409); repetir o alvo registrado funciona", async () => {
      const produtoId = await novoProduto();
      const a = await confirmada(produtoId);
      const b = await confirmada(produtoId);
      const comAlvo = await enviado(produtoId, "image/jpeg", 1024, a);
      const trocado = await erroApi(confirmar(produtoId, comAlvo.uploadId, { substituiMidiaId: b }));
      expect(trocado.getStatus()).toBe(409);
      expect(trocado.message).toContain("diferente do registrado");

      const semAlvo = await enviado(produtoId);
      const introduzido = await erroApi(confirmar(produtoId, semAlvo.uploadId, { substituiMidiaId: a }));
      expect(introduzido.getStatus()).toBe(409);
      expect(introduzido.message).toContain("sem substituição");

      expect(await idsDaGaleria(produtoId)).toEqual([a, b]);
      expect((await registro(comAlvo.uploadId)).estado).toBe("pendente");
      expect((await registro(semAlvo.uploadId)).estado).toBe("pendente");
      expect((await confirmar(produtoId, comAlvo.uploadId, { substituiMidiaId: a })).midias.map((midia) => midia._id)).toEqual([comAlvo.uploadId, b]);
    });

    it("a confirmação revalida o tipo do alvo na mutação (não confia só na solicitação): alvo adulterado para um vídeo → 409, galeria intacta", async () => {
      const produtoId = await novoProduto();
      const imagem = await confirmada(produtoId);
      const video = await confirmada(produtoId, {}, "video/mp4");
      const { uploadId } = await enviado(produtoId, "image/jpeg", 1024, imagem);
      await uploads().updateOne({ _id: uploadId }, { $set: { substituiMidiaId: video } });
      const antes = await produtoBruto(produtoId);
      const erro = await erroApi(confirmar(produtoId, uploadId));
      expect(erro.getStatus()).toBe(409);
      expect(erro.message).toContain("mesmo tipo");
      expect((await produtoBruto(produtoId)).__v).toBe(antes.__v);
      expect(await idsDaGaleria(produtoId)).toEqual([imagem, video]);
      expect((await registro(uploadId)).estado).toBe("pendente");
    });

    it("compatibilidade: registro pendente anterior, sem o campo, confirma como upload novo", async () => {
      const produtoId = await novoProduto();
      const a = await confirmada(produtoId);
      const { uploadId } = await enviado(produtoId);
      await uploads().updateOne({ _id: uploadId }, { $unset: { substituiMidiaId: "" } });
      expect((await confirmar(produtoId, uploadId)).midias.map((midia) => midia._id)).toEqual([a, uploadId]);
    });

    it("alvo removido entre a solicitação e a confirmação: 409 controlado, galeria intacta, registro pendente", async () => {
      const produtoId = await novoProduto();
      const a = await confirmada(produtoId);
      const b = await confirmada(produtoId);
      const { uploadId } = await enviado(produtoId, "image/jpeg", 1024, a);
      await galeria.remover(produtoId, a);
      const antes = await produtoBruto(produtoId);
      const erro = await erroApi(confirmar(produtoId, uploadId));
      expect(erro.getStatus()).toBe(409);
      expect(erro.message).toContain("não está mais na galeria");
      const depois = await produtoBruto(produtoId);
      expect(depois.__v).toBe(antes.__v);
      expect(await idsDaGaleria(produtoId)).toEqual([b]);
      expect((await registro(uploadId)).estado).toBe("pendente");
    });

    it("duas solicitações concorrentes para o mesmo alvo: ambas autorizadas; nas confirmações simultâneas uma vence e a outra recebe 409", async () => {
      const produtoId = await novoProduto();
      const alvo = await confirmada(produtoId);
      const outra = await confirmada(produtoId);
      const [s1, s2] = await Promise.all([solicitar(produtoId, { substituiMidiaId: alvo }), solicitar(produtoId, { substituiMidiaId: alvo })]);
      for (const { uploadId } of [s1, s2]) {
        storage.enviar(`products/${produtoId}/${uploadId}.jpg`, arquivoDoFormato("image/jpeg"), "image/jpeg");
        expect((await registro(uploadId)).substituiMidiaId).toBe(alvo);
      }
      const resultados = await emParalelo([() => confirmar(produtoId, s1.uploadId), () => confirmar(produtoId, s2.uploadId)]);
      expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejeitado = resultados.find((r) => r.status === "rejected");
      expect(rejeitado?.status === "rejected" && rejeitado.reason instanceof ApiException && rejeitado.reason.getStatus()).toBe(409);

      const ids = await idsDaGaleria(produtoId);
      expect(ids).toHaveLength(2);
      expect(ids[1]).toBe(outra);
      const vencedor = ids[0]!;
      expect([s1.uploadId, s2.uploadId]).toContain(vencedor);
      const perdedor = vencedor === s1.uploadId ? s2.uploadId : s1.uploadId;
      expect((await registro(perdedor)).estado).toBe("pendente");
      expect((await registro(alvo)).estado).toBe("removido");
    });

    it("duas substituições diferentes concorrentes com a galeria cheia: ambas concluem e a galeria continua no limite", async () => {
      const produtoId = await novoProduto();
      const ids: string[] = [];
      for (let i = 0; i < LIMITE_IMAGENS; i += 1) ids.push(await inserirMidiaDiretamente(connection, produtoId, { ordem: i }));
      const segunda = LIMITE_IMAGENS - 2;
      const x = await enviado(produtoId, "image/jpeg", 1024, ids[2]!);
      const y = await enviado(produtoId, "image/jpeg", 1024, ids[segunda]!);
      const resultados = await emParalelo([() => confirmar(produtoId, x.uploadId), () => confirmar(produtoId, y.uploadId)]);
      expect(resultados.every((r) => r.status === "fulfilled")).toBe(true);
      const final = await galeria.listar(produtoId);
      expect(final.midias).toHaveLength(LIMITE_IMAGENS);
      expect(final.midias[2]!._id).toBe(x.uploadId);
      expect(final.midias[segunda]!._id).toBe(y.uploadId);
      expect(final.midias.map((midia) => midia._id)).not.toContain(ids[2]!);
      expect(final.midias.map((midia) => midia._id)).not.toContain(ids[segunda]!);
    });

    it("Fase 7 — variante removida entre a solicitação e a confirmação: 409 controlado, galeria intacta, registro pendente", async () => {
      const produtoId = await novoProduto();
      const preta = await novaVariante(produtoId);
      const { uploadId } = await enviado(produtoId, "image/jpeg", 1024, undefined, preta);
      await produtosService.removerVariante(produtoId, preta, null);
      const erro = await erroApi(confirmar(produtoId, uploadId));
      expect(erro.getStatus()).toBe(409);
      expect(erro.message).toContain("variante");
      expect(await idsDaGaleria(produtoId)).toEqual([]);
      expect((await registro(uploadId)).estado).toBe("pendente");
    });

    it("falha parcial (registro antigo não marcado): a repetição conclui a remoção do substituído e é idempotente", async () => {
      const produtoId = await novoProduto();
      const antiga = await confirmada(produtoId);
      const { uploadId: nova } = await enviado(produtoId, "image/jpeg", 1024, antiga);
      const espiao = spyOn(uploadsRepository, "marcarRemovido").mockImplementationOnce(async () => {
        throw new Error("falha simulada do MongoDB");
      });
      try {
        await confirmar(produtoId, nova);
      } finally {
        espiao.mockRestore();
      }
      expect((await registro(antiga)).estado).toBe("confirmado");
      await confirmar(produtoId, nova);
      expect((await registro(antiga)).estado).toBe("removido");
      await confirmar(produtoId, nova);
      expect(await idsDaGaleria(produtoId)).toEqual([nova]);
      expect((await registro(nova)).estado).toBe("confirmado");
    });

    it("Fase 7 — falha do storage ao excluir o arquivo substituído: a substituição conclui; a exclusão fica pendente e registrada", async () => {
      const produtoId = await novoProduto();
      const antiga = await confirmada(produtoId);
      const { uploadId: nova } = await enviado(produtoId, "image/jpeg", 1024, antiga);
      storage.falhas.excluir = true;
      const resposta = await confirmar(produtoId, nova);
      storage.falhas.excluir = false;
      expect(resposta.midias.map((midia) => midia._id)).toEqual([nova]);
      const doc = await registro(antiga);
      expect(doc.estado).toBe("removido");
      expect(doc.objetoExcluidoEm ?? null).toBeNull();
      // Retomada pelo DELETE da mídia já substituída: exclui o arquivo e registra.
      const retomada = await galeria.remover(produtoId, antiga);
      expect(retomada.arquivoPendente).toBe(false);
      expect((await registro(antiga)).objetoExcluidoEm).toBeInstanceOf(Date);
      expect(storage.exclusoes).toEqual([doc.chave]);
    });
  });

  describe("galeria", () => {
    it("consulta: imagens variante a variante pela ordem, depois o vídeo; principal de cada variante com fallback (vídeo nunca é principal)", async () => {
      const produtoId = await novoProduto();
      const preta = await novaVariante(produtoId);
      const video = await inserirMidiaDiretamente(connection, produtoId, { tipo: "video", ordem: 0 });
      const b = await inserirMidiaDiretamente(connection, produtoId, { ordem: 2 });
      const p = await inserirMidiaDiretamente(connection, produtoId, { ordem: 0, varianteId: preta });
      const a = await inserirMidiaDiretamente(connection, produtoId, { ordem: 1 });
      const consulta = await galeria.listar(produtoId);
      expect(consulta.midias.map((midia) => midia._id)).toEqual([a, b, p, video]);
      expect(consulta.variantes).toEqual([
        { varianteId: variante(produtoId), midiaPrincipalId: a },
        { varianteId: preta, midiaPrincipalId: p },
      ]);
    });

    it("variante sem imagens: aparece com principal null; produto sem nenhuma variante: galeria vazia, sem erro", async () => {
      const produtoId = await novoProduto();
      expect(await galeria.listar(produtoId)).toEqual({ midias: [], variantes: [{ varianteId: variante(produtoId), midiaPrincipalId: null }] });
      contador += 1;
      const semVariantes = await produtosService.criar({ nome: `Produto Sem Variante ${contador}`, categoria: "Vestidos", precoCusto: 50, precoVenda: 100, ehNovidade: false }, null);
      expect(await galeria.listar(semVariantes.id)).toEqual({ midias: [], variantes: [] });
    });

    it("produto sem o campo midias gravado: consulta vazia, sem erro; o primeiro upload funciona", async () => {
      const produtoId = await novoProduto();
      await produtosBrutos().updateOne({ _id: new Types.ObjectId(produtoId) }, { $unset: { midias: "" } });
      expect((await galeria.listar(produtoId)).midias).toEqual([]);
      expect((await confirmar(produtoId, (await enviado(produtoId)).uploadId)).midias).toHaveLength(1);
    });

    it("definir principal: aceita imagem do produto (vira principal da SUA variante); rejeita vídeo (400) e mídia inexistente (404)", async () => {
      const produtoId = await novoProduto();
      await confirmada(produtoId);
      const segunda = await confirmada(produtoId);
      const video = await confirmada(produtoId, {}, "video/mp4");
      expect(principalDe(await galeria.definirPrincipal(produtoId, segunda), variante(produtoId))).toBe(segunda);
      expect((await erroApi(galeria.definirPrincipal(produtoId, video))).getStatus()).toBe(400);
      expect((await erroApi(galeria.definirPrincipal(produtoId, "nao-existe"))).getStatus()).toBe(404);
      expect((await produtoBruto(produtoId)).variantes[0]!.midiaPrincipalId).toBe(segunda);
    });

    it("reordenar a galeria de UMA variante: lista válida regrava numa escrita; incompleta, com adicional, duplicada, vídeo ou imagem de outra variante é 400", async () => {
      const produtoId = await novoProduto();
      const preta = await novaVariante(produtoId);
      const a = await confirmada(produtoId);
      const b = await confirmada(produtoId);
      const c = await confirmada(produtoId);
      const video = await confirmada(produtoId, {}, "video/mp4");
      const daPreta = await confirmada(produtoId, {}, "image/jpeg", preta);
      const antes = await produtoBruto(produtoId);
      const resposta = await galeria.reordenar(produtoId, variante(produtoId), [c, a, b]);
      expect(resposta.midias.filter((m) => String(m.varianteId) === variante(produtoId)).map((m) => [m._id, m.ordem])).toEqual([
        [c, 0],
        [a, 1],
        [b, 2],
      ]);
      expect((await produtoBruto(produtoId)).__v).toBe(antes.__v + 1);

      for (const lista of [[a, b], [a, b, c, "extra"], [a, a, b, c], [a, b, "outro"], [a, b, c, video], [a, b, c, daPreta]]) {
        expect((await erroApi(galeria.reordenar(produtoId, variante(produtoId), lista))).getStatus()).toBe(400);
      }
      expect((await erroApi(galeria.reordenar(produtoId, new Types.ObjectId().toHexString(), [a]))).getStatus()).toBe(400);
      expect(await idsDaGaleria(produtoId)).toEqual([c, a, b, daPreta, video]);
    });

    it("galerias de variantes diferentes são independentes: ordem, principal e remoção de uma não afetam a outra", async () => {
      const produtoId = await novoProduto();
      const preta = await novaVariante(produtoId);
      const a1 = await confirmada(produtoId);
      const a2 = await confirmada(produtoId);
      const p1 = await confirmada(produtoId, {}, "image/jpeg", preta);
      const p2 = await confirmada(produtoId, { principal: true }, "image/jpeg", preta);
      await galeria.reordenar(produtoId, variante(produtoId), [a2, a1]);
      await galeria.definirPrincipal(produtoId, a1);
      const resposta = await galeria.remover(produtoId, a2);
      expect(resposta.midias.filter((m) => String(m.varianteId) === preta).map((m) => [m._id, m.ordem])).toEqual([
        [p1, 0],
        [p2, 1],
      ]);
      expect(principalDe(resposta, preta)).toBe(p2);
      expect(principalDe(resposta, variante(produtoId))).toBe(a1);
      expect((await registro(p1)).estado).toBe("confirmado");
      expect((await registro(p2)).estado).toBe("confirmado");
    });

    it("Fase 7 — remover a principal: sai da galeria, a principal gravada é limpa, registro removido e ARQUIVO EXCLUÍDO; repetir é idempotente", async () => {
      const produtoId = await novoProduto();
      const a = await confirmada(produtoId, { principal: true });
      const b = await confirmada(produtoId);
      const chaveA = (await registro(a)).chave;
      const resposta = await galeria.remover(produtoId, a);
      expect(resposta.midias.map((midia) => midia._id)).toEqual([b]);
      expect(resposta.arquivoPendente).toBe(false);
      expect(principalDe(resposta, variante(produtoId))).toBe(b);
      expect((await produtoBruto(produtoId)).variantes[0]!.midiaPrincipalId).toBeNull();
      const doc = await registro(a);
      expect(doc.estado).toBe("removido");
      expect(doc.objetoExcluidoEm).toBeInstanceOf(Date);
      expect(storage.exclusoes).toEqual([chaveA]);
      expect(storage.objetos.has(chaveA)).toBe(false);
      expect(storage.objetos.size).toBe(1);
      // Repetir: a mídia já saiu e o arquivo já foi excluído — resposta idempotente, sem nova exclusão.
      const repetida = await galeria.remover(produtoId, a);
      expect(repetida.arquivoPendente).toBe(false);
      expect(storage.exclusoes).toEqual([chaveA]);
      // Mídia que nunca existiu neste produto: 404.
      expect((await erroApi(galeria.remover(produtoId, "nao-existe"))).getStatus()).toBe(404);
    });

    it("Fase 7 — falha do storage na exclusão: a mídia sai da galeria, arquivoPendente=true e o registro fica pendente de exclusão; novo DELETE conclui", async () => {
      const produtoId = await novoProduto();
      const a = await confirmada(produtoId);
      storage.falhas.excluir = true;
      const resposta = await galeria.remover(produtoId, a);
      expect(resposta.midias).toEqual([]);
      expect(resposta.arquivoPendente).toBe(true);
      expect((await registro(a)).objetoExcluidoEm ?? null).toBeNull();
      expect(await uploadsRepository.listarExclusoesPendentes(10, new Types.ObjectId(produtoId))).toHaveLength(1);
      storage.falhas.excluir = false;
      const retomada = await galeria.remover(produtoId, a);
      expect(retomada.arquivoPendente).toBe(false);
      expect((await registro(a)).objetoExcluidoEm).toBeInstanceOf(Date);
      expect(await uploadsRepository.listarExclusoesPendentes(10, new Types.ObjectId(produtoId))).toHaveLength(0);
    });

    it("Fase 7 — exclusão nunca atinge objeto de outro produto: chave adulterada fora de products/{produtoId}/ é recusada (pendente, nada excluído)", async () => {
      const produtoId = await novoProduto();
      const outro = await novoProduto();
      const a = await confirmada(produtoId);
      const chaveAlheia = `products/${outro}/alheio.jpg`;
      storage.enviar(chaveAlheia, arquivoDoFormato("image/jpeg"), "image/jpeg");
      await produtosBrutos().updateOne({ _id: new Types.ObjectId(produtoId), "midias._id": a }, { $set: { "midias.$.chave": chaveAlheia } });
      const resposta = await galeria.remover(produtoId, a);
      expect(resposta.arquivoPendente).toBe(true);
      expect(storage.exclusoes).toEqual([]);
      expect(storage.objetos.has(chaveAlheia)).toBe(true);
    });

    it("mídia sem registro de upload (inserida direto): sai da galeria e o arquivo é excluído pela chave do produto", async () => {
      const produtoId = await novoProduto();
      const direta = await inserirMidiaDiretamente(connection, produtoId);
      await galeria.definirPrincipal(produtoId, direta);
      const resposta = await galeria.remover(produtoId, direta);
      expect(resposta.midias).toEqual([]);
      expect(resposta.arquivoPendente).toBe(false);
      expect(storage.exclusoes).toEqual([`products/${produtoId}/${direta}.jpg`]);
      expect(await uploads().countDocuments({ _id: direta })).toBe(0);
    });

    it("remoção que gravou o produto mas falhou ao marcar o registro: repetir o DELETE conclui a marcação e a exclusão", async () => {
      const produtoId = await novoProduto();
      const a = await confirmada(produtoId);
      const espiao = spyOn(uploadsRepository, "marcarRemovido").mockImplementationOnce(async () => {
        throw new Error("falha simulada do MongoDB");
      });
      try {
        await galeria.remover(produtoId, a);
      } finally {
        espiao.mockRestore();
      }
      expect((await registro(a)).estado).toBe("confirmado");
      expect((await galeria.remover(produtoId, a)).midias).toEqual([]);
      expect((await registro(a)).estado).toBe("removido");
      expect((await registro(a)).objetoExcluidoEm).toBeInstanceOf(Date);
    });

    it("Fase 7 — remover variante COM fotos é recusado (422) sem alterar nada; sem fotos, a variante sai e a outra galeria continua intacta", async () => {
      const produtoId = await novoProduto();
      const preta = await novaVariante(produtoId);
      const daAzul = await confirmada(produtoId);
      const daPreta = await confirmada(produtoId, {}, "image/jpeg", preta);
      const antes = await produtoBruto(produtoId);
      const erro = await erroApi(produtosService.removerVariante(produtoId, variante(produtoId), null));
      expect(erro.getStatus()).toBe(422);
      expect(erro.message).toContain("foto");
      expect((await produtoBruto(produtoId)).__v).toBe(antes.__v);

      await galeria.remover(produtoId, daAzul);
      await produtosService.removerVariante(produtoId, variante(produtoId), null);
      const depois = await produtoBruto(produtoId);
      expect(depois.variantes.map((v) => String(v._id))).toEqual([preta]);
      expect(depois.midias!.map((midia) => [midia._id, String(midia.varianteId)])).toEqual([[daPreta, preta]]);
    });
  });

  describe("Fase 8.6 — manutenção da galeria (B-05 e B-14)", () => {
    it("B-05: exclusão que falhou depois de a mídia sair da galeria é concluída pela manutenção (sem novo DELETE)", async () => {
      const produtoId = await novoProduto();
      const a = await confirmada(produtoId);
      const chave = (await registro(a)).chave;
      storage.falhas.excluir = true;
      expect((await galeria.remover(produtoId, a)).arquivoPendente).toBe(true);
      // Ainda falhando: continua pendente, nada é lançado.
      const falhou = await galeria.executarManutencao();
      expect(falhou.arquivosPendentes).toBeGreaterThanOrEqual(1);
      expect(storage.objetos.has(chave)).toBe(true);
      storage.falhas.excluir = false;
      const ok = await galeria.executarManutencao();
      expect(ok.arquivosExcluidos).toBeGreaterThanOrEqual(1);
      expect(storage.objetos.has(chave)).toBe(false);
      expect((await registro(a)).objetoExcluidoEm).toBeInstanceOf(Date);
      expect(await uploadsRepository.listarExclusoesPendentes(10, new Types.ObjectId(produtoId))).toHaveLength(0);
    });

    it("B-14: produto EXCLUÍDO tem fotos e vídeo retirados da galeria e apagados do R2; produto ATIVO não é tocado", async () => {
      const excluido = await novoProduto();
      const foto = await confirmada(excluido);
      const video = await confirmada(excluido, {}, "video/mp4");
      const chaves = [(await registro(foto)).chave, (await registro(video)).chave];
      const ativo = await novoProduto();
      const fotoAtiva = await confirmada(ativo);
      const chaveAtiva = (await registro(fotoAtiva)).chave;
      await produtosService.excluir(excluido, null); // sem estoque: exclusão lógica

      const resultado = await galeria.executarManutencao();
      expect(resultado.produtosLimpos).toBeGreaterThanOrEqual(1);
      const bruto = await produtoBruto(excluido);
      expect(bruto.midias).toEqual([]);
      for (const variante of bruto.variantes) expect(variante.midiaPrincipalId).toBeNull();
      for (const id of [foto, video]) {
        const doc = await registro(id);
        expect(doc.estado).toBe("removido");
        expect(doc.objetoExcluidoEm).toBeInstanceOf(Date);
      }
      for (const chave of chaves) expect(storage.objetos.has(chave)).toBe(false);
      // O produto ativo continua com a foto e o arquivo.
      expect(await idsDaGaleria(ativo)).toEqual([fotoAtiva]);
      expect(storage.objetos.has(chaveAtiva)).toBe(true);
      // Idempotente: um novo ciclo não acha mais nada desse produto.
      const repetido = await galeria.executarManutencao();
      expect(repetido.produtosLimpos).toBe(0);
    });

    it("B-14: falha do storage ao apagar arquivos de produto excluído fica pendente e é concluída no ciclo seguinte", async () => {
      const excluido = await novoProduto();
      const foto = await confirmada(excluido);
      const chave = (await registro(foto)).chave;
      await produtosService.excluir(excluido, null);
      storage.falhas.excluir = true;
      const primeiro = await galeria.executarManutencao();
      expect(primeiro.produtosLimpos).toBeGreaterThanOrEqual(1);
      expect((await registro(foto)).estado).toBe("removido");
      expect(storage.objetos.has(chave)).toBe(true);
      storage.falhas.excluir = false;
      await galeria.executarManutencao();
      expect(storage.objetos.has(chave)).toBe(false);
    });

    it("ciclos simultâneos no mesmo processo compartilham a mesma execução (nunca exclusão dupla)", async () => {
      const produtoId = await novoProduto();
      const a = await confirmada(produtoId);
      storage.falhas.excluir = true;
      await galeria.remover(produtoId, a);
      storage.falhas.excluir = false;
      const antes = storage.exclusoes.length;
      const [x, y] = await Promise.all([galeria.executarManutencao(), galeria.executarManutencao()]);
      expect(x).toBe(y);
      expect(storage.exclusoes.length - antes).toBe(x.arquivosExcluidos);
    });
  });

  describe("concorrência (barreiras determinísticas, conflitos reais de versão)", () => {
    it("confirmação × remoção da variante: a confirmação refaz a mutação, encontra a variante removida e recusa (409) sem gravar", async () => {
      const produtoId = await novoProduto();
      const preta = await novaVariante(produtoId);
      const { uploadId } = await enviado(produtoId, "image/jpeg", 1024, undefined, preta);
      const { resultado, tentativas } = await executarComConflitosDeVersao(
        produtosRepository,
        1,
        () => confirmar(produtoId, uploadId),
        () => produtosService.removerVariante(produtoId, preta, null),
      );
      expect(tentativas).toBe(2);
      expect((erroDe(resultado) as ApiException).getStatus()).toBe(409);
      expect(await idsDaGaleria(produtoId)).toEqual([]);
      expect((await registro(uploadId)).estado).toBe("pendente");
    });

    it("reordenação × remoção de mídia: a reordenação refeita vê o conjunto novo e recusa (400); a remoção prevalece", async () => {
      const produtoId = await novoProduto();
      const a = await confirmada(produtoId);
      const b = await confirmada(produtoId);
      const c = await confirmada(produtoId);
      const { resultado } = await executarComConflitosDeVersao(
        produtosRepository,
        1,
        () => galeria.reordenar(produtoId, variante(produtoId), [c, b, a]),
        () => galeria.remover(produtoId, b),
      );
      expect((erroDe(resultado) as ApiException).getStatus()).toBe(400);
      const final = await galeria.listar(produtoId);
      expect(final.midias.map((midia) => [midia._id, midia.ordem])).toEqual([
        [a, 0],
        [c, 2],
      ]);
      expect((await registro(b)).estado).toBe("removido");
    });

    it("definição de principal × remoção da mesma mídia: a principal refeita não encontra a mídia (404) e nada aponta para ela", async () => {
      const produtoId = await novoProduto();
      const a = await confirmada(produtoId);
      const b = await confirmada(produtoId);
      const { resultado } = await executarComConflitosDeVersao(
        produtosRepository,
        1,
        () => galeria.definirPrincipal(produtoId, b),
        () => galeria.remover(produtoId, b),
      );
      expect((erroDe(resultado) as ApiException).getStatus()).toBe(404);
      expect((await produtoBruto(produtoId)).variantes[0]!.midiaPrincipalId ?? null).toBeNull();
      expect(principalDe(await galeria.listar(produtoId), variante(produtoId))).toBe(a);
    });

    it("remoção × definição de principal da mesma mídia: a remoção refeita remove e limpa a principal recém-gravada", async () => {
      const produtoId = await novoProduto();
      await confirmada(produtoId);
      const b = await confirmada(produtoId);
      const { resultado } = await executarComConflitosDeVersao(
        produtosRepository,
        1,
        () => galeria.remover(produtoId, b),
        () => galeria.definirPrincipal(produtoId, b),
      );
      expect(resultado.ok).toBe(true);
      expect((await produtoBruto(produtoId)).variantes[0]!.midiaPrincipalId).toBeNull();
      expect(await idsDaGaleria(produtoId)).not.toContain(b);
    });

    it("esgotamento de retentativas numa mutação da galeria responde 409 CONFLICT e não grava", async () => {
      const produtoId = await novoProduto();
      await confirmada(produtoId);
      const b = await confirmada(produtoId);
      const { resultado, tentativas } = await executarComConflitosDeVersao(
        produtosRepository,
        3,
        () => galeria.definirPrincipal(produtoId, b),
        () => produtosBrutos().updateOne({ _id: new Types.ObjectId(produtoId) }, { $inc: { __v: 1 } }),
      );
      expect(tentativas).toBe(3);
      const erro = erroDe(resultado) as ApiException;
      expect(erro.getStatus()).toBe(409);
      expect(erro.code).toBe("CONFLICT");
      expect((await produtoBruto(produtoId)).variantes[0]!.midiaPrincipalId ?? null).toBeNull();
    });

    it("exclusão de produto (agora por salvarComRetentativa) × mutação da galeria: refaz e conclui, preservando a galeria", async () => {
      const produtoId = await novoProduto();
      const a = await confirmada(produtoId);
      const { resultado, tentativas } = await executarComConflitosDeVersao(
        produtosRepository,
        1,
        () => produtosService.excluir(produtoId, null),
        () => galeria.definirPrincipal(produtoId, a),
      );
      expect(resultado.ok).toBe(true);
      expect(tentativas).toBe(2);
      const bruto = await produtoBruto(produtoId);
      expect(bruto.excluidoEm).toBeInstanceOf(Date);
      expect(bruto.variantes[0]!.midiaPrincipalId).toBe(a);
      expect(bruto.midias!.map((midia) => midia._id)).toEqual([a]);
      expect((await erroApi(galeria.listar(produtoId))).getStatus()).toBe(404);
    });

    it("exclusão de produto com retentativas esgotadas responde 409 e o produto continua ativo", async () => {
      const produtoId = await novoProduto();
      const { resultado } = await executarComConflitosDeVersao(
        produtosRepository,
        3,
        () => produtosService.excluir(produtoId, null),
        () => produtosBrutos().updateOne({ _id: new Types.ObjectId(produtoId) }, { $inc: { __v: 1 } }),
      );
      expect((erroDe(resultado) as ApiException).getStatus()).toBe(409);
      expect((await produtoBruto(produtoId)).excluidoEm).toBeNull();
    });
  });

  describe("validação estrutural na confirmação (Fase 60.4.3.4.1)", () => {
    /** Solicita com o tamanho exato do conteúdo e simula o PUT. */
    async function enviadoComConteudo(produtoId: string, formato: string, conteudo: Uint8Array): Promise<string> {
      const { uploadId } = await solicitar(produtoId, {
        fileName: NOME_POR_FORMATO[formato]!,
        contentType: formato,
        kind: formato.startsWith("video") ? "video" : "image",
        size: conteudo.length,
      });
      storage.enviar(storage.ultimaChave(), conteudo, formato);
      return uploadId;
    }
    async function semEfeito(produtoId: string, uploadId: string): Promise<void> {
      expect((await produtoBruto(produtoId)).midias ?? []).toHaveLength(0);
      expect((await registro(uploadId)).estado).toBe("pendente");
      expect(storage.exclusoes).toHaveLength(0);
    }

    it("N8: JPEG com assinatura válida e conteúdo corrompido é recusado com 400 VALIDATION_ERROR (campo arquivo) e nada entra na galeria", async () => {
      const produtoId = await novoProduto();
      const uploadId = await enviadoComConteudo(produtoId, "image/jpeg", fixtureDeMidia(FIXTURES_MIDIA.n8));
      const erro = await erroApi(confirmar(produtoId, uploadId));
      expect(erro.getStatus()).toBe(400);
      expect(erro.code).toBe("VALIDATION_ERROR");
      expect(erro.errors).toEqual([{ field: "arquivo", message: "O arquivo está corrompido ou incompleto." }]);
      // Nenhum detalhe interno (offset, nome de marcador) chega ao cliente.
      expect(JSON.stringify(erro.getResponse())).not.toContain("offset");
      await semEfeito(produtoId, uploadId);
    });

    it("animação, quadros, dados extras e codec recusados com a mensagem pública do motivo", async () => {
      const png = fixtureDeMidia(FIXTURES_MIDIA.png);
      const apng = new Uint8Array(Buffer.concat([png.subarray(0, 33), chunkPng("acTL", new Uint8Array(8)), png.subarray(33)]));
      const casos: [string, Uint8Array, string][] = [
        ["image/png", apng, "APNG"],
        ["image/png", new Uint8Array(Buffer.concat([png, Buffer.from("lixo-anexado")])), "dados adicionais"],
        ["video/mp4", mp4Sintetico({ codecVideo: "hvc1" }), "H.264"],
        ["video/mp4", mp4Sintetico({ duracaoVideoSegundos: 31 }), "30 segundos"],
      ];
      for (const [formato, conteudo, trecho] of casos) {
        // Fase 22.8.9.9 — um produto por caso: o upload recusado continua pendente e, com o limite de 1 vídeo,
        // reservaria a única vaga de vídeo do produto para o caso seguinte.
        const produtoId = await novoProduto();
        const uploadId = await enviadoComConteudo(produtoId, formato, conteudo);
        const erro = await erroApi(confirmar(produtoId, uploadId));
        expect(erro.getStatus()).toBe(400);
        expect(erro.errors[0]!.field).toBe("arquivo");
        expect(erro.errors[0]!.message).toContain(trecho);
        await semEfeito(produtoId, uploadId);
      }
    });

    it("MP4 fragmentado (bateria) e MP4 com áudio AAC são confirmados", async () => {
      // Fase 22.8.9.9 — um produto para cada vídeo (limite de 1 vídeo por produto).
      const produtoA = await novoProduto();
      const fragmentado = await enviadoComConteudo(produtoA, "video/mp4", fixtureDeMidia(FIXTURES_MIDIA.mp4Fragmentado));
      expect((await confirmar(produtoA, fragmentado)).midia._id).toBe(fragmentado);
      const produtoB = await novoProduto();
      const comAudio = await enviadoComConteudo(produtoB, "video/mp4", mp4Sintetico({ trilhaExtra: { manipulador: "soun", codec: "mp4a", oti: 0x40 } }));
      expect((await confirmar(produtoB, comAudio)).midia._id).toBe(comAudio);
      expect(await idsDaGaleria(produtoA)).toEqual([fragmentado]);
      expect(await idsDaGaleria(produtoB)).toEqual([comAudio]);
    });

    it("falha operacional do validador é 503 MEDIA_VALIDATION_UNAVAILABLE, sem efeito; a nova tentativa confirma", async () => {
      const produtoId = await novoProduto();
      const { uploadId } = await enviado(produtoId);
      const validador = moduleRef.get(ValidadorMidiaService);
      const quebrado = new ValidadorMidiaService({ script: fileURLToPath(new URL("../../test-utils/validador-midia-falso/processo-quebrado.ts", import.meta.url)) });
      const espiao = spyOn(validador, "validar").mockImplementation((contentType: string, bytes: Uint8Array) => quebrado.validar(contentType, bytes));
      try {
        const erro = await erroApi(confirmar(produtoId, uploadId));
        expect(erro.getStatus()).toBe(503);
        expect(erro.code).toBe("MEDIA_VALIDATION_UNAVAILABLE");
        await semEfeito(produtoId, uploadId);
      } finally {
        espiao.mockRestore();
      }
      expect((await confirmar(produtoId, uploadId)).midia._id).toBe(uploadId);
    });

    it("objeto substituído entre a inspeção (HEAD) e a leitura completa: 409 pelo ETag, sem efeito; nova confirmação valida a versão nova", async () => {
      const produtoId = await novoProduto();
      const { uploadId, chave } = await enviado(produtoId);
      const inspecionarOriginal = storage.inspecionarObjeto.bind(storage);
      const espiao = spyOn(storage, "inspecionarObjeto").mockImplementationOnce(async (key: string) => {
        const inspecao = await inspecionarOriginal(key);
        // Um novo PUT na mesma chave (mesmo tamanho e tipo) logo depois do HEAD.
        storage.enviar(chave, arquivoDoFormato("image/jpeg", 1024), "image/jpeg");
        return inspecao;
      });
      try {
        const erro = await erroApi(confirmar(produtoId, uploadId));
        expect(erro.getStatus()).toBe(409);
        await semEfeito(produtoId, uploadId);
      } finally {
        espiao.mockRestore();
      }
      expect((await confirmar(produtoId, uploadId)).midia._id).toBe(uploadId);
    });
  });
  describe("limites: 10 imagens POR VARIANTE (Fase 7) e 1 vídeo por produto", () => {
    const VIDEO = { fileName: "v.mp4", contentType: "video/mp4", kind: "video" as const };
    const reservasPendentes = (produtoId: string) =>
      uploads().countDocuments({ produtoId: new Types.ObjectId(produtoId), estado: "pendente", substituiMidiaId: null });

    it("valores: 10 imagens e 1 vídeo", () => {
      expect(LIMITE_MIDIAS_GALERIA).toEqual({ image: 10, video: 1 });
    });

    it("Fase 7 — o limite é por variante: com a galeria da Azul cheia, a Preta ainda recebe imagens", async () => {
      const produtoId = await novoProduto();
      const preta = await novaVariante(produtoId);
      for (let i = 0; i < 10; i += 1) await inserirMidiaDiretamente(connection, produtoId, { ordem: i });
      expect((await erroApi(solicitar(produtoId))).message).toBe("Limite de 10 imagens por variante atingido.");
      const { uploadId } = await enviado(produtoId, "image/jpeg", 1024, undefined, preta);
      expect(String((await confirmar(produtoId, uploadId)).midia.varianteId)).toBe(preta);
    });

    describe("imagens", () => {
      it("1/2. aceita até 10 imagens pelo fluxo completo e recusa a 11ª (409, sem registro nem assinatura)", async () => {
        const produtoId = await novoProduto();
        for (let i = 0; i < 10; i += 1) await confirmada(produtoId);
        expect(await idsDaGaleria(produtoId)).toHaveLength(10);
        storage.reiniciar();
        const antes = await uploads().countDocuments({ produtoId: new Types.ObjectId(produtoId) });
        const erro = await erroApi(solicitar(produtoId));
        expect(erro.getStatus()).toBe(409);
        expect(erro.code).toBe("CONFLICT");
        expect(erro.message).toBe("Limite de 10 imagens por variante atingido.");
        expect(await uploads().countDocuments({ produtoId: new Types.ObjectId(produtoId) })).toBe(antes);
        expect(storage.assinaturas).toHaveLength(0);
      });

      it("3. uploads pendentes reservam vaga: 9 ativas + 1 pendente → a próxima solicitação é 409; vencida a URL, a vaga volta", async () => {
        const produtoId = await novoProduto();
        for (let i = 0; i < 9; i += 1) await inserirMidiaDiretamente(connection, produtoId, { ordem: i });
        const pendente = await solicitar(produtoId);
        const erro = await erroApi(solicitar(produtoId));
        expect(erro.getStatus()).toBe(409);
        expect(erro.message).toContain("contando 1 envio(s) ainda não confirmado(s)");
        expect(await reservasPendentes(produtoId)).toBe(1);
        await vencerUrl(pendente.uploadId);
        await solicitar(produtoId); // envio abandonado não bloqueia o produto por 24 h
      });

      it("4. reserva em confirmação (`confirmando`) também ocupa vaga, mesmo com a URL vencida", async () => {
        const produtoId = await novoProduto();
        for (let i = 0; i < 9; i += 1) await inserirMidiaDiretamente(connection, produtoId, { ordem: i });
        const { uploadId } = await solicitar(produtoId);
        await uploads().updateOne({ _id: uploadId }, { $set: { estado: "confirmando", urlExpiraEm: new Date(Date.now() - 1000) } });
        expect((await erroApi(solicitar(produtoId))).getStatus()).toBe(409);
      });

      it("upload já gravado no produto (registro ainda pendente) não conta duas vezes", async () => {
        const produtoId = await novoProduto();
        for (let i = 0; i < 8; i += 1) await inserirMidiaDiretamente(connection, produtoId, { ordem: i });
        const { uploadId } = await enviado(produtoId);
        await confirmar(produtoId, uploadId); // 9 ativas
        await uploads().updateOne({ _id: uploadId }, { $set: { estado: "pendente" } }); // falha parcial simulada
        await solicitar(produtoId); // a 10ª vaga continua livre
      });

      it("5. substituir uma imagem com a galeria cheia (e com a última vaga reservada) não aumenta a contagem", async () => {
        const produtoId = await novoProduto();
        const ids: string[] = [];
        for (let i = 0; i < 10; i += 1) ids.push(await inserirMidiaDiretamente(connection, produtoId, { ordem: i }));
        const { uploadId } = await enviado(produtoId, "image/jpeg", 1024, ids[4]!);
        const resposta = await confirmar(produtoId, uploadId);
        expect(resposta.midias).toHaveLength(10);
        expect(resposta.midias[4]!._id).toBe(uploadId);
        expect((await erroApi(solicitar(produtoId))).getStatus()).toBe(409);
      });

      it("6. duas solicitações SIMULTÂNEAS pela última vaga: só uma é autorizada (a outra 409) e a galeria fecha em 10", async () => {
        const produtoId = await novoProduto();
        for (let i = 0; i < 9; i += 1) await inserirMidiaDiretamente(connection, produtoId, { ordem: i });
        const resultados = await Promise.allSettled([solicitar(produtoId), solicitar(produtoId), solicitar(produtoId)]);
        const autorizadas = resultados.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof solicitar>>> => r.status === "fulfilled");
        expect(autorizadas).toHaveLength(1);
        for (const r of resultados.filter((x) => x.status === "rejected")) {
          expect(r.status === "rejected" && r.reason instanceof ApiException && r.reason.getStatus()).toBe(409);
        }
        expect(await reservasPendentes(produtoId)).toBe(1);
        expect(storage.assinaturas).toHaveLength(1);
        const { uploadId } = autorizadas[0]!.value;
        storage.enviar(storage.ultimaChave(), arquivoDoFormato("image/jpeg", 1024), "image/jpeg");
        await confirmar(produtoId, uploadId);
        expect(await idsDaGaleria(produtoId)).toHaveLength(10);
      });

      it("7/8. galeria ACIMA do limite (12 imagens gravadas direto): upload novo é 409; substituir, reordenar, definir principal e remover funcionam", async () => {
        const produtoId = await novoProduto();
        const ids: string[] = [];
        for (let i = 0; i < 12; i += 1) ids.push(await inserirMidiaDiretamente(connection, produtoId, { ordem: i }));
        expect(await idsDaGaleria(produtoId)).toHaveLength(12); // ler não altera nada

        expect((await erroApi(solicitar(produtoId))).getStatus()).toBe(409);
        const { uploadId } = await enviado(produtoId, "image/jpeg", 1024, ids[0]!); // antes desta fase: 409 (11 ≥ 10)
        const trocada = await confirmar(produtoId, uploadId);
        expect(trocada.midias).toHaveLength(12);
        const atuais = trocada.midias.map((midia) => midia._id);
        await galeria.reordenar(produtoId, variante(produtoId), [...atuais].reverse());
        await galeria.definirPrincipal(produtoId, atuais[5]!);
        expect((await galeria.remover(produtoId, atuais[11]!)).midias).toHaveLength(11);
        // Ainda acima do limite: continua sem receber imagem nova. Fase 7: só os 2 arquivos que saíram (substituído e removido) foram excluídos.
        expect((await erroApi(solicitar(produtoId))).getStatus()).toBe(409);
        expect(storage.exclusoes).toHaveLength(2);
        for (const id of ids.slice(1, 11)) expect(await idsDaGaleria(produtoId)).toContain(id);
      });
    });

    describe("vídeos", () => {
      it("9/10. aceita 1 vídeo e recusa um segundo vídeo novo (409, mensagem no singular)", async () => {
        const produtoId = await novoProduto();
        const video = await confirmada(produtoId, {}, "video/mp4");
        expect(await idsDaGaleria(produtoId)).toEqual([video]);
        const erro = await erroApi(solicitar(produtoId, VIDEO));
        expect(erro.getStatus()).toBe(409);
        expect(erro.message).toBe("Limite de 1 vídeo por produto atingido.");
        await solicitar(produtoId); // imagem continua cabendo: o limite é por tipo
      });

      it("11. substituir o vídeo existente: continua 1 vídeo, sem duplicação; o registro antigo vira removido", async () => {
        const produtoId = await novoProduto();
        const antigo = await confirmada(produtoId, {}, "video/mp4");
        const { uploadId } = await enviado(produtoId, "video/mp4", 1024, antigo);
        const resposta = await confirmar(produtoId, uploadId);
        expect(resposta.midias.filter((midia) => midia.tipo === "video").map((midia) => midia._id)).toEqual([uploadId]);
        expect((await registro(antigo)).estado).toBe("removido");
        expect((await registro(antigo)).objetoExcluidoEm).toBeInstanceOf(Date); // Fase 7: arquivo do vídeo antigo excluído
        expect((await confirmar(produtoId, uploadId)).midias.filter((midia) => midia.tipo === "video")).toHaveLength(1); // repetir é idempotente
      });

      it("12. vídeo pendente ou em confirmação reserva a única vaga", async () => {
        const produtoId = await novoProduto();
        const pendente = await solicitar(produtoId, VIDEO);
        expect((await erroApi(solicitar(produtoId, VIDEO))).getStatus()).toBe(409);
        await uploads().updateOne({ _id: pendente.uploadId }, { $set: { estado: "confirmando", urlExpiraEm: new Date(Date.now() - 1000) } });
        expect((await erroApi(solicitar(produtoId, VIDEO))).getStatus()).toBe(409);
      });

      it("13. duas solicitações de vídeo SIMULTÂNEAS: uma autorizada; e duas confirmações simultâneas com URL vencida: só um vídeo entra", async () => {
        const produtoId = await novoProduto();
        const resultados = await Promise.allSettled([solicitar(produtoId, VIDEO), solicitar(produtoId, VIDEO)]);
        expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);

        const outro = await novoProduto();
        const a = await enviado(outro, "video/mp4");
        await vencerUrl(a.uploadId);
        const b = await enviado(outro, "video/mp4");
        const confirmacoes = await emParalelo([() => confirmar(outro, a.uploadId), () => confirmar(outro, b.uploadId)]);
        expect(confirmacoes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect((await galeria.listar(outro)).midias.filter((midia) => midia.tipo === "video")).toHaveLength(1);
      });

      it("14. produto ACIMA do limite com 3 vídeos (gravados direto): vídeo novo é 409; substituição mantém os 3", async () => {
        const produtoId = await novoProduto();
        const videos: string[] = [];
        for (let i = 0; i < 3; i += 1) videos.push(await inserirMidiaDiretamente(connection, produtoId, { tipo: "video", ordem: i }));
        expect((await erroApi(solicitar(produtoId, VIDEO))).getStatus()).toBe(409);
        const { uploadId } = await enviado(produtoId, "video/mp4", 1024, videos[1]!);
        const resposta = await confirmar(produtoId, uploadId);
        expect(resposta.midias.map((midia) => midia._id)).toEqual([videos[0]!, uploadId, videos[2]!]);
        expect(storage.exclusoes).toEqual([`products/${produtoId}/${videos[1]!}.mp4`]); // Fase 7: só o substituído sai do storage
      });
    });
  });
});
