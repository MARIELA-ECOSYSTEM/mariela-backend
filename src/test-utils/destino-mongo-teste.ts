/**
 * Fase 8.1 (DT-05) — regras ÚNICAS do destino MongoDB aceito pelos testes.
 *
 * Antes desta fase, `MONGODB_URI_TESTE` ausente caía em `mongodb://127.0.0.1:27017/mariela_test` — a porta da instância
 * local que guarda dados reais. Agora nenhum teste tem destino padrão, e todo destino é conferido por host, porta,
 * esquema, credenciais, banco e ambiente — nunca só pelo nome do banco:
 *
 *   1. `NODE_ENV` precisa ser `test`;
 *   2. só `mongodb://` (o `mongodb+srv://` do Atlas é recusado);
 *   3. sem usuário/senha na URI (testes usam MongoDB descartável sem autenticação; credencial indica ambiente real);
 *   4. nenhum host do Atlas (`*.mongodb.net`);
 *   5. cada host precisa ser local (loopback) OU, só com `CI=true`, constar em `MONGODB_TESTE_HOSTS_AUTORIZADOS`
 *      (lista separada por vírgula de nomes exatos — serviço de CI declarado explicitamente no workflow);
 *   6. porta 27017 recusada SEMPRE (inclusive implícita: sem porta, o driver usa 27017);
 *   7. banco `mariela_test*`, `mariela_ci_*` ou `mariela_e2e_*` (minúsculas, dígitos e `_`).
 *
 * As mensagens NUNCA contêm a URI (pode trazer credencial): só o motivo e, quando útil, o nome do banco ou a porta.
 */

export interface HostMongo {
  host: string;
  porta: number;
}

export interface DestinoMongo {
  esquema: "mongodb" | "mongodb+srv";
  hosts: HostMongo[];
  banco: string | null;
  temCredenciais: boolean;
}

export type AmbienteDeTeste = Record<string, string | undefined>;

export type ResultadoDestino = { ok: true } | { ok: false; motivo: string };

export const PORTA_PADRAO_MONGO = 27017;
export const VARIAVEL_URI_TESTE = "MONGODB_URI_TESTE";
export const VARIAVEL_HOSTS_CI = "MONGODB_TESTE_HOSTS_AUTORIZADOS";

const HOSTS_LOCAIS = new Set(["127.0.0.1", "localhost", "::1"]);
const BANCO_PERMITIDO = /^mariela_(test[a-z0-9_]*|ci_[a-z0-9_]+|e2e_[a-z0-9_]+)$/;

export class DestinoMongoTesteRecusadoErro extends Error {
  constructor(motivo: string) {
    super(`[GUARDA MONGODB DE TESTE] Destino recusado: ${motivo}`);
    this.name = "DestinoMongoTesteRecusadoErro";
  }
}

/** Lê uma URI `mongodb://`/`mongodb+srv://` sem conectar. `null` se o formato não for reconhecido. */
export function destinoDaUri(uri: string): DestinoMongo | null {
  const partes = /^(mongodb(?:\+srv)?):\/\/(?:([^@/?]*)@)?([^/?]+)(?:\/([^?]*))?(?:\?.*)?$/.exec(uri.trim());
  if (!partes) return null;
  const [, esquema, credenciais, autoridade = "", caminho] = partes;
  const hosts: HostMongo[] = [];
  for (const bruto of autoridade.split(",")) {
    const item = bruto.trim();
    if (!item) return null;
    const ipv6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(item);
    const simples = /^([^:[\]]+)(?::(\d+))?$/.exec(item);
    const [, host = "", porta] = ipv6 ?? simples ?? [];
    if (!host) return null;
    hosts.push({ host: host.toLowerCase(), porta: porta ? Number(porta) : PORTA_PADRAO_MONGO });
  }
  let banco: string | null = null;
  if (caminho) {
    try {
      banco = decodeURIComponent(caminho);
    } catch {
      return null;
    }
  }
  return {
    esquema: esquema === "mongodb+srv" ? "mongodb+srv" : "mongodb",
    hosts,
    banco: banco || null,
    temCredenciais: credenciais !== undefined,
  };
}

