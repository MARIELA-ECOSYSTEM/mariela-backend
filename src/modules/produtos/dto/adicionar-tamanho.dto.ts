import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsInt, IsNotEmpty, IsOptional, IsString, Min, ValidateNested } from "class-validator";
import { CustoAberturaDto } from "./custo-abertura.dto.js";

/** Espelha `AdicionarTamanhoRequest` (`src/types/variante.ts`). */
export class AdicionarTamanhoDto {
  @ApiProperty({ example: "M" })
  @IsString()
  @IsNotEmpty({ message: "Tamanho é obrigatório." })
  tamanho!: string;

  @ApiProperty({ example: 10, minimum: 0 })
  @Type(() => Number)
  @IsInt({ message: "Use números inteiros." })
  @Min(0, { message: "Quantidade deve ser maior ou igual a zero." })
  quantidade!: number;

  @ApiPropertyOptional({ type: CustoAberturaDto, description: "Aquisições — custo da abertura (só na 1ª entrada de produto sem aquisição)." })
  @IsOptional()
  @ValidateNested()
  @Type(() => CustoAberturaDto)
  custoAbertura?: CustoAberturaDto;
}
