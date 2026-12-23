import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { ConfiguracoesModule } from "../configuracoes/configuracoes.module.js";
import { EstoqueModule } from "../estoque/estoque.module.js";
import { MovimentacaoEstoque, MovimentacaoEstoqueSchema } from "../estoque/schemas/movimentacao-estoque.schema.js";
import { FotosHistoricasModule } from "../media/fotos-historicas/fotos-historicas.module.js";
import { ProdutosModule } from "../produtos/produtos.module.js";
import { SequenciasModule } from "../sequencias/sequencias.module.js";
import { AquisicoesController } from "./aquisicoes.controller.js";
import { AquisicoesService } from "./aquisicoes.service.js";
import { Aquisicao, AquisicaoSchema } from "./schemas/aquisicao.schema.js";

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Aquisicao.name, schema: AquisicaoSchema },
      { name: MovimentacaoEstoque.name, schema: MovimentacaoEstoqueSchema },
    ]),
    ProdutosModule,
    EstoqueModule,
    ConfiguracoesModule,
    SequenciasModule,
    FotosHistoricasModule,
  ],
  controllers: [AquisicoesController],
  providers: [AquisicoesService],
  exports: [AquisicoesService, MongooseModule],
})
export class AquisicoesModule {}
