import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { ConfigModule } from "@nestjs/config";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { Types, type Connection } from "mongoose";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { fixtureDeMidia, FIXTURES_MIDIA, MediaStorageFalso } from "../../test-utils/media-storage-falso.util.js";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import { EstoqueModule } from "../estoque/estoque.module.js";
import { EstoqueService } from "../estoque/estoque.service.js";
import { ProdutosRepository } from "../produtos/produtos.repository.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import { ExclusaoProdutosService } from "./exclusao-produtos.service.js";
import { FotosExibicaoService } from "./fotos-historicas/fotos-exibicao.service.js";
import { GaleriaService } from "./galeria.service.js";
import { MEDIA_STORAGE } from "./media.constants.js";
import { MediaModule } from "./media.module.js";
import { executarEmTransacao } from "../../database/transacao.util.js";
import { FotosHistoricasRepository } from "./fotos-historicas/fotos-historicas.repository.js";

/**
 * Aquisições (spec v3, seção 12; ajustes A-1 e A-5) — exclusão FÍSICA: elegibilidade de 7 dias (estoqueZeradoEm,
 * sem timer), bloqueios, foto histórica versionada, preservação do histórico, lote e limpeza do R2 pela manutenção.
 */
const JWT_MODULO_DE_TESTE = JwtModule.register({ global: true, secret: "segredo-de-teste", signOptions: { expiresIn: "15m" } });
const BASE_PUBLICA = "https://midia.exemplo.com";
const CONFIG_DE_TESTE = () => ({
  storage: { r2: { accountId: "0123456789abcdef0123456789abcdef", accessKeyId: "AKIAFICTICIO", secretAccessKey: "segredo-ficticio", bucketName: "mariela-midia", publicBaseUrl: BASE_PUBLICA } },
});
const DIA = 24 * 60 * 60 * 1000;

async function erroDe(promessa: Promise<unknown>): Promise<ApiException> {
  try {
    await promessa;
  } catch (erro) {
    if (erro instanceof ApiException) return erro;
    throw erro;
  }
  throw new Error("esperava ApiException");
}

