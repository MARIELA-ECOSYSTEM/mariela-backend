import { ApiProperty } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsInt, Min } from "class-validator";
import { CabecalhoAquisicaoDto } from "./cabecalho-aquisicao.dto.js";

/** Edição dos campos gerais (rascunho ou confirmada). `versao` = `__v` lido (concorrência otimista). */
export class AtualizarCabecalhoAquisicaoDto extends CabecalhoAquisicaoDto {
  @ApiProperty({ example: 0 })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  versao!: number;
}
