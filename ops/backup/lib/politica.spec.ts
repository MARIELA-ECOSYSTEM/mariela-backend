import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "mongodb";
import { verificarColecoesDaOrigem } from "./janela.js";
import { ASSINATURA_POR_COLECAO, COLECOES_BACKUP, COLECOES_EXCLUIDAS, COLECOES_HISTORICAS_AUDITORIA, COLECOES_HISTORICAS_WHATSAPP, RETENCAO, SEQUENCIAS_E_CODIGOS } from "./politica.js";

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
 * (`collection: "..."`) está em exatamente uma das listas (27 incluídas + 5 excluídas). Uma coleção nova no código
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

const historicas = [...COLECOES_HISTORICAS_WHATSAPP, ...COLECOES_HISTORICAS_AUDITORIA] as readonly string[];

describe("política de backup", () => {
  it("17 incluídas + 17 excluídas = exatamente as coleções dos schemas + as históricas (WhatsApp e auditoria), sem sobreposição", () => {
    expect(COLECOES_BACKUP).toHaveLength(17);
    expect(new Set(COLECOES_BACKUP).size).toBe(COLECOES_BACKUP.length); // sem repetição
    expect(COLECOES_EXCLUIDAS).toEqual(["refresh_tokens", "vendedor_refresh_tokens", "mensagens_whatsapp", "whatsapp_bloqueios", "whatsapp_janelas", ...COLECOES_HISTORICAS_AUDITORIA]);
    expect(new Set(COLECOES_EXCLUIDAS).size).toBe(COLECOES_EXCLUIDAS.length);
    expect(COLECOES_BACKUP.filter((c) => (COLECOES_EXCLUIDAS as readonly string[]).includes(c))).toEqual([]);
    const schemas = colecoesDosSchemas();
    // Todas as coleções do código atual entram na política; as únicas sem schema são as históricas (Fase 6 e Aquisições).
    expect(schemas.filter((c) => historicas.includes(c))).toEqual([]);
    const declaradas: string[] = [...COLECOES_BACKUP, ...COLECOES_EXCLUIDAS].sort();
    expect(declaradas).toEqual([...schemas, ...historicas].sort());
  });

  it("retenção aprovada", () => {
    expect(RETENCAO).toEqual({ diarios: 14, semanais: 8, mensais: 12, extraordinarios: 5, invalidosDias: 7, minimoValidos: 2 });
  });

  it("Fase 6: as 3 coleções históricas do WhatsApp são EXCLUÍDAS (conhecidas, nunca obrigatórias) e sem assinatura", () => {
    expect(COLECOES_HISTORICAS_WHATSAPP).toEqual(["mensagens_whatsapp", "whatsapp_bloqueios", "whatsapp_janelas"]);
    for (const c of historicas) {
      expect(COLECOES_EXCLUIDAS as readonly string[]).toContain(c);
      expect(COLECOES_BACKUP as readonly string[]).not.toContain(c);
      expect(Object.keys(ASSINATURA_POR_COLECAO)).not.toContain(c);
    }
    // A exceção é só desses nomes: as demais excluídas continuam sendo as 2 coleções de sessão.
    expect(COLECOES_EXCLUIDAS.filter((c) => !historicas.includes(c))).toEqual(["refresh_tokens", "vendedor_refresh_tokens"]);
  });

  it("R21-2.1-01: estratégia de assinatura declarada para as 17 e coerente com os schemas reais", () => {
    expect(Object.keys(ASSINATURA_POR_COLECAO).sort()).toEqual([...COLECOES_BACKUP].sort());
    const schemas = opcoesTimestampPorColecao();
    for (const [colecao, regra] of Object.entries(ASSINATURA_POR_COLECAO)) {
      const ts = schemas[colecao];
      expect({ colecao, schemaEncontrado: ts !== undefined }).toEqual({ colecao, schemaEncontrado: true });
      // `timestamp` só se o schema mantém atualizadoEm; `insercao` só se o schema tem criadoEm e updatedAt false.
      if (regra.estrategia === "timestamp") expect({ colecao, atualizado: ts!.atualizadoEm }).toEqual({ colecao, atualizado: true });
      if (regra.estrategia === "insercao") expect({ colecao, criado: ts!.criadoEm, semUpdated: ts!.updatedFalse }).toEqual({ colecao, criado: true, semUpdated: true });
      // Schema sem atualizadoEm nunca pode ser `timestamp` (a atualização ficaria invisível).
      if (!ts!.atualizadoEm) expect({ colecao, estrategia: regra.estrategia }).not.toEqual({ colecao, estrategia: "timestamp" });
    }
    // Regressão do defeito: uploads_midia (atualizada sem mexer em data) é por conteúdo; sequencias (sem data) também.
    expect(ASSINATURA_POR_COLECAO.uploads_midia.estrategia).toBe("conteudo");
    expect(ASSINATURA_POR_COLECAO.sequencias.estrategia).toBe("conteudo");
    expect(Object.entries(ASSINATURA_POR_COLECAO).filter(([, r]) => r.estrategia === "conteudo").map(([c]) => c).sort()).toEqual(["sequencias", "uploads_midia"]);
  });

  it("toda sequência aponta para uma coleção incluída no backup", () => {
    for (const { colecao } of Object.values(SEQUENCIAS_E_CODIGOS)) expect(COLECOES_BACKUP as readonly string[]).toContain(colecao);
  });
});

