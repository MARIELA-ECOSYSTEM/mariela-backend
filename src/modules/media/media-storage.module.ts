import { Module, type FactoryProvider } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Configuration } from "../../config/configuration.js";
import { MEDIA_STORAGE } from "./media.constants.js";
import type { MediaStorage } from "./media.types.js";
import { R2PresignerProvider } from "./providers/r2-presigner.provider.js";

/**
 * Fase 7.1 — provider ÚNICO do storage de mídia (`MEDIA_STORAGE`), compartilhado pela galeria (`MediaModule`) e pelas
 * cópias reduzidas da venda (`VendasModule`). Os testes trocam o token inteiro (`overrideProvider(MEDIA_STORAGE)`).
 *
 * Sem `ConfigService` (testes de domínio que montam `VendasModule` sem `ConfigModule`) o token vale `null`: quem usa
 * trata como "storage não configurado" — nunca falha a montagem do módulo.
 */
const mediaStorageProvider: FactoryProvider<MediaStorage | null> = {
  provide: MEDIA_STORAGE,
  useFactory: (configService?: ConfigService<Configuration>): MediaStorage | null => (configService ? new R2PresignerProvider(configService) : null),
  inject: [{ token: ConfigService, optional: true }],
};

@Module({
  providers: [mediaStorageProvider],
  exports: [MEDIA_STORAGE],
})
export class MediaStorageModule {}
