import type { QueryFilter } from "mongoose";
import {
  APTOS_EXCLUSAO,
  COM_ESTOQUE,
  DIAS_ZERADO_PARA_EXCLUSAO,
  EH_NOVIDADE,
  EM_PROMOCAO,
  FACETAS_PRODUTO,
  type ChaveFaceta,
} from "./produtos.constants.js";
import type { Produto } from "./schemas/produto.schema.js";

export type SelecaoFacetas = Partial<Record<ChaveFaceta, string[]>>;

/** Filtro aplicado SEMPRE, independente de facetas: `busca` livre em nome/código/categoria. */
export function filtroSempreAtivo(busca?: string): QueryFilter<Produto> {
  const filtro: QueryFilter<Produto> = {};
  const termo = busca?.trim();
  if (termo) {
    const regex = new RegExp(termo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filtro.$or = [{ nome: regex }, { codProduto: regex }, { categoria: regex }];
  }
  return filtro;
}

/** Condição Mongo de UM grupo de faceta a partir dos valores selecionados (OR dentro do grupo). `null` = grupo inativo. */
export function condicaoFaceta(chave: ChaveFaceta, valores: string[]): QueryFilter<Produto> | null {
  if (valores.length === 0) return null;

  switch (chave) {
    case FACETAS_PRODUTO.categorias:
      return { categoria: { $in: valores } };
    case FACETAS_PRODUTO.colecoes:
      return { colecaoId: { $in: valores } };
    case FACETAS_PRODUTO.campanhas:
      return { campanhaId: { $in: valores } };
    case FACETAS_PRODUTO.fornecedores:
      return { fornecedorId: { $in: valores } };
    case FACETAS_PRODUTO.estoque:
      return combinarOu(
        valores.map((v) =>
          v === COM_ESTOQUE ? { quantidadeTotal: { $gt: 0 } } : v === APTOS_EXCLUSAO ? condicaoAptosExclusao() : { quantidadeTotal: { $lte: 0 } },
        ),
      );
    case FACETAS_PRODUTO.promocao:
      return combinarOu(valores.map((v) => ({ ehPromocao: v === EM_PROMOCAO })));
    case FACETAS_PRODUTO.novidade:
      return combinarOu(valores.map((v) => ({ ehNovidade: v === EH_NOVIDADE })));
    default:
      return null;
  }
}

/**
 * Aquisições — produto apto à exclusão física: saldo zero há pelo menos 7 dias consecutivos (`estoqueZeradoEm`), ou
 * nunca estocado, sem aquisição e cadastrado há 7 dias. Mesma regra de `aptoParaExclusaoEm` (exclusão), avaliada na
 * consulta — nenhum job. Bloqueios raros (devolução pendente) são conferidos na própria exclusão.
 */
export function condicaoAptosExclusao(agora = new Date()): QueryFilter<Produto> {
  const limite = new Date(agora.getTime() - DIAS_ZERADO_PARA_EXCLUSAO * 24 * 60 * 60 * 1000);
  return {
    quantidadeTotal: 0,
    $or: [{ estoqueZeradoEm: { $lte: limite } }, { estoqueZeradoEm: null, aquisicaoId: null, criadoEm: { $lte: limite } }],
  };
}

function combinarOu(condicoes: QueryFilter<Produto>[]): QueryFilter<Produto> {
  return condicoes.length === 1 ? (condicoes[0] as QueryFilter<Produto>) : { $or: condicoes };
}

/** Combina o filtro sempre-ativo com as condições de faceta ativas, ignorando opcionalmente um grupo. */
export function combinarFiltros(
  base: QueryFilter<Produto>,
  selecao: SelecaoFacetas,
  ignorarChave?: ChaveFaceta,
): QueryFilter<Produto> {
  const condicoes = Object.values(FACETAS_PRODUTO)
    .filter((chave) => chave !== ignorarChave)
    .map((chave) => condicaoFaceta(chave, selecao[chave] ?? []))
    .filter((condicao): condicao is QueryFilter<Produto> => condicao !== null);

  if (condicoes.length === 0) return base;
  return { $and: [base, ...condicoes] };
}

/**
 * Data a partir da qual o produto zerado pode ser excluído: 7 dias depois de `estoqueZeradoEm` (o campo é gravado pelo
 * Backend na operação que zera o saldo e limpo por qualquer entrada — a contagem não depende de nenhum timer). Produto
 * que nunca teve estoque (`estoqueZeradoEm` nulo, sem aquisição): 7 dias depois do cadastro. `null` = não está zerado.
 */
export function aptoParaExclusaoEm(produto: { quantidadeTotal: number; estoqueZeradoEm: Date | null; aquisicaoId: unknown; criadoEm: Date }): Date | null {
  if (produto.quantidadeTotal !== 0) return null;
  if (produto.estoqueZeradoEm) return new Date(produto.estoqueZeradoEm.getTime() + DIAS_ZERADO_PARA_EXCLUSAO * 24 * 60 * 60 * 1000);
  if (!produto.aquisicaoId) return new Date(produto.criadoEm.getTime() + DIAS_ZERADO_PARA_EXCLUSAO * 24 * 60 * 60 * 1000);
  return null; // vinculado a uma aquisição e nunca estocado: só depois da confirmação (ou do desvínculo)
}
