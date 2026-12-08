import type { Schema } from "mongoose";
import { normalizarFormaPagamento } from "../produtos/utils/normalizacao.util.js";
import type { ModalidadePagamento } from "./vendas.constants.js";

/**
 * Fase 5.1 — FONTE ÚNICA das formas de pagamento. A forma deixa de ser texto livre conferido contra uma lista editável
 * (`configuracoes.formasPagamento`, Fase 55.2) e passa a ser um destes cinco códigos fechados. Nenhum outro valor,
 * sinônimo ou grafia é aceito em operações novas (venda, recebimento, baixa de parcela, movimentação de caixa).
 *
 * Forma, adquirente, tarifa e parcelamento continuam sendo conceitos separados: a forma decide QUAIS regras se aplicam;
 * a adquirente (com a sua tabela de tarifas) continua sendo um cadastro próprio, usado só pelos cartões.
 */
export const FORMAS_PAGAMENTO = ["DINHEIRO", "PIX", "CARTAO_DE_DEBITO", "CARTAO_DE_CREDITO", "FIADO"] as const;
export type FormaPagamento = (typeof FORMAS_PAGAMENTO)[number];

/** Formas aceitas FORA da criação da venda (recebimento posterior, baixa de parcela e movimentação de caixa): todas, menos FIADO. */
export const FORMAS_PAGAMENTO_RECEBIMENTO = ["DINHEIRO", "PIX", "CARTAO_DE_DEBITO", "CARTAO_DE_CREDITO"] as const satisfies readonly FormaPagamento[];
export type FormaPagamentoRecebimento = (typeof FORMAS_PAGAMENTO_RECEBIMENTO)[number];

/** Forma inválida na criação da venda (FIADO aceito). */
export const MENSAGEM_FORMA_VENDA_INVALIDA = `Forma de pagamento inválida. Use: ${FORMAS_PAGAMENTO.join(", ")}.`;

/** Forma inválida fora da criação da venda (recebimento, baixa de parcela e caixa): FIADO não é aceito. */
export const MENSAGEM_FORMA_RECEBIMENTO_INVALIDA = `Forma de pagamento inválida. Use: ${FORMAS_PAGAMENTO_RECEBIMENTO.join(", ")}. FIADO não é aceito aqui.`;

/** Limite de parcelas do FIADO (saldo a receber da cliente). */
export const LIMITE_PARCELAS_FIADO = 12;

/** Teto absoluto do crédito; o limite real é o da tabela de tarifas da adquirente escolhida. */
export const LIMITE_PARCELAS_CREDITO = 24;

/**
 * Valor gravado em `Venda.formaPagamento` quando a venda não tem nenhuma linha de pagamento — só acontece numa venda de
 * valor final zero (desconto de 100%). Não é uma forma de pagamento: nunca é aceito em operação nenhuma.
 */
export const FORMA_INDEFINIDA = "A definir";

export interface RegraFormaPagamento {
  codigo: FormaPagamento;
  /** Rótulo exibido nas telas e nos comprovantes. */
  rotulo: string;
  /** Exige uma adquirente ativa com tarifa configurada para a modalidade. */
  exigeAdquirente: boolean;
  /** Máximo de parcelas aceito; `null` = definido pela tabela de tarifas da adquirente (teto `LIMITE_PARCELAS_CREDITO`). */
  parcelasMax: number | null;
  /** Aceita troco (valor recebido acima do valor da linha, calculado e devolvido no PDV). */
  troco: boolean;
  /** Movimenta o dinheiro físico da gaveta (conferido no fechamento do caixa). */
  gaveta: boolean;
}

/** Regras internas: além do contrato público, a modalidade técnica gravada no pagamento (`PagamentoVenda.modalidade`). */
interface RegraInterna extends RegraFormaPagamento {
  /** `null` = FIADO, que nunca vira um `PagamentoVenda` (é o saldo pendente da venda). */
  modalidade: ModalidadePagamento | null;
}

