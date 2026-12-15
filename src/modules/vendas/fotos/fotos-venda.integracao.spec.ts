import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { ConfigModule } from "@nestjs/config";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { Types, type Connection } from "mongoose";
import { garantirItemConfiguracao } from "../../../test-utils/configuracoes-teste.util.js";
import { chunkPng, MediaStorageFalso } from "../../../test-utils/media-storage-falso.util.js";
import { MONGODB_URI_TESTE, mongooseModuloDeTeste } from "../../../test-utils/mongo-teste.util.js";
import type { AmbienteDeExecucao } from "../../../scripts/comando-local.util.js";
import { criarAbridorDeContexto, executarComando, type AbrirContexto, type ConfigR2 } from "../../../scripts/limpar-uploads-abandonados.comando.js";
import { CaixasService } from "../../caixas/caixas.service.js";
import { ConfiguracoesService } from "../../configuracoes/configuracoes.service.js";
import { GaleriaService } from "../../media/galeria.service.js";
import { CACHE_CONTROL_SNAPSHOT_VENDA, MEDIA_STORAGE } from "../../media/media.constants.js";
import { MediaModule } from "../../media/media.module.js";
import { ProdutosService } from "../../produtos/produtos.service.js";
import type { Sequencia } from "../../sequencias/schemas/sequencia.schema.js";
import { VendedoresService } from "../../vendedores/vendedores.service.js";
import type { VendaDocument } from "../schemas/venda.schema.js";
import { VendasModule } from "../vendas.module.js";
import { VendasService } from "../vendas.service.js";
import type { DadosCriarVenda } from "../vendas.types.js";
import { FotosVendaService, RETENTATIVA_FOTOS_VENDA } from "./fotos-venda.service.js";
import { FOTO_VENDA, reduzirFotoParaVenda } from "./reduzir-foto-venda.js";

/**
 * Fase 7.1 — cópia reduzida da foto vendida, de ponta a ponta no MongoDB real (`mariela_test`) com o storage FALSO:
 * galeria real (upload → confirmação com validação estrutural), venda real (transação F04), geração em segundo plano,
 * retentativa, exclusão/substituição na galeria e a limpeza de uploads abandonados (comando real, `--apply`).
 */

const JWT_MODULO_DE_TESTE = JwtModule.register({ global: true, secret: "segredo-de-teste", signOptions: { expiresIn: "15m" } });
const BASE_PUBLICA = "https://midia.exemplo.com";
const R2_FICTICIO: ConfigR2 = { accountId: "0123456789abcdef0123456789abcdef", accessKeyId: "AKIAFICTICIO", secretAccessKey: "segredo-ficticio", bucketName: "mariela-midia", publicBaseUrl: BASE_PUBLICA };
const CONFIG_DE_TESTE = () => ({ storage: { r2: R2_FICTICIO } });
const EXECUCAO_LOCAL: AmbienteDeExecucao = {
  arquivoDeEntrada: fileURLToPath(new URL("../../../scripts/limpar-uploads-abandonados.ts", import.meta.url)),
  variaveis: {},
  existeArquivo: () => false,
};

/** PNG RGB real (gradiente com a cor base), sem dependência: IHDR + IDAT (zlib) + IEND. */
function pngSintetico(largura: number, altura: number, cor: [number, number, number]): Uint8Array {
  const linha = 1 + largura * 3;
  const crus = new Uint8Array(linha * altura);
  for (let y = 0; y < altura; y += 1) {
    crus[y * linha] = 0;
    for (let x = 0; x < largura; x += 1) {
      const i = y * linha + 1 + x * 3;
      crus[i] = (cor[0] + x) & 0xff;
      crus[i + 1] = (cor[1] + y) & 0xff;
      crus[i + 2] = (cor[2] + ((x * y) >> 6)) & 0xff;
    }
  }
  const ihdr = new Uint8Array(13);
  const vista = new DataView(ihdr.buffer);
  vista.setUint32(0, largura);
  vista.setUint32(4, altura);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const partes = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunkPng("IHDR", ihdr), chunkPng("IDAT", new Uint8Array(deflateSync(crus))), chunkPng("IEND", new Uint8Array(0))];
  return new Uint8Array(Buffer.concat(partes));
}

