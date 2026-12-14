import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { SchemaTypes, type HydratedDocument, type Types } from "mongoose";
import { aplicarSerializacaoPadrao } from "../../../../database/mongoose-json.util.js";
import { ESTADOS_UPLOAD_MIDIA, TIPOS_DE_MIDIA, type EstadoUploadMidia, type TipoMidia } from "../../media.constants.js";

/**
 * Fase 60.1 — registro de TODA chave de objeto que o backend assinou para a galeria (`uploads_midia`). É a fonte
 * de verdade do ciclo de vida do arquivo no R2: `pendente` (assinado, aguardando confirmação) → `confirmado`
 * (o produto referencia a mídia) → `removido` (saiu da galeria; Fase 7: o objeto é excluído do R2 em seguida e
 * `objetoExcluidoEm` registra quando). `descartado` marca uma assinatura que falhou ou um pendente abandonado limpo.
 *
 * `urlExpiraEm` (validade da URL assinada, 10 min) e `limpezaApos` (prazo do registro pendente, 24 h) são
 * conceitos diferentes e nunca compartilham campo. A limpeza futura deve sempre conferir o produto antes de
 * apagar qualquer objeto.
 */
@Schema({ collection: "uploads_midia", versionKey: false })
export class UploadMidia {
  /** `uploadId` (UUID) — também é o `_id` da mídia em `Produto.midias` depois da confirmação. */
  @Prop({ type: String, required: true })
  _id!: string;

  @Prop({ type: SchemaTypes.ObjectId, required: true })
  produtoId!: Types.ObjectId;

  /** `products/{produtoId}/{uploadId}.{ext}` — único (índice abaixo). */
  @Prop({ type: String, required: true })
  chave!: string;

  @Prop({ type: String, required: true, enum: TIPOS_DE_MIDIA })
  tipo!: TipoMidia;

  @Prop({ type: String, required: true })
  contentType!: string;

  @Prop({ type: Number, required: true })
  tamanho!: number;

  @Prop({ type: String, required: true })
  nomeOriginal!: string;

  /**
   * Fase 60.1.1 — mídia da galeria que este upload vai substituir, fixada na SOLICITAÇÃO (fonte de verdade: a
   * confirmação nunca troca nem introduz o alvo). `null` = upload novo. Registros anteriores não têm o campo e
   * valem como `null` (default aplicado na leitura).
   */
  @Prop({ type: String, default: null })
  substituiMidiaId!: string | null;

  /**
   * Fase 7 — variante DONA da imagem, fixada na SOLICITAÇÃO (fonte de verdade: a confirmação nunca a troca). `null`
   * só para vídeo, que é do produto.
   */
  @Prop({ type: SchemaTypes.ObjectId, default: null })
  varianteId!: Types.ObjectId | null;

  @Prop({ type: String, required: true, enum: ESTADOS_UPLOAD_MIDIA, default: "pendente" })
  estado!: EstadoUploadMidia;

  @Prop({ type: String, default: null })
  criadoPor!: string | null;

  @Prop({ type: Date, required: true })
  criadoEm!: Date;

  @Prop({ type: Date, required: true })
  urlExpiraEm!: Date;

  @Prop({ type: Date, required: true })
  limpezaApos!: Date;

  @Prop({ type: Date, default: null })
  confirmadoEm!: Date | null;

  @Prop({ type: Date, default: null })
  removidoEm!: Date | null;

  /**
   * Fase 7 — quando o OBJETO no R2 foi efetivamente excluído. Um registro `removido` com este campo `null` é uma
   * exclusão de arquivo PENDENTE (o R2 falhou depois de a mídia sair da galeria): ela é retomada por um novo
   * `DELETE` da mesma mídia ou pelo comando `midias:limpar-abandonadas`. Nunca fica silenciosa: a resposta do
   * `DELETE` informa `arquivoPendente`.
   */
  @Prop({ type: Date, default: null })
  objetoExcluidoEm!: Date | null;

  /**
   * Fase 60.3.1 — dono da reserva atual (`confirmando` ou `limpando`): token aleatório gerado por quem a adquiriu.
   * Toda transição de saída da reserva é condicionada a este token, então uma execução antiga (cuja reserva foi
   * recuperada por outra) nunca altera o estado de uma execução mais recente. `null` fora de reserva.
   */
  @Prop({ type: String, default: null })
  tokenReserva!: string | null;

  /** Quando a reserva atual foi adquirida — base do prazo de recuperação de uma limpeza interrompida. */
  @Prop({ type: Date, default: null })
  reservadoEm!: Date | null;

  /**
   * Fase 60.3.1 — marca PERMANENTE (nunca apagada) de que alguma execução da limpeza já reservou este registro.
   * A reserva da confirmação exige que ela esteja ausente: um registro tocado pela limpeza nunca mais pode ser
   * confirmado, independentemente de relógio (a reconciliação de um produto que já referencia a mídia não depende
   * da reserva e continua funcionando).
   */
  @Prop({ type: Date, default: null })
  limpezaIniciadaEm!: Date | null;
}

export type UploadMidiaDocument = HydratedDocument<UploadMidia>;
export const UploadMidiaSchema = SchemaFactory.createForClass(UploadMidia);

aplicarSerializacaoPadrao(UploadMidiaSchema);

// Limpeza futura: pendentes com prazo vencido.
UploadMidiaSchema.index({ estado: 1, limpezaApos: 1 });
// Consultas por produto (ex.: pendentes de um produto).
UploadMidiaSchema.index({ produtoId: 1, estado: 1 });
// Fase 7 — exclusões de arquivo pendentes (removidos cujo objeto ainda não saiu do R2).
UploadMidiaSchema.index({ estado: 1, objetoExcluidoEm: 1 });
// Uma chave de objeto nunca é assinada duas vezes.
UploadMidiaSchema.index({ chave: 1 }, { unique: true });