const REGRAS: Readonly<Record<FormaPagamento, RegraInterna>> = {
  DINHEIRO: { codigo: "DINHEIRO", rotulo: "Dinheiro", exigeAdquirente: false, parcelasMax: 1, troco: true, gaveta: true, modalidade: "dinheiro" },
  PIX: { codigo: "PIX", rotulo: "PIX", exigeAdquirente: false, parcelasMax: 1, troco: false, gaveta: false, modalidade: "pix" },
  CARTAO_DE_DEBITO: {
    codigo: "CARTAO_DE_DEBITO",
    rotulo: "Cartão de débito",
    exigeAdquirente: true,
    parcelasMax: 1,
    troco: false,
    gaveta: false,
    modalidade: "debito",
  },
  CARTAO_DE_CREDITO: {
    codigo: "CARTAO_DE_CREDITO",
    rotulo: "Cartão de crédito",
    exigeAdquirente: true,
    parcelasMax: null,
    troco: false,
    gaveta: false,
    modalidade: "credito",
  },
  FIADO: {
    codigo: "FIADO",
    rotulo: "Fiado",
    exigeAdquirente: false,
    parcelasMax: LIMITE_PARCELAS_FIADO,
    troco: false,
    gaveta: false,
    modalidade: null,
  },
};

/** Lista pública e fixa, na ordem oficial — publicada em `GET /pdv/pagamentos/formas` e `GET /configuracoes/formas-pagamento`. */
export function listarFormasPagamento(): RegraFormaPagamento[] {
  return FORMAS_PAGAMENTO.map(regraDaForma);
}

/** Regra pública de uma forma (cópia — nunca o objeto interno). */
export function regraDaForma(codigo: FormaPagamento): RegraFormaPagamento {
  const { rotulo, exigeAdquirente, parcelasMax, troco, gaveta } = REGRAS[codigo];
  return { codigo, rotulo, exigeAdquirente, parcelasMax, troco, gaveta };
}

/** Modalidade técnica gravada em `PagamentoVenda.modalidade` para uma forma recebida (nunca FIADO). */
export function modalidadeDaForma(codigo: FormaPagamentoRecebimento): ModalidadePagamento {
  return REGRAS[codigo].modalidade as ModalidadePagamento;
}

export function rotuloDaFormaCodigo(codigo: FormaPagamento): string {
  return REGRAS[codigo].rotulo;
}

export function ehFormaPagamento(valor: unknown): valor is FormaPagamento {
  return typeof valor === "string" && (FORMAS_PAGAMENTO as readonly string[]).includes(valor);
}

export function ehFormaPagamentoRecebimento(valor: unknown): valor is FormaPagamentoRecebimento {
  return typeof valor === "string" && (FORMAS_PAGAMENTO_RECEBIMENTO as readonly string[]).includes(valor);
}

/**
 * LEITURA DE REGISTROS ANTIGOS. Antes da Fase 5.1 a forma era texto livre (cadastrado nas Configurações). Os textos
 * abaixo — comparados já normalizados (sem acento, sem diferença de maiúsculas e de espaços, `normalizarFormaPagamento`)
 * — são os nomes históricos conhecidos de cada forma. Servem SÓ para apresentar e classificar registros já gravados
 * (vendas, parcelas, movimentos de caixa); nunca são aceitos numa operação nova e nunca alteram o registro original.
 */
const TEXTOS_HISTORICOS: Readonly<Record<string, FormaPagamento>> = {
  dinheiro: "DINHEIRO",
  pix: "PIX",
  debito: "CARTAO_DE_DEBITO",
  "cartao de debito": "CARTAO_DE_DEBITO",
  "cartao debito": "CARTAO_DE_DEBITO",
  cartao_de_debito: "CARTAO_DE_DEBITO",
  credito: "CARTAO_DE_CREDITO",
  "cartao de credito": "CARTAO_DE_CREDITO",
  "cartao credito": "CARTAO_DE_CREDITO",
  cartao_de_credito: "CARTAO_DE_CREDITO",
  fiado: "FIADO",
};

/**
 * Código de uma forma GRAVADA (código novo ou texto histórico conhecido). `null` = texto histórico desconhecido (ou
 * ausente) — o registro continua legível, com o texto original, e é apresentado como forma antiga.
 */
