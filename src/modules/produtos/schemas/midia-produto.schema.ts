import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { SchemaTypes, type Types } from "mongoose";
import { aplicarSerializacaoPadrao } from "../../../database/mongoose-json.util.js";
import { TIPOS_DE_MIDIA, type TipoMidia } from "../../media/media.constants.js";

/**
 * Item da galeria (`Produto.midias[]`). Fica EMBUTIDO no produto (nunca numa coleção própria): toda mutação da
 * galeria acontece numa única escrita do produto, protegida pelo `__v` de `salvarComRetentativa`, sem transação
 * multi-documento.
 *
 * `_id` é o `uploadId` do registro em `uploads_midia` (string UUID), não um ObjectId gerado: é isso que torna a
 * confirmação idempotente (o mesmo upload nunca entra duas vezes). Só mídias ATIVAS ficam aqui — pendentes e
 * removidas vivem apenas em `uploads_midia`. Fase 7: toda mídia veio de um upload confirmado no R2 (a origem
 * "legado", de URL externa sem chave, foi eliminada).
 */
@Schema({ _id: false })
export class MidiaProduto {
  @Prop({ type: String, required: true })
  _id!: string;

  @Prop({ type: String, required: true, enum: TIPOS_DE_MIDIA })
  tipo!: TipoMidia;

  /** Chave do objeto no R2 (sempre sob `products/{produtoId}/`). */
  @Prop({ type: String, required: true })
  chave!: string;

  /** URL pública montada pelo backend (nunca recebida do cliente). */
  @Prop({ type: String, required: true })
  url!: string;

  @Prop({ type: String, required: true })
  contentType!: string;

  /** Bytes. */
  @Prop({ type: Number, required: true })
  tamanho!: number;

  @Prop({ type: String, default: null })
  nomeOriginal!: string | null;

  /**
   * Fase 7 — variante DONA da imagem (obrigatória para imagem; sempre `null` para vídeo, que é do produto). Fixada na
   * solicitação do upload e nunca trocada depois.
   */
  @Prop({ type: SchemaTypes.ObjectId, default: null })
  varianteId!: Types.ObjectId | null;

  /** Posição dentro da galeria da própria variante (só é comparada entre imagens da mesma variante). */
  @Prop({ type: Number, required: true, min: 0, validate: { validator: Number.isInteger, message: "ordem deve ser inteira." } })
  ordem!: number;

  @Prop({ type: Date, required: true })
  criadoEm!: Date;

  @Prop({ type: String, default: null })
  criadoPor!: string | null;
}

export const MidiaProdutoSchema = SchemaFactory.createForClass(MidiaProduto);
aplicarSerializacaoPadrao(MidiaProdutoSchema);
