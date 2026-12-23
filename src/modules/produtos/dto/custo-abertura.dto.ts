import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsIn, IsNumber, IsOptional, Min } from "class-validator";

export const MODOS_CUSTO_ABERTURA = ["estimado", "real", "desconhecido"] as const;
export type ModoCustoAbertura = (typeof MODOS_CUSTO_ABERTURA)[number];

/**
 * Aquisições (spec v3, seção 11.8) — custo do estoque de ABERTURA, decidido na primeira entrada de um produto sem
 * aquisição e então congelado. Padrão (campo ausente): `estimado` = preço de venda ÷ 2,4 (acréscimo de 140%).
 */
export class CustoAberturaDto {
  @ApiProperty({ enum: MODOS_CUSTO_ABERTURA, example: "estimado" })
  @IsIn(MODOS_CUSTO_ABERTURA, { message: "Modo de custo inválido." })
  modo!: ModoCustoAbertura;

  @ApiPropertyOptional({ example: 50, description: "Obrigatório quando `modo` = real." })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um valor com até 2 casas decimais." })
  @Min(0, { message: "O custo não pode ser negativo." })
  unitario?: number;
}
