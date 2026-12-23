import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { Types, type Connection } from "mongoose";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import { EstoqueModule } from "../estoque/estoque.module.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import type { CriarProdutoDto } from "./dto/criar-produto.dto.js";
import { ProdutosModule } from "./produtos.module.js";
import { ProdutosService } from "./produtos.service.js";

/**
 * Fase 8.1 — DT-02 (idempotência de `POST /produtos`), no service, contra MongoDB real. A antiga DT-01 (exclusão
 * lógica) foi substituída pela exclusão FÍSICA (Aquisições): ver `media/exclusao-produtos.service.spec.ts`.
 */

const JWT_MODULO_DE_TESTE = JwtModule.register({ global: true, secret: "segredo-de-teste", signOptions: { expiresIn: "15m" } });

let contador = 0;
function payload(extra: Partial<CriarProdutoDto> = {}): CriarProdutoDto {
  contador += 1;
  return { nome: `Integridade 8.1 ${Date.now()}-${contador}`, categoria: "Vestidos", precoVenda: 100, ehNovidade: false, ...extra };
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
  let connection: Connection;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, ProdutosModule, EstoqueModule] }).compile();
    await moduleRef.init(); // dispara onModuleInit (espera os índices únicos parciais)
    service = moduleRef.get(ProdutosService);
    connection = moduleRef.get(getConnectionToken());
    const configuracoes = moduleRef.get(ConfiguracoesService);
    for (const cor of ["Preto", "Azul"]) await garantirItemConfiguracao(configuracoes, "cores", cor);
    for (const tamanho of ["P", "M"]) await garantirItemConfiguracao(configuracoes, "tamanhos", tamanho);
    await garantirItemConfiguracao(configuracoes, "categorias", "Vestidos");
  });

  afterAll(async () => {
    for (const colecao of ["produtos", "movimentacoes_estoque"]) await connection.collection(colecao).deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: "produto" });
    await moduleRef.close();
  });

  async function bruto(produtoId: string) {
    return connection.collection("produtos").findOne({ _id: new Types.ObjectId(produtoId) });
  }


  describe("DT-02 — idempotência de POST /produtos", () => {
    const valorDaSequencia = async () => (await connection.collection<Sequencia>("sequencias").findOne({ _id: "produto" }))?.valor ?? 0;
    const comChave = (idempotencyKey: string) => connection.collection("produtos").countDocuments({ idempotencyKey });

    it("índice único parcial de idempotencyKey existe na coleção produtos", async () => {
      const indice = (await connection.collection("produtos").indexes()).find((i) => i.name === "idempotencyKey_unico_parcial");
      expect(indice).toMatchObject({ key: { idempotencyKey: 1 }, unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } });
    });

    it("sem chave: comportamento compatível — cada chamada cria um produto novo, sem campos de idempotência", async () => {
      const corpo = payload();
      const a = await service.criar(corpo);
      const b = await service.criar(corpo);
      expect(a.id).not.toBe(b.id);
      expect(b.codProduto).not.toBe(a.codProduto);
      const brutoA = await bruto(a.id);
      expect(brutoA).not.toHaveProperty("idempotencyKey");
      expect(brutoA).not.toHaveProperty("idempotencyAssinatura");
    });

    it("mesma chave e mesmo corpo: devolve o produto ORIGINAL, sem duplicar nem consumir código", async () => {
      const chave = randomUUID();
      const corpo = payload({ idempotencyKey: chave });
      const primeiro = await service.criar(corpo);
      const sequencia = await valorDaSequencia();
      const repeticao = await service.criar(corpo);
      expect(repeticao.id).toBe(primeiro.id);
      expect(repeticao.codProduto).toBe(primeiro.codProduto);
      expect(await comChave(chave)).toBe(1);
      expect(await valorDaSequencia()).toBe(sequencia);
      // A chave e a assinatura nunca saem na resposta.
      const json = repeticao.toJSON() as unknown as Record<string, unknown>;
      expect(json).not.toHaveProperty("idempotencyKey");
      expect(json).not.toHaveProperty("idempotencyAssinatura");
    });

    it("mesmo pedido com diferenças só de normalização (espaços, ehNovidade omitido, referência vazia) é replay", async () => {
      const chave = randomUUID();
      const base = payload({ idempotencyKey: chave });
      const original = await service.criar(base);
      const equivalente: CriarProdutoDto = { ...base, nome: `  ${base.nome}  `, categoria: " Vestidos ", colecaoId: "  " };
      delete (equivalente as Partial<CriarProdutoDto>).ehNovidade;
      expect((await service.criar(equivalente)).id).toBe(original.id);
      expect(await comChave(chave)).toBe(1);
    });

    it("mesma chave e corpo DIFERENTE: 409 IDEMPOTENCY_KEY_CONFLICT, nada criado", async () => {
      const chave = randomUUID();
      const corpo = payload({ idempotencyKey: chave });
      await service.criar(corpo);
      const sequencia = await valorDaSequencia();
      const total = await connection.collection("produtos").countDocuments({});
      for (const diferente of [{ ...corpo, precoVenda: 120 }, { ...corpo, nome: `${corpo.nome} B` }, { ...corpo, ehNovidade: true }]) {
        const erro = await capturar(service.criar(diferente));
        expect(erro.ok).toBe(false);
        expect(corpoDoErro((erro as { erro: unknown }).erro)).toMatchObject({ statusCode: 409, code: "IDEMPOTENCY_KEY_CONFLICT" });
      }
      expect(await connection.collection("produtos").countDocuments({})).toBe(total);
      expect(await valorDaSequencia()).toBe(sequencia);
    });

    it("chaves distintas: operações independentes, mesmo com o mesmo corpo", async () => {
      const corpo = payload();
      const a = await service.criar({ ...corpo, idempotencyKey: randomUUID() });
      const b = await service.criar({ ...corpo, idempotencyKey: randomUUID() });
      expect(a.id).not.toBe(b.id);
    });


    it("requisições SIMULTÂNEAS com a mesma chave e o mesmo corpo: um único produto, sequência +1 (sem código queimado)", async () => {
      for (let rodada = 0; rodada < 3; rodada += 1) {
        const chave = randomUUID();
        const corpo = payload({ idempotencyKey: chave });
        const sequencia = await valorDaSequencia();
        const resultados = await Promise.all(Array.from({ length: 6 }, () => capturar(service.criar(corpo))));
        expect(resultados.every((r) => r.ok)).toBe(true);
        const ids = new Set(resultados.map((r) => (r as { valor: { id: string } }).valor.id));
        expect(ids.size).toBe(1);
        expect(await comChave(chave)).toBe(1);
        expect(await valorDaSequencia()).toBe(sequencia + 1);
      }
    });

    it("requisições simultâneas com a mesma chave e corpos DIFERENTES: um produto; as demais recebem 409", async () => {
      const chave = randomUUID();
      const base = payload({ idempotencyKey: chave });
      const resultados = await Promise.all([
        capturar(service.criar(base)),
        capturar(service.criar({ ...base, precoVenda: 130 })),
        capturar(service.criar({ ...base, precoVenda: 140 })),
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