/** `Db` mínimo para `verificarColecoesDaOrigem` (só usa `listCollections(...).toArray()`); sem MongoDB. */
function origemCom(nomes: string[]): Db {
  const lista = nomes.map((name) => ({ name, type: "collection" }));
  return { listCollections: () => ({ toArray: async () => lista }) } as unknown as Db;
}
const SESSOES = ["refresh_tokens", "vendedor_refresh_tokens"];

describe("Fase 6 — conferência das coleções da origem (pré-backup) com as coleções históricas do WhatsApp", () => {
  it("origem SEM as 3 históricas (banco novo): nada falta, nada desconhecido", async () => {
    const r = await verificarColecoesDaOrigem(origemCom([...COLECOES_BACKUP, ...SESSOES]));
    expect(r.faltando).toEqual([]);
    expect(r.desconhecidas).toEqual([]);
  });

  it("origem COM as 3 históricas (como podem estar no Atlas): aceitas como excluídas, não desconhecidas", async () => {
    const r = await verificarColecoesDaOrigem(origemCom([...COLECOES_BACKUP, ...COLECOES_EXCLUIDAS]));
    expect(r.faltando).toEqual([]);
    expect(r.desconhecidas).toEqual([]);
  });

  it("cada coleção funcional continua obrigatória: a ausência de qualquer uma das 17 é detectada", async () => {
    for (const ausente of COLECOES_BACKUP) {
      const r = await verificarColecoesDaOrigem(origemCom(COLECOES_BACKUP.filter((c) => c !== ausente)));
      expect(r.faltando).toEqual([ausente]);
    }
  });

  it("coleção desconhecida ou extra continua rejeitada (inclusive nomes parecidos com as históricas)", async () => {
    const extras = ["colecao_nova", "mensagens_whatsapp_v2", "whatsapp_envios", "Mensagens_whatsapp"];
    const r = await verificarColecoesDaOrigem(origemCom([...COLECOES_BACKUP, ...COLECOES_EXCLUIDAS, ...extras]));
    expect(r.desconhecidas).toEqual([...extras].sort());
    expect(r.faltando).toEqual([]);
  });

  it("determinística: mesma origem em qualquer ordem → mesmo resultado", async () => {
    const nomes = [...COLECOES_BACKUP, ...COLECOES_EXCLUIDAS, "x_extra"];
    const a = await verificarColecoesDaOrigem(origemCom(nomes));
    const b = await verificarColecoesDaOrigem(origemCom([...nomes].reverse()));
    expect(b).toEqual(a);
  });
});
