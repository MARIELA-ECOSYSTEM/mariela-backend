import { ApiException } from "../../../common/exceptions/api.exception.js";
import {
  BANDEIRAS,
  PARCELAS_MAXIMAS_SEM_REPASSE,
  type Bandeira,
  type ModalidadeTarifa,
  type OrigemTarifa,
  type ResponsavelTarifa,
  type TipoTarifa,
  type TipoTarifaPix,
} from "../adquirentes.constants.js";
import {
  RepasseInviavelErro,
  deCentavos,
  paraCentavos,
  paraPontosBase,
  tarifaFixaCentavos,
  tarifaPercentualCentavos,
  totalComRepasseCentavos,
} from "./calculo-tarifa.js";

/** Modalidade com tarifa de adquirente: os dois cartões e o PIX (dinheiro e FIADO nunca têm). */
export type ModalidadeComTarifa = ModalidadeTarifa | "pix";

/** O mínimo da adquirente que o cálculo precisa (o `AdquirenteRespostaPublica` serve). */
export interface AdquirenteParaTarifa {
  id: string;
  nome: string;
  tabelaTarifas: { modalidade: ModalidadeTarifa; bandeira?: Bandeira | null; parcelas: number; percentual: number }[];
  pix?: { tipo?: TipoTarifaPix | null; percentual?: number | null; valorFixo?: number | null } | null;
  versaoTabela?: number | null;
}

export interface EntradaTarifa {
  modalidade: ModalidadeComTarifa;
  adquirente: AdquirenteParaTarifa;
  /** Só cartões; `null`/ausente = usa só a tarifa padrão. Validada contra a lista fixa. */
  bandeira?: string | null;
  /** Débito/PIX: 1. Crédito: 1 a 12 (já validado pelo chamador). */
  parcelas: number;
  /** Valor da linha de pagamento, já depois dos descontos comerciais (R$). */
  valorOriginal: number;
}

/**
 * Resultado TIPADO e completo do cálculo — o snapshot do pagamento é este objeto. Valores em R$ (2 casas, calculados em
 * centavos inteiros). `valorBruto` é o valor processado pela adquirente (= `valorCobrado`): com repasse, inclui o
 * acréscimo; sem repasse, é o próprio valor da linha.
 */
export interface ResultadoTarifa {
  modalidade: ModalidadeComTarifa;
  /** `null` só no PIX sem adquirente (`origemConfiguracao: "SEM_ADQUIRENTE"`, sempre isento). */
  adquirenteId: string | null;
  adquirenteNome: string | null;
  bandeira: Bandeira | null;
  parcelas: number;
  origemConfiguracao: OrigemTarifa;
  tipoTarifa: TipoTarifa;
  /** Percentual aplicado (cartões e PIX percentual); `null` em PIX fixo/isento. */
  percentual: number | null;
  /** Valor fixo aplicado (só PIX fixo); `null` nos demais. */
  valorFixo: number | null;
  valorOriginal: number;
  acrescimo: number;
  valorCobrado: number;
  valorBruto: number;
  valorTarifa: number;
  valorLiquido: number;
  responsavel: ResponsavelTarifa;
  /** `null` no PIX sem adquirente (não há tabela). */
  versaoTabela: number | null;
}

/**
 * Item 4 — PIX recebido SEM adquirente identificada (ex.: PIX direto na conta da loja): snapshot coerente e sempre
 * isento — sem tarifa, sem acréscimo, líquido = valor. Não inventa adquirente: `adquirenteId`/`adquirenteNome` nulos e
 * `origemConfiguracao: "SEM_ADQUIRENTE"`. Entra nos relatórios no bruto processado e no líquido estimado.
 */
export function tarifaPixSemAdquirente(valorOriginal: number): ResultadoTarifa {
  const valor = deCentavos(paraCentavos(valorOriginal));
  return {
    modalidade: "pix",
    adquirenteId: null,
    adquirenteNome: null,
    bandeira: null,
    parcelas: 1,
    origemConfiguracao: "SEM_ADQUIRENTE",
    tipoTarifa: "ISENTO",
    percentual: null,
    valorFixo: null,
    valorOriginal: valor,
    acrescimo: 0,
    valorCobrado: valor,
    valorBruto: valor,
    valorTarifa: 0,
    valorLiquido: valor,
    responsavel: "LOJA",
    versaoTabela: null,
  };
}

const invalido = (campo: string, mensagem: string) => ApiException.validation("Dados inválidos.", [{ field: campo, message: mensagem }]);

export function ehBandeira(valor: unknown): valor is Bandeira {
  return typeof valor === "string" && (BANDEIRAS as readonly string[]).includes(valor);
}

/** Crédito acima de 3x: o cliente paga o acréscimo (gross-up). Débito, PIX e crédito até 3x: a loja absorve. */
export function haRepasseAoCliente(modalidade: ModalidadeComTarifa, parcelas: number): boolean {
  return modalidade === "credito" && parcelas > PARCELAS_MAXIMAS_SEM_REPASSE;
}