const FOTO_AZUL = pngSintetico(1200, 800, [10, 40, 200]);
const FOTO_PRETA = pngSintetico(900, 1350, [5, 5, 5]);
const FOTO_PRETA_NOVA = pngSintetico(1000, 1000, [200, 30, 30]);

interface ItemBruto {
  _id: Types.ObjectId;
  foto: string | null;
  fotoSnapshot?: {
    estado: string;
    origemMidiaId: string | null;
    origemChave: string;
    chave: string | null;
    url: string | null;
    largura: number | null;
    altura: number | null;
    tamanho: number | null;
    contentType: string | null;
    tentativas: number;
    ultimoErro: string | null;
    geradaEm: Date | null;
    atualizadoEm: Date;
  } | null;
  quantidade: number;
  subtotal: number;
}
interface VendaBruta {
  _id: Types.ObjectId;
  __v: number;
  atualizadoEm: Date;
  itens: ItemBruto[];
  valorFinal: number;
  valorPago: number;
}

describe("Fase 7.1 — cópia reduzida da foto vendida (integração — MongoDB real, storage falso)", () => {
  let moduleRef: TestingModule;
  let vendas: VendasService;
  let fotos: FotosVendaService;
  let galeria: GaleriaService;
  let produtosService: ProdutosService;
  let connection: Connection;
  let vendedorId: string;
  let caixaId: string;
  const storage = new MediaStorageFalso();
  let contador = 0;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [CONFIG_DE_TESTE] }), VendasModule, MediaModule],
    })
      .overrideProvider(MEDIA_STORAGE)
      .useValue(storage)
      .compile();
    vendas = moduleRef.get(VendasService);
    fotos = moduleRef.get(FotosVendaService);
    galeria = moduleRef.get(GaleriaService);
    produtosService = moduleRef.get(ProdutosService);
    connection = moduleRef.get(getConnectionToken());
    const configuracoes = moduleRef.get(ConfiguracoesService);
    await garantirItemConfiguracao(configuracoes, "categorias", "Vestidos");
    for (const cor of ["Azul", "Preto"]) await garantirItemConfiguracao(configuracoes, "cores", cor);
    await garantirItemConfiguracao(configuracoes, "tamanhos", "M");
    const vendedor = await moduleRef.get(VendedoresService).criar({ nome: "Vendedora Fotos 7.1", telefone: "11970071001", ativo: true, senha: "senha123" }, null);
    vendedorId = vendedor.id;
    caixaId = (await moduleRef.get(CaixasService).abrir({ valorInicial: 0, observacao: "" }, null)).id;
  });

  beforeEach(() => storage.reiniciar());

  afterAll(async () => {
    await fotos.aguardarEmAndamento();
    for (const colecao of ["vendas", "eventos_venda", "produtos", "eventos_produto", "uploads_midia", "vendedores", "eventos_vendedor", "caixas", "movimentos_caixa", "eventos_caixa", "movimentacoes_estoque"]) {
      await connection.collection(colecao).deleteMany({});
    }
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: { $in: ["venda", "produto", "vendedor", "caixa"] } });
    await moduleRef.close();
  });

  const vendasBrutas = () => connection.collection<VendaBruta>("vendas");

  interface ProdutoTeste {
    produtoId: string;
    azul: { varianteId: string; tamanhoId: string };
    preto: { varianteId: string; tamanhoId: string };
  }
  async function produtoComDuasVariantes(): Promise<ProdutoTeste> {
    contador += 1;
    const produto = await produtosService.criar({ nome: `Produto Fotos 7.1 ${contador}`, categoria: "Vestidos", precoCusto: 50, precoVenda: 100, ehNovidade: false }, null);
    const variante = async (cor: string) => {
      const varianteId = String((await produtosService.adicionarVariante(produto.id, { cor }, null))._id);
      const { tamanhoId } = await produtosService.ajustarQuantidadeTamanho(produto.id, varianteId, { tamanho: "M", delta: 50, exigirExistente: false });
      return { varianteId, tamanhoId };
    };
    return { produtoId: produto.id, azul: await variante("Azul"), preto: await variante("Preto") };
  }

  /** Upload REAL pela galeria (solicitação → PUT simulado → confirmação com validação). Devolve id e chave. */
  async function fotoNaGaleria(produtoId: string, varianteId: string, bytes: Uint8Array, substituiMidiaId?: string): Promise<{ midiaId: string; chave: string }> {
    const { uploadId } = await galeria.solicitarUpload(
      produtoId,
      { fileName: "foto.png", contentType: "image/png", kind: "image", size: bytes.length, varianteId, ...(substituiMidiaId ? { substituiMidiaId } : {}) },
      "admin-teste",
    );
    const chave = storage.ultimaChave();
    storage.enviar(chave, bytes, "image/png");
    await galeria.confirmarUpload(produtoId, uploadId, {}, "admin-teste");
    return { midiaId: uploadId, chave };
  }

  function dadosVenda(itens: { produtoId: string; varianteId: string; tamanhoId: string }[]): DadosCriarVenda {
    return {
      vendedorId,
      caixaId,
      itens: itens.map((item) => ({ ...item, quantidade: 1 })),
      pagamentos: [{ forma: "DINHEIRO", valor: 100 * itens.length }],
    };
  }

  async function vendaBruta(id: string): Promise<VendaBruta> {
    const venda = await vendasBrutas().findOne({ _id: new Types.ObjectId(id) });
    if (!venda) throw new Error(`Venda ${id} não encontrada.`);
    return venda;
  }

  async function vender(itens: { produtoId: string; varianteId: string; tamanhoId: string }[]): Promise<VendaDocument> {
    const venda = await vendas.criar(dadosVenda(itens), null);
    await fotos.aguardarEmAndamento();
    return venda;
  }

  /** Deixa os pendentes "parados" há mais que a idade mínima (sem esperar o relógio). */
  async function envelhecerPendentes(id: string): Promise<void> {
    await vendasBrutas().updateOne({ _id: new Types.ObjectId(id) }, { $set: { "itens.$[].fotoSnapshot.atualizadoEm": new Date(Date.now() - RETENTATIVA_FOTOS_VENDA.idadeMinimaMs - 1000) } });
  }

  it("venda de variante com imagem: cópia WebP ≤ 640×640 (proporção preservada) em sales-snapshots/{vendaId}/{itemId}.webp, associada ao item; original intacto", async () => {
    const produto = await produtoComDuasVariantes();
    const azul = await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    const originalAntes = storage.objetos.get(azul.chave)!.bytes.slice();

    const venda = await vendas.criar(dadosVenda([{ produtoId: produto.produtoId, ...produto.azul }]), null);
    // Na resposta da criação o item já nasce PENDENTE, com a origem fixada e SEM url (o arquivo ainda não existe).
    expect(venda.itens[0]!.fotoSnapshot?.estado).toBe("pendente");
    expect(venda.itens[0]!.fotoSnapshot?.url).toBeNull();
    await fotos.aguardarEmAndamento();

    const item = (await vendaBruta(venda.id)).itens[0]!;
    const chaveEsperada = `sales-snapshots/${venda.id}/${String(item._id)}.webp`;
    expect(item.fotoSnapshot).toMatchObject({
      estado: "gerada",
      origemMidiaId: azul.midiaId,
      origemChave: azul.chave,
      chave: chaveEsperada,
      url: `${BASE_PUBLICA}/${chaveEsperada}`,
      largura: 640,
      altura: 427,
      contentType: "image/webp",
      tentativas: 0,
      ultimoErro: null,
    });
    expect(item.fotoSnapshot!.geradaEm).toBeInstanceOf(Date);
    const gravado = storage.objetos.get(chaveEsperada)!;
    expect(gravado.contentType).toBe("image/webp");
    expect(gravado.cacheControl).toBe(CACHE_CONTROL_SNAPSHOT_VENDA);
    expect(item.fotoSnapshot!.tamanho).toBe(gravado.bytes.length);
    const metadados = await new Bun.Image(gravado.bytes.slice()).metadata();
    expect(metadados).toEqual({ width: 640, height: 427, format: "webp" });
    // Bytes idênticos aos da redução do PRÓPRIO original (foto da variante vendida).
    expect(gravado.bytes).toEqual((await reduzirFotoParaVenda(FOTO_AZUL)).bytes);
    // O original não foi tocado (nem regravado nem excluído).
    expect(storage.objetos.get(azul.chave)!.bytes).toEqual(originalAntes);
    expect(storage.gravacoes.map((gravacao) => gravacao.key)).toEqual([chaveEsperada]);
    expect(storage.exclusoes).toEqual([]);
    // `foto` (URL da galeria) continua gravada como antes (Fase 7).
    expect(item.foto).toBe(`${BASE_PUBLICA}/${azul.chave}`);

    // JSON público: chaves internas (origem e chave do objeto) não saem.
    const json = (await vendas.obterPorId(venda.id)).toJSON() as unknown as { itens: { fotoSnapshot: Record<string, unknown> }[] };
    expect(json.itens[0]!.fotoSnapshot).toMatchObject({ estado: "gerada", url: `${BASE_PUBLICA}/${chaveEsperada}`, largura: 640, altura: 427 });
    expect(json.itens[0]!.fotoSnapshot).not.toHaveProperty("origemChave");
    expect(json.itens[0]!.fotoSnapshot).not.toHaveProperty("chave");
  });

  it("duas variantes com imagens diferentes na MESMA venda: cada item recebe a cópia da SUA variante (nunca a da outra)", async () => {
    const produto = await produtoComDuasVariantes();
    const azul = await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    const preta = await fotoNaGaleria(produto.produtoId, produto.preto.varianteId, FOTO_PRETA);

    const venda = await vender([
      { produtoId: produto.produtoId, ...produto.azul },
      { produtoId: produto.produtoId, ...produto.preto },
    ]);
    const [itemAzul, itemPreto] = (await vendaBruta(venda.id)).itens;
    expect(itemAzul!.fotoSnapshot).toMatchObject({ estado: "gerada", origemMidiaId: azul.midiaId, largura: 640, altura: 427 });
    // Retrato 900×1350 → 427×640 (maior lado = 640).
    expect(itemPreto!.fotoSnapshot).toMatchObject({ estado: "gerada", origemMidiaId: preta.midiaId, largura: 427, altura: 640 });
    expect(storage.objetos.get(itemAzul!.fotoSnapshot!.chave!)!.bytes).toEqual((await reduzirFotoParaVenda(FOTO_AZUL)).bytes);
    expect(storage.objetos.get(itemPreto!.fotoSnapshot!.chave!)!.bytes).toEqual((await reduzirFotoParaVenda(FOTO_PRETA)).bytes);
    expect(itemAzul!.fotoSnapshot!.chave).not.toBe(itemPreto!.fotoSnapshot!.chave);
  });

  it("venda sem imagem (a variante não tem foto, mesmo que OUTRA tenha): nenhuma cópia, nenhuma gravação; o fallback continua", async () => {
    const produto = await produtoComDuasVariantes();
    await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    const venda = await vender([{ produtoId: produto.produtoId, ...produto.preto }]);
    const item = (await vendaBruta(venda.id)).itens[0]!;
    expect(item.foto).toBeNull();
    expect(item.fotoSnapshot).toBeNull();
    expect(storage.gravacoes).toEqual([]);
  });

  it("falha de LEITURA do original (storage indisponível): a venda é registrada normalmente; item pendente sem referência; a retentativa gera", async () => {
    const produto = await produtoComDuasVariantes();
    await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    storage.falhas.ler = true;
    const venda = await vender([{ produtoId: produto.produtoId, ...produto.azul }]);
    expect(venda.status).toBe("concluida");
    let item = (await vendaBruta(venda.id)).itens[0]!;
    expect(item.fotoSnapshot).toMatchObject({ estado: "pendente", chave: null, url: null, tentativas: 1, ultimoErro: "storage_indisponivel:ler" });
    expect(storage.gravacoes).toEqual([]);

    // Recente demais: a retentativa ainda não pega (não disputa com uma geração em andamento).
    storage.falhas.ler = false;
    expect((await fotos.reprocessarPendentes()).itens).toBe(0);
    await envelhecerPendentes(venda.id);
    const resultado = await fotos.reprocessarPendentes();
    expect(resultado).toMatchObject({ geradas: 1, adiadas: 0, falhas: 0 });
    item = (await vendaBruta(venda.id)).itens[0]!;
    expect(item.fotoSnapshot).toMatchObject({ estado: "gerada", tentativas: 1, ultimoErro: null });
    expect(storage.objetos.has(item.fotoSnapshot!.chave!)).toBe(true);
  });

  it("original AUSENTE no storage: falha definitiva (falhou/origem_ausente), sem retentativa e sem referência", async () => {
    const produto = await produtoComDuasVariantes();
    const azul = await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    storage.objetos.delete(azul.chave);
    const venda = await vender([{ produtoId: produto.produtoId, ...produto.azul }]);
    const item = (await vendaBruta(venda.id)).itens[0]!;
    expect(item.fotoSnapshot).toMatchObject({ estado: "falhou", url: null, chave: null, ultimoErro: "origem_ausente", tentativas: 1 });
    await envelhecerPendentes(venda.id);
    expect((await fotos.reprocessarPendentes()).itens).toBe(0);
    expect(storage.gravacoes).toEqual([]);
  });

  it("falha de TRANSFORMAÇÃO (conteúdo não decodificável): falhou/transformacao, nada gravado, venda intacta", async () => {
    const produto = await produtoComDuasVariantes();
    const azul = await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    storage.enviar(azul.chave, new Uint8Array(4096).fill(0x41), "image/png");
    const venda = await vender([{ produtoId: produto.produtoId, ...produto.azul }]);
    const bruta = await vendaBruta(venda.id);
    expect(bruta.itens[0]!.fotoSnapshot!.estado).toBe("falhou");
    expect(bruta.itens[0]!.fotoSnapshot!.ultimoErro).toStartWith("transformacao:");
    expect(bruta.itens[0]!.fotoSnapshot!.url).toBeNull();
    expect(storage.gravacoes).toEqual([]);
    expect(bruta.valorFinal).toBe(100);
  });

  it("falha no UPLOAD da cópia ao R2: pendente sem referência; tentativas esgotadas → falhou; antes disso a retentativa conclui", async () => {
    const produto = await produtoComDuasVariantes();
    await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    storage.falhas.gravar = true;
    const venda = await vender([{ produtoId: produto.produtoId, ...produto.azul }]);
    let item = (await vendaBruta(venda.id)).itens[0]!;
    expect(item.fotoSnapshot).toMatchObject({ estado: "pendente", url: null, chave: null, tentativas: 1, ultimoErro: "storage_indisponivel:gravar" });
    expect([...storage.objetos.keys()].some((chave) => chave.startsWith("sales-snapshots/"))).toBe(false);

    // Retentativas falhando até o limite: a última vira `falhou` (definitivo).
    for (let tentativa = 2; tentativa <= RETENTATIVA_FOTOS_VENDA.maxTentativas; tentativa += 1) {
      await envelhecerPendentes(venda.id);
      await fotos.reprocessarPendentes();
    }
    item = (await vendaBruta(venda.id)).itens[0]!;
    expect(item.fotoSnapshot).toMatchObject({ estado: "falhou", tentativas: RETENTATIVA_FOTOS_VENDA.maxTentativas, url: null });

    // Outra venda: falha uma vez, depois a retentativa conclui.
    const outra = await vender([{ produtoId: produto.produtoId, ...produto.azul }]);
    storage.falhas.gravar = false;
    await envelhecerPendentes(outra.id);
    expect((await fotos.reprocessarPendentes()).geradas).toBe(1);
    expect((await vendaBruta(outra.id)).itens[0]!.fotoSnapshot!.estado).toBe("gerada");
  });

  it("retry SEM duplicação: chamadas repetidas/concorrentes geram UM objeto e UMA referência; item já gerado é ignorado", async () => {
    const produto = await produtoComDuasVariantes();
    await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    storage.falhas.gravar = true;
    const venda = await vender([{ produtoId: produto.produtoId, ...produto.azul }]);
    storage.falhas.gravar = false;
    const item = (await vendaBruta(venda.id)).itens[0]!;
    const origem = item.fotoSnapshot!.origemChave;

    // Duas chamadas simultâneas no mesmo processo: a segunda recebe a MESMA execução.
    const [a, b] = await Promise.all([fotos.gerarItem(venda.id, String(item._id), origem), fotos.gerarItem(venda.id, String(item._id), origem)]);
    expect([a, b]).toEqual(["gerada", "gerada"]);
    // Nova chamada depois de gerada: ignorada (nada regravado).
    expect(await fotos.gerarItem(venda.id, String(item._id), origem)).toBe("ignorada");
    await envelhecerPendentes(venda.id);
    expect((await fotos.reprocessarPendentes()).itens).toBe(0);

    const chave = `sales-snapshots/${venda.id}/${String(item._id)}.webp`;
    expect(storage.gravacoes.map((gravacao) => gravacao.key)).toEqual([chave]);
    expect([...storage.objetos.keys()].filter((key) => key.startsWith(`sales-snapshots/${venda.id}/`))).toEqual([chave]);
    const relido = (await vendaBruta(venda.id)).itens[0]!.fotoSnapshot!;
    expect(relido).toMatchObject({ estado: "gerada", chave, url: `${BASE_PUBLICA}/${chave}` });
  });

  it("registro consistente: a escrita condicional não altera __v nem atualizadoEm da venda; origem divergente não é aplicada", async () => {
    const produto = await produtoComDuasVariantes();
    await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    storage.falhas.ler = true;
    const venda = await vender([{ produtoId: produto.produtoId, ...produto.azul }]);
    storage.falhas.ler = false;
    const antes = await vendaBruta(venda.id);
    const item = antes.itens[0]!;
    // Uma chamada com outra origem (ex.: foto posterior) nunca é aplicada ao item.
    expect(await fotos.gerarItem(venda.id, String(item._id), `products/${produto.produtoId}/outra.png`)).toBe("ignorada");
    expect(await fotos.gerarItem(venda.id, String(item._id), item.fotoSnapshot!.origemChave)).toBe("gerada");
    const depois = await vendaBruta(venda.id);
    expect(depois.__v).toBe(antes.__v);
    expect(depois.atualizadoEm).toEqual(antes.atualizadoEm);
    expect(depois.itens[0]!.fotoSnapshot!.origemChave).toBe(item.fotoSnapshot!.origemChave);
  });

  it("EXCLUIR a foto da galeria preserva a cópia da venda (o original sai do storage; a cópia e a referência ficam)", async () => {
    const produto = await produtoComDuasVariantes();
    const azul = await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    const venda = await vender([{ produtoId: produto.produtoId, ...produto.azul }]);
    const snapshot = (await vendaBruta(venda.id)).itens[0]!.fotoSnapshot!;
    const bytes = storage.objetos.get(snapshot.chave!)!.bytes.slice();

    const remocao = await galeria.remover(produto.produtoId, azul.midiaId);
    expect(remocao.arquivoPendente).toBe(false);
    expect(storage.exclusoes).toEqual([azul.chave]);
    expect(storage.objetos.has(azul.chave)).toBe(false);
    expect(storage.objetos.get(snapshot.chave!)!.bytes).toEqual(bytes);
    expect((await vendaBruta(venda.id)).itens[0]!.fotoSnapshot).toEqual(snapshot);
  });

  it("SUBSTITUIR a foto da galeria preserva a cópia anterior; a venda seguinte usa a foto nova", async () => {
    const produto = await produtoComDuasVariantes();
    const preta = await fotoNaGaleria(produto.produtoId, produto.preto.varianteId, FOTO_PRETA);
    const antiga = await vender([{ produtoId: produto.produtoId, ...produto.preto }]);
    const snapshotAntigo = (await vendaBruta(antiga.id)).itens[0]!.fotoSnapshot!;
    const bytesAntigos = storage.objetos.get(snapshotAntigo.chave!)!.bytes.slice();

    const nova = await fotoNaGaleria(produto.produtoId, produto.preto.varianteId, FOTO_PRETA_NOVA, preta.midiaId);
    expect(storage.objetos.has(preta.chave)).toBe(false);
    expect(storage.objetos.get(snapshotAntigo.chave!)!.bytes).toEqual(bytesAntigos);
    expect((await vendaBruta(antiga.id)).itens[0]!.fotoSnapshot).toEqual(snapshotAntigo);

    const seguinte = await vender([{ produtoId: produto.produtoId, ...produto.preto }]);
    const snapshotNovo = (await vendaBruta(seguinte.id)).itens[0]!.fotoSnapshot!;
    expect(snapshotNovo).toMatchObject({ estado: "gerada", origemMidiaId: nova.midiaId, largura: 640, altura: 640 });
    expect(storage.objetos.get(snapshotNovo.chave!)!.bytes).toEqual((await reduzirFotoParaVenda(FOTO_PRETA_NOVA)).bytes);
  });

  it("a limpeza de uploads abandonados (comando real, --apply) não toca nas cópias da venda", async () => {
    const produto = await produtoComDuasVariantes();
    const azul = await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    const venda = await vender([{ produtoId: produto.produtoId, ...produto.azul }]);
    const snapshot = (await vendaBruta(venda.id)).itens[0]!.fotoSnapshot!;
    // Remoção com exclusão do arquivo PENDENTE: a limpeza a retoma (exclui o original) — e só ele.
    storage.falhas.excluir = true;
    expect((await galeria.remover(produto.produtoId, azul.midiaId)).arquivoPendente).toBe(true);
    storage.falhas.excluir = false;
    // Um upload abandonado vencido também entra na limpeza.
    await galeria.solicitarUpload(produto.produtoId, { fileName: "foto.png", contentType: "image/png", kind: "image", size: FOTO_AZUL.length, varianteId: produto.azul.varianteId }, null);
    const abandonada = storage.ultimaChave();
    storage.enviar(abandonada, FOTO_AZUL, "image/png");
    await connection.collection("uploads_midia").updateMany({ estado: "pendente" }, { $set: { limpezaApos: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) } });

    const base = criarAbridorDeContexto();
    const abrir: AbrirContexto = async (uri, r2) => ({ ...(await base(uri, r2)), storage });
    const saida: string[] = [];
    await executarComando({ argv: ["--banco", "mariela_test", "--apply"], uri: MONGODB_URI_TESTE, r2: R2_FICTICIO, escrever: (linha) => saida.push(linha), abrirContexto: abrir, execucao: EXECUCAO_LOCAL });

    expect(storage.exclusoes).toContain(azul.chave);
    expect(storage.exclusoes).toContain(abandonada);
    expect(storage.exclusoes.some((chave) => chave.startsWith("sales-snapshots/"))).toBe(false);
    expect(storage.objetos.has(snapshot.chave!)).toBe(true);
    expect((await vendaBruta(venda.id)).itens[0]!.fotoSnapshot).toEqual(snapshot);
  });

  it("venda ANTIGA sem cópia (anterior à Fase 7.1): lida como null, nenhuma cópia inventada nem pela retentativa", async () => {
    const produto = await produtoComDuasVariantes();
    await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    const venda = await vender([{ produtoId: produto.produtoId, ...produto.azul }]);
    // Simula o documento como era antes desta fase: o item sem o campo.
    await vendasBrutas().updateOne({ _id: new Types.ObjectId(venda.id) }, { $unset: { "itens.$[].fotoSnapshot": "" } });
    storage.reiniciar();
    const relida = await vendas.obterPorId(venda.id);
    expect(relida.itens[0]!.fotoSnapshot).toBeNull();
    expect((relida.toJSON() as unknown as { itens: { fotoSnapshot: unknown; foto: string | null }[] }).itens[0]!.fotoSnapshot).toBeNull();
    expect(await fotos.reprocessarPendentes({ idadeMinimaMs: 0 })).toMatchObject({ itens: 0 });
    expect(storage.gravacoes).toEqual([]);
  });

  it("regressão financeira: valores, pagamentos, movimentos de caixa e estoque idênticos com cópia gerada, com falha e sem foto", async () => {
    const produto = await produtoComDuasVariantes();
    await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);

    const comFoto = await vender([{ produtoId: produto.produtoId, ...produto.azul }]);
    storage.falhas.ler = true;
    storage.falhas.gravar = true;
    const comFalha = await vender([{ produtoId: produto.produtoId, ...produto.azul }]);
    storage.falhas.ler = false;
    storage.falhas.gravar = false;
    const semFoto = await vender([{ produtoId: produto.produtoId, ...produto.preto }]);

    const resumo = async (venda: VendaDocument) => {
      const bruta = await vendaBruta(venda.id);
      const movimentos = await connection.collection("movimentos_caixa").find({ vendaId: venda.id }).toArray();
      return {
        status: venda.status,
        valorFinal: bruta.valorFinal,
        valorPago: bruta.valorPago,
        itens: bruta.itens.map((item) => ({ quantidade: item.quantidade, subtotal: item.subtotal })),
        movimentos: movimentos.map((movimento) => ({ valor: movimento["valor"], forma: movimento["formaPagamento"] ?? movimento["forma"] })),
      };
    };
    const esperado = { status: "concluida", valorFinal: 100, valorPago: 100, itens: [{ quantidade: 1, subtotal: 100 }] };
    for (const venda of [comFoto, comFalha, semFoto]) expect(await resumo(venda)).toMatchObject(esperado);
    expect((await resumo(comFoto)).movimentos).toEqual((await resumo(semFoto)).movimentos);
    expect((await resumo(comFalha)).movimentos).toEqual((await resumo(semFoto)).movimentos);
    expect((await resumo(comFoto)).movimentos.length).toBe(1);

    // Estoque baixado 1 por venda em cada variante (50 iniciais).
    const bruto = await connection.collection<{ variantes: { _id: Types.ObjectId; tamanhos: { quantidade: number }[] }[] }>("produtos").findOne({ _id: new Types.ObjectId(produto.produtoId) });
    const saldo = (varianteId: string) => bruto!.variantes.find((variante) => String(variante._id) === varianteId)!.tamanhos[0]!.quantidade;
    expect(saldo(produto.azul.varianteId)).toBe(48);
    expect(saldo(produto.preto.varianteId)).toBe(49);
  });

  it("venda RECUSADA (estoque insuficiente) não agenda cópia nenhuma", async () => {
    const produto = await produtoComDuasVariantes();
    await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    const dados = dadosVenda([{ produtoId: produto.produtoId, ...produto.azul }]);
    dados.itens[0]!.quantidade = 999;
    dados.pagamentos = [{ forma: "DINHEIRO", valor: 99_900 }];
    await expect(vendas.criar(dados, null)).rejects.toThrow();
    await fotos.aguardarEmAndamento();
    expect(storage.gravacoes).toEqual([]);
    expect(FOTO_VENDA.ladoMaximo).toBe(640);
  });
});
