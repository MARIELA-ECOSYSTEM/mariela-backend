import { Module } from "@nestjs/common";
import { ProdutosModule } from "../produtos/produtos.module.js";
import { ExclusaoProdutosController } from "./exclusao-produtos.controller.js";
import { ExclusaoProdutosService } from "./exclusao-produtos.service.js";
import { FotosHistoricasModule } from "./fotos-historicas/fotos-historicas.module.js";
import { GaleriaController } from "./galeria.controller.js";
import { GaleriaService } from "./galeria.service.js";
import { LimiteUploadMidiaService } from "./limite-upload-midia.js";
import { MediaStorageModule } from "./media-storage.module.js";
import { UploadsMidiaModule } from "./uploads/uploads-midia.module.js";
import { ValidadorMidiaService } from "./validacao/validador-midia.service.js";

/**
 * Importa Produtos para conferir a existência do produto e gravar a galeria pelo
 * `ProdutosRepository.salvarComRetentativa` (o mesmo controle de concorrência de todas as mutações do produto).
 * Fase 7 — o endpoint legado `POST /media/presigned-upload` (URL gravada à mão em `variante.foto`) foi removido:
 * todo arquivo entra pela galeria (`/produtos/:id/midias/*`).
 */
@Module({
  // Fase 7.1 — o storage (`MEDIA_STORAGE`) vem do `MediaStorageModule`, o mesmo usado pelas cópias da venda.
  imports: [ProdutosModule, UploadsMidiaModule, MediaStorageModule, FotosHistoricasModule],
  controllers: [GaleriaController, ExclusaoProdutosController],
  providers: [GaleriaService, LimiteUploadMidiaService, ValidadorMidiaService, ExclusaoProdutosService],
  exports: [ExclusaoProdutosService],
})
export class MediaModule {}
