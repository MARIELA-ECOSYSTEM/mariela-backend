import { Types, type Connection } from "mongoose";

/**
 * Aquisições — os testes que precisam de um produto "que não existe mais" simulam a EXCLUSÃO FÍSICA direto no banco
 * (sem o prazo de 7 dias nem a foto histórica, que são cobertos por `exclusao-produtos.service.spec.ts`).
 */
export async function excluirProdutoParaTeste(connection: Connection, produtoId: string): Promise<void> {
  await connection.collection("produtos").deleteOne({ _id: new Types.ObjectId(produtoId) });
}
