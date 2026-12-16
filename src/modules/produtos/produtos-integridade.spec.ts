import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { Types, type Connection } from "mongoose";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { liberarTudo, novoPonto } from "../../test-utils/barreira.util.js";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import { EstoqueModule } from "../estoque/estoque.module.js";
import { EstoqueService } from "../estoque/estoque.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import type { CriarProdutoDto } from "./dto/criar-produto.dto.js";
import { ProdutosModule } from "./produtos.module.js";
import { ProdutosRepository } from "./produtos.repository.js";
import { ProdutosService } from "./produtos.service.js";

/**
 * Fase 8.1 — DT-01 (exclusão de produto com estoque: 409 `PRODUCT_HAS_STOCK`) e DT-02 (idempotência de
 * `POST /produtos`), no service, contra MongoDB real (replica set: a criação com chave e as entradas são transacionais).
 */

const JWT_MODULO_DE_TESTE = JwtModule.register({ global: true, secret: "segredo-de-teste", signOptions: { expiresIn: "15m" } });

let contador = 0;
function payload(extra: Partial<CriarProdutoDto> = {}): CriarProdutoDto {
  contador += 1;
  return { nome: `Integridade 8.1 ${Date.now()}-${contador}`, categoria: "Vestidos", precoCusto: 50, precoVenda: 100, ehNovidade: false, ...extra };
}

type Resultado = { ok: true; valor: unknown } | { ok: false; erro: unknown };
const capturar = (operacao: Promise<unknown>): Promise<Resultado> =>
  operacao.then(
    (valor): Resultado => ({ ok: true, valor }),
    (erro: unknown): Resultado => ({ ok: false, erro }),
  );

function corpoDoErro(erro: unknown): { statusCode: number; code: string; message: string; errors: { field: string; message: string }[] } {
  expect(erro).toBeInstanceOf(ApiException);
  return (erro as ApiException).getResponse() as never;
}

