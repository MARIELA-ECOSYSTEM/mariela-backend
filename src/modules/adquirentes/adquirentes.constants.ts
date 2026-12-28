export const MODALIDADES_TARIFA = ["debito", "credito"] as const;
export type ModalidadeTarifa = (typeof MODALIDADES_TARIFA)[number];

export const PARCELAS_MINIMO = 1;
/** Item 4 — o crédito vai de 1x (à vista) a 12x. Débito: só 1x. */
export const PARCELAS_MAXIMO_CREDITO = 12;

/**
 * Item 4 — lista FIXA de bandeiras (sem cadastro de novas). Códigos estáveis gravados no banco e nos snapshots; o rótulo
 * é só apresentação. Nenhum outro valor é aceito em configuração ou pagamento.
 */
export const BANDEIRAS = ["VISA", "MASTERCARD", "ELO", "HIPERCARD", "AMERICAN_EXPRESS"] as const;
export type Bandeira = (typeof BANDEIRAS)[number];
export const ROTULO_BANDEIRA: Readonly<Record<Bandeira, string>> = {
  VISA: "Visa",
  MASTERCARD: "Mastercard",
  ELO: "Elo",
  HIPERCARD: "Hipercard",
  AMERICAN_EXPRESS: "American Express",
};

/** Item 4 — tarifa PIX da adquirente: exatamente um tipo (nunca percentual e fixo juntos). Ausência = ISENTO. */
export const TIPOS_TARIFA_PIX = ["ISENTO", "PERCENTUAL", "FIXO"] as const;
export type TipoTarifaPix = (typeof TIPOS_TARIFA_PIX)[number];

/** Tipo da tarifa registrada no snapshot do pagamento (cartões são sempre PERCENTUAL). */
export const TIPOS_TARIFA = TIPOS_TARIFA_PIX;
export type TipoTarifa = TipoTarifaPix;

/** De onde veio a configuração usada: tarifa específica da bandeira, tarifa padrão da modalidade/parcelas, ou PIX. */
/** Item 4 — `SEM_ADQUIRENTE`: PIX recebido sem adquirente identificada (ex.: conta da loja) — sempre isento. */
export const ORIGENS_TARIFA = ["ESPECIFICA", "PADRAO", "PIX", "SEM_ADQUIRENTE"] as const;
export type OrigemTarifa = (typeof ORIGENS_TARIFA)[number];

/** Quem arca economicamente com a tarifa: a loja (absorve) ou o cliente (acréscimo por gross-up). */
export const RESPONSAVEIS_TARIFA = ["LOJA", "CLIENTE"] as const;
export type ResponsavelTarifa = (typeof RESPONSAVEIS_TARIFA)[number];

/** Item 4 — crédito em até 3x: a loja absorve a tarifa. A partir de 4x, o cliente paga o acréscimo (gross-up). */
export const PARCELAS_MAXIMAS_SEM_REPASSE = 3;

export const PERCENTUAL_MAXIMO = 100;

export const PAGINA_PADRAO = 1;
export const LIMITE_PADRAO = 20;
export const LIMITE_MAXIMO = 100;
