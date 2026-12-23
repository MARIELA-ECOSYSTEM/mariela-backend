import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import type { Connection } from "mongoose";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { executarEmTransacao } from "../../database/transacao.util.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import type { Configuracao } from "../configuracoes/schemas/configuracao.schema.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import type { CriarProdutoDto } from "./dto/criar-produto.dto.js";
import { ProdutosModule } from "./produtos.module.js";
import { ProdutosService } from "./produtos.service.js";

/**
 * Aquisições (spec v3, etapa 3) — produto como LOTE: sem custo único nem margem no cadastro; custo do lote classificado;
 * aplicação explícita de preço; criação de cor dentro de uma transação externa (base da confirmação da aquisição).
 */
const JWT_MODULO_DE_TESTE = JwtModule.register({ global: true, secret: "segredo-de-teste", signOptions: { expiresIn: "15m" } });

const custoDe = (produto: { custo: { unitario: number | null; classificacao: string } }) => ({
  unitario: produto.custo.unitario,
  classificacao: produto.custo.classificacao,
});

let contador = 0;
function payload(extra: Partial<CriarProdutoDto> = {}): CriarProdutoDto {
  contador += 1;
  return { nome: `Lote ${contador} ${Date.now()}`, categoria: "Vestidos", precoVenda: 100, ehNovidade: false, ...extra };
}

describe("Produto como lote (integração — MongoDB real)", () => {
  let moduleRef: TestingModule;
  let service: ProdutosService;
  let connection: Connection;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, ProdutosModule] }).compile();
    service = moduleRef.get(ProdutosService);
    connection = moduleRef.get(getConnectionToken());
    const configuracoes = moduleRef.get(ConfiguracoesService);
    await garantirItemConfiguracao(configuracoes, "categorias", "Vestidos");
    for (const cor of ["Preto", "Laranja"]) await garantirItemConfiguracao(configuracoes, "cores", cor);
  });

  afterAll(async () => {
    await connection.collection("produtos").deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({});
    await connection.collection<Configuracao>("configuracoes").deleteMany({});
    await moduleRef.close();
  });

  it("produto novo nasce sem aquisição, com custo desconhecido, sem precoCusto nem margemLucro", async () => {
    const produto = await service.criar(payload());
    expect(produto.aquisicaoId).toBeNull();
    expect(custoDe(produto)).toEqual({ unitario: null, classificacao: "desconhecido" });
    expect(produto.reconstruidoEm).toBeNull();
    const json = JSON.stringify(produto.toJSON());
    expect(json).not.toContain("precoCusto");
    expect(json).not.toContain("margemLucro");
    const bruto = await connection.collection("produtos").findOne({ _id: produto._id });
    expect(bruto).not.toHaveProperty("precoCusto");
    expect(bruto).not.toHaveProperty("margemLucro");
  });

  it("o PUT do cadastro não altera o custo do lote", async () => {
    const produto = await service.criar(payload());
    await connection.collection("produtos").updateOne({ _id: produto._id }, { $set: { custo: { unitario: 60, classificacao: "real" } } });
    const atualizado = await service.atualizar(produto.id, { nome: produto.nome, categoria: "Vestidos", precoVenda: 120, ehNovidade: false });
    expect(atualizado.precoVenda).toBe(120);
    expect(custoDe(atualizado)).toEqual({ unitario: 60, classificacao: "real" });
  });

  describe("definirPrecoVenda (ação explícita)", () => {
    it("aplica o preço informado e mantém o restante do cadastro", async () => {
      const produto = await service.criar(payload({ precoVenda: 120 }));
      const atualizado = await service.definirPrecoVenda(produto.id, { precoVenda: 156 });
      expect(atualizado.precoVenda).toBe(156);
      expect(atualizado.nome).toBe(produto.nome);
      expect(custoDe(atualizado)).toEqual(custoDe(produto));
    });

    it("recusa preço menor ou igual ao promocional ativo", async () => {
      const produto = await service.criar(payload({ precoVenda: 100 }));
      await service.definirPromocao(produto.id, { ehPromocao: true, precoPromocional: 80 });
      await expect(service.definirPrecoVenda(produto.id, { precoVenda: 80 })).rejects.toThrow(ApiException);
      expect((await service.obterPorId(produto.id)).precoVenda).toBe(100);
    });

    it("produto inexistente → 404", async () => {
      await expect(service.definirPrecoVenda("6b2aa577975d461ef20e70df", { precoVenda: 10 })).rejects.toThrow("Produto não encontrado.");
    });
  });

  describe("adicionarVariante dentro de uma transação externa", () => {
    it("rollback da transação desfaz a cor criada", async () => {
      const produto = await service.criar(payload());
      await expect(
        executarEmTransacao(connection, async (sessao) => {
          await service.adicionarVariante(produto.id, { cor: "Laranja" }, sessao);
          throw new Error("falha simulada depois de criar a cor");
        }),
      ).rejects.toThrow("falha simulada depois de criar a cor");
      expect((await service.obterPorId(produto.id)).variantes).toHaveLength(0);
    });

    it("commit grava a cor", async () => {
      const produto = await service.criar(payload());
      await executarEmTransacao(connection, (sessao) => service.adicionarVariante(produto.id, { cor: "Preto" }, sessao));
      const variantes = (await service.obterPorId(produto.id)).variantes;
      expect(variantes.map((v) => v.cor)).toEqual(["Preto"]);
    });
  });
});
