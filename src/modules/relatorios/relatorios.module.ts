import { Module } from "@nestjs/common";
import { ProdutosModule } from "../produtos/produtos.module.js";
import { VendasModule } from "../vendas/vendas.module.js";
import { RelatoriosController } from "./relatorios.controller.js";
import { RelatoriosService } from "./relatorios.service.js";

/** Não possui schema/collection própria: agrega dados já persistidos por Produtos e Vendas (só leitura). */
@Module({
  imports: [ProdutosModule, VendasModule],
  controllers: [RelatoriosController],
  providers: [RelatoriosService],
})
export class RelatoriosModule {}
