import { expect } from "bun:test";
import { descreverBarreiraAdmin } from "../../test-utils/barreira-admin-http.util.js";

/** Aquisições — barreira ADMIN (401 sem token / token inválido; 200 com ADMIN) e forma das respostas de cada aba. */
for (const [rota, chaves] of [
  ["/relatorios/visao-geral", ["aquisicoes", "estoque", "periodo", "resultado", "vendas"]],
  ["/relatorios/aquisicoes", ["aquisicoes", "periodo", "porLocal", "totais"]],
  ["/relatorios/estoque", ["estoque", "movimentacoesPorMes", "porCategoria", "porCor", "porTamanho"]],
  ["/relatorios/vendas", ["evolucao", "periodo", "porCategoria", "porProduto", "resultado", "resumo", "vendedores"]],
  ["/relatorios/produtos", ["maiorGiro", "menorGiro", "periodo", "porCategoria"]],
] as const) {
  descreverBarreiraAdmin({
    modulo: "relatorios",
    metodo: "GET",
    rota,
    validarSucesso: ({ data }) => {
      expect(Object.keys(data as Record<string, unknown>).sort()).toEqual([...chaves].sort());
    },
  });
}

/** Fase 8.6 (C-13) — `GET /relatorios/contas-a-receber`: mesma barreira ADMIN. */
descreverBarreiraAdmin({
  modulo: "relatorios",
  metodo: "GET",
  rota: "/relatorios/contas-a-receber",
  validarSucesso: ({ data }) => {
    const relatorio = data as { geradoEm: string; resumo: Record<string, number>; clientes: unknown[] };
    expect(typeof relatorio.geradoEm).toBe("string");
    expect(Object.keys(relatorio.resumo).sort()).toEqual(["clientes", "parcelasEmAberto", "parcelasVencidas", "totalEmAberto", "totalVencido"]);
    expect(Array.isArray(relatorio.clientes)).toBe(true);
  },
});

/** Aquisições — Dashboard simples (página inicial). */
descreverBarreiraAdmin({
  modulo: "dashboard",
  metodo: "GET",
  rota: "/dashboard/resumo",
  validarSucesso: ({ data }) => {
    expect(Object.keys(data as Record<string, unknown>).sort()).toEqual(
      ["aptosExclusao", "aquisicoesMes", "estoque", "evolucao", "mes", "mesLabel", "mesReferencia", "mesesDisponiveis", "vendasHoje"].sort(),
    );
  },
});
