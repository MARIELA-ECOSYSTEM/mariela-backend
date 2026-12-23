import type { ClientSession, Model, Types } from "mongoose";
import type { ProdutoDocument } from "../produtos/schemas/produto.schema.js";
import type {
  MovimentacaoEstoqueDocument,
  OrigemMovimentacaoEstoque,
  TipoMovimentacaoEstoque,
} from "./schemas/movimentacao-estoque.schema.js";

/**
 * Aquisições — snapshot do item movimentado, gravado em TODA linha nova do ledger. Torna o histórico independente do
 * cadastro do produto (que pode ser excluído fisicamente depois de 7 dias zerado).
 */
export interface SnapshotDoLedger {
  codProduto: string;
  nomeProduto: string;
  cor: string;
  tamanho: string;
}

/** Monta o snapshot a partir do produto JÁ ajustado (mesmo documento que a transação vai gravar). */
export function snapshotDoLedger(produto: ProdutoDocument, varianteId: string, tamanhoId: string): SnapshotDoLedger {
  const variante = produto.variantes.find((item) => String(item._id) === varianteId);
  const tamanho = variante?.tamanhos.find((item) => String(item._id) === tamanhoId);
  if (!variante || !tamanho) throw new Error(`snapshot do ledger: variante/tamanho ${varianteId}/${tamanhoId} ausente no produto ${produto.id}`);
  return { codProduto: produto.codProduto, nomeProduto: produto.nome, cor: variante.cor, tamanho: tamanho.tamanho };
}

/**
 * Fase 22.3 — linha do ledger `movimentacoes_estoque` já resolvida (o saldo foi ajustado antes, por
 * `ProdutosService.ajustarQuantidadeTamanho`, na MESMA sessão). `idempotencyKey`/`idempotencyAssinatura` só são gravadas
 * quando informadas.
 */
export interface LinhaDoLedger {
  produtoId: string | Types.ObjectId;
  varianteId: string;
  tamanhoId: string;
  tipo: TipoMovimentacaoEstoque;
  quantidade: number;
  saldoResultante: number;
  motivo: string | null;
  usuarioId: string | null;
  origem: OrigemMovimentacaoEstoque;
  /** Aquisições — obrigatório em toda linha nova. */
  snapshot: SnapshotDoLedger;
  vendaId?: string | null;
  aquisicaoId?: string | Types.ObjectId | null;
  idempotencyKey?: string;
  idempotencyAssinatura?: string;
}

/**
 * ÚNICO ponto de gravação de uma linha do ledger (estoque manual, cadastro/abertura de tamanho, venda, devolução e
 * aquisição). A sessão é obrigatória: a linha só existe se a transação de quem chama for confirmada. Uma função (não
 * um provider) para não criar dependência entre módulos — quem usa só precisa do model registrado no próprio `forFeature`.
 */
export async function registrarMovimentacaoEstoque(
  model: Model<MovimentacaoEstoqueDocument>,
  linha: LinhaDoLedger,
  sessao: ClientSession,
): Promise<MovimentacaoEstoqueDocument> {
  const [movimentacao] = await model.create(
    [
      {
        produtoId: linha.produtoId,
        varianteId: linha.varianteId,
        tamanhoId: linha.tamanhoId,
        tipo: linha.tipo,
        quantidade: linha.quantidade,
        saldoResultante: linha.saldoResultante,
        motivo: linha.motivo,
        usuarioId: linha.usuarioId,
        origem: linha.origem,
        vendaId: linha.vendaId ?? null,
        aquisicaoId: linha.aquisicaoId ?? null,
        codProduto: linha.snapshot.codProduto,
        nomeProduto: linha.snapshot.nomeProduto,
        cor: linha.snapshot.cor,
        tamanho: linha.snapshot.tamanho,
        ...(linha.idempotencyKey ? { idempotencyKey: linha.idempotencyKey, idempotencyAssinatura: linha.idempotencyAssinatura } : {}),
      },
    ],
    { session: sessao, ordered: true },
  );
  return movimentacao!;
}
