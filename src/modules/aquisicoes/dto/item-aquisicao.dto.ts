import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Min, ValidateNested } from "class-validator";
import { MODOS_PRECO, type ModoPreco } from "../../../common/utils/formacao-preco.util.js";
import { MAXIMO_COMBINACOES_ITEM } from "../aquisicoes.constants.js";

const aparar = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

/** Uma combinação adquirida: cor + tamanho (rótulos das listas de configuração) + quantidade. */
export class CombinacaoAquisicaoDto {
  @ApiProperty({ example: "Laranja" })
  @Transform(aparar)
  @IsString()
  @IsNotEmpty({ message: "Informe a cor." })
  cor!: string;

  @ApiProperty({ example: "M" })
  @Transform(aparar)
  @IsString()
  @IsNotEmpty({ message: "Informe o tamanho." })
  tamanho!: string;

  @ApiProperty({ example: 2, minimum: 1 })
  @Type(() => Number)
  @IsInt({ message: "Use números inteiros." })
  @Min(1, { message: "A quantidade deve ser maior que zero." })
  quantidade!: number;
}

/**
 * Inclui ou SUBSTITUI o item de um produto na aquisição (estado-alvo absoluto: as quantidades informadas são as
 * quantidades adquiridas finais; o Backend calcula as diferenças). Formação de preço pelo campo âncora (`modoPreco`).
 */
export class ItemAquisicaoDto {
  @ApiProperty({ example: 60 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um valor com até 2 casas decimais." })
  @Min(0, { message: "O custo não pode ser negativo." })
  custoUnitario!: number;

  @ApiProperty({ enum: MODOS_PRECO, example: "percentual" })
  @IsIn(MODOS_PRECO, { message: "Modo de preço inválido." })
  modoPreco!: ModoPreco;

  @ApiPropertyOptional({ example: 160, description: "Obrigatório no modo `percentual`." })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um percentual com até 2 casas decimais." })
  percentualAcrescimo?: number | null;

  @ApiPropertyOptional({ example: 156, description: "Obrigatório no modo `preco` (preço final desejado)." })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um valor com até 2 casas decimais." })
  precoSugerido?: number | null;

  @ApiPropertyOptional({ example: 3, description: "Se informada, precisa ser igual à soma das combinações." })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: "Use números inteiros." })
  quantidadeTotal?: number;

  @ApiProperty({ type: [CombinacaoAquisicaoDto] })
  @IsArray({ message: "Informe as combinações de cor e tamanho." })
  @ArrayMinSize(1, { message: "Informe ao menos uma combinação de cor e tamanho." })
  @ArrayMaxSize(MAXIMO_COMBINACOES_ITEM, { message: `No máximo ${MAXIMO_COMBINACOES_ITEM} combinações por item.` })
  @ValidateNested({ each: true })
  @Type(() => CombinacaoAquisicaoDto)
  combinacoes!: CombinacaoAquisicaoDto[];

  @ApiProperty({ example: 0, description: "`__v` lido da aquisição (concorrência otimista)." })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  versao!: number;
}

/** Prévia da formação de preço (nada é gravado). */
export class PreviaPrecoDto {
  @ApiProperty({ example: 18 })
  @Type(() => Number)
  @IsNumber()
  custoUnitario!: number;

  @ApiProperty({ enum: MODOS_PRECO })
  @IsIn(MODOS_PRECO, { message: "Modo de preço inválido." })
  modoPreco!: ModoPreco;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  percentualAcrescimo?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  precoSugerido?: number | null;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  quantidade?: number;
}
