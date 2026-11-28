import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ASSINATURA_POR_COLECAO, COLECOES_BACKUP, COLECOES_EXCLUIDAS, RETENCAO, SEQUENCIAS_E_CODIGOS } from "./politica.js";

/** Para cada coleção declarada num schema: o arquivo mantém `atualizadoEm`? tem `criadoEm`? `updatedAt: false`? */
function opcoesTimestampPorColecao(): Record<string, { atualizadoEm: boolean; criadoEm: boolean; updatedFalse: boolean }> {
  const raiz = join(import.meta.dir, "..", "..", "..", "src");
  const r: Record<string, { atualizadoEm: boolean; criadoEm: boolean; updatedFalse: boolean }> = {};
  const visitar = (dir: string) => {
    for (const nome of readdirSync(dir)) {
      const caminho = join(dir, nome);
      if (statSync(caminho).isDirectory()) visitar(caminho);
      else if (nome.endsWith(".schema.ts")) {
        const texto = readFileSync(caminho, "utf8");
        for (const m of texto.matchAll(/collection:\s*"([a-z_]+)"/g)) {
          r[m[1]!] = {
            atualizadoEm: /updatedAt:\s*"atualizadoEm"/.test(texto),
            criadoEm: /createdAt:\s*"criadoEm"/.test(texto) || /criadoEm!?:\s*Date/.test(texto),
            updatedFalse: /updatedAt:\s*false/.test(texto),
          };
        }
      }
    }
  };
  visitar(raiz);
  return r;
}

/**
 * Fase 60.4.3.4.21.2 — a lista positiva do backup não pode divergir do código: TODA coleção declarada num schema
 * (`collection: "..."`) está em exatamente uma das listas (29 incluídas + 2 excluídas). Uma coleção nova no código
 * quebra este teste até a política ser revisada.
 */

function colecoesDosSchemas(): string[] {
  const raiz = join(import.meta.dir, "..", "..", "..", "src");
  const nomes = new Set<string>();
  const visitar = (dir: string) => {
    for (const nome of readdirSync(dir)) {
      const caminho = join(dir, nome);
      if (statSync(caminho).isDirectory()) visitar(caminho);
      else if (nome.endsWith(".schema.ts")) {
        for (const m of readFileSync(caminho, "utf8").matchAll(/collection:\s*"([a-z_]+)"/g)) nomes.add(m[1]!);
      }
    }
  };
  visitar(raiz);
  return [...nomes].sort();
}

/**
 * Fase 4 (envio de WhatsApp removido do backend) — estas coleções continuam no banco e na política (a política NÃO foi
 * alterada; será revista em fase própria), mas o código que as declarava saiu. São as ÚNICAS coleções da política
 * aceitas sem schema em `src/`; qualquer outra coleção sem schema continua reprovando.
 */
const COLECOES_HISTORICAS_SEM_SCHEMA = ["mensagens_whatsapp", "whatsapp_bloqueios", "whatsapp_janelas"] as const;

