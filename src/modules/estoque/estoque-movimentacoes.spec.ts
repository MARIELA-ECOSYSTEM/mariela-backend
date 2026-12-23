import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken, getModelToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { Types, type Connection, type Model } from "mongoose";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import { ListarMovimentacoesQueryDto } from "./dto/listar-movimentacoes-query.dto.js";
import { EstoqueModule } from "./estoque.module.js";
import { EstoqueService } from "./estoque.service.js";
import { MovimentacaoEstoque, type MovimentacaoEstoqueDocument } from "./schemas/movimentacao-estoque.schema.js";

/**
 * Fase 8.1 (F-05) — `EstoqueService.listarMovimentacoes`: leitura do ledger com filtros, período em Brasília,
 * paginação estável e índices. Linhas "históricas" são inseridas direto na coleção (com `criadoEm` controlado e em
 * anos distantes), só para os testes de período/ordem — nunca há escrita pelo endpoint.
 */

const JWT_MODULO_DE_TESTE = JwtModule.register({ global: true, secret: "segredo-de-teste", signOptions: { expiresIn: "15m" } });

function query(extra: Partial<ListarMovimentacoesQueryDto> = {}): ListarMovimentacoesQueryDto {
  return Object.assign(new ListarMovimentacoesQueryDto(), extra);
}