describe("Fase 8.1 — integridade de produtos (MongoDB real)", () => {
  let moduleRef: TestingModule;
  let service: ProdutosService;
  let repositorio: ProdutosRepository;
  let estoque: EstoqueService;
  let connection: Connection;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, ProdutosModule, EstoqueModule] }).compile();
    await moduleRef.init(); // dispara onModuleInit (espera os índices únicos parciais)
    service = moduleRef.get(ProdutosService);
    repositorio = moduleRef.get(ProdutosRepository);
    estoque = moduleRef.get(EstoqueService);
    connection = moduleRef.get(getConnectionToken());
    const configuracoes = moduleRef.get(ConfiguracoesService);
    for (const cor of ["Preto", "Azul"]) await garantirItemConfiguracao(configuracoes, "cores", cor);
    for (const tamanho of ["P", "M"]) await garantirItemConfiguracao(configuracoes, "tamanhos", tamanho);
    await garantirItemConfiguracao(configuracoes, "categorias", "Vestidos");
  });

  afterAll(async () => {
    for (const colecao of ["produtos", "eventos_produto", "movimentacoes_estoque"]) await connection.collection(colecao).deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: "produto" });
    await moduleRef.close();
  });

  /** Produto com uma variante e os tamanhos pedidos (saldo inicial pela regra oficial, com ledger). */
  async function produtoComSaldos(saldos: Record<string, number>, cores = ["Preto"]) {
    const produto = await service.criar(payload(), null);
    const tamanhos: { varianteId: string; tamanhoId: string; tamanho: string }[] = [];
    for (const cor of cores) {
      const varianteId = String((await service.adicionarVariante(produto.id, { cor }, null))._id);
      for (const [tamanho, quantidade] of Object.entries(saldos)) {
        const variante = await service.adicionarTamanho(produto.id, varianteId, { tamanho, quantidade }, null);
        tamanhos.push({ varianteId, tamanho, tamanhoId: String(variante.tamanhos.find((t) => t.tamanho === tamanho)!._id) });
      }
    }
    return { produtoId: produto.id, tamanhos };
  }

  async function bruto(produtoId: string) {
    return connection.collection("produtos").findOne({ _id: new Types.ObjectId(produtoId) });
  }

  async function eventos(produtoId: string, tipo: string) {
    return connection.collection("eventos_produto").countDocuments({ produtoId: new Types.ObjectId(produtoId), tipo });
  }

  describe("DT-01 — DELETE de produto com estoque", () => {
    it("produto sem estoque (sem variantes ou com tamanhos zerados) continua sendo excluído logicamente", async () => {
      const semVariantes = await service.criar(payload(), null);
      await service.excluir(semVariantes.id, "admin-1");
      expect((await bruto(semVariantes.id))?.["excluidoEm"]).toBeInstanceOf(Date);

      const zerado = await produtoComSaldos({ M: 0 });
      await service.excluir(zerado.produtoId, "admin-1");
      expect((await bruto(zerado.produtoId))?.["excluidoEm"]).toBeInstanceOf(Date);
      expect(await eventos(zerado.produtoId, "produto.excluido")).toBe(1);
    });

    it("saldo positivo em UM tamanho: 409 PRODUCT_HAS_STOCK, campo produtoId, nada alterado", async () => {
      const { produtoId } = await produtoComSaldos({ M: 3 });
      const antes = await bruto(produtoId);
      const erro = await capturar(service.excluir(produtoId, "admin-1"));
      expect(erro.ok).toBe(false);
      const corpo = corpoDoErro((erro as { erro: unknown }).erro);
      expect(corpo).toMatchObject({ statusCode: 409, code: "PRODUCT_HAS_STOCK" });
      expect(corpo.errors).toEqual([{ field: "produtoId", message: corpo.message }]);
      expect(corpo.message).toContain("3 peça(s)");
      expect(corpo.message).not.toContain(produtoId); // nenhum dado interno na mensagem
      // Nenhuma alteração parcial: documento idêntico (inclusive versão e atualizadoEm) e nenhum evento de exclusão.
      expect(await bruto(produtoId)).toEqual(antes);
      expect(await eventos(produtoId, "produto.excluido")).toBe(0);
    });

    it("saldo positivo em MAIS DE UM tamanho e em mais de uma cor: soma as peças, nada alterado", async () => {
      const { produtoId } = await produtoComSaldos({ P: 2, M: 3 }, ["Preto", "Azul"]);
      const antes = await bruto(produtoId);
      const erro = await capturar(service.excluir(produtoId, null));
      const corpo = corpoDoErro((erro as { erro: unknown }).erro);
      expect(corpo.code).toBe("PRODUCT_HAS_STOCK");
      expect(corpo.message).toContain("10 peça(s)");
      expect(await bruto(produtoId)).toEqual(antes);
    });

    it("estoque zerado por saída oficial (com motivo): exclusão permitida, ledger preservado", async () => {
      const { produtoId, tamanhos } = await produtoComSaldos({ M: 2 });
      const [m] = tamanhos;
      await estoque.saida({ produtoId, varianteId: m!.varianteId, tamanhoId: m!.tamanhoId, quantidade: 2, motivo: "Baixa para exclusão" }, "admin-1");
      await service.excluir(produtoId, "admin-1");
      const depois = await bruto(produtoId);
      expect(depois?.["excluidoEm"]).toBeInstanceOf(Date);
      expect(await connection.collection("movimentacoes_estoque").countDocuments({ produtoId: new Types.ObjectId(produtoId) })).toBe(2);
    });

    it("estoque negativo (só por dado inconsistente — o schema recusa gravar): exclusão recusada, nada alterado", async () => {
      const { produtoId } = await produtoComSaldos({ M: 0 });
      await connection.collection("produtos").updateOne({ _id: new Types.ObjectId(produtoId) }, { $set: { "variantes.0.tamanhos.0.quantidade": -2 } });
      const antes = await bruto(produtoId);
      const erro = await capturar(service.excluir(produtoId, null));
      const corpo = corpoDoErro((erro as { erro: unknown }).erro);
      expect(corpo).toMatchObject({ statusCode: 409, code: "PRODUCT_HAS_STOCK" });
      expect(corpo.message).toContain("inconsistente");
      expect(await bruto(produtoId)).toEqual(antes);
    });

    it("regras existentes intactas: o sistema não grava saldo negativo (saída acima do saldo é recusada)", async () => {
      const { produtoId, tamanhos } = await produtoComSaldos({ M: 1 });
      const [m] = tamanhos;
      await expect(estoque.saida({ produtoId, varianteId: m!.varianteId, tamanhoId: m!.tamanhoId, quantidade: 2, motivo: "acima" }, null)).rejects.toBeInstanceOf(
        ApiException,
      );
      expect((await bruto(produtoId))?.["variantes"][0].tamanhos[0].quantidade).toBe(1);
    });

    /** Pausa a N-ésima leitura de produto (depois de ler, antes de devolver), repassando a sessão da transação. */
    function pausarLeitura(numero: number) {
      const ponto = novoPonto();
      const original = repositorio.encontrarPorIdOuFalhar.bind(repositorio);
      let leituras = 0;
      const espiao = spyOn(repositorio, "encontrarPorIdOuFalhar").mockImplementation(async (...args: Parameters<ProdutosRepository["encontrarPorIdOuFalhar"]>) => {
        leituras += 1;
        const produto = await original(...args);
        if (leituras === numero) {
          ponto.chegou.liberar();
          await ponto.liberacao.promessa;
        }
        return produto;
      });
      return { ponto, espiao, leituras: () => leituras };
    }

    it("concorrência: exclusão lê saldo 0 e para; uma ENTRADA confirma; a exclusão é refeita e recusada (409)", async () => {
      const { produtoId, tamanhos } = await produtoComSaldos({ M: 0 });
      const [m] = tamanhos;
      const { ponto, espiao, leituras } = pausarLeitura(1);
      try {
        const exclusao = capturar(service.excluir(produtoId, null));
        await ponto.chegou.promessa; // a exclusão leu a versão com saldo 0 e está parada antes do save()
        await estoque.entrada({ produtoId, varianteId: m!.varianteId, tamanhoId: m!.tamanhoId, quantidade: 3 }, null);
        ponto.liberacao.liberar();
        const resultado = await exclusao;
        expect(resultado.ok).toBe(false);
        expect(corpoDoErro((resultado as { erro: unknown }).erro).code).toBe("PRODUCT_HAS_STOCK");
        expect(leituras()).toBeGreaterThanOrEqual(3); // leitura parada + leitura da entrada + releitura após VersionError
      } finally {
        liberarTudo(ponto);
        espiao.mockRestore();
      }
      const depois = await bruto(produtoId);
      expect(depois?.["excluidoEm"]).toBeNull();
      expect(depois?.["variantes"][0].tamanhos[0].quantidade).toBe(3);
      expect(await eventos(produtoId, "produto.excluido")).toBe(0);
    });

    it("concorrência: ENTRADA lê e para; a exclusão confirma; a entrada é refeita e não encontra o produto (404) — sem saldo nem ledger", async () => {
      const { produtoId, tamanhos } = await produtoComSaldos({ M: 0 });
      const [m] = tamanhos;
      const ledgerAntes = await connection.collection("movimentacoes_estoque").countDocuments({ produtoId: new Types.ObjectId(produtoId) });
      const { ponto, espiao } = pausarLeitura(1);
      try {
        const entrada = capturar(estoque.entrada({ produtoId, varianteId: m!.varianteId, tamanhoId: m!.tamanhoId, quantidade: 4 }, null));
        await ponto.chegou.promessa; // a entrada leu (dentro da transação) e está parada antes do save()
        await service.excluir(produtoId, null);
        ponto.liberacao.liberar();
        const resultado = await entrada;
        expect(resultado.ok).toBe(false);
        expect(((resultado as { erro: unknown }).erro as ApiException).getStatus()).toBe(404);
      } finally {
        liberarTudo(ponto);
        espiao.mockRestore();
      }
      const depois = await bruto(produtoId);
      expect(depois?.["excluidoEm"]).toBeInstanceOf(Date);
      expect(depois?.["variantes"][0].tamanhos[0].quantidade).toBe(0);
      expect(await connection.collection("movimentacoes_estoque").countDocuments({ produtoId: new Types.ObjectId(produtoId) })).toBe(ledgerAntes);
    });

    it("concorrência sem barreira: entradas e exclusões simultâneas nunca deixam produto excluído com saldo", async () => {
      for (let rodada = 0; rodada < 6; rodada += 1) {
        const { produtoId, tamanhos } = await produtoComSaldos({ M: 0 });
        const [m] = tamanhos;
        const [entrada, exclusao] = await Promise.all([
          capturar(estoque.entrada({ produtoId, varianteId: m!.varianteId, tamanhoId: m!.tamanhoId, quantidade: 2 }, null)),
          capturar(service.excluir(produtoId, null)),
        ]);
        const depois = await bruto(produtoId);
        const saldo = depois?.["variantes"][0].tamanhos[0].quantidade as number;
        if (depois?.["excluidoEm"]) {
          expect(saldo).toBe(0);
          expect(entrada.ok).toBe(false);
        } else {
          expect(saldo).toBe(2);
          expect(exclusao.ok).toBe(false);
          expect(corpoDoErro((exclusao as { erro: unknown }).erro).code).toBe("PRODUCT_HAS_STOCK");
        }
        expect(entrada.ok !== exclusao.ok).toBe(true); // exatamente uma das duas venceu
      }
    });
  });

  describe("DT-02 — idempotência de POST /produtos", () => {
    const valorDaSequencia = async () => (await connection.collection<Sequencia>("sequencias").findOne({ _id: "produto" }))?.valor ?? 0;
    const comChave = (idempotencyKey: string) => connection.collection("produtos").countDocuments({ idempotencyKey });

    it("índice único parcial de idempotencyKey existe na coleção produtos", async () => {
      const indice = (await connection.collection("produtos").indexes()).find((i) => i.name === "idempotencyKey_unico_parcial");
      expect(indice).toMatchObject({ key: { idempotencyKey: 1 }, unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } });
    });

    it("sem chave: comportamento compatível — cada chamada cria um produto novo, sem campos de idempotência", async () => {
      const corpo = payload();
      const a = await service.criar(corpo, null);
      const b = await service.criar(corpo, null);
      expect(a.id).not.toBe(b.id);
      expect(b.codProduto).not.toBe(a.codProduto);
      const brutoA = await bruto(a.id);
      expect(brutoA).not.toHaveProperty("idempotencyKey");
      expect(brutoA).not.toHaveProperty("idempotencyAssinatura");
    });

    it("mesma chave e mesmo corpo: devolve o produto ORIGINAL, sem duplicar nem consumir código", async () => {
      const chave = randomUUID();
      const corpo = payload({ idempotencyKey: chave });
      const primeiro = await service.criar(corpo, "admin-1");
      const sequencia = await valorDaSequencia();
      const repeticao = await service.criar(corpo, "admin-2");
      expect(repeticao.id).toBe(primeiro.id);
      expect(repeticao.codProduto).toBe(primeiro.codProduto);
      expect(await comChave(chave)).toBe(1);
      expect(await valorDaSequencia()).toBe(sequencia);
      expect(await eventos(primeiro.id, "produto.criado")).toBe(1);
      // A chave e a assinatura nunca saem na resposta.
      const json = repeticao.toJSON() as unknown as Record<string, unknown>;
      expect(json).not.toHaveProperty("idempotencyKey");
      expect(json).not.toHaveProperty("idempotencyAssinatura");
    });

    it("mesmo pedido com diferenças só de normalização (espaços, ehNovidade omitido, referência vazia) é replay", async () => {
      const chave = randomUUID();
      const base = payload({ idempotencyKey: chave });
      const original = await service.criar(base, null);
      const equivalente: CriarProdutoDto = { ...base, nome: `  ${base.nome}  `, categoria: " Vestidos ", colecaoId: "  " };
      delete (equivalente as Partial<CriarProdutoDto>).ehNovidade;
      expect((await service.criar(equivalente, null)).id).toBe(original.id);
      expect(await comChave(chave)).toBe(1);
    });

    it("mesma chave e corpo DIFERENTE: 409 IDEMPOTENCY_KEY_CONFLICT, nada criado", async () => {
      const chave = randomUUID();
      const corpo = payload({ idempotencyKey: chave });
      await service.criar(corpo, null);
      const sequencia = await valorDaSequencia();
      const total = await connection.collection("produtos").countDocuments({});
      for (const diferente of [{ ...corpo, precoVenda: 120 }, { ...corpo, nome: `${corpo.nome} B` }, { ...corpo, ehNovidade: true }]) {
        const erro = await capturar(service.criar(diferente, null));
        expect(erro.ok).toBe(false);
        expect(corpoDoErro((erro as { erro: unknown }).erro)).toMatchObject({ statusCode: 409, code: "IDEMPOTENCY_KEY_CONFLICT" });
      }
      expect(await connection.collection("produtos").countDocuments({})).toBe(total);
      expect(await valorDaSequencia()).toBe(sequencia);
    });

    it("chaves distintas: operações independentes, mesmo com o mesmo corpo", async () => {
      const corpo = payload();
      const a = await service.criar({ ...corpo, idempotencyKey: randomUUID() }, null);
      const b = await service.criar({ ...corpo, idempotencyKey: randomUUID() }, null);
      expect(a.id).not.toBe(b.id);
    });

    it("chave de produto já EXCLUÍDO: 409 IDEMPOTENCY_KEY_CONFLICT (não recria, não ressuscita)", async () => {
      const chave = randomUUID();
      const corpo = payload({ idempotencyKey: chave });
      const criado = await service.criar(corpo, null);
      await service.excluir(criado.id, null);
      const erro = await capturar(service.criar(corpo, null));
      expect(corpoDoErro((erro as { erro: unknown }).erro)).toMatchObject({ statusCode: 409, code: "IDEMPOTENCY_KEY_CONFLICT" });
      expect(await comChave(chave)).toBe(1);
      expect((await bruto(criado.id))?.["excluidoEm"]).toBeInstanceOf(Date);
    });

    it("requisições SIMULTÂNEAS com a mesma chave e o mesmo corpo: um único produto, sequência +1 (sem código queimado)", async () => {
      for (let rodada = 0; rodada < 3; rodada += 1) {
        const chave = randomUUID();
        const corpo = payload({ idempotencyKey: chave });
        const sequencia = await valorDaSequencia();
        const resultados = await Promise.all(Array.from({ length: 6 }, () => capturar(service.criar(corpo, null))));
        expect(resultados.every((r) => r.ok)).toBe(true);
        const ids = new Set(resultados.map((r) => (r as { valor: { id: string } }).valor.id));
        expect(ids.size).toBe(1);
        expect(await comChave(chave)).toBe(1);
        expect(await valorDaSequencia()).toBe(sequencia + 1);
        expect(await eventos([...ids][0]!, "produto.criado")).toBe(1);
      }
    });

    it("requisições simultâneas com a mesma chave e corpos DIFERENTES: um produto; as demais recebem 409", async () => {
      const chave = randomUUID();
      const base = payload({ idempotencyKey: chave });
      const resultados = await Promise.all([
        capturar(service.criar(base, null)),
        capturar(service.criar({ ...base, precoVenda: 130 }, null)),
        capturar(service.criar({ ...base, precoVenda: 140 }, null)),
      ]);
      expect(await comChave(chave)).toBe(1);
      const sucessos = resultados.filter((r) => r.ok);
      expect(sucessos).toHaveLength(1);
      for (const falha of resultados.filter((r) => !r.ok)) {
        expect(corpoDoErro((falha as { erro: unknown }).erro).code).toBe("IDEMPOTENCY_KEY_CONFLICT");
      }
    });
  });
});
