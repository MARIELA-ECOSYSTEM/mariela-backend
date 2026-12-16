/**
 * Fase 7.6.2 — limpeza dos objetos SINTÉTICOS de um ambiente no R2: exclui somente o que está sob o prefixo de ambiente
 * configurado (`R2_KEY_PREFIX`, ex.: `homologacao-fase76/`). Produção (sem prefixo) é sempre recusada.
 *
 * Regras (todas verificadas ANTES de qualquer conexão):
 *   - execução local apenas (mesmas proteções dos outros comandos: código-fonte, sem `NODE_ENV=production`, Render
 *     ou Docker);
 *   - `R2_KEY_PREFIX` configurado, válido e NÃO vazio; `--prefixo` repete EXATAMENTE o mesmo valor (confirmação);
 *   - as 5 variáveis do R2 presentes (a listagem precisa do storage, inclusive no dry-run).
 *
 * Execução: lista `prefixo/` (paginado), relata cada objeto encontrado; com `--apply` exclui um a um, conferindo de
 * novo cada chave contra o prefixo, e depois lista outra vez para CONFIRMAR que nada restou. Idempotente: sem objetos,
 * termina com sucesso sem excluir nada. Qualquer falha de listagem, exclusão ou confirmação → código 3, nunca sucesso.
 * Só toca o R2: os dados sintéticos do MongoDB vivem num banco descartável, apagado à parte.
 */
import { ChavesR2, normalizarPrefixoChaves } from "../modules/media/chaves-r2.js";
import type { MediaStorage } from "../modules/media/media.types.js";
import { type AmbienteDeExecucao, descreverArgumento, type Resultado, verificarExecucaoLocal } from "./comando-local.util.js";
import { type ConfigR2, criarStorageR2, lerConfigR2 } from "./limpar-uploads-abandonados.comando.js";

export const ENTRADA_LOCAL_ESPERADA_LIMPEZA_PREFIXO = "src/scripts/limpar-prefixo-r2.ts";

export const CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO = {
  sucesso: 0,
  recusado: 2,
  falha: 3,
} as const;

export const USO_LIMPEZA_PREFIXO = [
  "Uso: bun run midias:limpar-prefixo --prefixo <R2_KEY_PREFIX> [--apply]",
  "  --prefixo <valor>   obrigatório; repita EXATAMENTE o R2_KEY_PREFIX configurado (nunca vazio)",
  "  --apply             exclui os objetos encontrados (sem ele: dry-run, somente listagem)",
  "  Códigos de saída: 0 sucesso | 2 recusado antes de conectar | 3 falha (listagem, exclusão ou confirmação)",
].join("\n");

export type StorageLimpezaPrefixo = Required<Pick<MediaStorage, "listarObjetos" | "excluirObjeto">>;

export interface DependenciasLimpezaPrefixo {
  argv: readonly string[];
  /** Variáveis do processo: `R2_KEY_PREFIX` e as 5 do R2 (os valores do R2 nunca são exibidos). */
  variaveis: Readonly<Record<string, string | undefined>>;
  escrever: (linha: string) => void;
  execucao: AmbienteDeExecucao;
  /** Storage com o prefixo do ambiente (real: `R2PresignerProvider`; testes: falso). */
  criarStorage?: (r2: ConfigR2, prefixo: string) => StorageLimpezaPrefixo;
}

interface OpcoesLimpezaPrefixo {
  prefixo: string;
  aplicar: boolean;
}

export function interpretarArgumentosLimpezaPrefixo(argv: readonly string[]): Resultado<OpcoesLimpezaPrefixo> {
  let prefixo: string | null = null;
  let aplicar = false;
  const vistos = new Set<string>();
  for (let indice = 0; indice < argv.length; indice += 1) {
    const argumento = argv[indice] ?? "";
    if (argumento !== "--prefixo" && argumento !== "--apply") return { ok: false, erro: `Parâmetro desconhecido ${descreverArgumento(argumento)}.` };
    if (vistos.has(argumento)) return { ok: false, erro: `Parâmetro repetido "${argumento}".` };
    vistos.add(argumento);
    if (argumento === "--apply") {
      aplicar = true;
      continue;
    }
    const valor = argv[indice + 1];
    if (valor === undefined || valor.startsWith("--") || valor.trim() === "") return { ok: false, erro: 'O parâmetro "--prefixo" exige um valor (nunca vazio).' };
    indice += 1;
    prefixo = valor;
  }
  if (prefixo === null) return { ok: false, erro: 'O parâmetro "--prefixo <R2_KEY_PREFIX>" é obrigatório.' };
  return { ok: true, valor: { prefixo, aplicar } };
}

