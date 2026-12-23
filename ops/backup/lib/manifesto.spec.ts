import { describe, expect, it } from "bun:test";
import { lerArchive, type IndiceNormalizado } from "./archive.js";
import type { Assinatura } from "./janela.js";
import {
  diagnosticarPoliticaAnterior,
  ID_DIAGNOSTICO_POLITICA_ANTERIOR,
  INCLUIDAS_POLITICA_ANTERIOR_FASE6,
  MENSAGEM_POLITICA_ANTERIOR_FASE6,
  montarManifesto,
  validarArchiveParaRestore,
  validarBackup,
  verificarVersaoDestino,
  type PreBackup,
} from "./manifesto.js";
import { BANCO_ORIGEM, COLECOES_BACKUP, COLECOES_EXCLUIDAS } from "./politica.js";
import { montarArchive } from "./teste-archive.util.js";

/** Fase 60.4.3.4.21.2 — validade do backup é FALHA FECHADA: qualquer validação falha ⇒ INVALIDO. */

const ID: IndiceNormalizado = { nome: "_id_", chave: '{"_id":1}', unique: false, parcial: null, sparse: false, ttl: null };
const assinatura = (produtos = 2): Assinatura =>
  Object.fromEntries(
    COLECOES_BACKUP.map((c) => [c, { estrategia: "timestamp" as const, contagem: c === "produtos" ? produtos : 0, maiorTimestamp: c === "produtos" ? "2026-11-09T20:00:00.000Z" : null, hashConteudo: null }]),
  );

function pre(parcial: Partial<PreBackup> = {}): PreBackup {
  return {
    elegivel: true,
    motivo: "ELEGIVEL",
    agora: "2026-11-09T23:50:00.000Z",
    versaoServidor: "8.0.37",
    verificacoes: [],
    informacoes: {},
    colecoesExistentes: [],
    exclusoes: [],
    assinatura: assinatura(),
    indices: Object.fromEntries(COLECOES_BACKUP.map((c) => [c, [ID]])),
    referencias: {},
    sequencias: {},
    ...parcial,
  };
}
const archive = (versao = "8.0.37", produtos = 2) =>
  lerArchive(montarArchive({ versaoServidor: versao, colecoes: COLECOES_BACKUP.map((c) => ({ db: BANCO_ORIGEM, colecao: c, docs: c === "produtos" ? Array.from({ length: produtos }, (_, i) => ({ i })) : [] })) }));

function manifesto(validacoes: ReturnType<typeof validarBackup>["validacoes"], comArchive = true) {
  return montarManifesto({
    execucaoId: "e",
    tipo: "diario",
    iniciadoEm: "2026-11-09T23:50:00-03:00",
    concluidoEm: "2026-11-09T23:51:00-03:00",
    dataLocal: "2026-11-09",
    fusoHorario: "E. South America Standard Time",
    ferramentas: { mongodump: "100.17.0" },
    servidor: { versao: "8.0.37" },
    origem: { banco: BANCO_ORIGEM },
    janela: { verificacoes: [], informacoes: {} },
    assinaturaAntes: null,
    assinaturaDepois: assinatura(),
    indices: null,
    referencias: null,
    sequencias: null,
    archive: comArchive ? { arquivo: "a", tamanhoBytes: 1, sha256: "A", versaoServidor: "8.0.37", versaoFerramenta: "100.17.0", documentosPorColecao: Object.fromEntries(COLECOES_BACKUP.map((c) => [c, c === "produtos" ? 2 : 0])) } : null,
    validacoes,
    avisos: [],
  });
}

