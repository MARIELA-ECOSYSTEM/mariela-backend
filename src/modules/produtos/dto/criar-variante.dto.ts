import { ApiProperty } from "@nestjs/swagger";
import { IsNotEmpty, IsString } from "class-validator";

/**
 * Espelha `CriarVarianteRequest` (`src/types/variante.ts`): `codVariante`
 * nunca é aceito do cliente — é derivado do código do produto + cor. Usada
 * tanto para criar quanto para atualizar (o Backoffice reusa o mesmo formato).
 * Fase 7 — sem `foto`/`video`: as imagens da variante entram só pela galeria
 * (`/produtos/:id/midias/*`), com upload confirmado no storage.
 */
export class CriarVarianteDto {
  @ApiProperty({ example: "Preto" })
  @IsString()
  @IsNotEmpty({ message: "Cor é obrigatória." })
  cor!: string;
}
