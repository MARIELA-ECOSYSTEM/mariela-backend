import type { Bandeira, ModalidadeTarifa, TipoTarifaPix } from "./adquirentes.constants.js";

export interface TarifaConfigDados {
  modalidade: ModalidadeTarifa;
  /** Item 4 — `null` = tarifa padrão da modalidade/parcelas. */
  bandeira: Bandeira | null;
  parcelas: number;
  percentual: number;
}

/** Item 4 — tarifa PIX normalizada: o campo que não pertence ao tipo é sempre `null`. */
export interface TarifaPixDados {
  tipo: TipoTarifaPix;
  percentual: number | null;
  valorFixo: number | null;
}

/** Formato de entrada do repository — deliberadamente não reusa a classe `@Schema`. */
export interface DadosCriarAdquirente {
  nome: string;
  nomeNormalizado: string;
  ativo: boolean;
  observacao: string | null;
  tabelaTarifas: TarifaConfigDados[];
  pix: TarifaPixDados;
  versaoTabela: number;
  tabelaAtualizadaEm: Date;
  excluidoEm: null;
}