describe("validarBackup / montarManifesto", () => {
  it("origem estável + archive conforme → todas as validações OK → VALIDO_LOCAL", () => {
    const { validacoes } = validarBackup(pre(), assinatura(), archive());
    expect(validacoes.filter((v) => !v.ok)).toEqual([]);
    const m = manifesto(validacoes);
    expect(m.estado).toBe("VALIDO_LOCAL");
    expect(m.consistencia).toContain("não é snapshot transacional");
    expect(m.politica.colecoesExcluidas).toEqual([...COLECOES_EXCLUIDAS]);
  });

  it("escrita durante o dump (assinatura depois ≠ antes) → INVALIDO", () => {
    const { validacoes } = validarBackup(pre(), assinatura(3), archive());
    expect(validacoes.find((v) => v.id === "consistencia.assinaturas_iguais")?.ok).toBe(false);
    expect(manifesto(validacoes).estado).toBe("INVALIDO");
  });

  it("contagem do archive ≠ origem, índices diferentes, versão diferente ou pré-backup não elegível → INVALIDO", () => {
    expect(validarBackup(pre(), assinatura(), archive("8.0.37", 1)).validacoes.find((v) => v.id === "archive.contagens_iguais_origem")?.ok).toBe(false);
    const outrosIndices = pre({ indices: { ...pre().indices!, vendas: [ID, { ...ID, nome: "x_1", chave: '{"x":1}' }] } });
    expect(validarBackup(outrosIndices, assinatura(), archive()).validacoes.find((v) => v.id === "archive.indices_iguais_origem")?.ok).toBe(false);
    expect(validarBackup(pre(), assinatura(), archive("8.0.36")).validacoes.find((v) => v.id === "archive.versao_igual_origem")?.ok).toBe(false);
    expect(validarBackup(pre({ elegivel: false, motivo: "ADIADO" }), assinatura(), archive()).validacoes.find((v) => v.id === "pre.elegivel")?.ok).toBe(false);
  });

  it("sem archive ou sem validações → INVALIDO (nunca válido por omissão)", () => {
    expect(manifesto([{ id: "x", ok: true, detalhe: "" }], false).estado).toBe("INVALIDO");
    expect(manifesto([]).estado).toBe("INVALIDO");
  });

  it("avisos não mudam o estado", () => {
    const r = validarBackup(pre({ sequencias: { venda: { valor: 1, maiorEmitido: 2, ok: false } }, referencias: { "x→y": 1 } }), assinatura(), archive());
    expect(r.avisos.join(" ")).toContain("sequências");
    expect(manifesto(r.validacoes).estado).toBe("VALIDO_LOCAL");
  });
});

describe("restore: archive × manifesto e versão do destino", () => {
  it("archive conforme o manifesto → ok; contagem divergente → recusa", () => {
    const m = manifesto(validarBackup(pre(), assinatura(), archive()).validacoes);
    expect(validarArchiveParaRestore(archive(), m).every((v) => v.ok)).toBe(true);
    expect(validarArchiveParaRestore(archive("8.0.37", 5), m).find((v) => v.id === "archive.contagens_iguais_manifesto")?.ok).toBe(false);
  });

  it("versão: mesma série 8.0 aceita (correção diferente é registrada); 8.2 ou desconhecida → recusa", () => {
    expect(verificarVersaoDestino("8.0.37", "8.0.37").ok).toBe(true);
    expect(verificarVersaoDestino("8.0.37", "8.0.36")).toMatchObject({ ok: true });
    expect(verificarVersaoDestino("8.0.37", "8.0.36").detalhe).toContain("correção diferente");
    expect(verificarVersaoDestino("8.0.37", "8.2.1").ok).toBe(false);
    expect(verificarVersaoDestino(null, "8.0.37").ok).toBe(false);
  });
});