/**
 * Tarifa de cartão por prioridade: 1) específica da bandeira; 2) padrão da modalidade/parcelas (`bandeira` nula ou
 * ausente — linhas gravadas antes do Item 4 são padrão); 3) nenhuma → `null` (o chamador recusa o pagamento).
 * Padrão NUNCA é confundida com tarifa zero: só existe se foi cadastrada.
 */
export function selecionarTarifaCartao(
  adquirente: AdquirenteParaTarifa,
  modalidade: ModalidadeTarifa,
  bandeira: Bandeira | null,
  parcelas: number,
): { percentual: number; origem: OrigemTarifa } | null {
  const daCombinacao = adquirente.tabelaTarifas.filter((t) => t.modalidade === modalidade && t.parcelas === parcelas);
  if (bandeira) {
    const especifica = daCombinacao.find((t) => t.bandeira === bandeira);
    if (especifica) return { percentual: especifica.percentual, origem: "ESPECIFICA" };
  }
  const padrao = daCombinacao.find((t) => t.bandeira === null || t.bandeira === undefined);
  return padrao ? { percentual: padrao.percentual, origem: "PADRAO" } : null;
}

/**
 * ÚNICO ponto de cálculo da tarifa de um pagamento (venda, recebimento posterior, baixa de parcela e prévia). Recusa
 * explicitamente bandeira inválida, configuração inexistente e repasse inviável — nunca aplica uma tarifa silenciosa.
 */
export function calcularTarifa(entrada: EntradaTarifa, campo = "pagamentos"): ResultadoTarifa {
  const { adquirente, modalidade, parcelas } = entrada;
  const originalC = paraCentavos(entrada.valorOriginal);
  const versaoTabela = adquirente.versaoTabela ?? 1;
  const base = { adquirenteId: adquirente.id, adquirenteNome: adquirente.nome, parcelas, versaoTabela, valorOriginal: deCentavos(originalC) };

  if (modalidade === "pix") {
    if (entrada.bandeira !== undefined && entrada.bandeira !== null) throw invalido(campo, "Bandeira não se aplica ao PIX.");
    const pix = adquirente.pix ?? null;
    const tipo: TipoTarifaPix = pix?.tipo ?? "ISENTO";
    let tarifaC = 0;
    let percentual: number | null = null;
    let valorFixo: number | null = null;
    if (tipo === "PERCENTUAL") {
      percentual = pix?.percentual ?? 0;
      tarifaC = tarifaPercentualCentavos(originalC, paraPontosBase(percentual));
    } else if (tipo === "FIXO") {
      valorFixo = pix?.valorFixo ?? 0;
      tarifaC = tarifaFixaCentavos(originalC, paraCentavos(valorFixo));
    }
    return {
      ...base,
      modalidade,
      bandeira: null,
      origemConfiguracao: "PIX",
      tipoTarifa: tipo,
      percentual,
      valorFixo,
      acrescimo: 0,
      valorCobrado: deCentavos(originalC),
      valorBruto: deCentavos(originalC),
      valorTarifa: deCentavos(tarifaC),
      valorLiquido: deCentavos(originalC - tarifaC),
      responsavel: "LOJA",
    };
  }

  let bandeira: Bandeira | null = null;
  if (entrada.bandeira !== undefined && entrada.bandeira !== null) {
    if (!ehBandeira(entrada.bandeira)) throw invalido(campo, `Bandeira inválida. Use: ${BANDEIRAS.join(", ")}.`);
    bandeira = entrada.bandeira;
  }
  const selecionada = selecionarTarifaCartao(adquirente, modalidade, bandeira, parcelas);
  if (!selecionada) {
    const rotulo = modalidade === "credito" ? `Crédito em ${parcelas}x` : "Pagamento no débito";
    throw invalido(campo, `${rotulo} não está configurado para esta adquirente.`);
  }
  const pontosBase = paraPontosBase(selecionada.percentual);
  const repasse = haRepasseAoCliente(modalidade, parcelas);
  let totalC = originalC;
  if (repasse) {
    try {
      totalC = totalComRepasseCentavos(originalC, pontosBase);
    } catch (erro) {
      if (erro instanceof RepasseInviavelErro) throw invalido(campo, erro.message);
      throw erro;
    }
  }
  const tarifaC = tarifaPercentualCentavos(totalC, pontosBase);
  return {
    ...base,
    modalidade,
    bandeira,
    origemConfiguracao: selecionada.origem,
    tipoTarifa: "PERCENTUAL",
    percentual: selecionada.percentual,
    valorFixo: null,
    acrescimo: deCentavos(totalC - originalC),
    valorCobrado: deCentavos(totalC),
    valorBruto: deCentavos(totalC),
    valorTarifa: deCentavos(tarifaC),
    valorLiquido: deCentavos(totalC - tarifaC),
    responsavel: repasse ? "CLIENTE" : "LOJA",
  };
}
