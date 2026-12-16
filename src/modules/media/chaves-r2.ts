import { PREFIXO_CHAVE_PRODUTOS, PREFIXO_CHAVE_SNAPSHOTS_VENDA } from "./media.constants.js";

/**
 * Fase 7.6.2 — resolução ÚNICA das chaves de objeto no R2, com um PREFIXO DE AMBIENTE opcional (`R2_KEY_PREFIX`).
 *
 *   - sem prefixo (produção): chaves exatamente como antes — `products/{produtoId}/{uploadId}.{ext}` e
 *     `sales-snapshots/{vendaId}/{itemId}.webp`;
 *   - com prefixo (ex.: homologação `homologacao-fase76`): as MESMAS chaves sob `homologacao-fase76/…`.
 *
 * Toda chave gravada, lida, assinada, excluída ou listada passa por aqui: os serviços montam as chaves com
 * {@link ChavesR2}, e o provider do R2 recusa (antes de qualquer rede) uma chave fora do escopo do prefixo configurado.
 * O cliente nunca informa chave; os identificadores vêm do banco e são validados como um único segmento.
 */

/** Cada segmento do prefixo: minúsculas, dígitos e hífen; começa e termina por letra/dígito; até 63 caracteres. */
const SEGMENTO_DO_PREFIXO = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAXIMO_DE_SEGMENTOS = 3;
/** Primeiros segmentos reservados às chaves de produção: um prefixo com esses nomes se confundiria com elas. */
const SEGMENTOS_RESERVADOS = new Set([PREFIXO_CHAVE_PRODUTOS, PREFIXO_CHAVE_SNAPSHOTS_VENDA]);
/** Identificador que entra na chave (ObjectId, UUID): um único segmento, sem `/`, `.`, `\` nem espaço. */
const IDENTIFICADOR = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const EXTENSAO = /^[a-z0-9]{2,5}$/;
const TAMANHO_MAXIMO_DA_CHAVE = 1024;

export class PrefixoChavesInvalidoError extends Error {
  override name = "PrefixoChavesInvalidoError";
}

/** Chave fora do escopo do ambiente (ou malformada). Nunca chega ao R2. */
export class ChaveR2ForaDoEscopoError extends Error {
  override name = "ChaveR2ForaDoEscopoError";
}

/**
 * Normaliza e valida o prefixo. Ausente/vazio → `""` (sem prefixo, produção). Aceita UMA barra final (removida);
 * recusa barra inicial, barras duplicadas, `.`/`..`, maiúsculas, espaços e qualquer outro caractere.
 */
export function normalizarPrefixoChaves(valor: string | undefined | null): string {
  const bruto = (valor ?? "").trim();
  if (bruto === "") return "";
  const semBarraFinal = bruto.endsWith("/") ? bruto.slice(0, -1) : bruto;
  const segmentos = semBarraFinal.split("/");
  if (semBarraFinal === "" || segmentos.length > MAXIMO_DE_SEGMENTOS || !segmentos.every((s) => SEGMENTO_DO_PREFIXO.test(s))) {
    throw new PrefixoChavesInvalidoError(
      "R2_KEY_PREFIX inválido: use de 1 a 3 segmentos separados por uma única barra, cada um com letras minúsculas, " +
        'dígitos e hífen (ex.: "homologacao-fase76"); sem barra inicial, barras duplicadas, "." ou "..".',
    );
  }
  if (SEGMENTOS_RESERVADOS.has(segmentos[0]!)) {
    throw new PrefixoChavesInvalidoError(`R2_KEY_PREFIX inválido: "${segmentos[0]}" é reservado às chaves de produção.`);
  }
  return segmentos.join("/");
}

/** Forma da chave: relativa, sem `//`, `\`, controle, `.`/`..` nem espaços nas pontas; até 1024 caracteres. */
export function chaveBemFormada(chave: string): boolean {
  if (typeof chave !== "string" || chave === "" || chave.length > TAMANHO_MAXIMO_DA_CHAVE) return false;
  if (chave.startsWith("/") || chave.includes("//") || chave.includes("\\") || /[\u0000-\u001f\u007f]/.test(chave)) return false;
  if (chave !== chave.trim()) return false;
  return chave.split("/").every((segmento) => segmento !== "." && segmento !== "..");
}