describe("política de backup", () => {
  it("29 incluídas + 3 excluídas = exatamente as coleções declaradas nos schemas, sem sobreposição", () => {
    expect(COLECOES_BACKUP).toHaveLength(29);
    expect(new Set(COLECOES_BACKUP).size).toBe(COLECOES_BACKUP.length); // sem repetição
    // Fase 22.8.9.10.7.4 (aprovado pelo operador): `whatsapp_janelas` é dado de vida curta, fora do backup.
    expect(COLECOES_EXCLUIDAS).toEqual(["refresh_tokens", "vendedor_refresh_tokens", "whatsapp_janelas"]);
    expect(COLECOES_BACKUP.filter((c) => (COLECOES_EXCLUIDAS as readonly string[]).includes(c))).toEqual([]);
    const declaradas: string[] = [...COLECOES_BACKUP, ...COLECOES_EXCLUIDAS].sort();
    const schemas = colecoesDosSchemas();
    // Se um schema dessas coleções voltar ao código, ela deixa de ser "histórica sem schema" (a lista fica obsoleta).
    expect(schemas.filter((c) => (COLECOES_HISTORICAS_SEM_SCHEMA as readonly string[]).includes(c))).toEqual([]);
    expect(declaradas).toEqual([...schemas, ...COLECOES_HISTORICAS_SEM_SCHEMA].sort());
  });

  it("retenção aprovada", () => {
    expect(RETENCAO).toEqual({ diarios: 14, semanais: 8, mensais: 12, extraordinarios: 5, invalidosDias: 7, minimoValidos: 2 });
  });

  it("Fase 22.8.9.10.3.1: as coleções do WhatsApp estão PROTEGIDAS (incluídas, nunca excluídas) e assinadas por conteúdo", () => {
    for (const c of ["mensagens_whatsapp", "whatsapp_bloqueios"] as const) {
      expect(COLECOES_BACKUP as readonly string[]).toContain(c);
      expect(COLECOES_EXCLUIDAS as readonly string[]).not.toContain(c);
      // Os schemas não usam `timestamps` do Mongoose: só `conteudo` detecta toda atualização.
      expect(ASSINATURA_POR_COLECAO[c].estrategia).toBe("conteudo");
    }
    // Toda transição de mensagem grava `atualizadoEm`; o desbloqueio grava `desbloqueadoEm` (melhoram a janela).
    expect(ASSINATURA_POR_COLECAO.mensagens_whatsapp.camposData).toContain("atualizadoEm");
    expect(ASSINATURA_POR_COLECAO.whatsapp_bloqueios.camposData).toEqual(["criadoEm", "desbloqueadoEm"]);
  });

  it("R21-2.1-01: estratégia de assinatura declarada para as 29 e coerente com os schemas reais", () => {
    expect(Object.keys(ASSINATURA_POR_COLECAO).sort()).toEqual([...COLECOES_BACKUP].sort());
    const schemas = opcoesTimestampPorColecao();
    for (const [colecao, regra] of Object.entries(ASSINATURA_POR_COLECAO)) {
      // Fase 4 — coleção histórica sem schema no código: a estratégia `conteudo` (verificada no teste acima) é a
      // única que não depende do schema (assina o conteúdo inteiro).
      if ((COLECOES_HISTORICAS_SEM_SCHEMA as readonly string[]).includes(colecao)) {
        expect({ colecao, estrategia: regra.estrategia }).toEqual({ colecao, estrategia: "conteudo" });
        continue;
      }
      const ts = schemas[colecao];
      expect({ colecao, schemaEncontrado: ts !== undefined }).toEqual({ colecao, schemaEncontrado: true });
      // `timestamp` só se o schema mantém atualizadoEm; `insercao` só se o schema tem criadoEm e updatedAt false.
      if (regra.estrategia === "timestamp") expect({ colecao, atualizado: ts!.atualizadoEm }).toEqual({ colecao, atualizado: true });
      if (regra.estrategia === "insercao") expect({ colecao, criado: ts!.criadoEm, semUpdated: ts!.updatedFalse }).toEqual({ colecao, criado: true, semUpdated: true });
      // Schema sem atualizadoEm nunca pode ser `timestamp` (a atualização ficaria invisível).
      if (!ts!.atualizadoEm) expect({ colecao, estrategia: regra.estrategia }).not.toEqual({ colecao, estrategia: "timestamp" });
    }
    // Regressão do defeito: uploads_midia (atualizada sem mexer em data) é por conteúdo.
    expect(ASSINATURA_POR_COLECAO.uploads_midia.estrategia).toBe("conteudo");
  });

  it("toda sequência aponta para uma coleção incluída no backup", () => {
    for (const { colecao } of Object.values(SEQUENCIAS_E_CODIGOS)) expect(COLECOES_BACKUP as readonly string[]).toContain(colecao);
  });
});
