import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { SchemaTypes, type HydratedDocument, type Types } from "mongoose";
import { MODOS_PRECO, type ModoPreco } from "../../../common/utils/formacao-preco.util.js";
import { aplicarSerializacaoPadrao } from "../../../database/mongoose-json.util.js";

export const SITUACOES_AQUISICAO = ["rascunho", "confirmada"] as const;
export type SituacaoAquisicao = (typeof SITUACOES_AQUISICAO)[number];

/**
 * Uma combinação cor × tamanho × quantidade ADQUIRIDA de um item. A quantidade só muda por edição administrativa da
 * aquisição; vendas, devoluções e ajustes de estoque nunca a alteram (spec v3, seção 11.4).
 */
@Schema({ _id: false })
export class CombinacaoAquisicao {
  /** Ids no produto — resolvidos (ou criados) na confirmação; `null` enquanto rascunho, se a cor/tamanho ainda não existe. */
  @Prop({ type: String, default: null })
  varianteId!: string | null;

  @Prop({ type: String, default: null })
  codVariante!: string | null;

  @Prop({ type: String, default: null })
  tamanhoId!: string | null;

  /** Rótulos (snapshot) — normalizados pelas regras do cadastro de variantes. */
  @Prop({ type: String, required: true })
  cor!: string;

  @Prop({ type: String, required: true })
  tamanho!: string;

  @Prop({ type: Number, required: true, min: 1 })
  quantidade!: number;
}
export const CombinacaoAquisicaoSchema = SchemaFactory.createForClass(CombinacaoAquisicao);

/** Item = um produto (lote) da aquisição, com custo, formação de preço e as combinações adquiridas. */
@Schema({ _id: true })
export class ItemAquisicao {
  _id!: Types.ObjectId;

  /** Referência ao produto (pode deixar de existir depois da exclusão física — os snapshots abaixo continuam). */
  @Prop({ type: SchemaTypes.ObjectId, required: true })
  produtoId!: Types.ObjectId;

  @Prop({ type: String, required: true })
  codProduto!: string;

  @Prop({ type: String, required: true })
  nomeProduto!: string;

  /** Nome normalizado (minúsculas, sem acento/espaços extras) — base da consulta informativa de "último custo". */
  @Prop({ type: String, required: true })
  nomeNormalizado!: string;

  @Prop({ type: String, required: true })
  categoria!: string;

  @Prop({ type: String, default: null })
  fornecedorId!: string | null;

  @Prop({ type: Number, required: true, min: 0 })
  custoUnitario!: number;

  @Prop({ type: String, required: true, enum: MODOS_PRECO })
  modoPreco!: ModoPreco;

  /** `null` só no modo "preco" com custo 0. */
  @Prop({ type: Number, default: null, min: 0 })
  percentualAcrescimo!: number | null;

  @Prop({ type: Number, required: true, min: 0 })
  precoSugerido!: number;

  @Prop({ type: Number, required: true, min: 1 })
  quantidadeTotal!: number;

  @Prop({ type: Number, required: true, min: 0 })
  custoTotal!: number;

  @Prop({ type: Number, required: true, min: 0 })
  receitaPotencial!: number;

  @Prop({ type: [CombinacaoAquisicaoSchema], default: [] })
  combinacoes!: CombinacaoAquisicao[];
}
export const ItemAquisicaoSchema = SchemaFactory.createForClass(ItemAquisicao);
aplicarSerializacaoPadrao(ItemAquisicaoSchema, ["nomeNormalizado"]);

/**
 * Aquisição (spec v3) — uma compra de mercadorias num local. Rascunho não movimenta estoque; a confirmação dá entrada
 * de tudo numa transação; depois disso a aquisição continua editável, com validação contra o que já saiu.
 * Sem fornecedor (o fornecedor fica no produto). Valores em reais, 2 casas, calculados no Backend.
 */
@Schema({
  collection: "aquisicoes",
  versionKey: "__v",
  optimisticConcurrency: true,
  timestamps: { createdAt: "criadoEm", updatedAt: "atualizadoEm" },
})
export class Aquisicao {
  @Prop({ type: String, required: true, unique: true })
  codAquisicao!: string;

  @Prop({ type: String, required: true, enum: SITUACOES_AQUISICAO, default: "rascunho" })
  situacao!: SituacaoAquisicao;

  /** Data da compra (dia civil, gravada às 12:00 UTC para não mudar de dia em nenhum fuso). */
  @Prop({ type: Date, required: true })
  data!: Date;

  @Prop({ type: String, required: true, trim: true, maxlength: 80 })
  local!: string;

  @Prop({ type: String, required: true, trim: true, maxlength: 80 })
  cidade!: string;

  @Prop({ type: String, required: true, uppercase: true, minlength: 2, maxlength: 2 })
  uf!: string;

  @Prop({ type: String, default: null, maxlength: 1000 })
  observacao!: string | null;

  @Prop({ type: Number, default: 0, min: 0 })
  valorOperacional!: number;

  @Prop({ type: String, default: null, maxlength: 500 })
  complementoOperacional!: string | null;

  @Prop({ type: [ItemAquisicaoSchema], default: [] })
  itens!: Types.DocumentArray<ItemAquisicao>;

  // Totais — sempre recalculados pelo Backend.
  @Prop({ type: Number, default: 0 })
  totalMercadorias!: number;

  @Prop({ type: Number, default: 0 })
  desembolsoTotal!: number;

  @Prop({ type: Number, default: 0 })
  quantidadeProdutos!: number;

  @Prop({ type: Number, default: 0 })
  quantidadeUnidades!: number;

  @Prop({ type: Number, default: 0 })
  receitaPotencial!: number;

  @Prop({ type: Date, default: null })
  confirmadaEm!: Date | null;

  /** Chave de idempotência da criação do rascunho. Interna. */
  @Prop({ type: String, required: false })
  idempotencyKey?: string;

  criadoEm!: Date;
  atualizadoEm!: Date;
}

export type AquisicaoDocument = HydratedDocument<Aquisicao>;
export const AquisicaoSchema = SchemaFactory.createForClass(Aquisicao);
aplicarSerializacaoPadrao(AquisicaoSchema, ["idempotencyKey"]);
// Concorrência otimista: o cliente devolve `versao` (= `__v`, que a serialização padrão oculta) em toda edição.
AquisicaoSchema.virtual("versao").get(function (this: { __v?: number }) {
  return this.__v ?? 0;
});

AquisicaoSchema.index(
  { idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } }, name: "idempotencyKey_unico_parcial" },
);
AquisicaoSchema.index({ situacao: 1, data: -1, _id: -1 });
AquisicaoSchema.index({ local: 1, cidade: 1, uf: 1, data: -1 });
// Um produto (lote) pertence a no máximo UMA aquisição: único entre documentos (dentro do mesmo documento o service
// recusa duplicidade). Multikey sobre itens.produtoId.
AquisicaoSchema.index({ "itens.produtoId": 1 }, { unique: true, partialFilterExpression: { "itens.produtoId": { $exists: true } }, name: "itens_produtoId_unico" });
AquisicaoSchema.index({ "itens.nomeNormalizado": 1, situacao: 1, data: -1 });