export function codigoDaForma(registrada: string | null | undefined): FormaPagamento | null {
  if (typeof registrada !== "string") return null;
  const exata = registrada.trim();
  if (ehFormaPagamento(exata)) return exata;
  return TEXTOS_HISTORICOS[normalizarFormaPagamento(registrada)] ?? null;
}

/** Rótulo para exibição de uma forma GRAVADA: o rótulo oficial quando reconhecida; senão, o texto original. */
export function rotuloDaForma(registrada: string): string {
  const codigo = codigoDaForma(registrada);
  return codigo ? REGRAS[codigo].rotulo : registrada.trim();
}

export interface FormaApresentada {
  /** O código quando reconhecida; senão, o texto original (sem espaços periféricos). */
  forma: string;
  /** `true` = texto histórico desconhecido, mantido como foi gravado. */
  antiga: boolean;
}

/** Apresentação de uma forma GRAVADA (camada de leitura): nunca altera o registro — só a resposta da API. */
export function apresentarForma(registrada: string): FormaApresentada {
  const codigo = codigoDaForma(registrada);
  if (codigo) return { forma: codigo, antiga: false };
  const texto = registrada.trim();
  return { forma: texto, antiga: texto !== FORMA_INDEFINIDA };
}

/**
 * Mesma camada de leitura para as projeções montadas à mão (resumos de venda no Caixa, Dashboard, ficha da cliente e
 * do vendedor), que não passam pelo `toJSON` do schema: os campos `formaPagamento`/`formaPagamentoAntiga` da resposta.
 */
export function formaPagamentoParaResposta(registrada: string): { formaPagamento: string; formaPagamentoAntiga: boolean } {
  const { forma, antiga } = apresentarForma(registrada);
  return { formaPagamento: forma, formaPagamentoAntiga: antiga };
}

/**
 * Aplica `apresentarForma` a um objeto já serializado (transform `toJSON`): troca `ret[campo]` pelo código e grava a
 * marca `ret[campoAntiga]`. Campo ausente/`null` (parcela em aberto) fica como está, com a marca `false`.
 */
export function apresentarFormaSerializada(ret: Record<string, unknown>, campo: string, campoAntiga: string): void {
  const valor = ret[campo];
  if (typeof valor !== "string") {
    if (campo in ret) ret[campoAntiga] = false;
    return;
  }
  const { forma, antiga } = apresentarForma(valor);
  ret[campo] = forma;
  ret[campoAntiga] = antiga;
}

/**
 * Encadeia `apresentarFormaSerializada` ao `toJSON` JÁ configurado de um schema (depois de `aplicarSerializacaoPadrao`):
 * toda resposta da API passa a trazer o código e a marca de forma antiga, sem alterar o documento gravado.
 */
export function aplicarApresentacaoDeForma(schema: Schema, campo: string, campoAntiga: string): void {
  const opcoes = (schema.get("toJSON") ?? {}) as { transform?: (doc: unknown, ret: Record<string, unknown>, opcoesToJson: unknown) => unknown };
  const transformarAnterior = opcoes.transform;
  schema.set("toJSON", {
    ...opcoes,
    transform: ((doc: unknown, ret: Record<string, unknown>, opcoesToJson: unknown) => {
      const resultado = (transformarAnterior ? transformarAnterior(doc, ret, opcoesToJson) : ret) as Record<string, unknown>;
      apresentarFormaSerializada(resultado, campo, campoAntiga);
      return resultado;
    }) as never,
  });
}

/**
 * Valores GRAVADOS que representam uma forma — o próprio código e cada texto histórico que `codigoDaForma` reconhece
 * como ele, dentre os `distintos` existentes no banco. Usado pelos filtros: filtrar por DINHEIRO também encontra as
 * vendas antigas gravadas como "Dinheiro". Um valor que não é código (texto antigo desconhecido) filtra só por ele mesmo.
 */
export function valoresGravadosDaForma(valor: string, distintos: readonly string[]): string[] {
  if (!ehFormaPagamento(valor)) return [valor];
  const equivalentes = distintos.filter((gravado) => gravado !== valor && codigoDaForma(gravado) === valor);
  return [valor, ...equivalentes];
}
