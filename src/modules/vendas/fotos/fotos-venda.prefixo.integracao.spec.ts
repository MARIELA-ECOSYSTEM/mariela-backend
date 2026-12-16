import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { ConfigModule } from "@nestjs/config";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { Types, type Connection } from "mongoose";
import { garantirItemConfiguracao } from "../../../test-utils/configuracoes-teste.util.js";
import { chunkPng, inserirMidiaDiretamente, MediaStorageFalso } from "../../../test-utils/media-storage-falso.util.js";
import { mongooseModuloDeTeste } from "../../../test-utils/mongo-teste.util.js";
import type { AmbienteDeExecucao } from "../../../scripts/comando-local.util.js";
import { executarLimpezaPrefixo } from "../../../scripts/limpar-prefixo-r2.comando.js";
import { executarComando, type ConfigR2 } from "../../../scripts/limpar-uploads-abandonados.comando.js";
import { CaixasService } from "../../caixas/caixas.service.js";
import { ConfiguracoesService } from "../../configuracoes/configuracoes.service.js";
import { GaleriaService } from "../../media/galeria.service.js";
import { MEDIA_STORAGE } from "../../media/media.constants.js";
import { MediaModule } from "../../media/media.module.js";
import { ProdutosService } from "../../produtos/produtos.service.js";
import type { Sequencia } from "../../sequencias/schemas/sequencia.schema.js";
import { VendedoresService } from "../../vendedores/vendedores.service.js";
import { VendasModule } from "../vendas.module.js";
import { VendasService } from "../vendas.service.js";
import type { DadosCriarVenda } from "../vendas.types.js";
import { FotosVendaService } from "./fotos-venda.service.js";

/**
 * Fase 7.6.2 — PREFIXO DE AMBIENTE (`R2_KEY_PREFIX=homologacao-fase76`) de ponta a ponta no MongoDB de teste com o
 * storage FALSO (que aplica a mesma trava de escopo do provider R2): galeria (upload → confirmação), venda real, cópia
 * reduzida, exclusão do original e do produto, histórico da venda e limpeza do prefixo. Nenhuma conexão com o R2.
 */

const PREFIXO = "homologacao-fase76";
const JWT_MODULO_DE_TESTE = JwtModule.register({ global: true, secret: "segredo-de-teste", signOptions: { expiresIn: "15m" } });
const BASE_PUBLICA = "https://midia.exemplo.com";
const R2_FICTICIO: ConfigR2 = { accountId: "0123456789abcdef0123456789abcdef", accessKeyId: "AKIAFICTICIO", secretAccessKey: "segredo-ficticio", bucketName: "mariela-midia", publicBaseUrl: BASE_PUBLICA };
const CONFIG_DE_TESTE = () => ({ storage: { r2: R2_FICTICIO, prefixoChaves: PREFIXO } });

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

interface ItemBruto {
  _id: Types.ObjectId;
  foto: string | null;
  fotoSnapshot?: { estado: string; origemChave: string; chave: string | null; url: string | null; ultimoErro: string | null; tamanho: number | null } | null;
}

