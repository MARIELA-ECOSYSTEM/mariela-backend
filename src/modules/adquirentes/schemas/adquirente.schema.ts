import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import type { HydratedDocument, Types } from "mongoose";
import { aplicarSerializacaoPadrao } from "../../../database/mongoose-json.util.js";
import {
  BANDEIRAS,
  MODALIDADES_TARIFA,
  PARCELAS_MAXIMO_CREDITO,
  PERCENTUAL_MAXIMO,
  TIPOS_TARIFA_PIX,
  type Bandeira,
  type ModalidadeTarifa,
  type TipoTarifaPix,
} from "../adquirentes.constants.js";

/**
 * Entrada da tabela de tarifas de CARTÃO de um Adquirente — embutida (não é uma collection própria: só faz sentido junto
 * do "pai", mesmo padrão já usado por `Variante`/`Tamanho` dentro de `Produto`).
 *
 * Item 4 — `bandeira`: `null` = tarifa PADRÃO da modalidade/parcelas (vale para qualquer bandeira sem tarifa
 * específica). Linhas gravadas antes do Item 4 não têm o campo e são lidas como padrão (default `null`), sem migração.
 * Unicidade (modalidade, bandeira, parcelas) garantida em `AdquirentesService.validarTabelaTarifas`.
 */
@Schema({ _id: true })
export class TarifaConfig {
  @Prop({ type: String, required: true, enum: MODALIDADES_TARIFA })
  modalidade!: ModalidadeTarifa;

  @Prop({ type: String, enum: [...BANDEIRAS, null], default: null })
  bandeira!: Bandeira | null;

  /** Item 4 — limites definitivos: débito 1x (validado no serviço), crédito 1x a 12x. */
  @Prop({ type: Number, required: true, min: 1, max: PARCELAS_MAXIMO_CREDITO })
  parcelas!: number;

  /** Item 4 — percentual de 0% a 100%. */
  @Prop({ type: Number, required: true, min: 0, max: PERCENTUAL_MAXIMO })
  percentual!: number;
}
export const TarifaConfigSchema = SchemaFactory.createForClass(TarifaConfig);
aplicarSerializacaoPadrao(TarifaConfigSchema);

/**
 * Item 4 — tarifa PIX da adquirente: exatamente UM tipo. ISENTO (padrão, também quando o campo não existe), PERCENTUAL
 * (só `percentual`) ou FIXO (só `valorFixo`, cobrado uma vez por transação). O campo do tipo que não se aplica é sempre
 * `null` (normalizado em `AdquirentesService`).
 */
@Schema({ _id: false })
export class TarifaPixConfig {
  @Prop({ type: String, enum: TIPOS_TARIFA_PIX, default: "ISENTO" })
  tipo!: TipoTarifaPix;

  @Prop({ type: Number, min: 0, max: PERCENTUAL_MAXIMO, default: null })
  percentual!: number | null;

  @Prop({ type: Number, min: 0, default: null })
  valorFixo!: number | null;
}
export const TarifaPixConfigSchema = SchemaFactory.createForClass(TarifaPixConfig);

export function pixIsento(): TarifaPixConfig {
  return { tipo: "ISENTO", percentual: null, valorFixo: null };
}

/**
 * Configuração administrativa de uma adquirente (Stone, Cielo, Rede, ...) — a loja cadastra as suas próprias, não há
 * lista fixa. Item 4 — tarifas de cartão por modalidade × bandeira × parcelas, tarifa PIX e versão da tabela.
 */
@Schema({
  collection: "adquirentes",
  versionKey: "__v",
  // Sem isto, Mongoose NUNCA lança VersionError em .save() concorrente (o
  // default e apenas incrementar __v, nao checa-lo) -- salvarComRetentativa
  // dependia disto para funcionar de verdade; sem ele, dois saves
  // concorrentes se sobrescreviam silenciosamente (ultimo escreve vence).
  optimisticConcurrency: true,
  timestamps: { createdAt: "criadoEm", updatedAt: "atualizadoEm" },
})
export class Adquirente {
  @Prop({ type: String, required: true, trim: true, maxlength: 120 })
  nome!: string;

  /**
   * `nome.trim().toLowerCase()` — existe SOMENTE para a checagem de
   * unicidade case-insensitive (índice único abaixo). Nunca serializada
   * (mesmo padrão de `telefoneNormalizado` em Fornecedores).
   */
  @Prop({ type: String, required: true })
  nomeNormalizado!: string;

  @Prop({ type: Boolean, default: true })
  ativo!: boolean;

  @Prop({ type: String, trim: true, maxlength: 400, default: null })
  observacao!: string | null;

  @Prop({ type: [TarifaConfigSchema], default: [] })
  tabelaTarifas!: Types.DocumentArray<TarifaConfig>;

  /** Item 4 — tarifa PIX. Documentos anteriores não têm o campo: o default devolve ISENTO na leitura. */
  @Prop({ type: TarifaPixConfigSchema, default: pixIsento })
  pix!: TarifaPixConfig;

  /**
   * Item 4 — versão da configuração de tarifas (cartões + PIX). Incrementa só quando os VALORES mudam (salvar a mesma
   * tabela não gera versão). Copiada para o snapshot de cada pagamento. Documentos anteriores: versão 1.
   */
  @Prop({ type: Number, default: 1, min: 1 })
  versaoTabela!: number;

  /** Item 4 — quando a configuração de tarifas mudou pela última vez (`null` = nunca alterada desde o cadastro antigo). */
  @Prop({ type: Date, default: null })
  tabelaAtualizadaEm!: Date | null;

  /** Soft delete. `null` = ativa. Deliberadamente serializada (ver contrato do módulo) — o Backoffice precisa distinguir uma adquirente excluída ao consultar por id. */
  @Prop({ type: Date, default: null })
  excluidoEm!: Date | null;

  criadoEm!: Date;
  atualizadoEm!: Date;
}

export type AdquirenteDocument = HydratedDocument<Adquirente>;
export const AdquirenteSchema = SchemaFactory.createForClass(Adquirente);

aplicarSerializacaoPadrao(AdquirenteSchema, ["nomeNormalizado"]);

// Unicidade case-insensitive de nome, escopada às adquirentes ATIVAS — mesma
// técnica de `telefoneNormalizado` em Fornecedores: um nome pode ser
// reaproveitado depois que a adquirente anterior foi excluída (soft delete).
AdquirenteSchema.index({ nomeNormalizado: 1 }, { unique: true, partialFilterExpression: { excluidoEm: null } });
// Soft delete: toda leitura filtra por ele; index acelera esse filtro sempre presente.
AdquirenteSchema.index({ excluidoEm: 1 });
