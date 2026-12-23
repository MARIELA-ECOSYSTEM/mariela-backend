import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { Types, type Connection } from "mongoose";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import { ListarMovimentacoesQueryDto } from "./dto/listar-movimentacoes-query.dto.js";
import { EstoqueModule } from "./estoque.module.js";
import { EstoqueService } from "./estoque.service.js";

/**
 * Aquisições (spec v3, etapas 4 e 6) — ledger com snapshot e origens novas; estoque de abertura com custo congelado
 * (estimado = preço ÷ 2,4, real ou desconhecido); produto de aquisição não recebe saldo inicial; contadores do ledger.
 */
const JWT_MODULO_DE_TESTE = JwtModule.register({ global: true, secret: "segredo-de-teste", signOptions: { expiresIn: "15m" } });

describe("Estoque — lote, abertura e ledger com snapshot (MongoDB real)", () => {
  let moduleRef: TestingModule;
  let estoque: EstoqueService;
  let produtos: ProdutosService;
  let connection: Connection;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, EstoqueModule] }).compile();
    await moduleRef.init();
    estoque = moduleRef.get(EstoqueService);
    produtos = moduleRef.get(ProdutosService);
    connection = moduleRef.get(getConnectionToken());
    const configuracoes = moduleRef.get(ConfiguracoesService);
    await garantirItemConfiguracao(configuracoes, "cores", "Preto");
    for (const tamanho of ["P", "M"]) await garantirItemConfiguracao(configuracoes, "tamanhos", tamanho);
    await garantirItemConfiguracao(configuracoes, "categorias", "Vestidos");
  });

  afterAll(async () => {
    for (const colecao of ["produtos", "movimentacoes_estoque"]) await connection.collection(colecao).deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: "produto" });
    await moduleRef.close();
  });

  async function produtoComCor(precoVenda = 120) {
    const produto = await produtos.criar({ nome: `Abertura ${randomUUID()}`, categoria: "Vestidos", precoVenda });
    const varianteId = String((await produtos.adicionarVariante(produto.id, { cor: "Preto" }))._id);
    return { produtoId: produto.id, codProduto: produto.codProduto, nome: produto.nome, varianteId };
  }

  const custo = async (produtoId: string) => {
    const p = await produtos.obterPorId(produtoId);
    return { unitario: p.custo.unitario, classificacao: p.custo.classificacao, definido: p.custo.definidoEm instanceof Date };
  };

  describe("abertura (produto sem aquisição)", () => {
    it("1ª entrada sem escolha: custo ESTIMADO = preço ÷ 2,4 (120 → 50), congelado; ledger `abertura` com snapshot", async () => {
      const { produtoId, codProduto, nome, varianteId } = await produtoComCor(120);
      expect(await custo(produtoId)).toEqual({ unitario: null, classificacao: "desconhecido", definido: false });

      await produtos.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 3 }, null);
      expect(await custo(produtoId)).toEqual({ unitario: 50, classificacao: "estimado", definido: true });

      const linhas = await connection.collection("movimentacoes_estoque").find({ produtoId: new Types.ObjectId(produtoId) }).toArray();
      expect(linhas).toHaveLength(1);
      expect(linhas[0]).toMatchObject({ origem: "abertura", tipo: "entrada", quantidade: 3, codProduto, nomeProduto: nome, cor: "Preto", tamanho: "M", aquisicaoId: null });

      // Mudar o preço depois não mexe no custo congelado; nova entrada também não.
      await produtos.definirPrecoVenda(produtoId, { precoVenda: 240 });
      await produtos.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 1 }, null);
      expect(await custo(produtoId)).toEqual({ unitario: 50, classificacao: "estimado", definido: true });
    });

    it("estimado arredonda meio-para-cima em centavos (49,90 → 20,79)", async () => {
      const { produtoId, varianteId } = await produtoComCor(49.9);
      await produtos.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 1 }, null);
      expect((await custo(produtoId)).unitario).toBe(20.79);
    });

    it("custo REAL informado na 1ª entrada", async () => {
      const { produtoId, varianteId } = await produtoComCor();
      await produtos.adicionarTamanhos(produtoId, varianteId, { tamanhos: [{ tamanho: "P", quantidade: 2 }], custoAbertura: { modo: "real", unitario: 42.5 } }, null);
      expect(await custo(produtoId)).toEqual({ unitario: 42.5, classificacao: "real", definido: true });
    });

    it("'não estimar' deixa DESCONHECIDO e não reestima nas próximas entradas", async () => {
      const { produtoId, varianteId } = await produtoComCor();
      await produtos.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 1, custoAbertura: { modo: "desconhecido" } }, null);
      await produtos.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 1 }, null);
      expect(await custo(produtoId)).toEqual({ unitario: null, classificacao: "desconhecido", definido: true });
    });

    it("modo real sem valor → 400, nada gravado", async () => {
      const { produtoId, varianteId } = await produtoComCor();
      await expect(produtos.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 1, custoAbertura: { modo: "real" } }, null)).rejects.toThrow(
        ApiException,
      );
      expect((await produtos.obterPorId(produtoId)).quantidadeTotal).toBe(0);
      expect(await connection.collection("movimentacoes_estoque").countDocuments({ produtoId: new Types.ObjectId(produtoId) })).toBe(0);
    });

    it("entrada manual (módulo Estoque) também congela o custo da abertura na 1ª vez", async () => {
      const { produtoId, varianteId } = await produtoComCor(60);
      await estoque.entrada({ produtoId, varianteId, tamanho: "M", quantidade: 2 }, null);
      expect(await custo(produtoId)).toEqual({ unitario: 25, classificacao: "estimado", definido: true });
    });
  });

  it("produto de AQUISIÇÃO não recebe saldo inicial pelo cadastro de tamanho (422); quantidade 0 é aceita", async () => {
    const { produtoId, varianteId } = await produtoComCor();
    await connection.collection("produtos").updateOne({ _id: new Types.ObjectId(produtoId) }, { $set: { aquisicaoId: new Types.ObjectId() } });
    await expect(produtos.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 2 }, null)).rejects.toThrow("pertence a uma aquisição");
    await expect(produtos.adicionarTamanhos(produtoId, varianteId, { tamanhos: [{ tamanho: "P", quantidade: 1 }] }, null)).rejects.toThrow(
      "pertence a uma aquisição",
    );
    const variante = await produtos.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 0 }, null);
    expect(variante.tamanhos.map((t) => t.quantidade)).toEqual([0]);
    expect((await custo(produtoId)).classificacao).toBe("desconhecido");
  });

  it("listagem de movimentações devolve o snapshot e filtra por origem (abertura inclui o antigo `cadastro`)", async () => {
    const { produtoId, codProduto, varianteId } = await produtoComCor();
    const variante = await produtos.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 4 }, null);
    const tamanhoId = String(variante.tamanhos[0]!._id);
    await estoque.saida({ produtoId, varianteId, tamanhoId, quantidade: 1, motivo: "Avaria" }, null);
    // Linha antiga (anterior às Aquisições): origem `cadastro`, sem snapshot.
    await connection.collection("movimentacoes_estoque").insertOne({
      produtoId: new Types.ObjectId(produtoId), varianteId, tamanhoId, tipo: "entrada", quantidade: 1, saldoResultante: 1,
      motivo: null, usuarioId: null, origem: "cadastro", vendaId: null, criadoEm: new Date("2020-01-01T12:00:00Z"),
    });

    const todas = await estoque.listarMovimentacoes(Object.assign(new ListarMovimentacoesQueryDto(), { produtoId }));
    expect(todas.data).toHaveLength(3);
    const saida = todas.data.find((m) => m.tipo === "saida")!;
    expect(saida).toMatchObject({ origem: "manual", codProduto, cor: "Preto", tamanho: "M", aquisicaoId: null });
    const antiga = todas.data.find((m) => m.origem === "cadastro")!;
    expect(antiga).toMatchObject({ codProduto: null, nomeProduto: null, cor: null, tamanho: null });

    const aberturas = await estoque.listarMovimentacoes(Object.assign(new ListarMovimentacoesQueryDto(), { produtoId, origem: "abertura" }));
    expect(aberturas.data.map((m) => m.origem).sort()).toEqual(["abertura", "cadastro"]);
  });

  it("contadores do produto: adquirida (abertura), outras saídas, disponível e situação", async () => {
    const { produtoId, varianteId } = await produtoComCor();
    const variante = await produtos.adicionarTamanhos(produtoId, varianteId, { tamanhos: [{ tamanho: "P", quantidade: 2 }, { tamanho: "M", quantidade: 3 }] }, null);
    const tamanhoM = String(variante.tamanhos.find((t) => t.tamanho === "M")!._id);
    await estoque.saida({ produtoId, varianteId, tamanhoId: tamanhoM, quantidade: 3, motivo: "Perda" }, null);

    const contadores = await estoque.contadoresDoProduto(produtoId);
    expect(contadores.totais).toMatchObject({ adquirida: 5, outrasSaidas: 3, disponivel: 2, esperado: 2, situacao: "parcialmente_vendido" });
    const tamanhos = contadores.variantes[0]!.tamanhos;
    expect(tamanhos.find((t) => t.tamanho === "P")).toMatchObject({ adquirida: 2, disponivel: 2, situacao: "em_estoque" });
    expect(tamanhos.find((t) => t.tamanho === "M")).toMatchObject({ adquirida: 3, outrasSaidas: 3, disponivel: 0, situacao: "zerado" });
  });
});
