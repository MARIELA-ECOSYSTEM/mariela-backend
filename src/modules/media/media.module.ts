import { Module } from "@nestjs/common";
import { ProdutosModule } from "../produtos/produtos.module.js";
import { GaleriaController } from "./galeria.controller.js";
import { GaleriaService } from "./galeria.service.js";
import { LimiteUploadMidiaService } from "./limite-upload-midia.js";
import { MEDIA_STORAGE } from "./media.constants.js";
import { R2PresignerProvider } from "./providers/r2-presigner.provider.js";
import { UploadsMidiaModule } from "./uploads/uploads-midia.module.js";
import { ValidadorMidiaService } from "./validacao/validador-midia.service.js";

/**
 * Importa Produtos para conferir a existência do produto e gravar a galeria pelo
 * `ProdutosRepository.salvarComRetentativa` (o mesmo controle de concorrência de todas as mutações do produto).
 * Fase 7 — o endpoint legado `POST /media/presigned-upload` (URL gravada à mão em `variante.foto`) foi removido:
 * todo arquivo entra pela galeria (`/produtos/:id/midias/*`).
 */
@Module({
  imports: [ProdutosModule, UploadsMidiaModule],
  controllers: [GaleriaController],
  providers: [GaleriaService, LimiteUploadMidiaService, ValidadorMidiaService, { provide: MEDIA_STORAGE, useClass: R2PresignerProvider }],
})
export class MediaModule {}
