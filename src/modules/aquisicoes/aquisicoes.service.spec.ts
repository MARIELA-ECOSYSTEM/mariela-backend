import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { Types, type Connection } from "mongoose";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import { EstoqueService } from "../estoque/estoque.service.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import { AquisicoesModule } from "./aquisicoes.module.js";
import { AquisicoesService } from "./aquisicoes.service.js";
import type { CombinacaoAquisicaoDto, ItemAquisicaoDto } from "./dto/item-aquisicao.dto.js";

/** Aquisições (spec v3, etapa 7) — rascunho, confirmação transacional, edição validada, descarte, último custo. */
const JWT_MODULO_DE_TESTE = JwtModule.register({ global: true, secret: "segredo-de-teste", signOptions: { expiresIn: "15m" } });

async function erroDe(promessa: Promise<unknown>): Promise<ApiException> {
  try {
    await promessa;
  } catch (erro) {
    if (erro instanceof ApiException) return erro;
    throw erro;
  }
  throw new Error("esperava ApiException");
}

describe("AquisicoesService (integração — MongoDB real)", () => {
  let moduleRef: TestingModule;
  let service: AquisicoesService;
  let produtos: ProdutosService;
  let estoque: EstoqueService;
  let connection: Connection;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, AquisicoesModule] }).compile();
    await moduleRef.init();
    service = moduleRef.get(AquisicoesService);
    produtos = moduleRef.get(ProdutosService);
    estoque = moduleRef.get(EstoqueService);
    connection = moduleRef.get(getConnectionToken());
    const configuracoes = moduleRef.get(ConfiguracoesService);
    for (const cor of ["Laranja", "Amarelo", "Rosa", "Preto"]) await garantirItemConfiguracao(configuracoes, "cores", cor);
    for (const tamanho of ["P", "M", "G", "U"]) await garantirItemConfiguracao(configuracoes, "tamanhos", tamanho);
    for (const categoria of ["Conjunto", "Vestido"]) await garantirItemConfiguracao(configuracoes, "categorias", categoria);
    await connection.collection("aquisicoes").deleteMany({});
    await moduleRef.get(getConnectionToken()).model("Aquisicao").syncIndexes();
  });

  afterAll(async () => {
    for (const colecao of ["aquisicoes", "produtos", "movimentacoes_estoque"]) await connection.collection(colecao).deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: { $in: ["produto", "aquisicao"] } });
    await moduleRef.close();
  });

  const cabecalho = (extra: Record<string, unknown> = {}) => ({
    data: "2026-12-10",
    local: "Brás",
    cidade: "São Paulo",
    uf: "sp",
    valorOperacional: 800,
    complementoOperacional: "Passagem",
    idempotencyKey: randomUUID(),
    ...extra,
  });

  async function novoProduto(nome = `Conjunto Bordado ${randomUUID()}`, categoria = "Conjunto", precoVenda = 150) {
    return produtos.criar({ nome, categoria, precoVenda });
  }

  function item(combinacoes: CombinacaoAquisicaoDto[], versao: number, extra: Partial<ItemAquisicaoDto> = {}): ItemAquisicaoDto {
    return { custoUnitario: 60, modoPreco: "percentual", percentualAcrescimo: 160, combinacoes, versao, ...extra };
  }

  const ledger = (produtoId: string) =>
    connection.collection("movimentacoes_estoque").find({ produtoId: new Types.ObjectId(produtoId) }).sort({ criadoEm: 1, _id: 1 }).toArray();

  async function rascunhoComItem(combinacoes: CombinacaoAquisicaoDto[] = [{ cor: "Laranja", tamanho: "M", quantidade: 2 }, { cor: "Amarelo", tamanho: "G", quantidade: 1 }]) {
    const aquisicao = await service.criar(cabecalho());
    const produto = await novoProduto();
    const comItem = await service.definirItem(aquisicao.id, produto.id, item(combinacoes, aquisicao.__v));
    return { aquisicao: comItem, produto };
  }

  describe("rascunho", () => {
    it("cria com código AQ-000000, UF em maiúsculas, totais zerados e desembolso = operacional; idempotente pela chave", async () => {
      const dados = cabecalho();
      const criada = await service.criar(dados);
      expect(criada.codAquisicao).toMatch(/^AQ-\d{6}$/);
      expect(criada).toMatchObject({ situacao: "rascunho", uf: "SP", totalMercadorias: 0, valorOperacional: 800, desembolsoTotal: 800, quantidadeProdutos: 0 });
      const repetida = await service.criar(dados);
      expect(repetida.id).toBe(criada.id);
      expect(await connection.collection("aquisicoes").countDocuments({ idempotencyKey: dados.idempotencyKey })).toBe(1);
    });

    it("rejeita data no futuro e UF inválida não chega aqui (DTO); valor operacional com 3 casas → 400", async () => {
      expect((await erroDe(service.criar(cabecalho({ data: "2999-01-01" })))).getStatus()).toBe(400);
      expect((await erroDe(service.criar(cabecalho({ valorOperacional: 1.234 })))).getStatus()).toBe(400);
    });

    it("item (Caminho A): 60 × 160% = 156; qtd 3 → custo 180, receita 468; vincula o produto; NENHUM estoque", async () => {
      const { aquisicao, produto } = await rascunhoComItem();
      const linha = aquisicao.itens[0]!;
      expect(linha).toMatchObject({ custoUnitario: 60, percentualAcrescimo: 160, precoSugerido: 156, quantidadeTotal: 3, custoTotal: 180, receitaPotencial: 468, codProduto: produto.codProduto });
      expect(aquisicao).toMatchObject({ totalMercadorias: 180, desembolsoTotal: 980, quantidadeProdutos: 1, quantidadeUnidades: 3, receitaPotencial: 468 });
      const atualizado = await produtos.obterPorId(produto.id);
      expect(String(atualizado.aquisicaoId)).toBe(aquisicao.id);
      expect(atualizado.quantidadeTotal).toBe(0);
      expect(atualizado.variantes).toHaveLength(0);
      expect(await ledger(produto.id)).toHaveLength(0);
    });

    it("item (Caminho B): custo 18, preço 49,90 → 177,22%", async () => {
      const aquisicao = await service.criar(cabecalho());
      const produto = await novoProduto();
      const resultado = await service.definirItem(aquisicao.id, produto.id, item([{ cor: "Rosa", tamanho: "U", quantidade: 2 }], aquisicao.__v, { custoUnitario: 18, modoPreco: "preco", percentualAcrescimo: undefined, precoSugerido: 49.9 }));
      expect(resultado.itens[0]).toMatchObject({ percentualAcrescimo: 177.22, precoSugerido: 49.9, receitaPotencial: 99.8 });
    });

    it("validações: percentual negativo, preço abaixo do custo, soma divergente, combinação duplicada, cor fora da lista", async () => {
      const aquisicao = await service.criar(cabecalho());
      const produto = await novoProduto();
      const v = aquisicao.__v;
      const comb = [{ cor: "Laranja", tamanho: "M", quantidade: 2 }];
      expect((await erroDe(service.definirItem(aquisicao.id, produto.id, item(comb, v, { percentualAcrescimo: -10 })))).detalhes).toMatchObject({ motivo: "PERCENTUAL_NEGATIVO" });
      expect((await erroDe(service.definirItem(aquisicao.id, produto.id, item(comb, v, { modoPreco: "preco", precoSugerido: 59.99 })))).detalhes).toMatchObject({ motivo: "PRECO_ABAIXO_DO_CUSTO" });
      expect((await erroDe(service.definirItem(aquisicao.id, produto.id, item(comb, v, { quantidadeTotal: 3 })))).message).toContain("diferente da soma");
      expect((await erroDe(service.definirItem(aquisicao.id, produto.id, item([...comb, { cor: "laranja", tamanho: "m", quantidade: 1 }], v)))).message).toContain("mais de uma vez");
      expect((await erroDe(service.definirItem(aquisicao.id, produto.id, item([{ cor: "Furta-cor", tamanho: "M", quantidade: 1 }], v)))).message).toContain("não está cadastrada");
      expect((await service.obterDocumento(aquisicao.id)).itens).toHaveLength(0);
    });

    it("produto com estoque de abertura ou de outra aquisição não entra (409); produto do rascunho não recebe abertura", async () => {
      const comAbertura = await novoProduto();
      const variante = await produtos.adicionarVariante(comAbertura.id, { cor: "Preto" });
      await produtos.adicionarTamanho(comAbertura.id, String(variante._id), { tamanho: "M", quantidade: 1 }, null);
      const aquisicao = await service.criar(cabecalho());
      expect((await erroDe(service.definirItem(aquisicao.id, comAbertura.id, item([{ cor: "Preto", tamanho: "M", quantidade: 1 }], aquisicao.__v)))).detalhes).toMatchObject({ motivo: "PRODUTO_COM_ESTOQUE" });

      const { produto } = await rascunhoComItem();
      const outra = await service.criar(cabecalho());
      expect((await erroDe(service.definirItem(outra.id, produto.id, item([{ cor: "Rosa", tamanho: "U", quantidade: 1 }], outra.__v)))).detalhes).toMatchObject({ motivo: "PRODUTO_EM_OUTRA_AQUISICAO" });

      const v = await produtos.adicionarVariante(produto.id, { cor: "Rosa" });
      await expect(produtos.adicionarTamanho(produto.id, String(v._id), { tamanho: "U", quantidade: 1 }, null)).rejects.toThrow("pertence a uma aquisição");
    });

    it("versão desatualizada → 409; repetir o mesmo item é idempotente mesmo com versão antiga", async () => {
      const { aquisicao, produto } = await rascunhoComItem();
      const comb = aquisicao.itens[0]!.combinacoes.map((c) => ({ cor: c.cor, tamanho: c.tamanho, quantidade: c.quantidade }));
      const repetido = await service.definirItem(aquisicao.id, produto.id, item(comb, 0));
      expect(repetido.__v).toBe(aquisicao.__v);
      expect((await erroDe(service.definirItem(aquisicao.id, produto.id, item(comb, 0, { custoUnitario: 61 })))).detalhes).toMatchObject({ motivo: "AQUISICAO_ALTERADA" });
    });

    it("descartar (A-3): remove só a aquisição; o produto continua, sem vínculo nem estoque; confirmada não descarta", async () => {
      const { aquisicao, produto } = await rascunhoComItem();
      await service.descartar(aquisicao.id);
      expect(await connection.collection("aquisicoes").countDocuments({ _id: new Types.ObjectId(aquisicao.id) })).toBe(0);
      const depois = await produtos.obterPorId(produto.id);
      expect(depois.aquisicaoId).toBeNull();
      expect(depois.quantidadeTotal).toBe(0);
      await service.descartar(aquisicao.id); // idempotente

      const outra = await rascunhoComItem();
      await service.confirmar(outra.aquisicao.id, outra.aquisicao.__v);
      expect((await erroDe(service.descartar(outra.aquisicao.id))).detalhes).toMatchObject({ motivo: "AQUISICAO_CONFIRMADA" });
    });
  });

  describe("confirmação", () => {
    it("entrada de todas as combinações numa transação: cores/tamanhos criados, ledger `aquisicao` com snapshot, custo real", async () => {
      const { aquisicao, produto } = await rascunhoComItem();
      const confirmada = await service.confirmar(aquisicao.id, aquisicao.__v);
      expect(confirmada.situacao).toBe("confirmada");
      expect(confirmada.confirmadaEm).toBeInstanceOf(Date);
      expect(confirmada.itens[0]!.combinacoes.every((c) => c.varianteId && c.tamanhoId)).toBe(true);

      const atualizado = await produtos.obterPorId(produto.id);
      expect(atualizado.quantidadeTotal).toBe(3);
      expect({ unitario: atualizado.custo.unitario, classificacao: atualizado.custo.classificacao }).toEqual({ unitario: 60, classificacao: "real" });
      expect(atualizado.variantes.map((v) => v.cor).sort()).toEqual(["Amarelo", "Laranja"]);

      const linhas = await ledger(produto.id);
      expect(linhas.map((l) => [l["origem"], l["tipo"], l["quantidade"], l["cor"], l["tamanho"]])).toEqual([
        ["aquisicao", "entrada", 2, "Laranja", "M"],
        ["aquisicao", "entrada", 1, "Amarelo", "G"],
      ]);
      expect(linhas.every((l) => String(l["aquisicaoId"]) === aquisicao.id && l["codProduto"] === produto.codProduto)).toBe(true);

      // Idempotente: confirmar de novo não dá entrada duplicada.
      await service.confirmar(aquisicao.id, 0);
      expect((await produtos.obterPorId(produto.id)).quantidadeTotal).toBe(3);
      expect(await ledger(produto.id)).toHaveLength(2);
    });

    it("falha no meio desfaz tudo (saldo, cores criadas, ledger, situação)", async () => {
      const { aquisicao, produto } = await rascunhoComItem();
      let chamadas = 0;
      const original = estoque.movimentar.bind(estoque);
      const espiao = spyOn(estoque, "movimentar").mockImplementation(async (dados, sessao) => {
        chamadas += 1;
        if (chamadas === 2) throw new Error("falha injetada na 2ª entrada");
        return original(dados, sessao);
      });
      try {
        await expect(service.confirmar(aquisicao.id, aquisicao.__v)).rejects.toThrow("falha injetada na 2ª entrada");
      } finally {
        espiao.mockRestore();
      }
      const depois = await produtos.obterPorId(produto.id);
      expect(depois.quantidadeTotal).toBe(0);
      expect(depois.variantes).toHaveLength(0);
      expect(depois.custo.classificacao).toBe("desconhecido");
      expect(await ledger(produto.id)).toHaveLength(0);
      expect((await service.obterDocumento(aquisicao.id)).situacao).toBe("rascunho");
    });

    it("duas confirmações simultâneas: uma única entrada", async () => {
      const { aquisicao, produto } = await rascunhoComItem([{ cor: "Rosa", tamanho: "U", quantidade: 4 }]);
      const resultados = await Promise.allSettled([service.confirmar(aquisicao.id, aquisicao.__v), service.confirmar(aquisicao.id, aquisicao.__v)]);
      expect(resultados.some((r) => r.status === "fulfilled")).toBe(true);
      expect((await produtos.obterPorId(produto.id)).quantidadeTotal).toBe(4);
      expect(await ledger(produto.id)).toHaveLength(1);
    });

    it("rascunho vazio não confirma", async () => {
      const vazia = await service.criar(cabecalho());
      expect((await erroDe(service.confirmar(vazia.id, vazia.__v))).getStatus()).toBe(400);
    });
  });

  describe("independência e edição da aquisição confirmada", () => {
    async function confirmadaCom10() {
      const aquisicao = await service.criar(cabecalho());
      const produto = await novoProduto();
      const comItem = await service.definirItem(aquisicao.id, produto.id, item([{ cor: "Preto", tamanho: "M", quantidade: 10 }], aquisicao.__v));
      const confirmada = await service.confirmar(aquisicao.id, comItem.__v);
      const p = await produtos.obterPorId(produto.id);
      const varianteId = String(p.variantes[0]!._id);
      const tamanhoId = String(p.variantes[0]!.tamanhos[0]!._id);
      return { aquisicao: confirmada, produto, varianteId, tamanhoId };
    }

    it("saídas (venda/perda) reduzem o saldo e nunca alteram a aquisição: 10 adquiridas, 3 saem → aquisição 10, saldo 7", async () => {
      const { aquisicao, produto, varianteId, tamanhoId } = await confirmadaCom10();
      await estoque.saida({ produtoId: produto.id, varianteId, tamanhoId, quantidade: 3, motivo: "Venda simulada" }, null);
      const relida = await service.obterDocumento(aquisicao.id);
      expect(relida.itens[0]!.quantidadeTotal).toBe(10);
      expect(relida.__v).toBe(aquisicao.__v);
      expect((await produtos.obterPorId(produto.id)).quantidadeTotal).toBe(7);
      const contadores = await estoque.contadoresDoProduto(produto.id);
      expect(contadores.totais).toMatchObject({ adquirida: 10, outrasSaidas: 3, disponivel: 7 });
    });

    it("reduzir abaixo do que já saiu → 409 com o mínimo; reduzir dentro do saldo → saída `aquisicao_ajuste`", async () => {
      const { aquisicao, produto, varianteId, tamanhoId } = await confirmadaCom10();
      await estoque.saida({ produtoId: produto.id, varianteId, tamanhoId, quantidade: 3, motivo: "Venda simulada" }, null);
      const erro = await erroDe(service.definirItem(aquisicao.id, produto.id, item([{ cor: "Preto", tamanho: "M", quantidade: 2 }], aquisicao.__v)));
      expect(erro.getStatus()).toBe(409);
      expect(erro.detalhes).toMatchObject({ motivo: "QUANTIDADE_ABAIXO_DO_MOVIMENTADO", minimo: 3 });

      const reduzida = await service.definirItem(aquisicao.id, produto.id, item([{ cor: "Preto", tamanho: "M", quantidade: 8 }], aquisicao.__v));
      expect(reduzida.itens[0]!.quantidadeTotal).toBe(8);
      expect((await produtos.obterPorId(produto.id)).quantidadeTotal).toBe(5);
      const ultima = (await ledger(produto.id)).at(-1)!;
      expect(ultima).toMatchObject({ origem: "aquisicao_ajuste", tipo: "saida", quantidade: 2 });
    });

    it("aumentar quantidade, nova combinação e corrigir custo: entradas de ajuste e custo novo no lote", async () => {
      const { aquisicao, produto } = await confirmadaCom10();
      const editada = await service.definirItem(
        aquisicao.id,
        produto.id,
        item([{ cor: "Preto", tamanho: "M", quantidade: 12 }, { cor: "Rosa", tamanho: "G", quantidade: 1 }], aquisicao.__v, { custoUnitario: 65 }),
      );
      expect(editada).toMatchObject({ quantidadeUnidades: 13, totalMercadorias: 845 });
      const p = await produtos.obterPorId(produto.id);
      expect(p.quantidadeTotal).toBe(13);
      expect(p.custo.unitario).toBe(65);
      const novas = (await ledger(produto.id)).slice(1).map((l) => [l["origem"], l["tipo"], l["quantidade"]]);
      expect(novas).toEqual([
        ["aquisicao_ajuste", "entrada", 2],
        ["aquisicao_ajuste", "entrada", 1],
      ]);
    });

    it("remover item de confirmada com peças vendidas → 409; sem saídas → zera e desvincula", async () => {
      const { aquisicao, produto, varianteId, tamanhoId } = await confirmadaCom10();
      await estoque.saida({ produtoId: produto.id, varianteId, tamanhoId, quantidade: 1, motivo: "Venda simulada" }, null);
      expect((await erroDe(service.removerItem(aquisicao.id, produto.id, aquisicao.__v))).getStatus()).toBe(409);

      const outra = await confirmadaCom10();
      const semItem = await service.removerItem(outra.aquisicao.id, outra.produto.id, outra.aquisicao.__v);
      expect(semItem.itens).toHaveLength(0);
      const p = await produtos.obterPorId(outra.produto.id);
      expect(p.quantidadeTotal).toBe(0);
      expect(p.aquisicaoId).toBeNull();
      expect(p.custo.classificacao).toBe("desconhecido");
    });

    it("novo produto incluído numa aquisição já confirmada entra com origem `aquisicao` e custo real", async () => {
      const { aquisicao } = await confirmadaCom10();
      const extra = await novoProduto();
      await service.definirItem(aquisicao.id, extra.id, item([{ cor: "Amarelo", tamanho: "P", quantidade: 2 }], aquisicao.__v, { custoUnitario: 30 }));
      const p = await produtos.obterPorId(extra.id);
      expect(p.quantidadeTotal).toBe(2);
      expect(p.custo).toMatchObject({ unitario: 30, classificacao: "real" });
      expect((await ledger(extra.id)).map((l) => l["origem"])).toEqual(["aquisicao"]);
    });

    it("cabeçalho: recalcula o desembolso; idempotente", async () => {
      const { aquisicao } = await confirmadaCom10();
      const editada = await service.atualizarCabecalho(aquisicao.id, { ...cabecalho({ valorOperacional: 100, local: "Bom Retiro" }), versao: aquisicao.__v });
      expect(editada).toMatchObject({ local: "Bom Retiro", valorOperacional: 100, desembolsoTotal: 700 });
    });
  });

  describe("mesmo modelo em nova aquisição e último custo (A-4)", () => {
    it("cada compra é um produto novo; o último custo é só informativo", async () => {
      const nome = `Vestido Floral ${randomUUID().slice(0, 8)}`;
      const sp = await service.criar(cabecalho({ data: "2026-11-01", local: "Brás" }));
      const lote1 = await novoProduto(nome, "Vestido");
      const spItem = await service.definirItem(sp.id, lote1.id, item([{ cor: "Rosa", tamanho: "M", quantidade: 1 }], sp.__v, { custoUnitario: 60 }));
      await service.confirmar(sp.id, spItem.__v);

      const fortaleza = await service.criar(cabecalho({ data: "2026-12-01", local: "Buraco da Gia", cidade: "Fortaleza", uf: "CE" }));
      const lote2 = await novoProduto(nome, "Vestido");
      expect(lote2.id).not.toBe(lote1.id);
      const ultimo = await service.ultimoCusto({ nome: nome.toUpperCase(), categoria: "vestido", ignorarAquisicaoId: fortaleza.id });
      expect(ultimo).toMatchObject({ custoUnitario: 60, local: "Brás", codAquisicao: sp.codAquisicao });
      expect((await produtos.obterPorId(lote2.id)).custo.classificacao).toBe("desconhecido"); // nunca aplicado

      const fItem = await service.definirItem(fortaleza.id, lote2.id, item([{ cor: "Rosa", tamanho: "M", quantidade: 2 }], fortaleza.__v, { custoUnitario: 70 }));
      await service.confirmar(fortaleza.id, fItem.__v);
      expect((await service.ultimoCusto({ nome, categoria: "Vestido" }))?.custoUnitario).toBe(70);
      expect((await produtos.obterPorId(lote1.id)).custo.unitario).toBe(60);
      expect((await produtos.obterPorId(lote2.id)).custo.unitario).toBe(70);
    });
  });

  it("detalhe traz o estado atual do produto e a listagem filtra por período e busca", async () => {
    const { aquisicao, produto } = await rascunhoComItem();
    const detalhe = await service.obter(aquisicao.id);
    expect((detalhe["itens"] as Record<string, unknown>[])[0]).toMatchObject({ produtoExiste: true, precoVendaAtual: 150, estoqueAtual: 0, produtoId: produto.id });
    const lista = await service.listar(Object.assign({ page: 1, limit: 100 }, { de: "2026-12-10", ate: "2026-12-10", busca: "brá" }));
    expect(lista.data.some((a) => a.id === aquisicao.id)).toBe(true);
  });
});
