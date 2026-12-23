import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";

/**
 * Aquisições (spec v3, seção 11.6) — classificação do custo do lote:
 *  - `real`: custo da aquisição (ou da abertura, quando informado);
 *  - `estimado`: abertura sem custo conhecido — preço de venda ÷ 2,4 (acréscimo padrão de 140%), congelado;
 *  - `desconhecido`: produto ainda sem entrada de estoque, ou abertura marcada como "não estimar".
 */
export const CLASSIFICACOES_CUSTO = ["real", "estimado", "desconhecido"] as const;
export type ClassificacaoCusto = (typeof CLASSIFICACOES_CUSTO)[number];

/** Custo do produto/lote. Cada produto representa um único lote: não há custo por variante nem média por tamanho. */
@Schema({ _id: false })
export class CustoProduto {
  /** Reais, 2 casas. `null` só quando `classificacao = "desconhecido"`. */
  @Prop({ type: Number, default: null, min: 0 })
  unitario!: number | null;

  @Prop({ type: String, enum: CLASSIFICACOES_CUSTO, default: "desconhecido" })
  classificacao!: ClassificacaoCusto;

  /**
   * Quando o custo foi definido (confirmação da aquisição ou primeira entrada da abertura). `null` = ainda não
   * definido — distingue "desconhecido por decisão" (abertura "não estimar") de "produto ainda sem estoque".
   */
  @Prop({ type: Date, default: null })
  definidoEm!: Date | null;
}

export const CustoProdutoSchema = SchemaFactory.createForClass(CustoProduto);

/** Custo de um produto recém-criado (antes de qualquer entrada de estoque). */
export function custoDesconhecido(): CustoProduto {
  return { unitario: null, classificacao: "desconhecido", definidoEm: null };
}
