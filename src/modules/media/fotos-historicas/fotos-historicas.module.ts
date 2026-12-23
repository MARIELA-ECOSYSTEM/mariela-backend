import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { ProdutosModule } from "../../produtos/produtos.module.js";
import { FotoHistorica, FotoHistoricaSchema } from "./foto-historica.schema.js";
import { FotosExibicaoService } from "./fotos-exibicao.service.js";
import { FotosHistoricasRepository } from "./fotos-historicas.repository.js";

/** Aquisições — referência das fotos históricas e resolução da foto exibida no histórico (venda, aquisição). */
@Module({
  imports: [MongooseModule.forFeature([{ name: FotoHistorica.name, schema: FotoHistoricaSchema }]), ProdutosModule],
  providers: [FotosHistoricasRepository, FotosExibicaoService],
  exports: [FotosHistoricasRepository, FotosExibicaoService],
})
export class FotosHistoricasModule {}
