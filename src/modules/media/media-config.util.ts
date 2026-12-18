import type { ConfigService } from "@nestjs/config";
import { ApiException } from "../../common/exceptions/api.exception.js";
import type { Configuration } from "../../config/configuration.js";
import { ChavesR2 } from "./chaves-r2.js";

const VARIAVEIS_R2: Record<"accountId" | "accessKeyId" | "secretAccessKey" | "bucketName" | "publicBaseUrl", string> = {
  accountId: "R2_ACCOUNT_ID",
  accessKeyId: "R2_ACCESS_KEY_ID",
  secretAccessKey: "R2_SECRET_ACCESS_KEY",
  bucketName: "R2_BUCKET_NAME",
  publicBaseUrl: "R2_PUBLIC_BASE_URL",
};

/**
 * Exige as 5 variáveis do R2 e devolve a base da URL pública. Compartilhado pelo endpoint antigo (Fase 40) e pela
 * galeria (Fase 60.1). A resposta cita só os NOMES das ausentes, nunca valores.
 */
export function exigirBaseUrlPublica(configService: ConfigService<Configuration>): string {
  const r2 = configService.get("storage", { infer: true })!.r2;
  const ausentes = (Object.keys(VARIAVEIS_R2) as (keyof typeof VARIAVEIS_R2)[]).filter((campo) => !r2[campo]);
  if (ausentes.length > 0) {
    throw ApiException.storageNotConfigured(
      `Armazenamento de mídia não configurado neste ambiente (variáveis ausentes: ${ausentes.map((campo) => VARIAVEIS_R2[campo]).join(", ")}).`,
    );
  }
  return r2.publicBaseUrl;
}

/** Fase 8.6 — as 5 variáveis do R2 estão presentes (sem lançar; nunca expõe valores). */
export function storageConfigurado(configService?: ConfigService<Configuration> | null): boolean {
  const r2 = configService?.get("storage", { infer: true })?.r2;
  return Boolean(r2) && (Object.keys(VARIAVEIS_R2) as (keyof typeof VARIAVEIS_R2)[]).every((campo) => Boolean(r2![campo]));
}

/**
 * Fase 7.6.2 — resolvedor de chaves do ambiente (prefixo `R2_KEY_PREFIX` já validado no boot). Sem `ConfigService` ou
 * sem prefixo: produção (chaves como antes).
 */
export function chavesDaConfiguracao(configService?: ConfigService<Configuration> | null): ChavesR2 {
  return new ChavesR2(configService?.get("storage", { infer: true })?.prefixoChaves ?? "");
}
