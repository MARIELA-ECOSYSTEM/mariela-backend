import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsIn, IsInt, IsNumber, Max, Min, ValidateIf } from "class-validator";
import {
  BANDEIRAS,
  MODALIDADES_TARIFA,
  PARCELAS_MAXIMO_CREDITO,
  PARCELAS_MINIMO,
  PERCENTUAL_MAXIMO,
  TIPOS_TARIFA_PIX,
  type Bandeira,
  type ModalidadeTarifa,
  type TipoTarifaPix,
} from "../adquirentes.constants.js";

/**
 * Uma entrada da tabela de tarifas de CARTÃO. `parcelas` aceita de 1 a 12 no formato do campo — a regra "débito só pode
 * ter 1 parcela" depende de outro campo (`modalidade`), por isso é validada no service, não aqui (mesmo critério já
 * usado no projeto para regras que cruzam dois campos). Item 4 — `bandeira` ausente/`null` = tarifa padrão.
 */
export class TarifaConfigDto {
  @ApiProperty({ enum: MODALIDADES_TARIFA, example: "credito" })
  @IsIn(MODALIDADES_TARIFA, { message: "Modalidade deve ser \"debito\" ou \"credito\"." })
  modalidade!: ModalidadeTarifa;

  @ApiPropertyOptional({ enum: BANDEIRAS, nullable: true, description: "Ausente ou null = tarifa padrão da modalidade/parcelas." })
  @ValidateIf((_, valor) => valor !== undefined && valor !== null)
  @IsIn(BANDEIRAS, { message: `Bandeira inválida. Use: ${BANDEIRAS.join(", ")}.` })
  bandeira?: Bandeira | null;

  @ApiProperty({ example: 6, minimum: PARCELAS_MINIMO, maximum: PARCELAS_MAXIMO_CREDITO })
  @Type(() => Number)
  @IsInt({ message: "Use um número inteiro de parcelas." })
  @Min(PARCELAS_MINIMO, { message: "Parcelas deve ser maior ou igual a 1." })
  @Max(PARCELAS_MAXIMO_CREDITO, { message: `Parcelas não pode ser maior que ${PARCELAS_MAXIMO_CREDITO}.` })
  parcelas!: number;

  @ApiProperty({ example: 5.99, minimum: 0, maximum: PERCENTUAL_MAXIMO })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um percentual com até 2 casas decimais." })
  @Min(0, { message: "Percentual não pode ser negativo." })
  @Max(PERCENTUAL_MAXIMO, { message: `Percentual não pode ser maior que ${PERCENTUAL_MAXIMO}%.` })
  percentual!: number;
}

/**
 * Item 4 — tarifa PIX: exatamente um tipo. ISENTO: nenhum valor; PERCENTUAL: só `percentual` (0–100, 2 casas); FIXO: só
 * `valorFixo` (≥ 0, 2 casas). Valores do tipo que não se aplica são RECUSADOS (ver `AdquirentesService.validarPix`) —
 * nunca guardados como resíduo.
 */
export class TarifaPixDto {
  @ApiProperty({ enum: TIPOS_TARIFA_PIX, example: "ISENTO" })
  @IsIn(TIPOS_TARIFA_PIX, { message: `Tipo de tarifa PIX inválido. Use: ${TIPOS_TARIFA_PIX.join(", ")}.` })
  tipo!: TipoTarifaPix;

  @ApiPropertyOptional({ example: 0.99, minimum: 0, maximum: PERCENTUAL_MAXIMO, nullable: true })
  @ValidateIf((_, valor) => valor !== undefined && valor !== null)
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um percentual com até 2 casas decimais." })
  @Min(0, { message: "Percentual não pode ser negativo." })
  @Max(PERCENTUAL_MAXIMO, { message: `Percentual não pode ser maior que ${PERCENTUAL_MAXIMO}%.` })
  percentual?: number | null;

  @ApiPropertyOptional({ example: 0.5, minimum: 0, nullable: true })
  @ValidateIf((_, valor) => valor !== undefined && valor !== null)
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um valor com até 2 casas decimais." })
  @Min(0, { message: "Valor fixo não pode ser negativo." })
  valorFixo?: number | null;
}
