import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUrl,
  IsUUID,
  MaxLength,
  ValidateIf,
} from "class-validator";
import { INSTAGRAM_STATUS, INSTAGRAM_URL_MAXIMO, type InstagramStatus } from "../produtos.constants.js";

/** Remove espaços das pontas; qualquer outro tipo segue intacto para o `@IsString` recusar. */
function aparar({ value }: { value: unknown }): unknown {
  return typeof value === "string" ? value.trim() : value;
}

/** Ausente, `null` e "" significam "não informado" (`@IsOptional` não trata "" como ausente). */
function informado(valor: unknown): boolean {
  return valor !== undefined && valor !== null && valor !== "";
}

/**
 * Espelha `ProdutoPayload` do Backoffice (`src/types/produto.ts`): o código,
 * o custo, a aquisição, a promoção e o estoque NUNCA fazem parte do payload. O custo do lote é definido pela
 * aquisição (ou pela abertura de estoque), nunca pelo formulário do produto.
 */
export class CriarProdutoDto {
  @ApiProperty({ example: "Vestido Midi Amalfi", maxLength: 120 })
  @IsString()
  @IsNotEmpty({ message: "Nome é obrigatório." })
  @MaxLength(120, { message: "Máximo de 120 caracteres." })
  nome!: string;

  @ApiPropertyOptional({ example: "Vestido midi em viscose com decote V." })
  @IsOptional()
  @IsString()
  @MaxLength(1000, { message: "Máximo de 1000 caracteres." })
  descricao?: string;

  @ApiProperty({ example: "Vestidos" })
  @IsString()
  @IsNotEmpty({ message: "Categoria é obrigatória." })
  categoria!: string;

  @ApiPropertyOptional({ example: "col_001", nullable: true })
  @IsOptional()
  @IsString()
  colecaoId?: string;

  @ApiPropertyOptional({ example: "cam_001", nullable: true })
  @IsOptional()
  @IsString()
  campanhaId?: string;

  @ApiPropertyOptional({ example: "for_001", nullable: true })
  @IsOptional()
  @IsString()
  fornecedorId?: string;

  @ApiProperty({ example: 259.9, minimum: 0.01 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um valor com até 2 casas decimais." })
  @IsPositive({ message: "Preço de venda deve ser maior que zero." })
  precoVenda!: number;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  ehNovidade?: boolean;

  /**
   * Item 2 do backlog — link opcional da publicação no Instagram. Só http/https com host válido (`javascript:`, `data:`
   * e afins são recusados). `null`, "" ou só espaços = sem link (remove o link existente no `PUT`). Ausente no `PUT` =
   * mantém o valor gravado.
   */
  @ApiPropertyOptional({ example: "https://www.instagram.com/p/C0d1g0Exempl0/", nullable: true, maxLength: INSTAGRAM_URL_MAXIMO })
  @Transform(aparar)
  @ValidateIf((_, valor) => informado(valor))
  @IsString({ message: "O link do Instagram deve ser um texto." })
  @MaxLength(INSTAGRAM_URL_MAXIMO, { message: `Máximo de ${INSTAGRAM_URL_MAXIMO} caracteres.` })
  @IsUrl(
    { protocols: ["http", "https"], require_protocol: true, require_valid_protocol: true, require_host: true, require_tld: true },
    { message: "Informe um link válido começando com http:// ou https://." },
  )
  instagramUrl?: string | null;

  /** Item 2 do backlog — status manual. Ausente na criação = `NAO_PUBLICADO`; ausente no `PUT` = mantém o gravado. */
  @ApiPropertyOptional({ enum: INSTAGRAM_STATUS, default: "NAO_PUBLICADO" })
  // Só "ausente" dispensa a validação: `null` NÃO é um terceiro estado (o `@IsOptional` deixaria passar).
  @ValidateIf((_, valor) => valor !== undefined)
  @IsIn(INSTAGRAM_STATUS, { message: "Status de publicação inválido. Use PUBLICADO ou NAO_PUBLICADO." })
  instagramStatus?: InstagramStatus;

  @ApiPropertyOptional({
    example: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
    description:
      "Fase 8.1 — chave de idempotência OPCIONAL (UUID gerado pelo cliente). Repetir a MESMA chave com o MESMO conteúdo devolve o produto já criado, sem duplicar; com conteúdo diferente responde 409 IDEMPOTENCY_KEY_CONFLICT.",
  })
  @IsOptional()
  @IsUUID("all", { message: "idempotencyKey deve ser um UUID." })
  idempotencyKey?: string;
}
