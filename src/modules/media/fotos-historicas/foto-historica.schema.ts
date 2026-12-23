import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { SchemaTypes, type HydratedDocument, type Types } from "mongoose";

/**
 * Aquisições (spec v3, seção 13; ajuste A-1) — foto histórica de um produto EXCLUÍDO fisicamente: um documento mínimo
 * por produto (`_id` = id do produto). Só referência e metadados — o arquivo fica no R2. `orfas` = chaves gravadas no
 * R2 por exclusões que não se concretizaram (transação abortada) e cuja remoção imediata falhou; a manutenção as apaga.
 */
@Schema({ collection: "fotos_historicas", versionKey: false, timestamps: { createdAt: false, updatedAt: "atualizadoEm" } })
export class FotoHistorica {
  @Prop({ type: SchemaTypes.ObjectId, required: true })
  _id!: Types.ObjectId;

  /** Chave efetiva (`[prefixo/]historico/{produtoId}-v{versao}-{tentativa}.webp`); `null` quando só há órfãs a limpar. */
  @Prop({ type: String, default: null })
  chave!: string | null;

  @Prop({ type: String, default: null })
  url!: string | null;

  /** `__v` do produto na exclusão que efetivou `chave` (associação explícita chave ↔ versão; `null` em registros antigos). */
  @Prop({ type: Number, default: null })
  versao!: number | null;

  @Prop({ type: [String], default: [] })
  orfas!: string[];

  atualizadoEm!: Date;
}

export type FotoHistoricaDocument = HydratedDocument<FotoHistorica>;
export const FotoHistoricaSchema = SchemaFactory.createForClass(FotoHistorica);
// Manutenção: só os documentos com órfãs (normalmente nenhum).
FotoHistoricaSchema.index({ orfas: 1 }, { partialFilterExpression: { "orfas.0": { $exists: true } }, name: "orfas_pendentes" });
