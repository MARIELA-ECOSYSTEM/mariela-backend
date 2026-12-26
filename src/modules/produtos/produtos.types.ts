/**
 * Formatos de ENTRADA para criação de documentos/subdocumentos — deliberadamente
 * simples (não reutilizam as classes decoradas `@Schema`, que descrevem o
 * formato PERSISTIDO/lido, com `Types.DocumentArray` etc.). Evita casts
 * artificiais no service só para satisfazer o tipo de subdocumento do Mongoose.
 */

import type { Types } from "mongoose";
import type { InstagramStatus } from "./produtos.constants.js";
import type { CustoProduto } from "./schemas/custo-produto.schema.js";
import type { Variante } from "./schemas/variante.schema.js";

export interface DadosCriarProduto {
  codProduto: string;
  nome: string;
  descricao: string;
  categoria: string;
  colecaoId: string | null;
  campanhaId: string | null;
  fornecedorId: string | null;
  precoVenda: number;
  aquisicaoId: null;
  custo: CustoProduto;
  reconstruidoEm: null;
  ehNovidade: boolean;
  /** Item 2 do backlog — link opcional (`null` = sem link) e status manual de publicação no Instagram. */
  instagramUrl: string | null;
  instagramStatus: InstagramStatus;
  ehPromocao: false;
  precoPromocional: null;
  quantidadeTotal: 0;
  estoqueZeradoEm: null;
  variantes: [];
  /** A galeria sempre nasce vazia: mídia só entra por upload confirmado, depois do produto (e da variante) existir. */
  midias: [];
  /** Fase 8.1 (DT-02) — só presentes quando a criação veio com `idempotencyKey` (ver `Produto.idempotencyKey`). */
  idempotencyKey?: string;
  idempotencyAssinatura?: string;
}

export interface DadosNovaVariante {
  cor: string;
  corNormalizada: string;
  codVariante: string;
  quantidadeVariante: 0;
  /** Fase 7 — a galeria da variante nasce vazia (sem principal). */
  midiaPrincipalId: null;
  tamanhos: [];
}

/**
 * Fase 55.8 — tipo de RETORNO (não de entrada): o elemento exato de
 * `Produto.variantes` (`Types.DocumentArray<Variante>`), um subdocumento com
 * `_id`. Não é `VarianteDocument` (`HydratedDocument<Variante>`), que declara
 * `__v` — subdocumentos não têm `__v`, então atribuir um ao outro exigiria cast.
 */
export type VarianteSubdocumento = Types.Subdocument<Types.ObjectId, unknown, Variante> & Variante;
