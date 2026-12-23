import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Aquisicao, AquisicaoSchema } from "../aquisicoes/schemas/aquisicao.schema.js";
import { ProdutosModule } from "../produtos/produtos.module.js";
import { VendasModule } from "../vendas/vendas.module.js";
import { DashboardController } from "./dashboard.controller.js";
import { DashboardService } from "./dashboard.service.js";

/** Não possui collection própria: agrega (só leitura) vendas, produtos e aquisições. */
@Module({
  imports: [MongooseModule.forFeature([{ name: Aquisicao.name, schema: AquisicaoSchema }]), VendasModule, ProdutosModule],
  controllers: [DashboardController],
  providers: [DashboardService],
})
export class DashboardModule {}
