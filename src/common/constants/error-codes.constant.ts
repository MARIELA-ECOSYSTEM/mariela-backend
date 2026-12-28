/**
 * Códigos de erro estáveis da API — contrato público, não deve depender de
 * mensagens internas do Mongoose/Express nem mudar entre versões.
 */
export const ERROR_CODES = {
  VALIDATION_ERROR: "VALIDATION_ERROR",
  NOT_FOUND: "NOT_FOUND",
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  CONFLICT: "CONFLICT",
  // Correção D1 (Fase 5.4) — a `idempotencyKey` já foi usada para uma operação com dados DIFERENTES. Separado de
  // `CONFLICT` para o cliente nunca confundir com outros 409 (ex.: concorrência de escrita) nem tratar como sucesso.
  IDEMPOTENCY_KEY_CONFLICT: "IDEMPOTENCY_KEY_CONFLICT",
  // Fase 8.1 (DT-01) — `DELETE /produtos/:id` recusado: algum tamanho do produto tem saldo diferente de zero. A saída
  // de estoque (com motivo) precisa zerar o saldo antes; a exclusão nunca apaga saldo sem histórico.
  PRODUCT_HAS_STOCK: "PRODUCT_HAS_STOCK",
  // Item 4 — crédito acima de 3x: o total com acréscimo confirmado pelo operador não é (mais) o calculado pelo Backend
  // (prévia ausente, antiga ou com tarifa alterada). Nada é gravado; `detalhes` traz o total vigente para nova confirmação.
  ACRESCIMO_NAO_CONFIRMADO: "ACRESCIMO_NAO_CONFIRMADO",
  HTTP_ERROR: "HTTP_ERROR",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  TOO_MANY_REQUESTS: "TOO_MANY_REQUESTS",
  // Auth — códigos específicos para o front distinguir cenários sem que a
  // mensagem (deliberadamente genérica em login/credenciais) precise mudar.
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  REFRESH_TOKEN_INVALID: "REFRESH_TOKEN_INVALID",
  REFRESH_TOKEN_REUSED: "REFRESH_TOKEN_REUSED",
  USER_INACTIVE: "USER_INACTIVE",
  // Storage de mídia (Fase 40) — R2 não configurado neste ambiente.
  STORAGE_NOT_CONFIGURED: "STORAGE_NOT_CONFIGURED",
  // Fase 60.1 — R2 configurado, mas a chamada ao provedor falhou (rede, credencial recusada, erro do serviço).
  STORAGE_UNAVAILABLE: "STORAGE_UNAVAILABLE",
  // Fase 60.4.3.4.1 — o validador de conteúdo de mídia não concluiu (prazo, fila cheia, falha do subprocesso).
  // Nunca significa "arquivo inválido" (esse é 400 VALIDATION_ERROR).
  MEDIA_VALIDATION_UNAVAILABLE: "MEDIA_VALIDATION_UNAVAILABLE",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
