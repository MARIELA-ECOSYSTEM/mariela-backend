import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { SchemaTypes, type HydratedDocument, type Types } from "mongoose";
import { aplicarSerializacaoPadrao } from "../../../database/mongoose-json.util.js";

export type TipoMovimentacaoEstoque = "entrada" | "saida";
/**
 * Origem de cada linha do ledger:
 *  - `manual`: entrada/saída do módulo Estoque;
 *  - `venda` / `cancelamento`: baixa da venda e devolução ao estoque (inclusive a devolução que reconstrói um produto
 *    excluído — ajuste A-2: é sempre uma entrada por devolução vinculada à venda, nunca aquisição nem abertura);
 *  - `abertura`: saldo inicial de um produto de estoque de abertura (sem aquisição);
 *  - `cadastro`: nome antigo (Fase 22.3) do saldo inicial do tamanho — registros anteriores; lido como `abertura`;
 *  - `aquisicao`: entrada da confirmação de uma aquisição; `aquisicao_ajuste`: correção administrativa de quantidade
 *    de uma aquisição já confirmada (entrada ou saída).
 */
export const ORIGENS_MOVIMENTACAO_ESTOQUE = ["manual", "venda", "cancelamento", "cadastro", "abertura", "aquisicao", "aquisicao_ajuste"] as const;
export type OrigemMovimentacaoEstoque = (typeof ORIGENS_MOVIMENTACAO_ESTOQUE)[number];

/**
 * Collection própria (decisão de negócio já aprovada) — o estoque em si
 * continua vivendo no produto (`variantes[].tamanhos[].quantidade`); isto é
 * só o HISTÓRICO append-only de cada ajuste, para auditoria e conferência de
 * inventário. Nunca é a fonte de verdade da quantidade atual.
 */
@Schema({ collection: "movimentacoes_estoque", versionKey: false, timestamps: { createdAt: "criadoEm", updatedAt: false } })
export class MovimentacaoEstoque {
  @Prop({ type: SchemaTypes.ObjectId, required: true, index: true })
  produtoId!: Types.ObjectId;

  @Prop({ type: String, required: true })
  varianteId!: string;

  @Prop({ type: String, required: true })
  tamanhoId!: string;

  @Prop({ type: String, required: true, enum: ["entrada", "saida"] })
  tipo!: TipoMovimentacaoEstoque;

  @Prop({ type: Number, required: true, min: 1 })
  quantidade!: number;

  @Prop({ type: Number, required: true, min: 0 })
  saldoResultante!: number;

  /** Obrigatório só para saída — a validação em si vive no DTO/service. */
  @Prop({ type: String, default: null })
  motivo!: string | null;

  /** `null` enquanto a autenticação não existir — nunca inventar identidade. */
  @Prop({ type: String, default: null })
  usuarioId!: string | null;

  /**
   * Fase 60.4.3.4.15 (F04) — rastreabilidade do saldo: de onde veio a movimentação. `manual` = entrada/saída do
   * módulo Estoque (padrão — registros anteriores a esta fase não têm o campo e são lidos como manuais); `venda` e
   * `cancelamento` são gravados NA MESMA TRANSAÇÃO que altera o saldo do produto, então saldo e histórico nunca
   * divergem por falha parcial.
   */
  @Prop({ type: String, enum: ORIGENS_MOVIMENTACAO_ESTOQUE, default: "manual" })
  origem!: OrigemMovimentacaoEstoque;

  /** Venda que originou a movimentação (`origem` = `venda` ou `cancelamento`); `null` nas manuais. */
  @Prop({ type: String, default: null, index: true })
  vendaId!: string | null;

  /** Aquisições — aquisição que originou a movimentação (`aquisicao`/`aquisicao_ajuste`); `null` nas demais. */
  @Prop({ type: SchemaTypes.ObjectId, default: null })
  aquisicaoId!: Types.ObjectId | null;

  /**
   * Aquisições — SNAPSHOT do item movimentado no momento da movimentação. O produto pode ser excluído fisicamente
   * depois; o histórico continua legível sem ele. Registros anteriores não têm estes campos (`null`).
   */
  @Prop({ type: String, default: null })
  codProduto!: string | null;

  @Prop({ type: String, default: null })
  nomeProduto!: string | null;

  @Prop({ type: String, default: null })
  cor!: string | null;

  @Prop({ type: String, default: null })
  tamanho!: string | null;

  /**
   * Fase 22.1 — chave de idempotência OPCIONAL das movimentações MANUAIS (`POST /estoque/entrada|saida`). Sem
   * `default`: movimentações sem chave (inclusive as de venda/cancelamento) continuam gravadas sem o campo, como antes.
   * Unicidade garantida pelo índice parcial abaixo — persiste entre reinicializações e entre instâncias.
   */
  @Prop({ type: String, required: false })
  idempotencyKey?: string;

  /**
   * Fase 22.1 — "assinatura" da operação manual que usou `idempotencyKey` (operação, produto, variante, tamanho,
   * quantidade e motivo, em JSON canônico). Uma repetição da chave só é aceita como replay se a assinatura for igual;
   * diferente → 409. Nunca contém dado sensível.
   */
  @Prop({ type: String, required: false })
  idempotencyAssinatura?: string;
}

export type MovimentacaoEstoqueDocument = HydratedDocument<MovimentacaoEstoque>;
export const MovimentacaoEstoqueSchema = SchemaFactory.createForClass(MovimentacaoEstoque);
aplicarSerializacaoPadrao(MovimentacaoEstoqueSchema);
// Fase 22.1 — mesmo padrão de `movimentos_caixa` (Etapa 10.13): único só entre os documentos que TÊM chave (string);
// os demais (sem o campo) ficam fora do índice. Nenhum documento existente tem o campo, então a criação é segura.
MovimentacaoEstoqueSchema.index(
  { idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } }, name: "idempotencyKey_unico_parcial" },
);
// Fase 8.1 (F-05) — leitura do histórico (`GET /estoque/movimentacoes`), sempre ordenada por `criadoEm` desc + `_id`:
//   - sem filtro de produto: percorre `criadoEm_id_desc` já na ordem pedida (sem sort em memória);
//   - com `produtoId` (o filtro mais comum na tela de um produto): igualdade + ordem no mesmo índice. Variante, tamanho
//     e tipo são filtrados sobre as linhas desse produto.
// Só ADICIONA índices (o `produtoId` simples existente fica): nenhum documento muda, nenhuma migração.
MovimentacaoEstoqueSchema.index({ criadoEm: -1, _id: -1 }, { name: "criadoEm_id_desc" });
MovimentacaoEstoqueSchema.index({ produtoId: 1, criadoEm: -1, _id: -1 }, { name: "produtoId_criadoEm_id_desc" });
// Aquisições — movimentações de uma aquisição (confirmação, ajustes e relatórios). Parcial: só as que têm aquisição.
MovimentacaoEstoqueSchema.index(
  { aquisicaoId: 1, criadoEm: -1 },
  { name: "aquisicaoId_parcial", partialFilterExpression: { aquisicaoId: { $type: "objectId" } } },
);
