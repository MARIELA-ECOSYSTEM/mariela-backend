import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { SchemaTypes, type HydratedDocument, type Types } from "mongoose";
import { aplicarSerializacaoPadrao } from "../../../database/mongoose-json.util.js";
import { INSTAGRAM_STATUS, INSTAGRAM_STATUS_PADRAO, INSTAGRAM_URL_MAXIMO, type InstagramStatus } from "../produtos.constants.js";
import { CustoProduto, CustoProdutoSchema, custoDesconhecido } from "./custo-produto.schema.js";
import { MidiaProduto, MidiaProdutoSchema } from "./midia-produto.schema.js";
import { Variante, VarianteSchema } from "./variante.schema.js";

/**
 * Contrato alinhado ao tipo `Produto` já consumido pelo Backoffice
 * (`src/types/produto.ts`) — nomes de campo em PT-BR preservados de propósito.
 *
 * Não existem campos `marca`/`imagemCapa`/`status`: não fazem parte do
 * contrato hoje usado pelo frontend e seriam campos inventados sem consumidor.
 * A disponibilidade continua derivada de `quantidadeTotal` (nunca um campo
 * manual). Aquisições — não há soft delete: a exclusão é FÍSICA (depois de 7 dias zerado), e o histórico (aquisições,
 * vendas, movimentações) guarda os próprios snapshots.
 */
@Schema({
  collection: "produtos",
  versionKey: "__v",
  // Sem isto, Mongoose NUNCA lança VersionError em .save() concorrente (o
  // default e apenas incrementar __v, nao checa-lo) -- salvarComRetentativa
  // dependia disto para funcionar de verdade; sem ele, dois saves
  // concorrentes se sobrescreviam silenciosamente (ultimo escreve vence).
  optimisticConcurrency: true,
  timestamps: { createdAt: "criadoEm", updatedAt: "atualizadoEm" },
})
export class Produto {
  @Prop({ type: String, required: true, unique: true })
  codProduto!: string;

  @Prop({ type: String, required: true, trim: true, maxlength: 120 })
  nome!: string;

  @Prop({ type: String, trim: true, maxlength: 1000, default: "" })
  descricao!: string;

  @Prop({ type: String, required: true, trim: true })
  categoria!: string;

  /**
   * Referências livres (string), não `ref` do Mongoose: os módulos de
   * Coleções/Campanhas/Fornecedores ainda não existem no backend. Quando
   * existirem, isso pode evoluir para `SchemaTypes.ObjectId` com `ref`.
   */
  @Prop({ type: String, default: null })
  colecaoId!: string | null;

  @Prop({ type: String, default: null })
  campanhaId!: string | null;

  @Prop({ type: String, default: null })
  fornecedorId!: string | null;

  @Prop({ type: Number, required: true, min: 0.01 })
  precoVenda!: number;

  /**
   * Aquisições — cada produto representa UM lote: `aquisicaoId` é a aquisição de origem (preenchida na confirmação).
   * `null` = produto de estoque de abertura, ou ainda não estocado.
   */
  @Prop({ type: SchemaTypes.ObjectId, default: null })
  aquisicaoId!: Types.ObjectId | null;

  /** Custo do lote (real, estimado ou desconhecido). Nunca aceito do cliente pelo cadastro do produto. */
  @Prop({ type: CustoProdutoSchema, default: custoDesconhecido })
  custo!: CustoProduto;

  /** Aquisições — preenchido quando o cadastro foi recriado por uma devolução depois da exclusão física. */
  @Prop({ type: Date, default: null })
  reconstruidoEm!: Date | null;

  @Prop({ type: Boolean, default: false })
  ehNovidade!: boolean;

  /**
   * Item 2 do backlog — link opcional da publicação do produto no Instagram (http/https, validado no DTO). `null` = sem
   * link. Produtos anteriores ao item não têm o campo: o `default` do Mongoose devolve `null` na leitura, sem migração.
   */
  @Prop({ type: String, default: null, maxlength: INSTAGRAM_URL_MAXIMO })
  instagramUrl!: string | null;

