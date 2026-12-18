import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Logger } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import {
  caminhoSemQuery,
  CABECALHO_REQUEST_ID,
  RegistroRequisicaoMiddleware,
  requestIdDaRequisicao,
} from "./registro-requisicao.middleware.js";

/** Requisição/resposta mínimas (sem servidor): a resposta emite `finish` quando o teste manda. */
function par(url: string, cabecalhos: Record<string, string> = {}) {
  const request = { method: "GET", originalUrl: url, url, headers: { authorization: "Bearer segredo-do-token", ...cabecalhos } } as unknown as Request;
  const emissor = new EventEmitter();
  const definidos: Record<string, string> = {};
  const response = Object.assign(emissor, {
    locals: {} as Record<string, unknown>,
    statusCode: 200,
    setHeader: (nome: string, valor: string) => {
      definidos[nome] = valor;
    },
  }) as unknown as Response;
  return { request, response, definidos, emitir: () => emissor.emit("finish") };
}

describe("Fase 8.6 (F-08) — registro por requisição e X-Request-Id", () => {
  let espiao: ReturnType<typeof spyOn> | null = null;
  afterEach(() => espiao?.mockRestore());

  it("gera um UUID quando não há id; reaproveita um id seguro; recusa id inseguro (espaços, controles, tamanho)", () => {
    expect(requestIdDaRequisicao(undefined)).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestIdDaRequisicao("pdv-12345678")).toBe("pdv-12345678");
    expect(requestIdDaRequisicao(["abc12345.def", "outro"])).toBe("abc12345.def");
    for (const inseguro of ["curto", "com espaco 123", "linha\nnova12345", "x".repeat(65), "<script>alert1</script>"]) {
      expect(requestIdDaRequisicao(inseguro)).not.toBe(inseguro);
    }
  });

  it("caminho nunca leva a query string (busca pode conter dados pessoais)", () => {
    expect(caminhoSemQuery({ originalUrl: "/api/v1/vendas?busca=Maria%20Silva", url: "" })).toBe("/api/v1/vendas");
    expect(caminhoSemQuery({ originalUrl: "", url: "" })).toBe("/");
  });

  it("devolve X-Request-Id, guarda em res.locals e registra UMA linha JSON sem query, token nem corpo", () => {
    espiao = spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const { request, response, definidos, emitir } = par("/api/v1/clientes?busca=Ana%20Souza", { "x-request-id": "req-abcdef12" });
    let seguiu = false;
    new RegistroRequisicaoMiddleware().use(request, response, (() => (seguiu = true)) as NextFunction);
    expect(seguiu).toBe(true);
    expect(definidos[CABECALHO_REQUEST_ID]).toBe("req-abcdef12");
    expect(response.locals["requestId"]).toBe("req-abcdef12");
    (response as unknown as { statusCode: number }).statusCode = 404;
    emitir();
    expect(espiao).toHaveBeenCalledTimes(1);
    const texto = String(espiao.mock.calls[0]![0]);
    const linha = JSON.parse(texto) as Record<string, unknown>;
    expect(Object.keys(linha).sort()).toEqual(["duracaoMs", "evento", "metodo", "requestId", "rota", "status"]);
    expect(linha).toMatchObject({ evento: "http.requisicao", requestId: "req-abcdef12", metodo: "GET", rota: "/api/v1/clientes", status: 404 });
    expect(typeof linha["duracaoMs"]).toBe("number");
    for (const proibido of ["Ana", "busca", "segredo-do-token", "Bearer"]) expect(texto).not.toContain(proibido);
  });

  it("/health devolve o cabeçalho, mas não gera linha de acesso (sondagem frequente do Render)", () => {
    espiao = spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const { request, response, definidos, emitir } = par("/health");
    new RegistroRequisicaoMiddleware().use(request, response, (() => undefined) as NextFunction);
    emitir();
    expect(definidos[CABECALHO_REQUEST_ID]).toMatch(/^[0-9a-f-]{36}$/);
    expect(espiao).not.toHaveBeenCalled();
  });
});
