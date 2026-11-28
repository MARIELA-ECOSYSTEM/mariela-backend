import "reflect-metadata";
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validateEnv } from "./env.validation.js";

/**
 * Fase 22.8.9.10.5.1 — o `.env.example` (arquivo VERSIONADO de exemplo; o `.env` real nunca é lido) continua aceito
 * pela validação. Fase 4 (remoção do envio de WhatsApp do backend) — o exemplo não documenta mais nenhuma variável da
 * Evolution ou da Meta: o Backoffice envia por link `wa.me` e o backend não tem provedor de WhatsApp.
 */
const EXEMPLO = readFileSync(join(import.meta.dir, "..", "..", ".env.example"), "utf8");

function lerExemplo(): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const linha of EXEMPLO.split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(linha);
    if (m) vars[m[1]!] = m[2]!;
  }
  return vars;
}

describe(".env.example", () => {
  it("é aceito pela validação de ambiente (a API sobe com o exemplo)", () => {
    expect(() => validateEnv(lerExemplo())).not.toThrow();
  });

  it("não documenta variáveis de provedores de WhatsApp (Evolution/Meta)", () => {
    const nomes = Object.keys(lerExemplo());
    expect(nomes.filter((n) => /^(EVOLUTION_|META_WHATSAPP_|WHATSAPP_)/.test(n))).toEqual([]);
  });
});
