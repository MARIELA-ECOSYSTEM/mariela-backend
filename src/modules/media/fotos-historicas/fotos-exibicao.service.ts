import { Injectable } from "@nestjs/common";
import { ProdutosRepository } from "../../produtos/produtos.repository.js";
import { urlCapaDoProduto } from "../../produtos/utils/midias.util.js";
import { FotosHistoricasRepository } from "./fotos-historicas.repository.js";

/**
 * Aquisições (spec v3, seção 13) — foto exibida nos registros históricos (venda, aquisição): enquanto o produto existe,
 * a fotografia principal ATUAL (trocar a principal muda o histórico, sem cópia); depois da exclusão física, a foto
 * histórica da versão excluída. Uma referência por produto — nunca uma cópia por venda.
 */
@Injectable()
export class FotosExibicaoService {
  constructor(
    private readonly produtosRepository: ProdutosRepository,
    private readonly fotosHistoricas: FotosHistoricasRepository,
  ) {}

  async resolver(produtoIds: readonly string[]): Promise<Map<string, string | null>> {
    const unicos = [...new Set(produtoIds.filter(Boolean))];
    const resultado = new Map<string, string | null>();
    if (unicos.length === 0) return resultado;
    const produtos = await this.produtosRepository.listarPorIds(unicos);
    for (const produto of produtos) {
      const capa = urlCapaDoProduto(produto);
      if (capa) resultado.set(produto.id as string, capa);
    }
    // Sem capa (produto excluído, ou reconstruído numa devolução sem galeria): a foto histórica, se existir.
    const ausentes = unicos.filter((id) => !resultado.has(id));
    const historicas = await this.fotosHistoricas.urlsPorProduto(ausentes);
    for (const id of ausentes) resultado.set(id, historicas.get(id) ?? null);
    return resultado;
  }
}
