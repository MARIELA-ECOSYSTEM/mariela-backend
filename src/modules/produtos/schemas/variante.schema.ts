import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import type { HydratedDocument, Types } from "mongoose";
import { aplicarSerializacaoPadrao } from "../../../database/mongoose-json.util.js";
import { Tamanho, TamanhoSchema } from "./tamanho.schema.js";

/**
 * Subdocumento com `_id` próprio (ObjectId, exposto como `id`) — mesma
 * justificativa do tamanho: `varianteId` já é referenciado pelo frontend em
 * estoque, foto principal, e futuramente por vendas.
 *
 * `corNormalizada` existe SÓ para permitir uma verificação de unicidade
 * atômica via filtro de query (`$ne` na própria operação de `$push`), sem uma
 * janela de corrida entre "ler variantes" e "gravar nova variante" — nunca é
 * exposta na API (removida por `aplicarSerializacaoPadrao`).
 */
@Schema({ _id: true })
export class Variante {
  @Prop({ type: String, required: true })
  cor!: string;

  @Prop({ type: String, required: true })
  corNormalizada!: string;

  @Prop({ type: String, required: true })
  codVariante!: string;

  @Prop({ type: Number, required: true, min: 0, default: 0 })
  quantidadeVariante!: number;

  /**
   * Fase 7 — imagem principal da GALERIA DESTA VARIANTE: `_id` de uma imagem de `Produto.midias` com este
   * `varianteId`, ou `null`. Sem marcação válida, a principal efetiva é a primeira imagem da variante pela ordem
   * (`utils/midias.util.ts`). Substitui os campos legados `foto`/`video` (removidos).
   */
  @Prop({ type: String, default: null })
  midiaPrincipalId!: string | null;

  @Prop({ type: [TamanhoSchema], default: [] })
  tamanhos!: Types.DocumentArray<Tamanho>;
}

export type VarianteDocument = HydratedDocument<Variante>;
export const VarianteSchema = SchemaFactory.createForClass(Variante);
aplicarSerializacaoPadrao(VarianteSchema, ["corNormalizada"]);