describe("EstoqueService.listarMovimentacoes (MongoDB real)", () => {
  let moduleRef: TestingModule;
  let estoque: EstoqueService;
  let produtos: ProdutosService;
  let modelo: Model<MovimentacaoEstoqueDocument>;
  let connection: Connection;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, EstoqueModule] }).compile();
    await moduleRef.init();
    estoque = moduleRef.get(EstoqueService);
    produtos = moduleRef.get(ProdutosService);
    modelo = moduleRef.get(getModelToken(MovimentacaoEstoque.name));
    connection = moduleRef.get(getConnectionToken());
    const configuracoes = moduleRef.get(ConfiguracoesService);
    for (const cor of ["Preto", "Azul"]) await garantirItemConfiguracao(configuracoes, "cores", cor);
    for (const tamanho of ["P", "M"]) await garantirItemConfiguracao(configuracoes, "tamanhos", tamanho);
    await garantirItemConfiguracao(configuracoes, "categorias", "Vestidos");
    await modelo.init();
  });

  afterAll(async () => {
    for (const colecao of ["produtos", "movimentacoes_estoque"]) await connection.collection(colecao).deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: "produto" });
    await moduleRef.close();
  });

  /** Produto com 2 cores × 2 tamanhos e saldo inicial 0 (sem ledger); devolve os ids. */
  async function produtoComGrade() {
    const produto = await produtos.criar({ nome: `Mov 8.1 ${Date.now()}-${randomUUID()}`, categoria: "Vestidos", precoVenda: 20 });
    const grade: Record<string, { varianteId: string; tamanhoId: string }> = {};
    for (const cor of ["Preto", "Azul"]) {
      const varianteId = String((await produtos.adicionarVariante(produto.id, { cor }))._id);
      for (const tamanho of ["P", "M"]) {
        const variante = await produtos.adicionarTamanho(produto.id, varianteId, { tamanho, quantidade: 0 }, null);
        grade[`${cor}-${tamanho}`] = { varianteId, tamanhoId: String(variante.tamanhos.find((t) => t.tamanho === tamanho)!._id) };
      }
    }
    return { produtoId: produto.id, grade };
  }

  /** Linha histórica inserida direto (criadoEm controlado). */
  async function linhaHistorica(extra: Record<string, unknown>) {
    const linha = {
      _id: new Types.ObjectId(),
      produtoId: new Types.ObjectId(),
      varianteId: new Types.ObjectId().toHexString(),
      tamanhoId: new Types.ObjectId().toHexString(),
      tipo: "entrada",
      quantidade: 1,
      saldoResultante: 1,
      motivo: null,
      usuarioId: null,
      origem: "manual",
      vendaId: null,
      criadoEm: new Date("2001-01-01T12:00:00Z"),
      ...extra,
    };
    await connection.collection("movimentacoes_estoque").insertOne(linha);
    return linha;
  }

  it("filtro por produto: linhas do produto, mais recentes primeiro, contrato exato (sem campos internos de idempotência)", async () => {
    const { produtoId, grade } = await produtoComGrade();
    const pm = grade["Preto-M"]!;
    await estoque.entrada({ produtoId, ...pm, quantidade: 5, idempotencyKey: randomUUID() }, "admin-1");
    await estoque.saida({ produtoId, ...pm, quantidade: 2, motivo: "Avaria" }, "admin-2");
    const pagina = await estoque.listarMovimentacoes(query({ produtoId }));
    expect(pagina.meta).toEqual({ total: 2, page: 1, limit: 20, totalPages: 1 });
    expect(pagina.data.map((m) => [m.tipo, m.quantidade, m.saldoResultante])).toEqual([
      ["saida", 2, 3],
      ["entrada", 5, 5],
    ]);
    const [saida, entrada] = pagina.data;
    expect(Object.keys(saida!).sort()).toEqual(
      ["aquisicaoId", "codProduto", "cor", "criadoEm", "id", "motivo", "nomeProduto", "origem", "produtoId", "quantidade", "saldoResultante", "tamanho", "tamanhoId", "tipo", "usuarioId", "vendaId", "varianteId"].sort(),
    );
    expect(saida).toMatchObject({ produtoId, varianteId: pm.varianteId, tamanhoId: pm.tamanhoId, motivo: "Avaria", usuarioId: "admin-2", origem: "manual", vendaId: null });
    expect(entrada).toMatchObject({ motivo: null, usuarioId: "admin-1" });
    expect(JSON.stringify(pagina)).not.toContain("idempotency");
    expect(Date.parse(saida!.criadoEm)).toBeGreaterThanOrEqual(Date.parse(entrada!.criadoEm));
  });

  it("filtros por variante, tamanho e tipo (combinados com E)", async () => {
    const { produtoId, grade } = await produtoComGrade();
    await estoque.entrada({ produtoId, ...grade["Preto-P"]!, quantidade: 1 }, null);
    await estoque.entrada({ produtoId, ...grade["Preto-M"]!, quantidade: 2 }, null);
    await estoque.entrada({ produtoId, ...grade["Azul-M"]!, quantidade: 3 }, null);
    await estoque.saida({ produtoId, ...grade["Azul-M"]!, quantidade: 1, motivo: "Troca" }, null);

    const preto = await estoque.listarMovimentacoes(query({ produtoId, varianteId: grade["Preto-P"]!.varianteId }));
    expect(preto.data.map((m) => m.quantidade).sort()).toEqual([1, 2]);
    const azulM = await estoque.listarMovimentacoes(query({ produtoId, tamanhoId: grade["Azul-M"]!.tamanhoId }));
    expect(azulM.data.map((m) => m.tipo)).toEqual(["saida", "entrada"]);
    const saidas = await estoque.listarMovimentacoes(query({ produtoId, tipo: "saida" }));
    expect(saidas.meta.total).toBe(1);
    expect(saidas.data[0]).toMatchObject({ tipo: "saida", motivo: "Troca" });
    const combinado = await estoque.listarMovimentacoes(query({ varianteId: grade["Azul-M"]!.varianteId, tamanhoId: grade["Azul-M"]!.tamanhoId, tipo: "entrada" }));
    expect(combinado.data.map((m) => m.quantidade)).toEqual([3]);
    // Produto sem movimentação: lista vazia (filtro, não 404).
    expect((await estoque.listarMovimentacoes(query({ produtoId: new Types.ObjectId().toHexString() }))).meta.total).toBe(0);
  });

  it("período: de/ate são dias civis de Brasília, inclusivos (limites 03:00 UTC)", async () => {
    const produtoId = new Types.ObjectId();
    const linhas = await Promise.all(
      ["2001-03-10T02:59:59.999Z", "2001-03-10T03:00:00.000Z", "2001-03-11T02:59:59.999Z", "2001-03-11T03:00:00.000Z"].map((iso) =>
        linhaHistorica({ produtoId, criadoEm: new Date(iso) }),
      ),
    );
    const ids = (lista: { id: string }[]) => lista.map((m) => m.id);
    const [antes, inicio, fim, depois] = linhas.map((l) => String(l._id));
    const dia10 = await estoque.listarMovimentacoes(query({ produtoId: String(produtoId), de: "2001-03-10", ate: "2001-03-10" }));
    expect(ids(dia10.data)).toEqual([fim, inicio]);
    const aPartirDe11 = await estoque.listarMovimentacoes(query({ produtoId: String(produtoId), de: "2001-03-11" }));
    expect(ids(aPartirDe11.data)).toEqual([depois]);
    const ate09 = await estoque.listarMovimentacoes(query({ produtoId: String(produtoId), ate: "2001-03-09" }));
    expect(ids(ate09.data)).toEqual([antes]);
  });

  it("paginação estável: ordem por criadoEm desc e, no empate, por _id desc; páginas sem sobreposição", async () => {
    const produtoId = new Types.ObjectId();
    const mesmoInstante = new Date("2002-06-15T15:00:00Z");
    const criadas = [];
    for (let i = 0; i < 4; i += 1) criadas.push(await linhaHistorica({ produtoId, criadoEm: mesmoInstante, quantidade: i + 1 }));
    criadas.push(await linhaHistorica({ produtoId, criadoEm: new Date("2002-06-16T15:00:00Z"), quantidade: 99 }));
    const esperado = [criadas[4]!, ...criadas.slice(0, 4).sort((a, b) => (String(b._id) > String(a._id) ? 1 : -1))].map((l) => String(l._id));

    const paginas = [];
    for (let page = 1; page <= 3; page += 1) paginas.push(await estoque.listarMovimentacoes(query({ produtoId: String(produtoId), page, limit: 2 })));
    expect(paginas.map((p) => p.data.length)).toEqual([2, 2, 1]);
    expect(paginas[0]!.meta).toEqual({ total: 5, page: 1, limit: 2, totalPages: 3 });
    expect(paginas.flatMap((p) => p.data.map((m) => m.id))).toEqual(esperado);
    expect((await estoque.listarMovimentacoes(query({ produtoId: String(produtoId), page: 4, limit: 2 }))).data).toEqual([]);
  });

  it("registro antigo sem origem/motivo/usuário/venda: origem 'manual' e nulos — nada inventado nem reconstruído", async () => {
    const produtoId = new Types.ObjectId();
    const { _id } = await linhaHistorica({ produtoId, criadoEm: new Date("2003-01-01T12:00:00Z") });
    await connection.collection("movimentacoes_estoque").updateOne({ _id }, { $unset: { origem: "", motivo: "", usuarioId: "", vendaId: "" } });
    const [linha] = (await estoque.listarMovimentacoes(query({ produtoId: String(produtoId) }))).data;
    expect(linha).toMatchObject({ id: String(_id), origem: "manual", motivo: null, usuarioId: null, vendaId: null });
  });

  it("somente leitura: o ledger não muda (mesmos documentos antes e depois de várias consultas)", async () => {
    const antes = await connection.collection("movimentacoes_estoque").find({}).sort({ _id: 1 }).toArray();
    await estoque.listarMovimentacoes(query({}));
    await estoque.listarMovimentacoes(query({ tipo: "entrada", de: "2000-01-01", ate: "2030-12-31", page: 2, limit: 1 }));
    const depois = await connection.collection("movimentacoes_estoque").find({}).sort({ _id: 1 }).toArray();
    expect(depois).toEqual(antes);
  });

  it("validação no service: data inexistente (400 no campo) e ate anterior a de (400 em ate)", async () => {
    for (const [campo, valor] of [["de", "2026-02-30"], ["ate", "2026-13-01"], ["de", "2026-04-31"]] as const) {
      const erro = await estoque.listarMovimentacoes(query({ [campo]: valor })).catch((e: unknown) => e);
      expect(erro).toBeInstanceOf(ApiException);
      expect((erro as ApiException).getStatus()).toBe(400);
      expect((erro as ApiException).errors).toEqual([{ field: campo, message: "Data inexistente." }]);
    }
    const invertido = await estoque.listarMovimentacoes(query({ de: "2026-05-02", ate: "2026-05-01" })).catch((e: unknown) => e);
    expect((invertido as ApiException).errors[0]?.field).toBe("ate");
    // 29/02 em ano bissexto é data válida.
    expect((await estoque.listarMovimentacoes(query({ de: "2028-02-29", ate: "2028-02-29" }))).meta.total).toBe(0);
  });

  it("índices: filtro por produto e listagem geral usam índice já na ordem pedida (sem SORT em memória)", async () => {
    const nomes = (await connection.collection("movimentacoes_estoque").indexes()).map((i) => i.name);
    expect(nomes).toEqual(expect.arrayContaining(["criadoEm_id_desc", "produtoId_criadoEm_id_desc", "idempotencyKey_unico_parcial"]));
    /** Só o plano VENCEDOR (os rejeitados podem ter SORT e não importam). */
    const plano = async (filtro: Record<string, unknown>) => {
      const bruto = (await modelo.find(filtro).sort({ criadoEm: -1, _id: -1 }).limit(20).explain("queryPlanner")) as unknown;
      const explicacao = (Array.isArray(bruto) ? bruto[0] : bruto) as { queryPlanner: { winningPlan: unknown } };
      return JSON.stringify(explicacao.queryPlanner.winningPlan);
    };
    const porProduto = await plano({ produtoId: new Types.ObjectId() });
    expect(porProduto).toContain("produtoId_criadoEm_id_desc");
    expect(porProduto).not.toContain('"stage":"SORT"');
    const geral = await plano({});
    expect(geral).toContain("criadoEm_id_desc");
    expect(geral).not.toContain('"stage":"SORT"');
  });
});
