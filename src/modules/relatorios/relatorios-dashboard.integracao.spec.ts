import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import type { Connection } from "mongoose";
import { dataCivilNoFuso } from "../../common/utils/data-brasilia.util.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { AquisicoesModule } from "../aquisicoes/aquisicoes.module.js";
import { AquisicoesService } from "../aquisicoes/aquisicoes.service.js";
import { CaixasService } from "../caixas/caixas.service.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import { DashboardModule } from "../dashboard/dashboard.module.js";
import { DashboardService } from "../dashboard/dashboard.service.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import { VendasService } from "../vendas/vendas.service.js";
import { VendedoresService } from "../vendedores/vendedores.service.js";
import { RelatoriosModule } from "./relatorios.module.js";
import { RelatoriosService } from "./relatorios.service.js";

/**
 * Aquisições (spec v3, seção 15) — Relatórios e Dashboard sobre um cenário real: uma aquisição confirmada (custo real),
 * um estoque de abertura (custo estimado = preço ÷ 2,4) e uma venda de um item de cada. Confere cada fórmula e que
 * real, estimado, receita realizada e receita potencial nunca se misturam.
 */
const JWT_MODULO_DE_TESTE = JwtModule.register({ global: true, secret: "segredo-de-teste", signOptions: { expiresIn: "15m" } });