/** Executa a limpeza e devolve o código de saída. Nunca escreve credenciais, endpoint nem bucket. */
export async function executarLimpezaPrefixo(dependencias: DependenciasLimpezaPrefixo): Promise<number> {
  const { escrever } = dependencias;
  const recusar = (erro: string, uso = false): number => {
    escrever(`ERRO: ${erro}`);
    if (uso) escrever(USO_LIMPEZA_PREFIXO);
    escrever("Nenhuma conexão foi aberta: nada foi listado nem excluído.");
    return CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.recusado;
  };

  const local = verificarExecucaoLocal(dependencias.execucao, ENTRADA_LOCAL_ESPERADA_LIMPEZA_PREFIXO);
  if (!local.ok) return recusar(local.erro);
  const argumentos = interpretarArgumentosLimpezaPrefixo(dependencias.argv);
  if (!argumentos.ok) return recusar(argumentos.erro, true);

  let configurado: string;
  let informado: string;
  try {
    configurado = normalizarPrefixoChaves(dependencias.variaveis["R2_KEY_PREFIX"]);
    informado = normalizarPrefixoChaves(argumentos.valor.prefixo);
  } catch (erro) {
    return recusar(erro instanceof Error ? erro.message : String(erro));
  }
  if (configurado === "") return recusar("R2_KEY_PREFIX não está configurado: a limpeza por prefixo nunca roda sem prefixo (produção).");
  if (informado !== configurado) return recusar(`--prefixo ("${informado}") é diferente do R2_KEY_PREFIX configurado ("${configurado}").`);
  const r2 = lerConfigR2(dependencias.variaveis);
  if (r2 === null) return recusar("o storage não está configurado (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_BASE_URL).");

  const chaves = new ChavesR2(configurado);
  const raiz = chaves.raiz;
  const storage = (dependencias.criarStorage ?? ((config, prefixo) => criarStorageR2(config, prefixo) as StorageLimpezaPrefixo))(r2, configurado);
  const modo = argumentos.valor.aplicar ? "apply" : "dry-run";
  escrever(`Limpeza do prefixo "${raiz}" — modo ${modo}.`);

  let encontrados: string[];
  try {
    encontrados = await storage.listarObjetos(raiz);
  } catch (erro) {
    escrever(`FALHA: não foi possível listar "${raiz}" (${erro instanceof Error ? erro.name : typeof erro}). Nada foi excluído.`);
    return CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.falha;
  }
  escrever(`Objetos encontrados sob "${raiz}": ${encontrados.length}`);
  for (const chave of encontrados) escrever(`  - ${chave}`);

  if (modo === "dry-run") {
    escrever(encontrados.length === 0 ? "Nada a excluir." : `Dry-run: ${encontrados.length} objeto(s) seriam excluídos com --apply. Nada foi excluído.`);
    return CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.sucesso;
  }

  const excluidos: string[] = [];
  const recusados: string[] = [];
  const falhas: string[] = [];
  for (const chave of encontrados) {
    if (!chave.startsWith(raiz) || !chaves.noEscopo(chave)) {
      recusados.push(chave);
      escrever(`[RECUSADO] ${chave}: fora do prefixo "${raiz}" — não excluído`);
      continue;
    }
    try {
      await storage.excluirObjeto(chave);
      excluidos.push(chave);
      escrever(`[EXCLUIDO] ${chave}`);
    } catch (erro) {
      falhas.push(chave);
      escrever(`[FALHA] ${chave}: ${erro instanceof Error ? erro.name : typeof erro} — continua no bucket`);
    }
  }

  let restantes: string[] | null = null;
  try {
    restantes = await storage.listarObjetos(raiz);
  } catch (erro) {
    escrever(`FALHA: não foi possível listar de novo para confirmar a limpeza (${erro instanceof Error ? erro.name : typeof erro}).`);
  }
  escrever(
    `Resumo: encontrados ${encontrados.length} · excluídos ${excluidos.length} · falhas ${falhas.length} · recusados ${recusados.length} · ` +
      `restantes ${restantes === null ? "não confirmado" : restantes.length}`,
  );
  if (restantes) for (const chave of restantes) escrever(`  restante: ${chave}`);
  const limpo = falhas.length === 0 && recusados.length === 0 && restantes !== null && restantes.length === 0;
  escrever(limpo ? `Prefixo "${raiz}" vazio: limpeza confirmada.` : "Limpeza INCOMPLETA: verifique os itens acima (nada foi declarado como sucesso).");
  return limpo ? CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.sucesso : CODIGOS_DE_SAIDA_LIMPEZA_PREFIXO.falha;
}
