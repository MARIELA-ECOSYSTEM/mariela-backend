import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Aquisicao, AquisicaoSchema } from "../aquisicoes/schemas/aquisicao.schema.js";
import { MovimentacaoEstoque, MovimentacaoEstoqueSchema } from "../estoque/schemas/movimentacao-estoque.schema.js";
import { ProdutosModule } from "../produtos/produtos.module.js";
import { Venda, VendaSchema } from "../vendas/schemas/venda.schema.js";
import { VendasModule } from "../vendas/vendas.module.js";
import { RelatoriosController } from "./relatorios.controller.js";
import { RelatoriosService } from "./relatorios.service.js";

/** Não possui collection própria: agrega (só leitura) produtos, vendas, aquisições e o ledger de estoque. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Venda.name, schema: VendaSchema },
      { name: Aquisicao.name, schema: AquisicaoSchema },
      { name: MovimentacaoEstoque.name, schema: MovimentacaoEstoqueSchema },
    ]),
    ProdutosModule,
    VendasModule,
  ],
  controllers: [RelatoriosController],
  providers: [RelatoriosService],
})
export class RelatoriosModule {}