describe("Fase 8 (P3-1) — diagnóstico de archive da política anterior à Fase 6 (só explica; a recusa continua)", () => {
  // A lista CONGELADA da política anterior à Fase 6 (as 29), nunca derivada da política atual.
  const ANTIGAS_29 = [...INCLUIDAS_POLITICA_ANTERIOR_FASE6].sort();
  const archiveDe = (nomes: readonly string[], db = BANCO_ORIGEM) =>
    lerArchive(montarArchive({ colecoes: nomes.map((c) => ({ db, colecao: c, docs: c === "produtos" ? [{ i: 0 }, { i: 1 }] : [] })) }));
  /** Manifesto VALIDO_LOCAL como o gerado pela política anterior: declara as 29 e as contagens de cada uma. */
  const manifestoDe = (incluidas: unknown) => {
    const m = manifesto(validarBackup(pre(), assinatura(), archive()).validacoes);
    return { ...m, politica: { ...m.politica, colecoesIncluidas: incluidas as string[] }, archive: { ...m.archive!, documentosPorColecao: Object.fromEntries(ANTIGAS_29.map((c) => [c, c === "produtos" ? 2 : 0])) } };
  };
  const diag = <T extends { id: string }>(vs: T[]): T[] => vs.filter((v) => v.id === ID_DIAGNOSTICO_POLITICA_ANTERIOR);
  const falhas = (vs: { id: string; ok: boolean }[]) => vs.filter((v) => !v.ok).map((v) => v.id).sort();

  it("archive + manifesto de 29: recusa intacta (colecoes_exatas) + mensagem explicativa, também reprovada", () => {
    const v = validarArchiveParaRestore(archiveDe(ANTIGAS_29), manifestoDe(ANTIGAS_29));
    expect(v.every((x) => x.ok)).toBe(false);
    // Aquisições — a política atual tem coleções que o archive antigo não tem: a comparação de contagens também reprova.
    expect(falhas(v)).toEqual(["archive.colecoes_exatas", "archive.contagens_iguais_manifesto", ID_DIAGNOSTICO_POLITICA_ANTERIOR].sort());
    expect(diag(v)).toEqual([{ id: ID_DIAGNOSTICO_POLITICA_ANTERIOR, ok: false, detalhe: MENSAGEM_POLITICA_ANTERIOR_FASE6 }]);
    expect(MENSAGEM_POLITICA_ANTERIOR_FASE6).toContain("política anterior à Fase 6 (29 coleções)");
    expect(MENSAGEM_POLITICA_ANTERIOR_FASE6).toContain("e33e1af");
  });

  it("a ordem das coleções no manifesto não importa (comparação por conjunto ordenado)", () => {
    expect(diag(validarArchiveParaRestore(archiveDe(ANTIGAS_29), manifestoDe([...ANTIGAS_29].reverse())))).toHaveLength(1);
  });

  it("sem identificação confiável → só a recusa genérica (nenhuma mensagem)", () => {
    const casos: [string, readonly string[], unknown, string?][] = [
      ["manifesto sem política", ANTIGAS_29, undefined],
      ["manifesto com lista inválida", ANTIGAS_29, [1, 2, 3]],
      ["manifesto da política atual (17)", ANTIGAS_29, [...COLECOES_BACKUP]],
      ["manifesto de 29 com outro nome no lugar", ANTIGAS_29, [...COLECOES_BACKUP, "mensagens_whatsapp", "outra"]],
      ["archive com só 1 das históricas", ANTIGAS_29.filter((c) => c !== "whatsapp_bloqueios"), ANTIGAS_29],
      ["archive de 29 + coleção desconhecida", [...ANTIGAS_29, "colecao_nova"], ANTIGAS_29],
      ["archive com coleção funcional faltando", ANTIGAS_29.filter((c) => c !== "vendas"), ANTIGAS_29],
      ["archive com a whatsapp_janelas (excluída também na política anterior)", [...ANTIGAS_29, "whatsapp_janelas"], ANTIGAS_29],
      ["archive de outro banco", ANTIGAS_29, ANTIGAS_29, "outroDB"],
    ];
    for (const [nome, nomesArchive, incluidas, db] of casos) {
      const m = incluidas === undefined ? (({ politica: _p, ...resto }) => resto)(manifestoDe(ANTIGAS_29)) : manifestoDe(incluidas);
      const v = validarArchiveParaRestore(archiveDe(nomesArchive, db), m as Parameters<typeof validarArchiveParaRestore>[1]);
      expect({ nome, diagnostico: diag(v).length, recusado: !v.every((x) => x.ok) }).toEqual({ nome, diagnostico: 0, recusado: true });
    }
  });

  it("archive da política atual: aprovado como antes, sem diagnóstico (mesmo com manifesto adulterado para 29)", () => {
    const m = manifesto(validarBackup(pre(), assinatura(), archive()).validacoes);
    expect(validarArchiveParaRestore(archive(), m).every((v) => v.ok)).toBe(true);
    expect(diag(validarArchiveParaRestore(archive(), m))).toEqual([]);
    expect(diagnosticarPoliticaAnterior(archive(), { politica: { ...m.politica, colecoesIncluidas: ANTIGAS_29 } })).toBeNull();
  });

  it("o diagnóstico nunca aprova e não altera o manifesto nem o archive lido", () => {
    const a = archiveDe(ANTIGAS_29);
    const m = manifestoDe(ANTIGAS_29);
    const antesA = JSON.stringify(a);
    const antesM = JSON.stringify(m);
    const d = diagnosticarPoliticaAnterior(a, m);
    expect(d?.ok).toBe(false);
    validarArchiveParaRestore(a, m);
    expect(JSON.stringify(a)).toBe(antesA);
    expect(JSON.stringify(m)).toBe(antesM);
  });
});
