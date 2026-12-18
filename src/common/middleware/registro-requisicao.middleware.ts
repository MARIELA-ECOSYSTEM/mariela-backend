import { randomUUID } from "node:crypto";
import { Injectable, Logger, type NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";

/** Fase 8.6 (F-08) — cabeçalho de correlação aceito/devolvido em toda resposta. */
export const CABECALHO_REQUEST_ID = "X-Request-Id";

/** Id recebido só é aproveitado se for "seguro" (sem espaços, controles ou valores enormes que poluiriam o log). */
const REQUEST_ID_ACEITO = /^[A-Za-z0-9._:-]{8,64}$/;

/** Rotas de sondagem frequente (Render): não geram linha de acesso, só o cabeçalho. */
const SEM_REGISTRO = new Set(["/health"]);

export function requestIdDaRequisicao(recebido: string | string[] | undefined): string {
  const valor = Array.isArray(recebido) ? recebido[0] : recebido;
  return valor && REQUEST_ID_ACEITO.test(valor) ? valor : randomUUID();
}

/** Caminho sem query string (a query pode trazer termos de busca com dados pessoais). */
export function caminhoSemQuery(request: Pick<Request, "originalUrl" | "url">): string {
  return (request.originalUrl ?? request.url ?? "").split("?")[0] || "/";
}

export interface LinhaDeAcesso {
  evento: "http.requisicao";
  requestId: string;
  metodo: string;
  rota: string;
  status: number;
  duracaoMs: number;
}

/**
 * Fase 8.6 (F-08) — observabilidade mínima por requisição:
 *  - `X-Request-Id`: o id recebido (se seguro) ou um UUID novo, devolvido na resposta e guardado em `res.locals`, para
 *    o filtro de exceções citar o MESMO id no log de erro 5xx;
 *  - uma linha JSON por requisição ao terminar: método, caminho SEM query string, status e duração. Nunca registra
 *    corpo, cabeçalhos, token, query string ou IP.
 */
@Injectable()
export class RegistroRequisicaoMiddleware implements NestMiddleware {
  private readonly logger = new Logger("HTTP");

  use(request: Request, response: Response, next: NextFunction): void {
    const inicio = process.hrtime.bigint();
    const requestId = requestIdDaRequisicao(request.headers["x-request-id"]);
    response.locals["requestId"] = requestId;
    response.setHeader(CABECALHO_REQUEST_ID, requestId);
    const rota = caminhoSemQuery(request);
    if (!SEM_REGISTRO.has(rota)) {
      response.on("finish", () => {
        const linha: LinhaDeAcesso = {
          evento: "http.requisicao",
          requestId,
          metodo: request.method,
          rota,
          status: response.statusCode,
          duracaoMs: Math.round(Number(process.hrtime.bigint() - inicio) / 1e6),
        };
        this.logger.log(JSON.stringify(linha));
      });
    }
    next();
  }
}