describe("Relatórios e Dashboard (integração — MongoDB real)", () => {
  let moduleRef: TestingModule;
  let relatorios: RelatoriosService;
  let dashboard: DashboardService;
  let connection: Connection;
  let aquisicaoId = "";
  const hoje = dataCivilNoFuso(new Date());
  const dataHoje = `${hoje.ano}-${String(hoje.mes).padStart(2, "0")}-${String(hoje.dia).padStart(2, "0")}`;

  const limpar = async () => {
    for (const colecao of ["vendas", "produtos", "aquisicoes", "movimentacoes_estoque", "caixas", "movimentos_caixa", "vendedores"]) await connection.collection(colecao).deleteMany({});
  };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, AquisicoesModule, RelatoriosModule, DashboardModule] }).compile();
    await moduleRef.init();
    relatorios = moduleRef.get(RelatoriosService);
    dashboard = moduleRef.get(DashboardService);
    connection = moduleRef.get(getConnectionToken());
    await limpar();
    const configuracoes = moduleRef.get(ConfiguracoesService, { strict: false });
    for (const cor of ["Preto", "Rosa"]) await garantirItemConfiguracao(configuracoes, "cores", cor);
    for (const tamanho of ["M", "U"]) await garantirItemConfiguracao(configuracoes, "tamanhos", tamanho);
    for (const categoria of ["Conjunto", "Blusa", "Vestido"]) await garantirItemConfiguracao(configuracoes, "categorias", categoria);

    const produtos = moduleRef.get(ProdutosService, { strict: false });
    const aquisicoes = moduleRef.get(AquisicoesService, { strict: false });
    // Aquisição SP: A (60 × 160% = 156) Preto/M ×3; B (18 → 49,90) Rosa/U ×2; operacional 800.
    const a = await produtos.criar({ nome: `Conjunto Bordado ${randomUUID()}`, categoria: "Conjunto", precoVenda: 156 });
    const b = await produtos.criar({ nome: `T-shirt Estampada ${randomUUID()}`, categoria: "Blusa", precoVenda: 49.9 });
    let aquisicao = await aquisicoes.criar({ data: dataHoje, local: "Brás", cidade: "São Paulo", uf: "SP", valorOperacional: 800, idempotencyKey: randomUUID() });
    aquisicao = await aquisicoes.definirItem(aquisicao.id, a.id, { custoUnitario: 60, modoPreco: "percentual", percentualAcrescimo: 160, combinacoes: [{ cor: "Preto", tamanho: "M", quantidade: 3 }], versao: aquisicao.__v });
    aquisicao = await aquisicoes.definirItem(aquisicao.id, b.id, { custoUnitario: 18, modoPreco: "preco", precoSugerido: 49.9, combinacoes: [{ cor: "Rosa", tamanho: "U", quantidade: 2 }], versao: aquisicao.__v });
    aquisicao = await aquisicoes.confirmar(aquisicao.id, aquisicao.__v);
    aquisicaoId = aquisicao.id;

    // Abertura: C, preço 120 → custo estimado 50; 2 peças.
    const c = await produtos.criar({ nome: `Vestido Antigo ${randomUUID()}`, categoria: "Vestido", precoVenda: 120 });
    const vc = await produtos.adicionarVariante(c.id, { cor: "Preto" });
    const vcTam = await produtos.adicionarTamanho(c.id, String(vc._id), { tamanho: "M", quantidade: 2 }, null);

    // Venda: 1 A (156) + 1 C (120) = 276.
    const pa = await produtos.obterPorId(a.id);
    const vendedor = await moduleRef.get(VendedoresService, { strict: false }).criar({ nome: "Vendedora Relatórios", telefone: "11999990001", ativo: true, senha: "senha123" });
    const caixas = moduleRef.get(CaixasService, { strict: false });
    const caixa = await caixas.abrir({ valorInicial: 0, observacao: "" });
    await moduleRef.get(VendasService, { strict: false }).criar(
      {
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [
          { produtoId: a.id, varianteId: String(pa.variantes[0]!._id), tamanhoId: String(pa.variantes[0]!.tamanhos[0]!._id), quantidade: 1 },
          { produtoId: c.id, varianteId: String(vc._id), tamanhoId: String(vcTam.tamanhos[0]!._id), quantidade: 1 },
        ],
        pagamentos: [{ forma: "DINHEIRO", valor: 276 }],
      },
      null,
    );
    await caixas.fechar(caixa.id, { valorInformado: 276 });
  });

  afterAll(async () => {
    await limpar();
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: { $in: ["produto", "aquisicao", "venda", "vendedor", "caixa"] } });
    await moduleRef.close();
  });

  it("visão geral: vendas, aquisições, estoque (real × estimado) e resultado bruto só com custo real", async () => {
    const v = await relatorios.visaoGeral();
    expect(v.vendas).toMatchObject({ quantidade: 1, pecasVendidas: 2, receitaBruta: 276, receitaLiquida: 276, ticketMedio: 276, canceladas: 0 });
    expect(v.aquisicoes).toEqual({ quantidade: 1, pecasAdquiridas: 5, mercadorias: 216, operacional: 800, desembolso: 1016 });
    expect(v.estoque).toEqual({ pecas: 5, pecasCustoReal: 4, valorCustoReal: 156, pecasCustoEstimado: 1, valorCustoEstimado: 50, pecasSemCusto: 0, valorVendaPotencial: 531.8 });
    expect(v.resultado.custoReal).toEqual({ pecas: 1, receita: 156, custo: 60, resultadoBruto: 96 });
    expect(v.resultado.custoEstimado).toEqual({ pecas: 1, receita: 120, custoEstimado: 50 });
  });

  it("por aquisição e por local: adquiridas, em estoque, vendidas, % vendido, receitas e resultado bruto", async () => {
    const r = await relatorios.aquisicoes();
    const linha = r.aquisicoes.find((a) => a.id === aquisicaoId)!;
    expect(linha).toMatchObject({
      local: "Brás",
      mercadorias: 216,
      operacional: 800,
      desembolso: 1016,
      adquiridas: 5,
      emEstoque: 4,
      vendidas: 1,
      devolvidas: 0,
      outrasSaidas: 0,
      percentualVendido: 20,
      receitaRealizada: 156,
      receitaPotencialAquisicao: 567.8,
      receitaPotencialRestante: 411.8,
      resultadoBruto: 96,
    });
    expect(r.porLocal[0]).toMatchObject({ local: "Brás", cidade: "São Paulo", uf: "SP", aquisicoes: 1, desembolso: 1016, vendidas: 1 });
  });

  it("estoque: composição e movimentações do mês por origem", async () => {
    const e = await relatorios.estoque();
    expect(e.porCategoria.map((x) => [x.rotulo, x.pecas])).toEqual(expect.arrayContaining([["Conjunto", 2], ["Blusa", 2], ["Vestido", 1]]));
    expect(e.porCategoria.find((x) => x.rotulo === "Vestido")).toMatchObject({ valorCustoReal: 0, valorCustoEstimado: 50 });
    const mesAtual = e.movimentacoesPorMes.at(-1)!;
    expect(mesAtual.entradas).toEqual({ aquisicao: 5, abertura: 2, devolucao: 0, outras: 0 });
    expect(mesAtual.saidas).toEqual({ venda: 2, ajusteAquisicao: 0, outras: 0 });
  });

  it("vendas e produtos: evolução, desempenho por categoria e giro", async () => {
    const v = await relatorios.vendas();
    expect(v.evolucao.find((p) => p.data === dataHoje)).toMatchObject({ vendas: 1, receitaBruta: 276 });
    expect(v.porCategoria.map((c) => [c.rotulo, c.pecas, c.receita]).sort()).toEqual([["Conjunto", 1, 156], ["Vestido", 1, 120]].sort());
    expect(v.vendedores[0]).toMatchObject({ nome: "Vendedora Relatórios", vendas: 1, receitaBruta: 276 });
    const p = await relatorios.produtos();
    expect(p.maiorGiro.length).toBe(2);
    expect(p.menorGiro[0]).toMatchObject({ vendidas: 0, saldo: 2 }); // a T-shirt (B) não vendeu
  });

  it("Dashboard simples: hoje, mês, estoque a custo (real × estimado), aquisições do mês e aptos à exclusão", async () => {
    const d = await dashboard.resumo();
    expect(d.vendasHoje).toEqual({ quantidade: 1, receitaBruta: 276 });
    expect(d.mes).toMatchObject({ vendas: 1, receitaBruta: 276, receitaLiquida: 276, ticketMedio: 276 });
    expect(d.estoque).toEqual({ pecas: 5, valorCustoReal: 156, valorCustoEstimado: 50, pecasSemCusto: 0 });
    expect(d.aquisicoesMes).toEqual({ quantidade: 1, pecas: 5, desembolso: 1016 });
    expect(d.aptosExclusao).toBe(0);
    expect(d.evolucao.find((p) => p.data === dataHoje)).toMatchObject({ vendas: 1, receitaBruta: 276 });
  });

  it("período inválido → 400", async () => {
    await expect(relatorios.vendas("2026-12-31", "2026-12-01")).rejects.toThrow();
    await expect(relatorios.vendas("2026-02-30")).rejects.toThrow();
  });
});
