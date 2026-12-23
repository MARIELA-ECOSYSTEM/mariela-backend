import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import { IsIn, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, MaxLength, Min } from "class-validator";
import { UFS } from "../aquisicoes.constants.js";

const aparar = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);
const maiusculo = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim().toUpperCase() : value);

/** Campos gerais da aquisição (criação e edição). Sem fornecedor: o fornecedor fica no produto. */
export class CabecalhoAquisicaoDto {
  @ApiProperty({ example: "2026-12-10", description: "Data da compra (AAAA-MM-DD)." })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "Use o formato AAAA-MM-DD." })
  data!: string;

  @ApiProperty({ example: "Brás" })
  @Transform(aparar)
  @IsString()
  @IsNotEmpty({ message: "Informe o local." })
  @MaxLength(80, { message: "Máximo de 80 caracteres." })
  local!: string;

  @ApiProperty({ example: "São Paulo" })
  @Transform(aparar)
  @IsString()
  @IsNotEmpty({ message: "Informe a cidade." })
  @MaxLength(80, { message: "Máximo de 80 caracteres." })
  cidade!: string;

  @ApiProperty({ example: "SP", enum: UFS })
  @Transform(maiusculo)
  @IsIn(UFS, { message: "UF inválida." })
  uf!: string;

  @ApiPropertyOptional({ example: "Compra de verão" })
  @IsOptional()
  @Transform(aparar)
  @IsString()
  @MaxLength(1000, { message: "Máximo de 1000 caracteres." })
  observacao?: string | null;

  @ApiPropertyOptional({ example: 800, description: "Valor operacional agregado (viagem, frete etc.). Vazio = 0." })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um valor com até 2 casas decimais." })
  @Min(0, { message: "O valor operacional não pode ser negativo." })
  valorOperacional?: number | null;

  @ApiPropertyOptional({ example: "Passagem e hospedagem" })
  @IsOptional()
  @Transform(aparar)
  @IsString()
  @MaxLength(500, { message: "Máximo de 500 caracteres." })
  complementoOperacional?: string | null;
}