function exigirIdentificador(nome: string, valor: string): string {
  if (!IDENTIFICADOR.test(valor)) throw new ChaveR2ForaDoEscopoError(`${nome} inválido para compor a chave do R2.`);
  return valor;
}

export class ChavesR2 {
  /** Prefixo normalizado (`""` = produção). */
  readonly prefixo: string;

  constructor(prefixo: string | undefined | null = "") {
    this.prefixo = normalizarPrefixoChaves(prefixo);
  }

  /** Raiz de TODAS as chaves deste ambiente: `""` ou `prefixo/`. */
  get raiz(): string {
    return this.prefixo === "" ? "" : `${this.prefixo}/`;
  }

  /** `[prefixo/]products/{produtoId}/` — tudo o que a galeria do produto pode criar ou excluir. */
  diretorioDoProduto(produtoId: string): string {
    return `${this.raiz}${PREFIXO_CHAVE_PRODUTOS}/${exigirIdentificador("produtoId", produtoId)}/`;
  }

  /** `[prefixo/]products/{produtoId}/{uploadId}.{ext}` */
  chaveDaGaleria(produtoId: string, uploadId: string, extensao: string): string {
    if (!EXTENSAO.test(extensao)) throw new ChaveR2ForaDoEscopoError("Extensão inválida para compor a chave do R2.");
    return `${this.diretorioDoProduto(produtoId)}${exigirIdentificador("uploadId", uploadId)}.${extensao}`;
  }

  /** `[prefixo/]sales-snapshots/{vendaId}/{itemId}.{ext}` — cópia reduzida da foto do item vendido. */
  chaveDaFotoDaVenda(vendaId: string, itemId: string, extensao: string): string {
    if (!EXTENSAO.test(extensao)) throw new ChaveR2ForaDoEscopoError("Extensão inválida para compor a chave do R2.");
    return `${this.raiz}${PREFIXO_CHAVE_SNAPSHOTS_VENDA}/${exigirIdentificador("vendaId", vendaId)}/${exigirIdentificador("itemId", itemId)}.${extensao}`;
  }

  /** A chave é bem formada e está sob a raiz deste ambiente (sem prefixo: qualquer chave bem formada). */
  noEscopo(chave: string): boolean {
    return chaveBemFormada(chave) && (this.raiz === "" || (chave.startsWith(this.raiz) && chave.length > this.raiz.length));
  }

  /**
   * Prefixo de LISTAGEM aceito: a raiz do ambiente (`prefixo/`) ou um "diretório" dentro dela (terminado em `/`).
   * Sem prefixo de ambiente (produção) nunca é aceito: nada lista o bucket de produção.
   */
  prefixoDeListagemPermitido(prefixo: string): boolean {
    if (this.prefixo === "" || !prefixo.endsWith("/")) return false;
    return prefixo === this.raiz || (this.noEscopo(prefixo) && chaveBemFormada(prefixo.slice(0, -1)));
  }

  /** A chave pertence à galeria do produto informado (e ao escopo deste ambiente). */
  pertenceAoProduto(chave: string, produtoId: string): boolean {
    if (!IDENTIFICADOR.test(produtoId)) return false;
    const diretorio = this.diretorioDoProduto(produtoId);
    return this.noEscopo(chave) && chave.startsWith(diretorio) && chave.length > diretorio.length && !chave.slice(diretorio.length).includes("/");
  }

  /** Lança {@link ChaveR2ForaDoEscopoError} se a chave estiver fora do escopo. */
  exigirNoEscopo(chave: string): string {
    if (!this.noEscopo(chave)) {
      throw new ChaveR2ForaDoEscopoError(
        this.prefixo === "" ? "Chave do R2 malformada." : `Chave do R2 fora do prefixo configurado (${this.prefixo}/).`,
      );
    }
    return chave;
  }
}
