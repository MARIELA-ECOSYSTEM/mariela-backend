import { ApiProperty } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsNumber, IsPositive } from "class-validator";

/**
 * Aquisições (spec v3) — ação EXPLÍCITA de aplicar um preço de venda ao produto (ex.: o preço sugerido de um item de
 * aquisição). Nenhum fluxo altera o preço automaticamente; só esta rota e o `PUT` do cadastro.
 */
export class DefinirPrecoVendaDto {
  @ApiProperty({ example: 156, minimum: 0.01 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um valor com até 2 casas decimais." })
  @IsPositive({ message: "Preço de venda deve ser maior que zero." })
  precoVenda!: number;
}
