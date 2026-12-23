import type { VendaDocument } from "../vendas/schemas/venda.schema.js";

/**
 * Aquisições — campos ADMINISTRATIVOS do item da venda (custo do lote, aquisição, fornecedor, receita rateada) que
 * nunca saem pela rota do PDV: a vendedora não precisa deles e o PDV não os lê. O documento persistido é o mesmo.
 */
export const CAMPOS_ADMINISTRATIVOS_DO_ITEM = ["custoUnitario", "custoClassificacao", "aquisicaoId", "fornecedorId", "receitaLiquida"] as const;

/** Resposta de `POST /pdv/vendas`: a venda serializada sem os campos administrativos dos itens. */
export function vendaParaPdv(venda: VendaDocument): Record<string, unknown> {
  const json = venda.toJSON() as unknown as Record<string, unknown> & { itens?: Record<string, unknown>[] };
  return {
    ...json,
    itens: (json.itens ?? []).map((item) => {
      const copia = { ...item };
      for (const campo of CAMPOS_ADMINISTRATIVOS_DO_ITEM) delete copia[campo];
      return copia;
    }),
  };
}
