import { HttpException, HttpStatus } from "@nestjs/common";
import { ERROR_CODES, type ErrorCode } from "../constants/error-codes.constant.js";
import type { ApiFieldError } from "../types/api-response.interface.js";

interface ApiExceptionPayload {
  statusCode: number;
  code: ErrorCode;
  message: string;
  errors?: ApiFieldError[];
  /** Informação estruturada adicional, só quando o cliente precisa dela para decidir (ex.: a venda já gravada num 409 de idempotência). */
  detalhes?: Record<string, unknown>;
}

/**
 * Exceção de domínio/API — única forma pela qual services e controllers devem
 * sinalizar erros de negócio. O `HttpExceptionFilter` a traduz para o envelope
 * público `{ statusCode, code, message, errors }`, com o mesmo formato e os
 * mesmos códigos que o frontend já espera em `ApiError` (`src/types/api.ts`).
 */
export class ApiException extends HttpException {
  readonly code: ErrorCode;
  readonly errors: ApiFieldError[];
  readonly detalhes: Record<string, unknown> | undefined;

  constructor({ statusCode, code, message, errors = [], detalhes }: ApiExceptionPayload) {
    super({ statusCode, code, message, errors, ...(detalhes ? { detalhes } : {}) }, statusCode);
    this.code = code;
    this.errors = errors;
    this.detalhes = detalhes;
  }

  static validation(message = "Dados inválidos.", errors: ApiFieldError[] = []): ApiException {
    return new ApiException({
      statusCode: HttpStatus.BAD_REQUEST,
      code: ERROR_CODES.VALIDATION_ERROR,
      message,
      errors,
    });
  }

  static notFound(message = "Registro não encontrado."): ApiException {
    return new ApiException({ statusCode: HttpStatus.NOT_FOUND, code: ERROR_CODES.NOT_FOUND, message });
  }

  static unauthorized(message = "Credenciais inválidas."): ApiException {
    return new ApiException({
      statusCode: HttpStatus.UNAUTHORIZED,
      code: ERROR_CODES.UNAUTHORIZED,
      message,
    });
  }

  static forbidden(message = "Acesso não permitido."): ApiException {
    return new ApiException({ statusCode: HttpStatus.FORBIDDEN, code: ERROR_CODES.FORBIDDEN, message });
  }

  static conflict(message = "Conflito com o estado atual do recurso."): ApiException {
    return new ApiException({ statusCode: HttpStatus.CONFLICT, code: ERROR_CODES.CONFLICT, message });
  }

  /** Item 4 — o acréscimo de parcelamento precisa ser (re)confirmado com o total vigente (`detalhes`). */
  static acrescimoNaoConfirmado(message: string, campo: string, detalhes: Record<string, unknown>): ApiException {
    return new ApiException({
      statusCode: HttpStatus.CONFLICT,
      code: ERROR_CODES.ACRESCIMO_NAO_CONFIRMADO,
      message,
      errors: [{ field: campo, message }],
      detalhes,
    });
  }

  /**
   * Correção D1 (Fase 5.4) — a `idempotencyKey` já pertence a uma operação com dados diferentes: nada foi gravado por
   * esta requisição. `detalhes` descreve o que JÁ está gravado sob a chave, quando puder ser mostrado ao chamador.
   */
  static idempotencyConflict(message: string, detalhes?: Record<string, unknown>): ApiException {
    return new ApiException({
      statusCode: HttpStatus.CONFLICT,
      code: ERROR_CODES.IDEMPOTENCY_KEY_CONFLICT,
      message,
      ...(detalhes ? { detalhes } : {}),
    });
  }

  static tooManyRequests(message = "Muitas tentativas. Tente novamente mais tarde."): ApiException {
    return new ApiException({ statusCode: HttpStatus.TOO_MANY_REQUESTS, code: ERROR_CODES.TOO_MANY_REQUESTS, message });
  }

  /**
   * Único erro para email inexistente, senha incorreta OU usuário inativo no
   * LOGIN — nunca diferencie a mensagem entre esses três casos (permitiria
   * enumerar contas cadastradas).
   */
  static invalidCredentials(message = "Usuário ou senha inválidos."): ApiException {
    return new ApiException({ statusCode: HttpStatus.UNAUTHORIZED, code: ERROR_CODES.INVALID_CREDENTIALS, message });
  }

  static refreshTokenInvalid(message = "Sessão expirada. Faça login novamente."): ApiException {
    return new ApiException({
      statusCode: HttpStatus.UNAUTHORIZED,
      code: ERROR_CODES.REFRESH_TOKEN_INVALID,
      message,
    });
  }

  /** Um refresh token já revogado foi reapresentado — trate como possível comprometimento da sessão. */
  static refreshTokenReused(message = "Sessão inválida. Faça login novamente."): ApiException {
    return new ApiException({
      statusCode: HttpStatus.UNAUTHORIZED,
      code: ERROR_CODES.REFRESH_TOKEN_REUSED,
      message,
    });
  }

  static userInactive(message = "Este usuário foi desativado."): ApiException {
    return new ApiException({ statusCode: HttpStatus.UNAUTHORIZED, code: ERROR_CODES.USER_INACTIVE, message });
  }

  /** Storage de mídia (Cloudflare R2) sem configuração completa neste ambiente — nunca confundido com falha do provedor. */
  static storageNotConfigured(message = "Armazenamento de mídia não configurado neste ambiente."): ApiException {
    return new ApiException({
      statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      code: ERROR_CODES.STORAGE_NOT_CONFIGURED,
      message,
    });
  }

  /** Fase 60.1 — o storage de mídia está configurado, mas não respondeu ou recusou a operação (nunca confundido com "não configurado"). */
  static storageUnavailable(message = "Armazenamento de mídia indisponível no momento. Tente novamente."): ApiException {
    return new ApiException({
      statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      code: ERROR_CODES.STORAGE_UNAVAILABLE,
      message,
    });
  }

  /** Fase 60.4.3.4.1 — a validação de conteúdo da mídia não pôde ser concluída agora (não é "arquivo inválido"). */
  static mediaValidationUnavailable(message = "Não foi possível validar o arquivo no momento. Tente novamente."): ApiException {
    return new ApiException({
      statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      code: ERROR_CODES.MEDIA_VALIDATION_UNAVAILABLE,
      message,
    });
  }
}
