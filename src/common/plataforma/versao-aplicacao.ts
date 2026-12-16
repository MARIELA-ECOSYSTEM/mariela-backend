import { readFileSync } from "node:fs";

/**
 * Fase 8.1 (DT-06) — identificação da build em execução, para o `GET /health` provar QUAL código está no ar.
 *
 * - `versao`: campo `version` do `package.json` do backend. O arquivo é lido UMA vez, relativo a este módulo: em
 *   `src/common/plataforma/` (testes, `bun src/main.ts`) e em `dist/common/plataforma/` (build, imagem Docker — o
 *   `Dockerfile` copia `package.json` para a raiz de `/app`), três níveis acima ficam na raiz do backend.
 * - `commit`: `RENDER_GIT_COMMIT`, variável que o próprio Render injeta no serviço (SHA completo do deploy). Só um SHA
 *   hexadecimal de 7 a 40 caracteres é aceito; qualquer outro valor vira `null` — nunca ecoa conteúdo arbitrário do
 *   ambiente.
 *
 * Nenhuma outra variável de ambiente é lida ou exposta.
 */
const PADRAO_SHA = /^[0-9a-f]{7,40}$/i;
const PADRAO_VERSAO = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export function commitDaPlataforma(env: Record<string, string | undefined> = process.env): string | null {
  const commit = env["RENDER_GIT_COMMIT"]?.trim() ?? "";
  return PADRAO_SHA.test(commit) ? commit.toLowerCase() : null;
}

/** Extrai a versão de um `package.json` já lido. `null` se o conteúdo não for um JSON com `version` semver. */
export function versaoDoPackageJson(conteudo: string): string | null {
  try {
    const versao = (JSON.parse(conteudo) as { version?: unknown }).version;
    return typeof versao === "string" && PADRAO_VERSAO.test(versao) ? versao : null;
  } catch {
    return null;
  }
}

let versaoEmCache: string | null | undefined;

/** Versão do `package.json` do backend (lida uma única vez). `null` se o arquivo não puder ser lido. */
export function versaoDaAplicacao(): string | null {
  if (versaoEmCache === undefined) {
    try {
      versaoEmCache = versaoDoPackageJson(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
    } catch {
      versaoEmCache = null;
    }
  }
  return versaoEmCache;
}
