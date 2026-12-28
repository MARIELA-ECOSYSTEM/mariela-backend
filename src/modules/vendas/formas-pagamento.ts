import { PARCELAS_MAXIMO_CREDITO } from "../adquirentes/adquirentes.constants.js";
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

/** Teto absoluto do crédito (Item 4: 1x a 12x); o limite real é o da tabela de tarifas da adquirente escolhida. */
export const LIMITE_PARCELAS_CREDITO = PARCELAS_MAXIMO_CREDITO;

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
  /**
   * Item 4 — aceita a identificação da adquirente (cartões: obrigatória; PIX: a adquirente que recebeu o PIX, com a
   * tarifa PIX dela). Dinheiro e FIADO: nunca.
   */
  aceitaAdquirente: boolean;
  /**
   * Item 4 — a forma usa a bandeira do cartão (débito e crédito): os clientes do Backend devem pedi-la. Sem bandeira, só
   * a tarifa PADRÃO da modalidade/parcelas pode ser aplicada (compatibilidade com clientes anteriores ao Item 4).
   */
  usaBandeira: boolean;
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
  DINHEIRO: {
    codigo: "DINHEIRO",
    rotulo: "Dinheiro",
    exigeAdquirente: false,
    aceitaAdquirente: false,
    usaBandeira: false,
    parcelasMax: 1,
    troco: true,
    gaveta: true,
    modalidade: "dinheiro",
  },
  PIX: {
    codigo: "PIX",
    rotulo: "PIX",
    exigeAdquirente: false,
    aceitaAdquirente: true,
    usaBandeira: false,
    parcelasMax: 1,
    troco: false,
    gaveta: false,
    modalidade: "pix",
  },
  CARTAO_DE_DEBITO: {
    codigo: "CARTAO_DE_DEBITO",
    rotulo: "Cartão de débito",
    exigeAdquirente: true,
    aceitaAdquirente: true,
    usaBandeira: true,
    parcelasMax: 1,
    troco: false,
    gaveta: false,
    modalidade: "debito",
  },
  CARTAO_DE_CREDITO: {
    codigo: "CARTAO_DE_CREDITO",
    rotulo: "Cartão de crédito",
    exigeAdquirente: true,
    aceitaAdquirente: true,
    usaBandeira: true,
    parcelasMax: null,
    troco: false,
    gaveta: false,
    modalidade: "credito",
  },
  FIADO: {
    codigo: "FIADO",
    rotulo: "Fiado",
    exigeAdquirente: false,
    aceitaAdquirente: false,
    usaBandeira: false,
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
  const { rotulo, exigeAdquirente, aceitaAdquirente, usaBandeira, parcelasMax, troco, gaveta } = REGRAS[codigo];
  return { codigo, rotulo, exigeAdquirente, aceitaAdquirente, usaBandeira, parcelasMax, troco, gaveta };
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
 * Código de uma forma GRAVADA. Fase 8.6 — o sistema nunca operou com as formas em texto livre (anteriores à Fase 5.1)
 * e não há registro histórico a apresentar: só os cinco códigos são reconhecidos. Qualquer outro valor (inclusive
 * `FORMA_INDEFINIDA`, da venda de valor zero) devolve `null`.
 */
export function codigoDaForma(registrada: string | null | undefined): FormaPagamento | null {
  if (typeof registrada !== "string") return null;
  const exata = registrada.trim();
  return ehFormaPagamento(exata) ? exata : null;
}

/** Rótulo para exibição de uma forma GRAVADA: o rótulo oficial do código; senão, o texto gravado (ex.: "A definir"). */
export function rotuloDaForma(registrada: string): string {
  const codigo = codigoDaForma(registrada);
  return codigo ? REGRAS[codigo].rotulo : registrada.trim();
}
