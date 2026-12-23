import { ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsIn, IsInt, IsMongoId, IsOptional, Matches, Max, Min } from "class-validator";
import { ORIGENS_MOVIMENTACAO_ESTOQUE, type OrigemMovimentacaoEstoque } from "../schemas/movimentacao-estoque.schema.js";

export const PAGINA_PADRAO_MOVIMENTACOES = 1;
export const LIMITE_PADRAO_MOVIMENTACOES = 20;
export const LIMITE_MAXIMO_MOVIMENTACOES = 100;

/** AAAA-MM-DD (a validade do calendário — ex.: 31/02 — é conferida no service, com mensagem por campo). */
const FORMATO_DATA = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Fase 8.1 (F-05) — filtros de `GET /estoque/movimentacoes` (ledger `movimentacoes_estoque`, somente leitura).
 * Todos opcionais e combináveis (E). `de`/`ate` são dias civis de Brasília, inclusivos.
 */
export class ListarMovimentacoesQueryDto {
  @ApiPropertyOptional({ description: "Id do produto." })
  @IsOptional()
  @IsMongoId({ message: "Id de produto inválido." })
  produtoId?: string;

  @ApiPropertyOptional({ description: "Id da variante (cor)." })
  @IsOptional()
  @IsMongoId({ message: "Id de variante inválido." })
  varianteId?: string;

  @ApiPropertyOptional({ description: "Id do tamanho." })
  @IsOptional()
  @IsMongoId({ message: "Id de tamanho inválido." })
  tamanhoId?: string;

  @ApiPropertyOptional({ enum: ["entrada", "saida"] })
  @IsOptional()
  @IsIn(["entrada", "saida"], { message: "Tipo deve ser entrada ou saida." })
  tipo?: "entrada" | "saida";

  @ApiPropertyOptional({ enum: ORIGENS_MOVIMENTACAO_ESTOQUE, description: "Aquisições — origem da movimentação." })
  @IsOptional()
  @IsIn(ORIGENS_MOVIMENTACAO_ESTOQUE, { message: "Origem inválida." })
  origem?: OrigemMovimentacaoEstoque;

  @ApiPropertyOptional({ description: "Aquisições — id da aquisição." })
  @IsOptional()
  @IsMongoId({ message: "Id de aquisição inválido." })
  aquisicaoId?: string;

  @ApiPropertyOptional({ example: "2026-12-01", description: "Primeiro dia do período (AAAA-MM-DD, Brasília, inclusivo)." })
  @IsOptional()
  @Matches(FORMATO_DATA, { message: "Use o formato AAAA-MM-DD." })
  de?: string;

  @ApiPropertyOptional({ example: "2026-12-31", description: "Último dia do período (AAAA-MM-DD, Brasília, inclusivo)." })
  @IsOptional()
  @Matches(FORMATO_DATA, { message: "Use o formato AAAA-MM-DD." })
  ate?: string;

  @ApiPropertyOptional({ default: PAGINA_PADRAO_MOVIMENTACOES, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: "Use números inteiros." })
  @Min(1, { message: "A página mínima é 1." })
  page: number = PAGINA_PADRAO_MOVIMENTACOES;

  @ApiPropertyOptional({ default: LIMITE_PADRAO_MOVIMENTACOES, minimum: 1, maximum: LIMITE_MAXIMO_MOVIMENTACOES })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: "Use números inteiros." })
  @Min(1, { message: "O limite mínimo é 1." })
  @Max(LIMITE_MAXIMO_MOVIMENTACOES, { message: `O limite máximo é ${LIMITE_MAXIMO_MOVIMENTACOES}.` })
  limit: number = LIMITE_PADRAO_MOVIMENTACOES;
}
