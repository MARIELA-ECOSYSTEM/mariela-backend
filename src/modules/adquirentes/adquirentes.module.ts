import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { AdquirentesController } from "./adquirentes.controller.js";
import { AdquirentesRepository } from "./adquirentes.repository.js";
import { AdquirentesService } from "./adquirentes.service.js";
import { Adquirente, AdquirenteSchema } from "./schemas/adquirente.schema.js";

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Adquirente.name, schema: AdquirenteSchema },
    ]),
  ],
  controllers: [AdquirentesController],
  providers: [AdquirentesService, AdquirentesRepository],
  exports: [AdquirentesService, AdquirentesRepository],
})
export class AdquirentesModule {}