function hostsAutorizadosNoCi(ambiente: AmbienteDeTeste): Set<string> {
  if (ambiente["CI"] !== "true") return new Set();
  return new Set(
    (ambiente[VARIAVEL_HOSTS_CI] ?? "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** Aplica as 7 regras (ver topo do arquivo) a um destino já lido. */
export function avaliarDestinoMongoTeste(destino: DestinoMongo, ambiente: AmbienteDeTeste = process.env): ResultadoDestino {
  if (ambiente["NODE_ENV"] !== "test") return { ok: false, motivo: 'NODE_ENV precisa ser "test" para qualquer conexão de teste.' };
  if (destino.esquema !== "mongodb") return { ok: false, motivo: "mongodb+srv:// (Atlas/DNS) não é aceito em testes." };
  if (destino.temCredenciais) return { ok: false, motivo: "URI com usuário/senha não é aceita em testes (indica um ambiente real)." };
  if (destino.hosts.length === 0) return { ok: false, motivo: "nenhum host informado." };

  const autorizadosCi = hostsAutorizadosNoCi(ambiente);
  for (const { host, porta } of destino.hosts) {
    if (host === "mongodb.net" || host.endsWith(".mongodb.net")) return { ok: false, motivo: "host do MongoDB Atlas não é aceito em testes." };
    if (!HOSTS_LOCAIS.has(host) && !autorizadosCi.has(host)) {
      return {
        ok: false,
        motivo: `host não local e não autorizado. Use um MongoDB descartável local, ou declare o serviço de CI em ${VARIAVEL_HOSTS_CI} (só com CI=true).`,
      };
    }
    if (porta === PORTA_PADRAO_MONGO) {
      return {
        ok: false,
        motivo: `porta ${PORTA_PADRAO_MONGO} recusada (é a da instância local com dados reais; sem porta na URI o driver usa ${PORTA_PADRAO_MONGO}). Use um MongoDB descartável em outra porta.`,
      };
    }
    if (!Number.isInteger(porta) || porta < 1 || porta > 65535) return { ok: false, motivo: "porta inválida." };
  }

  if (!destino.banco) return { ok: false, motivo: "a URI precisa nomear o banco (sem banco o driver usaria \"test\")." };
  if (!BANCO_PERMITIDO.test(destino.banco)) {
    return { ok: false, motivo: `banco "${destino.banco}" fora dos nomes permitidos (mariela_test*, mariela_ci_*, mariela_e2e_*).` };
  }
  return { ok: true };
}

/** Lê e avalia uma URI. Formato não reconhecido também é recusado. */
export function avaliarUriMongoTeste(uri: string, ambiente: AmbienteDeTeste = process.env): ResultadoDestino {
  const destino = destinoDaUri(uri);
  if (!destino) return { ok: false, motivo: "URI em formato não reconhecido (esperado mongodb://<host>:<porta>/<banco>)." };
  return avaliarDestinoMongoTeste(destino, ambiente);
}

/**
 * URI de teste OBRIGATÓRIA e conferida. Lança `DestinoMongoTesteRecusadoErro` (com mensagem clara, sem a URI) se a
 * variável estiver ausente ou o destino for recusado. Nenhum valor padrão.
 */
export function exigirUriMongoTeste(variavel: string = VARIAVEL_URI_TESTE, ambiente: AmbienteDeTeste = process.env): string {
  const uri = ambiente[variavel]?.trim() ?? "";
  if (!uri) {
    throw new DestinoMongoTesteRecusadoErro(
      `${variavel} não está definida. Os testes não têm destino padrão: suba um MongoDB descartável (replica set, porta diferente de ${PORTA_PADRAO_MONGO}) e defina ${variavel}=mongodb://127.0.0.1:<porta>/mariela_test?replicaSet=<nome>.`,
    );
  }
  const resultado = avaliarUriMongoTeste(uri, ambiente);
  if (!resultado.ok) throw new DestinoMongoTesteRecusadoErro(`${variavel}: ${resultado.motivo}`);
  return uri;
}
