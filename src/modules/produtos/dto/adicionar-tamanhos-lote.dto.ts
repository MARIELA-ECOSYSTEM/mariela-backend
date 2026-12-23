import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsOptional, ValidateNested } from "class-validator";
import { AdicionarTamanhoDto } from "./adicionar-tamanho.dto.js";
import { CustoAberturaDto } from "./custo-abertura.dto.js";

/** Fase 8.6 (A-03) — máximo de tamanhos num único lote (a grade de uma cor cabe com folga). */
export const LIMITE_TAMANHOS_POR_LOTE = 20;

/**
 * Fase 8.6 (A-03) — `POST /produtos/:id/variantes/:varianteId/tamanhos/lote`: vários tamanhos da MESMA variante numa
 * operação atômica (todos entram, ou nenhum). Cada item segue exatamente as regras de `AdicionarTamanhoDto`.
 */
export class AdicionarTamanhosLoteDto {
  @ApiProperty({ type: [AdicionarTamanhoDto], example: [{ tamanho: "P", quantidade: 2 }, { tamanho: "M", quantidade: 3 }] })
  @IsArray({ message: "Informe a lista de tamanhos." })
  @ArrayMinSize(1, { message: "Informe ao menos um tamanho." })
  @ArrayMaxSize(LIMITE_TAMANHOS_POR_LOTE, { message: `Informe no máximo ${LIMITE_TAMANHOS_POR_LOTE} tamanhos por vez.` })
  @ValidateNested({ each: true })
  @Type(() => AdicionarTamanhoDto)
  tamanhos!: AdicionarTamanhoDto[];

  @ApiPropertyOptional({ type: CustoAberturaDto, description: "Aquisições — custo da abertura (só na 1ª entrada de produto sem aquisição)." })
  @IsOptional()
  @ValidateNested()
  @Type(() => CustoAberturaDto)
  custoAbertura?: CustoAberturaDto;
}
