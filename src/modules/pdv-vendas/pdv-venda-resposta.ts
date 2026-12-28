import type { VendaDocument } from "../vendas/schemas/venda.schema.js";

/**
 * Aquisições — campos ADMINISTRATIVOS do item da venda (custo do lote, aquisição, fornecedor, receita rateada) que
 * nunca saem pela rota do PDV: a vendedora não precisa deles e o PDV não os lê. O documento persistido é o mesmo.
 */
export const CAMPOS_ADMINISTRATIVOS_DO_ITEM = ["custoUnitario", "custoClassificacao", "aquisicaoId", "fornecedorId", "receitaLiquida"] as const;

/**
 * Item 4 — o que a rota do PDV devolve do snapshot da tarifa: só o que a venda mostra à cliente (valor original,
 * acréscimo do parcelamento, total cobrado, bandeira, parcelas, adquirente e quem arcou com a tarifa). Nunca a
 * configuração interna da loja (percentual, valor fixo, valor da tarifa, líquido, origem, versão). O snapshot completo
 * continua gravado e é lido pelo Backoffice (`/vendas`).
 */
export const CAMPOS_DA_TARIFA_PARA_PDV = [
  "modalidade",
  "adquirenteId",
  "adquirenteNome",
  "bandeira",
  "parcelas",
  "valorOriginal",
  "acrescimo",
  "valorCobrado",
  "responsavel",
] as const;

function tarifaParaPdv(tarifa: unknown): Record<string, unknown> | null {
  if (!tarifa || typeof tarifa !== "object") return null;
  const origem = tarifa as Record<string, unknown>;
  const copia: Record<string, unknown> = {};
  for (const campo of CAMPOS_DA_TARIFA_PARA_PDV) if (campo in origem) copia[campo] = origem[campo];
  return copia;
}

/** Resposta de `POST /pdv/vendas`: a venda serializada sem os campos administrativos dos itens nem da tarifa. */
export function vendaParaPdv(venda: VendaDocument): Record<string, unknown> {
  const json = venda.toJSON() as unknown as Record<string, unknown> & {
    itens?: Record<string, unknown>[];
    pagamentos?: Record<string, unknown>[];
  };
  return {
    ...json,
    itens: (json.itens ?? []).map((item) => {
      const copia = { ...item };
      for (const campo of CAMPOS_ADMINISTRATIVOS_DO_ITEM) delete copia[campo];
      return copia;
    }),
    pagamentos: (json.pagamentos ?? []).map((pagamento) => ({
      ...pagamento,
      tarifaAplicada: tarifaParaPdv(pagamento.tarifaAplicada),
    })),
  };
}
