import { Logger } from "@nestjs/common";

/**
 * Eventos de segurança (login, sessão, ciclo de vida de ADMIN e do PDV) — registro TÉCNICO em log, fora do banco
 * operacional (spec v3, seção 14: a auditoria genérica `eventos_*` foi removida; a retenção fica com o provedor de
 * logs). Uma linha por evento, no contexto `Seguranca`, com o JSON resumido em `message`.
 *
 * NUNCA passar senha, hash, token, segredo, família de sessão ou corpo de requisição em `dados`.
 */

export type TipoEventoAuth =
  | "LOGIN_SUCCESS"
  | "LOGIN_FAILED"
  | "LOGOUT"
  | "REFRESH"
  | "REFRESH_REUSED"
  | "ADMIN_DEACTIVATED"
  | "ADMIN_SESSIONS_REVOKED"
  | "ADMIN_CREATED"
  | "ADMIN_PASSWORD_RESET"
  | "ADMIN_PASSWORD_CHANGED"
  | "REFRESH_RECOVERED"
  | "REFRESH_RECOVERY_EXPIRED"
  | "REFRESH_RECOVERY_FAILED";

export type TipoEventoPdvAuth = "pdv.login_sucesso" | "pdv.login_falha" | "pdv.logout" | "pdv.refresh" | "pdv.refresh_reusado";

export const CONTEXTO_LOG_SEGURANCA = "Seguranca";

const logger = new Logger(CONTEXTO_LOG_SEGURANCA);

function normalizar(valor: unknown): unknown {
  if (valor instanceof Date) return valor.toISOString();
  if (valor !== null && typeof valor === "object" && "toHexString" in valor && typeof valor.toHexString === "function") {
    return (valor as { toHexString(): string }).toHexString();
  }
  return valor;
}

/** Destino das linhas de segurança. Um objeto (e não uma função solta) para que os testes possam observá-lo. */
export const destinoEventosSeguranca = {
  registrar(tipo: TipoEventoAuth | TipoEventoPdvAuth, linha: Record<string, unknown>): void {
    const mensagem = JSON.stringify(linha);
    if (tipo === "LOGIN_FAILED" || tipo === "REFRESH_REUSED" || tipo === "REFRESH_RECOVERY_FAILED" || tipo === "pdv.login_falha" || tipo === "pdv.refresh_reusado") {
      logger.warn(mensagem);
    } else {
      logger.log(mensagem);
    }
  },
};

/** Registra um evento de segurança no log técnico (uma linha; campos `undefined` omitidos; datas e ObjectIds como texto). */
export function registrarEventoSeguranca(tipo: TipoEventoAuth | TipoEventoPdvAuth, dados: Record<string, unknown> = {}): void {
  const linha: Record<string, unknown> = { evento: tipo };
  for (const [chave, valor] of Object.entries(dados)) {
    if (valor !== undefined) linha[chave] = normalizar(valor);
  }
  destinoEventosSeguranca.registrar(tipo, linha);
}