  /**
   * Item 2 do backlog — status MANUAL de publicação (`PUBLICADO` | `NAO_PUBLICADO`). Independe do link. Produtos
   * anteriores ao item não têm o campo: o `default` devolve `NAO_PUBLICADO` na leitura, sem migração em massa.
   */
  @Prop({ type: String, enum: INSTAGRAM_STATUS, default: INSTAGRAM_STATUS_PADRAO })
  instagramStatus!: InstagramStatus;

  @Prop({ type: Boolean, default: false })
  ehPromocao!: boolean;

  @Prop({ type: Number, default: null })
  precoPromocional!: number | null;

  /** Sempre recalculada a partir de `variantes[].tamanhos[].quantidade` — nunca aceita do cliente. */
  @Prop({ type: Number, default: 0 })
  quantidadeTotal!: number;

  /**
   * Só é preenchida quando um produto que JÁ TEVE estoque volta a zero —
   * nunca no cadastro inicial (que já nasce com `quantidadeTotal = 0`).
   * Volta a `null` assim que o produto tem estoque novamente. Aquisições — base da elegibilidade à exclusão física
   * (7 dias consecutivos zerado), calculada na consulta, sem job nem timer.
   */
  @Prop({ type: Date, default: null })
  estoqueZeradoEm!: Date | null;

  @Prop({ type: [VarianteSchema], default: [] })
  variantes!: Types.DocumentArray<Variante>;

  /**
   * Galeria do produto (ver `MidiaProduto`). Fase 7 — cada IMAGEM pertence a exatamente uma variante
   * (`varianteId`), e cada variante tem a sua própria ordem e a sua principal (`Variante.midiaPrincipalId`); o vídeo
   * é do produto (`varianteId: null`). Regras de leitura: `utils/midias.util.ts`.
   */
  @Prop({ type: [MidiaProdutoSchema], default: [] })
  midias!: Types.DocumentArray<MidiaProduto>;

  /**
   * Fase 8.1 (DT-02) — chave de idempotência OPCIONAL da criação (`POST /produtos`). Sem `default`: produtos criados
   * sem chave (todos os anteriores a esta fase) continuam sem o campo e ficam fora do índice único parcial abaixo.
   * Interna — nunca serializada na resposta.
   */
  @Prop({ type: String, required: false })
  idempotencyKey?: string;

  /**
   * Fase 8.1 (DT-02) — JSON canônico do pedido de criação que usou `idempotencyKey` (campos normalizados como são
   * gravados). Repetir a chave só é replay com a MESMA assinatura; diferente → 409 `IDEMPOTENCY_KEY_CONFLICT`. Interna.
   */
  @Prop({ type: String, required: false })
  idempotencyAssinatura?: string;

  criadoEm!: Date;
  atualizadoEm!: Date;
}

export type ProdutoDocument = HydratedDocument<Produto>;
export const ProdutoSchema = SchemaFactory.createForClass(Produto);

aplicarSerializacaoPadrao(ProdutoSchema, ["idempotencyKey", "idempotencyAssinatura"]);

// Unicidade do código do produto já é criada pelo `unique: true` do `@Prop` acima.
// Unicidade do código de variante — inclusive entre produtos diferentes.
// `sparse` porque produtos sem variantes não têm essa chave no array.
ProdutoSchema.index({ "variantes.codVariante": 1 }, { unique: true, sparse: true });
// Soft delete: toda leitura filtra por ele; index acelera esse filtro sempre presente.
// Filtros de listagem mais comuns.
ProdutoSchema.index({ categoria: 1 });
ProdutoSchema.index({ colecaoId: 1 });
ProdutoSchema.index({ campanhaId: 1 });
ProdutoSchema.index({ fornecedorId: 1 });
ProdutoSchema.index({ quantidadeTotal: 1 });
ProdutoSchema.index({ criadoEm: 1 });
ProdutoSchema.index({ aquisicaoId: 1 });
// Fase 8.1 (DT-02) — mesmo padrão de `movimentacoes_estoque`/`movimentos_caixa`: único só entre os produtos que TÊM
// chave (string). Nenhum produto existente tem o campo, então a criação do índice é segura e não exige migração.
ProdutoSchema.index(
  { idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } }, name: "idempotencyKey_unico_parcial" },
);
