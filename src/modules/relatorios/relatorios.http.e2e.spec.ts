import { expect } from "bun:test";
import { descreverBarreiraAdmin } from "../../test-utils/barreira-admin-http.util.js";
import type { ResumoRelatorios } from "./relatorios.types.js";

/** Fase 22.8.1 — cobertura HTTP de 401 do módulo Relatórios (`GET /relatorios/resumo`, leitura). */
descreverBarreiraAdmin({
  modulo: "relatorios",
  metodo: "GET",
  rota: "/relatorios/resumo",
  validarSucesso: ({ data }) => {
    const resumo = data as ResumoRelatorios;
    expect(typeof resumo.geradoEm).toBe("string");
    expect(typeof resumo.totalProdutos).toBe("number");
    expect(typeof resumo.pecasEmEstoque).toBe("number");
  },
});

/** Fase 8.6 (C-13) — `GET /relatorios/contas-a-receber`: mesma barreira ADMIN (401 sem token/token inválido; 200 com ADMIN). */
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