describe("Exclusão física de produtos (MongoDB real, storage falso)", () => {
  let moduleRef: TestingModule;
  let exclusao: ExclusaoProdutosService;
  let galeria: GaleriaService;
  let produtos: ProdutosService;
  let repositorio: ProdutosRepository;
  let estoque: EstoqueService;
  let fotos: FotosExibicaoService;
  let connection: Connection;
  const storage = new MediaStorageFalso();

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [CONFIG_DE_TESTE] }), MediaModule, EstoqueModule],
    })
      .overrideProvider(MEDIA_STORAGE)
      .useValue(storage)
      .compile();
    await moduleRef.init();
    exclusao = moduleRef.get(ExclusaoProdutosService);
    galeria = moduleRef.get(GaleriaService);
    produtos = moduleRef.get(ProdutosService);
    repositorio = moduleRef.get(ProdutosRepository);
    estoque = moduleRef.get(EstoqueService);
    fotos = moduleRef.get(FotosExibicaoService);
    connection = moduleRef.get(getConnectionToken());
    const configuracoes = moduleRef.get(ConfiguracoesService);
    await garantirItemConfiguracao(configuracoes, "categorias", "Vestidos");
    await garantirItemConfiguracao(configuracoes, "cores", "Azul");
    await garantirItemConfiguracao(configuracoes, "tamanhos", "M");
  });

  beforeEach(() => storage.reiniciar());

  afterAll(async () => {
    for (const colecao of ["produtos", "uploads_midia", "movimentacoes_estoque", "fotos_historicas", "vendas", "aquisicoes"]) await connection.collection(colecao).deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: "produto" });
    await moduleRef.close();
  });

  const brutos = () => connection.collection("produtos");
  const oid = (id: string) => new Types.ObjectId(id);

  /** Produto com cor Azul / M; `saldo` inicial pela abertura. */
  async function novoProduto(saldo = 0) {
    const produto = await produtos.criar({ nome: `Exclusão ${randomUUID()}`, categoria: "Vestidos", precoVenda: 100 });
    const varianteId = String((await produtos.adicionarVariante(produto.id, { cor: "Azul" }))._id);
    const variante = await produtos.adicionarTamanho(produto.id, varianteId, { tamanho: "M", quantidade: saldo }, null);
    return { produtoId: produto.id, codProduto: produto.codProduto, varianteId, tamanhoId: String(variante.tamanhos[0]!._id) };
  }

  /** Foto confirmada pela galeria (com registro em uploads_midia e arquivo real no storage falso). */
  async function fotoConfirmada(produtoId: string, varianteId: string): Promise<{ uploadId: string; chave: string }> {
    const bytes = fixtureDeMidia(FIXTURES_MIDIA.jpeg);
    const { uploadId } = await galeria.solicitarUpload(produtoId, { fileName: "foto.jpg", contentType: "image/jpeg", kind: "image", size: bytes.length, varianteId }, null);
    const chave = storage.ultimaChave();
    storage.enviar(chave, bytes, "image/jpeg");
    await galeria.confirmarUpload(produtoId, uploadId, {}, null);
    return { uploadId, chave };
  }

  /** Zera o produto (saída manual) e retrocede o início da contagem em `dias`. */
  async function zeradoHa(ids: { produtoId: string; varianteId: string; tamanhoId: string }, dias: number) {
    const atual = await produtos.obterPorId(ids.produtoId);
    if (atual.quantidadeTotal > 0) await estoque.saida({ ...ids, quantidade: atual.quantidadeTotal, motivo: "Zerar para teste" }, null);
    await brutos().updateOne({ _id: oid(ids.produtoId) }, { $set: { estoqueZeradoEm: new Date(Date.now() - dias * DIA) } });
  }

  describe("elegibilidade (7 dias consecutivos zerado, sem timer)", () => {
    it("saldo positivo → SALDO_POSITIVO (409 PRODUCT_HAS_STOCK)", async () => {
      const ids = await novoProduto(2);
      const erro = await erroDe(exclusao.excluir(ids.produtoId));
      expect(erro.getStatus()).toBe(409);
      expect(erro.code).toBe("PRODUCT_HAS_STOCK");
      expect(erro.detalhes).toMatchObject({ motivo: "SALDO_POSITIVO" });
    });

    it("zerar inicia a contagem; 6 dias e 23 h → PRAZO_NAO_CUMPRIDO com a data; 7 dias → exclui", async () => {
      const ids = await novoProduto(1);
      await estoque.saida({ ...ids, quantidade: 1, motivo: "Venda simulada" }, null);
      const zerado = await brutos().findOne({ _id: oid(ids.produtoId) });
      expect(zerado?.["estoqueZeradoEm"]).toBeInstanceOf(Date);

      await brutos().updateOne({ _id: oid(ids.produtoId) }, { $set: { estoqueZeradoEm: new Date(Date.now() - (7 * DIA - 60 * 60 * 1000)) } });
      const erro = await erroDe(exclusao.excluir(ids.produtoId));
      expect(erro.detalhes).toMatchObject({ motivo: "PRAZO_NAO_CUMPRIDO" });
      expect(typeof erro.detalhes?.["aptoEm"]).toBe("string");

      await zeradoHa(ids, 7);
      expect(await exclusao.excluir(ids.produtoId)).toBe("excluido");
      expect(await brutos().findOne({ _id: oid(ids.produtoId) })).toBeNull();
    });

    it("entrada de estoque cancela a contagem; o próximo zeramento reinicia os 7 dias", async () => {
      const ids = await novoProduto(1);
      await zeradoHa(ids, 10);
      await estoque.entrada({ produtoId: ids.produtoId, varianteId: ids.varianteId, tamanhoId: ids.tamanhoId, quantidade: 1 }, null);
      expect((await brutos().findOne({ _id: oid(ids.produtoId) }))?.["estoqueZeradoEm"]).toBeNull();
      await estoque.saida({ ...ids, quantidade: 1, motivo: "Venda simulada" }, null);
      expect((await erroDe(exclusao.excluir(ids.produtoId))).detalhes).toMatchObject({ motivo: "PRAZO_NAO_CUMPRIDO" });
    });

    it("cadastro que nunca teve estoque: 7 dias depois do cadastro; vinculado a aquisição em rascunho → bloqueado", async () => {
      const nunca = await novoProduto(0);
      expect((await erroDe(exclusao.excluir(nunca.produtoId))).detalhes).toMatchObject({ motivo: "PRAZO_NAO_CUMPRIDO" });
      await brutos().updateOne({ _id: oid(nunca.produtoId) }, { $set: { criadoEm: new Date(Date.now() - 8 * DIA) } });
      expect(await exclusao.excluir(nunca.produtoId)).toBe("excluido");

      const emRascunho = await novoProduto(0);
      const aquisicaoId = new Types.ObjectId();
      await connection.collection("aquisicoes").insertOne({ _id: aquisicaoId, situacao: "rascunho", codAquisicao: `AQ-T${Date.now()}` });
      await brutos().updateOne({ _id: oid(emRascunho.produtoId) }, { $set: { aquisicaoId, estoqueZeradoEm: new Date(Date.now() - 30 * DIA) } });
      expect((await erroDe(exclusao.excluir(emRascunho.produtoId))).detalhes).toMatchObject({ motivo: "EM_AQUISICAO_RASCUNHO" });
    });

    it("devolução pendente de restauração bloqueia (DEVOLUCAO_PENDENTE)", async () => {
      const ids = await novoProduto(1);
      await zeradoHa(ids, 8);
      await connection.collection("vendas").insertOne({
        codigo: `VENDA-T-${Date.now()}`,
        cancelamentos: [{ itens: [{ itemId: "x", codProduto: ids.codProduto, nome: "x", quantidade: 1, valor: 1, restaurado: false, estadoRestauracao: "pendente" }] }],
      });
      expect((await erroDe(exclusao.excluir(ids.produtoId))).detalhes).toMatchObject({ motivo: "DEVOLUCAO_PENDENTE" });
    });

    it("filtro 'aptos à exclusão' da listagem segue a mesma regra", async () => {
      const apto = await novoProduto(1);
      await zeradoHa(apto, 8);
      const recente = await novoProduto(1);
      await zeradoHa(recente, 2);
      const lista = await produtos.listar({ estoque: ["aptos_exclusao"], categorias: [], colecoes: [], campanhas: [], fornecedores: [], promocao: [], novidade: [], ordenarPor: "nome", ordem: "asc", page: 1, limit: 100 });
      const ids = lista.data.map((p) => p.id);
      expect(ids).toContain(apto.produtoId);
      expect(ids).not.toContain(recente.produtoId);
      const facetaAptos = (lista.facets["estoque"] as { valor: string; count: number }[]).find((o) => o.valor === "aptos_exclusao");
      expect(facetaAptos?.count).toBeGreaterThanOrEqual(1);
    });
  });

  describe("efeitos da exclusão", () => {
    it("apaga o produto, preserva o histórico (ledger com snapshot), gera a foto histórica versionada e marca os uploads", async () => {
      const ids = await novoProduto(2);
      const foto = await fotoConfirmada(ids.produtoId, ids.varianteId);
      await zeradoHa(ids, 8);
      const versao = (await brutos().findOne({ _id: oid(ids.produtoId) }))!["__v"] as number;
      const ledgerAntes = await connection.collection("movimentacoes_estoque").find({ produtoId: oid(ids.produtoId) }).toArray();

      expect(await exclusao.excluir(ids.produtoId)).toBe("excluido");

      expect(await brutos().findOne({ _id: oid(ids.produtoId) })).toBeNull();
      const ledgerDepois = await connection.collection("movimentacoes_estoque").find({ produtoId: oid(ids.produtoId) }).toArray();
      expect(ledgerDepois).toEqual(ledgerAntes);
      expect(ledgerDepois.every((l) => l["codProduto"] === ids.codProduto && l["cor"] === "Azul" && l["tamanho"] === "M")).toBe(true);

      const registroEfetivo = await connection.collection("fotos_historicas").findOne({ _id: oid(ids.produtoId) });
      const chaveHistorica = registroEfetivo!["chave"] as string;
      // Riscos 9.2/9.3 — chave única por tentativa: `historico/{id}-v{versao}-{16 hex}.webp`, versão registrada.
      expect(chaveHistorica).toMatch(new RegExp(`^historico/${ids.produtoId}-v${versao}-[0-9a-f]{16}\\.webp$`));
      expect(registroEfetivo!["versao"]).toBe(versao);
      expect(storage.objetos.has(chaveHistorica)).toBe(true);
      expect(storage.gravacoes.at(-1)).toMatchObject({ key: chaveHistorica, contentType: "image/webp" });
      const registro = await connection.collection("fotos_historicas").findOne({ _id: oid(ids.produtoId) });
      expect(registro).toMatchObject({ chave: chaveHistorica, url: `${BASE_PUBLICA}/${chaveHistorica}`, orfas: [] });
      expect((await connection.collection("uploads_midia").findOne({ _id: foto.uploadId as never }))?.["estado"]).toBe("removido");

      // Foto exibida no histórico: a histórica (o produto não existe mais).
      expect((await fotos.resolver([ids.produtoId])).get(ids.produtoId)).toBe(`${BASE_PUBLICA}/${chaveHistorica}`);
      // Repetir é idempotente.
      expect(await exclusao.excluir(ids.produtoId)).toBe("ja_excluido");
    });

    it("manutenção (B-05 + A-5): apaga o original do R2 e SÓ DEPOIS o registro; com R2 indisponível fica pendente", async () => {
      const ids = await novoProduto(1);
      const foto = await fotoConfirmada(ids.produtoId, ids.varianteId);
      await zeradoHa(ids, 8);
      await exclusao.excluir(ids.produtoId);

      storage.falhas.excluir = true;
      const falhou = await galeria.executarManutencao();
      expect(falhou.arquivosPendentes).toBeGreaterThanOrEqual(1);
      expect(storage.objetos.has(foto.chave)).toBe(true);
      expect(await connection.collection("uploads_midia").countDocuments({ _id: foto.uploadId as never })).toBe(1);

      storage.falhas.excluir = false;
      const ok = await galeria.executarManutencao();
      expect(ok.arquivosExcluidos).toBeGreaterThanOrEqual(1);
      expect(ok.registrosRemovidos).toBeGreaterThanOrEqual(1);
      expect(storage.objetos.has(foto.chave)).toBe(false);
      expect(await connection.collection("uploads_midia").countDocuments({ _id: foto.uploadId as never })).toBe(0);
      // A foto histórica nunca é apagada pela manutenção.
      const historica = (await connection.collection("fotos_historicas").findOne({ _id: oid(ids.produtoId) }))!["chave"] as string;
      expect(storage.objetos.has(historica)).toBe(true);
    });

    it("sem foto: exclui sem gerar foto histórica; produto com foto e storage indisponível para gravar → FOTO_HISTORICA_FALHOU, nada apagado", async () => {
      const semFoto = await novoProduto(0);
      await brutos().updateOne({ _id: oid(semFoto.produtoId) }, { $set: { criadoEm: new Date(Date.now() - 8 * DIA) } });
      expect(await exclusao.excluir(semFoto.produtoId)).toBe("excluido");
      expect(await connection.collection("fotos_historicas").countDocuments({ _id: oid(semFoto.produtoId) })).toBe(0);

      const comFoto = await novoProduto(1);
      await fotoConfirmada(comFoto.produtoId, comFoto.varianteId);
      await zeradoHa(comFoto, 8);
      storage.falhas.gravar = true;
      expect((await erroDe(exclusao.excluir(comFoto.produtoId))).detalhes).toMatchObject({ motivo: "FOTO_HISTORICA_FALHOU" });
      expect(await brutos().findOne({ _id: oid(comFoto.produtoId) })).not.toBeNull();
    });

    it("A-1: alteração concorrente depois da foto → MOVIMENTACAO_CONCORRENTE; a foto gravada é apagada (ou vira órfã)", async () => {
      const ids = await novoProduto(1);
      await fotoConfirmada(ids.produtoId, ids.varianteId);
      await zeradoHa(ids, 8);
      // Simula uma operação concorrente (ex.: entrada/edição) entre a geração da foto e a transação.
      const original = repositorio.apagarSeVersaoZerada.bind(repositorio);
      const espiao = spyOn(repositorio, "apagarSeVersaoZerada").mockImplementation(async (id, versao, sessao) => {
        await brutos().updateOne({ _id: oid(id) }, { $inc: { __v: 1 } });
        return original(id, versao, sessao);
      });
      storage.falhas.excluir = true; // a remoção imediata da foto falha → órfã registrada
      try {
        const erro = await erroDe(exclusao.excluir(ids.produtoId));
        expect(erro.detalhes).toMatchObject({ motivo: "MOVIMENTACAO_CONCORRENTE" });
      } finally {
        espiao.mockRestore();
        storage.falhas.excluir = false;
      }
      expect(await brutos().findOne({ _id: oid(ids.produtoId) })).not.toBeNull();
      const registro = await connection.collection("fotos_historicas").findOne({ _id: oid(ids.produtoId) });
      expect(registro?.["chave"] ?? null).toBeNull();
      expect((registro?.["orfas"] as string[]).length).toBe(1);
      const orfa = (registro!["orfas"] as string[])[0]!;
      expect(storage.objetos.has(orfa)).toBe(true);

      // A manutenção apaga a órfã.
      const ciclo = await galeria.executarManutencao();
      expect(ciclo.fotosOrfasExcluidas).toBe(1);
      expect(storage.objetos.has(orfa)).toBe(false);
      expect((await connection.collection("fotos_historicas").findOne({ _id: oid(ids.produtoId) }))?.["orfas"]).toEqual([]);
    });

    it("venda × exclusão simultâneas: nunca exclusão com saldo nem saldo em produto apagado", async () => {
      for (let rodada = 0; rodada < 4; rodada += 1) {
        const ids = await novoProduto(1);
        await zeradoHa(ids, 8);
        const [entrada, apagado] = await Promise.allSettled([
          estoque.entrada({ produtoId: ids.produtoId, varianteId: ids.varianteId, tamanhoId: ids.tamanhoId, quantidade: 2 }, null),
          exclusao.excluir(ids.produtoId),
        ]);
        const depois = await brutos().findOne({ _id: oid(ids.produtoId) });
        if (depois) {
          expect(apagado.status).toBe("rejected");
          expect(depois["quantidadeTotal"]).toBe(2);
        } else {
          expect(entrada.status).toBe("rejected");
        }
      }
    });
  });


  // ─── Riscos 9.2/9.3 do relatório pré-release: ciclo de vida completo da foto histórica ───────────────────────────
  describe("foto histórica: chave única por tentativa, órfãs, manutenção e reconstrução (riscos 9.2/9.3)", () => {
    const historicas = () => connection.collection("fotos_historicas");
    /** Objetos de foto histórica DESTE produto presentes no storage. */
    const objetosHistoricos = (produtoId: string) => [...storage.objetos.keys()].filter((k) => k.startsWith(`historico/${produtoId}-v`));
    const efetiva = async (produtoId: string) => (await historicas().findOne({ _id: oid(produtoId) })) as { chave: string | null; url: string | null; orfas: string[]; versao: number | null } | null;

    /** Produto apto à exclusão, com foto confirmada. */
    async function aptoComFoto() {
      const ids = await novoProduto(1);
      const foto = await fotoConfirmada(ids.produtoId, ids.varianteId);
      await zeradoHa(ids, 8);
      return { ...ids, foto };
    }

    /** Uma tentativa de exclusão que falha na transação E na remoção imediata da foto: deixa uma órfã registrada. */
    async function deixarOrfa(produtoId: string): Promise<string> {
      const repoFotos = moduleRef.get(FotosHistoricasRepository);
      const espiao = spyOn(repoFotos, "registrar").mockImplementation(async () => {
        throw new Error("falha simulada do MongoDB ao registrar");
      });
      storage.falhas.excluir = true;
      try {
        await exclusao.excluir(produtoId).catch(() => undefined);
      } finally {
        espiao.mockRestore();
        storage.falhas.excluir = false;
      }
      const reg = await efetiva(produtoId);
      expect(reg?.orfas.length).toBe(1);
      return reg!.orfas[0]!;
    }

    it("1. duas tentativas concorrentes: exatamente uma efetiva; a foto da perdedora é descartada (nada sobra no storage)", async () => {
      for (let rodada = 0; rodada < 4; rodada += 1) {
        const ids = await aptoComFoto();
        const resultados = await Promise.allSettled([exclusao.excluir(ids.produtoId), exclusao.excluir(ids.produtoId)]);
        const excluidos = resultados.filter((r) => r.status === "fulfilled" && r.value === "excluido").length;
        expect(excluidos).toBe(1);
        const reg = await efetiva(ids.produtoId);
        expect(reg?.chave).toBeTruthy();
        expect(storage.objetos.has(reg!.chave!)).toBe(true);
        // A perdedora apagou a própria foto (ou a deixou registrada como órfã): nenhum objeto sem registro.
        const conhecidas = new Set([reg!.chave!, ...reg!.orfas]);
        for (const k of objetosHistoricos(ids.produtoId)) expect(conhecidas.has(k)).toBe(true);
        await galeria.executarManutencao();
        expect(objetosHistoricos(ids.produtoId)).toEqual([reg!.chave!]);
      }
    });

    it("2+3. manutenção ENTRE o upload e o commit, com uma órfã antiga de chave diferente: a órfã some, a efetiva fica", async () => {
      const ids = await aptoComFoto();
      const orfaAntiga = await deixarOrfa(ids.produtoId);
      expect(storage.objetos.has(orfaAntiga)).toBe(true);
      let chaveDaTentativa = "";
      const original = repositorio.apagarSeVersaoZerada.bind(repositorio);
      const espiao = spyOn(repositorio, "apagarSeVersaoZerada").mockImplementation(async (id, versao, sessao) => {
        // A foto desta tentativa JÁ está no storage; a transação ainda não confirmou. A manutenção roda agora.
        chaveDaTentativa = storage.gravacoes.at(-1)!.key;
        await galeria.executarManutencao();
        return original(id, versao, sessao);
      });
      try {
        expect(await exclusao.excluir(ids.produtoId)).toBe("excluido");
      } finally {
        espiao.mockRestore();
      }
      expect(chaveDaTentativa).not.toBe(orfaAntiga);
      const reg = await efetiva(ids.produtoId);
      expect(reg?.chave).toBe(chaveDaTentativa);
      expect(storage.objetos.has(chaveDaTentativa)).toBe(true);
      expect(storage.objetos.has(orfaAntiga)).toBe(false);
      expect(reg?.orfas).toEqual([]);
    });

    it("4. falha do MongoDB depois do upload: foto desta tentativa apagada; produto, galeria e uploads intactos", async () => {
      const ids = await aptoComFoto();
      const repoFotos = moduleRef.get(FotosHistoricasRepository);
      const espiao = spyOn(repoFotos, "registrar").mockImplementation(async () => {
        throw new Error("falha simulada do MongoDB");
      });
      try {
        await expect(exclusao.excluir(ids.produtoId)).rejects.toThrow("falha simulada");
      } finally {
        espiao.mockRestore();
      }
      expect(objetosHistoricos(ids.produtoId)).toEqual([]);
      expect(await brutos().findOne({ _id: oid(ids.produtoId) })).not.toBeNull();
      expect((await connection.collection("uploads_midia").findOne({ _id: ids.foto.uploadId as never }))?.["estado"]).toBe("confirmado");
      expect(storage.objetos.has(ids.foto.chave)).toBe(true);
    });

    it("5. falha do R2 ao gravar: FOTO_HISTORICA_FALHOU, nenhum objeto histórico, nada apagado", async () => {
      const ids = await aptoComFoto();
      storage.falhas.gravar = true;
      try {
        expect((await erroDe(exclusao.excluir(ids.produtoId))).detalhes).toMatchObject({ motivo: "FOTO_HISTORICA_FALHOU" });
      } finally {
        storage.falhas.gravar = false;
      }
      expect(objetosHistoricos(ids.produtoId)).toEqual([]);
      expect(await efetiva(ids.produtoId)).toBeNull();
      expect(await brutos().findOne({ _id: oid(ids.produtoId) })).not.toBeNull();
    });

    it("6+7+14. falha do R2 na limpeza da órfã: continua registrada; retentativa apaga; repetir é idempotente", async () => {
      const ids = await aptoComFoto();
      const orfa = await deixarOrfa(ids.produtoId);
      storage.falhas.excluir = true;
      try {
        const falhou = await galeria.executarManutencao();
        expect(falhou.arquivosPendentes).toBeGreaterThanOrEqual(1);
      } finally {
        storage.falhas.excluir = false;
      }
      expect((await efetiva(ids.produtoId))?.orfas).toEqual([orfa]);
      expect(storage.objetos.has(orfa)).toBe(true);
      const retentativa = await galeria.executarManutencao();
      expect(retentativa.fotosOrfasExcluidas).toBeGreaterThanOrEqual(1);
      expect(storage.objetos.has(orfa)).toBe(false);
      expect((await efetiva(ids.produtoId))?.orfas).toEqual([]);
      const antes = [...storage.objetos.keys()].sort();
      const repetida = await galeria.executarManutencao();
      expect(repetida).toEqual({ registrosRemovidos: 0, arquivosExcluidos: 0, arquivosPendentes: 0, fotosOrfasExcluidas: 0 });
      expect([...storage.objetos.keys()].sort()).toEqual(antes);
    });

    it("12. a manutenção nunca apaga a efetiva, mesmo se a chave efetiva constar como órfã (estado forjado)", async () => {
      const ids = await aptoComFoto();
      expect(await exclusao.excluir(ids.produtoId)).toBe("excluido");
      const chave = (await efetiva(ids.produtoId))!.chave!;
      await historicas().updateOne({ _id: oid(ids.produtoId) }, { $addToSet: { orfas: chave } });
      await galeria.executarManutencao();
      expect(storage.objetos.has(chave)).toBe(true);
      expect((await efetiva(ids.produtoId))?.orfas).toEqual([]);
    });

    it("8–11+13. reconstrução (mesmo _id) → foto nova → nova exclusão: chave e URL novas; a antiga vira órfã; uploads só somem depois do objeto", async () => {
      const ids = await aptoComFoto();
      const v1 = (await brutos().findOne({ _id: oid(ids.produtoId) }))!["__v"] as number;
      expect(await exclusao.excluir(ids.produtoId)).toBe("excluido");
      const primeira = (await efetiva(ids.produtoId))!;
      expect(primeira.versao).toBe(v1);
      await galeria.executarManutencao(); // apaga o original da galeria e o registro do upload

      // 8. Reconstrução (devolução depois da exclusão): mesmo _id e mesma cor/tamanho, sem galeria.
      await executarEmTransacao(connection, (sessao) =>
        repositorio.reconstruir(
          {
            _id: oid(ids.produtoId), codProduto: ids.codProduto, nome: "Reconstruído", descricao: "", categoria: "Vestidos",
            colecaoId: null, campanhaId: null, fornecedorId: null, precoVenda: 100, aquisicaoId: null,
            custo: { unitario: null, classificacao: "desconhecido", definidoEm: new Date() }, reconstruidoEm: new Date(),
            ehNovidade: false, ehPromocao: false, precoPromocional: null, quantidadeTotal: 0, estoqueZeradoEm: null, midias: [],
            variantes: [{ _id: oid(ids.varianteId), cor: "Azul", corNormalizada: "azul", codVariante: `${ids.codProduto}-AZUL`, quantidadeVariante: 0, midiaPrincipalId: null, tamanhos: [{ _id: oid(ids.tamanhoId), tamanho: "M", quantidade: 0 }] }],
          },
          sessao,
        ),
      );
      // Sem galeria: o histórico continua mostrando a foto da exclusão anterior.
      expect((await fotos.resolver([ids.produtoId])).get(ids.produtoId)).toBe(primeira.url);

      // 9. Foto nova depois da reconstrução: vale a capa atual.
      const nova = await fotoConfirmada(ids.produtoId, ids.varianteId);
      expect((await fotos.resolver([ids.produtoId])).get(ids.produtoId)).not.toBe(primeira.url);
      expect(storage.objetos.has(primeira.chave!)).toBe(true);

      // 10. Nova exclusão do reconstruído (nunca estocado depois da reconstrução: 7 dias do cadastro).
      await brutos().updateOne({ _id: oid(ids.produtoId) }, { $set: { criadoEm: new Date(Date.now() - 9 * DIA) } });
      expect(await exclusao.excluir(ids.produtoId)).toBe("excluido");
      const segunda = (await efetiva(ids.produtoId))!;

      // 11. Conteúdo novo → chave e URL novas (a anterior nunca é regravada; a CDN não serve conteúdo velho na URL viva).
      expect(segunda.chave).not.toBe(primeira.chave);
      expect(segunda.url).not.toBe(primeira.url);
      expect(segunda.orfas).toEqual([primeira.chave!]);
      expect((await fotos.resolver([ids.produtoId])).get(ids.produtoId)).toBe(segunda.url);
      expect(storage.gravacoes.filter((g) => g.key === primeira.chave).length).toBe(1); // gravada uma vez só, nunca sobrescrita

      // 13. Antes da manutenção, o upload da foto nova continua registrado (`removido`, objeto ainda no storage).
      const upload = await connection.collection("uploads_midia").findOne({ _id: nova.uploadId as never });
      expect(upload?.["estado"]).toBe("removido");
      expect(storage.objetos.has(nova.chave)).toBe(true);

      // 12/14. Manutenção: apaga a órfã (anterior) e o original novo; a efetiva fica; repetir não muda nada.
      const ciclo = await galeria.executarManutencao();
      expect(ciclo.fotosOrfasExcluidas).toBe(1);
      expect(storage.objetos.has(primeira.chave!)).toBe(false);
      expect(storage.objetos.has(segunda.chave!)).toBe(true);
      expect(storage.objetos.has(nova.chave)).toBe(false);
      expect(await connection.collection("uploads_midia").countDocuments({ _id: nova.uploadId as never })).toBe(0);
      expect(await galeria.executarManutencao()).toEqual({ registrosRemovidos: 0, arquivosExcluidos: 0, arquivosPendentes: 0, fotosOrfasExcluidas: 0 });
      expect(objetosHistoricos(ids.produtoId)).toEqual([segunda.chave!]);
    });

    it("compatibilidade: registro antigo (chave sem tentativa) vira órfã na próxima exclusão e é limpo normalmente", async () => {
      const ids = await aptoComFoto();
      const antiga = `historico/${ids.produtoId}-v1.webp`;
      storage.enviar(antiga, new Uint8Array([1, 2, 3]), "image/webp");
      await historicas().insertOne({ _id: oid(ids.produtoId), chave: antiga, url: `${BASE_PUBLICA}/${antiga}`, orfas: [] } as never);
      expect(await exclusao.excluir(ids.produtoId)).toBe("excluido");
      const reg = (await efetiva(ids.produtoId))!;
      expect(reg.chave).not.toBe(antiga);
      expect(reg.orfas).toEqual([antiga]);
      await galeria.executarManutencao();
      expect(storage.objetos.has(antiga)).toBe(false);
      expect(storage.objetos.has(reg.chave!)).toBe(true);
    });
  });

  it("exclusão em lote: solicitados, excluídos, bloqueados com motivos; repetir não duplica", async () => {
    const aptoA = await novoProduto(1);
    await zeradoHa(aptoA, 9);
    const aptoB = await novoProduto(1);
    await zeradoHa(aptoB, 9);
    const comSaldo = await novoProduto(3);
    const recente = await novoProduto(1);
    await zeradoHa(recente, 1);

    const resultado = await exclusao.excluirEmLote([aptoA.produtoId, aptoB.produtoId, comSaldo.produtoId, recente.produtoId]);
    expect(resultado.solicitados).toBe(4);
    expect(resultado.excluidos).toBe(2);
    expect(resultado.bloqueados.map((b) => [b.id, b.motivo]).sort()).toEqual(
      [
        [comSaldo.produtoId, "SALDO_POSITIVO"],
        [recente.produtoId, "PRAZO_NAO_CUMPRIDO"],
      ].sort(),
    );
    expect(resultado.bloqueados.find((b) => b.id === comSaldo.produtoId)?.codProduto).toBe(comSaldo.codProduto);

    const repetido = await exclusao.excluirEmLote([aptoA.produtoId, aptoB.produtoId]);
    expect(repetido).toMatchObject({ solicitados: 2, excluidos: 2, bloqueados: [] }); // "já excluído" conta como excluído
  });
});
