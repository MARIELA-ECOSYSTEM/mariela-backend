import { ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from "class-validator";
import { SITUACOES_AQUISICAO, type SituacaoAquisicao } from "../schemas/aquisicao.schema.js";

export class ListarAquisicoesQueryDto {
  @ApiPropertyOptional({ example: "2026-12-01" })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "Use o formato AAAA-MM-DD." })
  de?: string;

  @ApiPropertyOptional({ example: "2026-12-31" })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "Use o formato AAAA-MM-DD." })
  ate?: string;

  @ApiPropertyOptional({ description: "Busca no local ou na cidade." })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  busca?: string;

  @ApiPropertyOptional({ enum: SITUACOES_AQUISICAO })
  @IsOptional()
  @IsIn(SITUACOES_AQUISICAO, { message: "Situação inválida." })
  situacao?: SituacaoAquisicao;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;
}

export class UltimoCustoQueryDto {
  @ApiPropertyOptional({ example: "Vestido Floral" })
  @Transform(({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  nome!: string;

  @ApiPropertyOptional({ example: "Vestido" })
  @Transform(({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  categoria!: string;

  @ApiPropertyOptional({ description: "Aquisição a desconsiderar (a que está sendo editada)." })
  @IsOptional()
  @IsString()
  ignorarAquisicaoId?: string;
}