describe("Fase 7.6.2 — R2_KEY_PREFIX=homologacao-fase76 (integração — MongoDB de teste, storage falso com trava de escopo)", () => {
  let moduleRef: TestingModule;
  let vendas: VendasService;
  let fotos: FotosVendaService;
  let galeria: GaleriaService;
  let produtosService: ProdutosService;
  let connection: Connection;
  let vendedorId: string;
  let caixaId: string;
  const storage = new MediaStorageFalso({ prefixoChaves: PREFIXO });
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
    vendedorId = (await moduleRef.get(VendedoresService).criar({ nome: "Vendedora Prefixo 7.6.2", telefone: "11970076201", ativo: true, senha: "senha123" }, null)).id;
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

  async function produtoComDuasVariantes() {
    contador += 1;
    const produto = await produtosService.criar({ nome: `Produto Prefixo 7.6.2 ${contador}`, categoria: "Vestidos", precoCusto: 50, precoVenda: 100, ehNovidade: false }, null);
    const variante = async (cor: string) => {
      const varianteId = String((await produtosService.adicionarVariante(produto.id, { cor }, null))._id);
      const { tamanhoId } = await produtosService.ajustarQuantidadeTamanho(produto.id, varianteId, { tamanho: "M", delta: 50, exigirExistente: false });
      return { varianteId, tamanhoId };
    };
    return { produtoId: produto.id, azul: await variante("Azul"), preto: await variante("Preto") };
  }

  async function fotoNaGaleria(produtoId: string, varianteId: string, bytes: Uint8Array) {
    const { uploadId } = await galeria.solicitarUpload(produtoId, { fileName: "foto.png", contentType: "image/png", kind: "image", size: bytes.length, varianteId }, "admin-teste");
    const chave = storage.ultimaChave();
    storage.enviar(chave, bytes, "image/png");
    const confirmacao = await galeria.confirmarUpload(produtoId, uploadId, {}, "admin-teste");
    return { midiaId: uploadId, chave, confirmacao };
  }

  function dadosVenda(itens: { produtoId: string; varianteId: string; tamanhoId: string }[]): DadosCriarVenda {
    return { vendedorId, caixaId, itens: itens.map((item) => ({ ...item, quantidade: 1 })), pagamentos: [{ forma: "DINHEIRO", valor: 100 * itens.length }] };
  }

  async function itensBrutos(vendaId: string): Promise<ItemBruto[]> {
    const venda = await connection.collection<{ _id: Types.ObjectId; itens: ItemBruto[] }>("vendas").findOne({ _id: new Types.ObjectId(vendaId) });
    if (!venda) throw new Error("venda não encontrada");
    return venda.itens;
  }

  it("upload da imagem da VARIANTE: assinatura, leitura da confirmação e mídia gravada usam a MESMA chave sob homologacao-fase76/", async () => {
    const produto = await produtoComDuasVariantes();
    const { midiaId, chave, confirmacao } = await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    expect(chave).toBe(`${PREFIXO}/products/${produto.produtoId}/${midiaId}.png`);
    expect(storage.assinaturas.map((a) => a.key)).toEqual([chave]);
    expect(confirmacao.midia._id).toBe(midiaId);
    expect(confirmacao.midia.chave).toBe(chave);
    expect(confirmacao.midia.url).toBe(`${BASE_PUBLICA}/${chave}`);
    const registro = await connection.collection<{ _id: string; chave: string }>("uploads_midia").findOne({ _id: midiaId });
    expect(registro?.chave).toBe(chave);
    const galeriaAtual = await galeria.listar(produto.produtoId);
    expect(galeriaAtual.midias.map((m) => m.url)).toEqual([`${BASE_PUBLICA}/${chave}`]);
    expect([...storage.objetos.keys()].every((k) => k.startsWith(`${PREFIXO}/`))).toBe(true);
  });

  it("cópia da foto vendida sob homologacao-fase76/sales-snapshots/; sobrevive à exclusão do original e do produto; histórico continua acessível", async () => {
    const produto = await produtoComDuasVariantes();
    const azul = await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    const venda = await vendas.criar(dadosVenda([{ produtoId: produto.produtoId, ...produto.azul }]), null);
    await fotos.aguardarEmAndamento();

    const [item] = await itensBrutos(venda.id);
    const chaveCopia = `${PREFIXO}/sales-snapshots/${venda.id}/${String(item!._id)}.webp`;
    expect(item!.fotoSnapshot).toMatchObject({ estado: "gerada", origemChave: azul.chave, chave: chaveCopia, url: `${BASE_PUBLICA}/${chaveCopia}` });
    const copia = storage.objetos.get(chaveCopia)!;
    expect(copia.bytes.length).toBeLessThan(FOTO_AZUL.length);
    expect(item!.foto).toBe(`${BASE_PUBLICA}/${azul.chave}`);

    // Exclui a foto ORIGINAL pela galeria: só a chave dela (sob o prefixo) sai do bucket; a cópia fica.
    const remocao = await galeria.remover(produto.produtoId, azul.midiaId);
    expect(remocao.arquivoPendente).toBe(false);
    expect(storage.exclusoes).toEqual([azul.chave]);
    expect(storage.objetos.has(azul.chave)).toBe(false);
    expect(storage.objetos.has(chaveCopia)).toBe(true);

    // Exclui o PRODUTO (soft delete): o histórico da venda continua com a cópia preservada.
    // Fase 8.1 (DT-01) — produto com saldo não pode ser excluído: o saldo das duas cores é zerado antes (mesma porta da
    // fixture), como a operação real exige.
    const atual = await produtosService.obterPorId(produto.produtoId);
    for (const { varianteId, tamanhoId } of [produto.azul, produto.preto]) {
      const saldo = atual.variantes.id(varianteId)?.tamanhos.id(tamanhoId)?.quantidade ?? 0;
      if (saldo > 0) await produtosService.ajustarQuantidadeTamanho(produto.produtoId, varianteId, { tamanhoId, delta: -saldo, exigirExistente: true });
    }
    await produtosService.excluir(produto.produtoId, null);
    const json = (await vendas.obterPorId(venda.id)).toJSON() as unknown as { itens: { fotoSnapshot: Record<string, unknown> }[] };
    expect(json.itens[0]!.fotoSnapshot).toMatchObject({ estado: "gerada", url: `${BASE_PUBLICA}/${chaveCopia}` });
    expect(json.itens[0]!.fotoSnapshot).not.toHaveProperty("chave");
    expect(storage.objetos.get(chaveCopia)!.bytes).toEqual(copia.bytes);
  });

  it("mídia com chave FORA do prefixo (ex.: de produção): o DELETE da galeria não a exclui (fica pendente, nada sai do bucket)", async () => {
    const produto = await produtoComDuasVariantes();
    const midiaId = await inserirMidiaDiretamente(connection, produto.produtoId, { varianteId: produto.preto.varianteId });
    const chaveProducao = `products/${produto.produtoId}/${midiaId}.jpg`;
    storage.objetos.set(chaveProducao, { bytes: new Uint8Array([1]), contentType: "image/jpeg", tamanho: 1, etag: '"x"' });

    const remocao = await galeria.remover(produto.produtoId, midiaId);
    expect(remocao.arquivoPendente).toBe(true);
    expect(storage.exclusoes).toEqual([]);
    expect(storage.objetos.has(chaveProducao)).toBe(true);
  });

  it("venda cuja foto de origem está FORA do prefixo: nada é lido nem gravado; o item falha de vez (origem_fora_do_escopo)", async () => {
    const produto = await produtoComDuasVariantes();
    const midiaId = await inserirMidiaDiretamente(connection, produto.produtoId, { varianteId: produto.preto.varianteId });
    const chaveProducao = `products/${produto.produtoId}/${midiaId}.jpg`;
    storage.objetos.set(chaveProducao, { bytes: FOTO_PRETA, contentType: "image/png", tamanho: FOTO_PRETA.length, etag: '"x"' });

    const venda = await vendas.criar(dadosVenda([{ produtoId: produto.produtoId, ...produto.preto }]), null);
    await fotos.aguardarEmAndamento();
    const [item] = await itensBrutos(venda.id);
    expect(item!.fotoSnapshot).toMatchObject({ estado: "falhou", origemChave: chaveProducao, chave: null, url: null, ultimoErro: "origem_fora_do_escopo" });
    expect(storage.gravacoes).toEqual([]);
  });

  it("limpeza do prefixo depois do fluxo: exclui galeria e cópias da venda sob homologacao-fase76/ e nada mais; repetir não faz nada", async () => {
    const produto = await produtoComDuasVariantes();
    const azul = await fotoNaGaleria(produto.produtoId, produto.azul.varianteId, FOTO_AZUL);
    const venda = await vendas.criar(dadosVenda([{ produtoId: produto.produtoId, ...produto.azul }]), null);
    await fotos.aguardarEmAndamento();
    const chaveProducao = "products/64b0f0f0f0f0f0f0f0f0f0f0/producao.jpg";
    storage.objetos.set(chaveProducao, { bytes: new Uint8Array([9]), contentType: "image/jpeg", tamanho: 1, etag: '"p"' });
    const [item] = await itensBrutos(venda.id);
    const chaveCopia = `${PREFIXO}/sales-snapshots/${venda.id}/${String(item!._id)}.webp`;

    const saida: string[] = [];
    const execucao: AmbienteDeExecucao = { arquivoDeEntrada: fileURLToPath(new URL("../../../scripts/limpar-prefixo-r2.ts", import.meta.url)), variaveis: {}, existeArquivo: () => false };
    const variaveis = { R2_ACCOUNT_ID: R2_FICTICIO.accountId, R2_ACCESS_KEY_ID: "AKIAFICTICIO", R2_SECRET_ACCESS_KEY: "segredo-ficticio", R2_BUCKET_NAME: "mariela-midia", R2_PUBLIC_BASE_URL: BASE_PUBLICA, R2_KEY_PREFIX: PREFIXO };
    const limpar = () => executarLimpezaPrefixo({ argv: ["--prefixo", PREFIXO, "--apply"], variaveis, escrever: (l) => saida.push(l), execucao, criarStorage: () => storage as never });

    expect(await limpar()).toBe(0);
    expect(storage.exclusoes.sort()).toEqual([azul.chave, chaveCopia].sort());
    expect([...storage.objetos.keys()]).toEqual([chaveProducao]);
    storage.exclusoes.length = 0;
    expect(await limpar()).toBe(0);
    expect(storage.exclusoes).toEqual([]);
  });

  it("midias:limpar-abandonadas recusa R2_KEY_PREFIX inválido antes de conectar", async () => {
    const saida: string[] = [];
    const codigo = await executarComando({
      argv: ["--banco", "mariela_test"],
      uri: "mongodb://127.0.0.1:27017/mariela_test",
      r2: null,
      prefixoChaves: "../homologacao",
      escrever: (l) => saida.push(l),
      abrirContexto: async () => {
        throw new Error("não deveria conectar");
      },
      execucao: { arquivoDeEntrada: fileURLToPath(new URL("../../../scripts/limpar-uploads-abandonados.ts", import.meta.url)), variaveis: {}, existeArquivo: () => false },
    });
    expect(codigo).toBe(2);
    expect(saida.join("\n")).toMatch(/R2_KEY_PREFIX inválido/);
  });
});
