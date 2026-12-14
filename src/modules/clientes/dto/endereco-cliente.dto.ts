import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsIn, IsNotEmpty, IsString, Matches, MaxLength, ValidateIf } from "class-validator";
import { UFS } from "../../../common/constants/ufs.constant.js";

/** Remove espaços das pontas; qualquer outro tipo segue intacto para o `@IsString` recusar. */
function aparar({ value }: { value: unknown }): unknown {
  return typeof value === "string" ? value.trim() : value;
}

/** UF é comparada e gravada em maiúsculas ("pb" e " PB " valem "PB"). */
function apararMaiusculas({ value }: { value: unknown }): unknown {
  return typeof value === "string" ? value.trim().toUpperCase() : value;
}

/**
 * Campo opcional só é validado quando traz conteúdo: ausente, `null` e "" significam "não informado".
 * (`@IsOptional` não serve aqui: ele não trata "" como ausente.)
 */
function informado(valor: unknown): boolean {
  return valor !== undefined && valor !== null && valor !== "";
}

/** CEP com 8 dígitos, com ou sem hífen ("58000-000" ou "58000000"). Gravado sempre como "00000-000". */
export const PADRAO_CEP = /^\d{5}-?\d{3}$/;

/**
 * Etapa 6.1 — endereço do cliente. O OBJETO é opcional (cliente sem endereço continua válido); quando ele é
 * enviado, cidade e estado passam a ser obrigatórios. Os demais campos são sempre opcionais.
 * Os nomes dos campos com erro voltam como `endereco.cidade`, `endereco.cep`… (ver `validationExceptionFactory`).
 */
export class EnderecoClienteDto {
  @ApiProperty({ example: "João Pessoa", maxLength: 80 })
  @Transform(aparar)
  @IsString({ message: "Cidade deve ser um texto." })
  @IsNotEmpty({ message: "Cidade é obrigatória quando o endereço é informado." })
  @MaxLength(80, { message: "Máximo de 80 caracteres." })
  cidade!: string;

  @ApiProperty({ example: "PB", enum: UFS, description: "Sigla da UF; aceita minúsculas e é gravada em maiúsculas." })
  @Transform(apararMaiusculas)
  @IsString({ message: "Estado deve ser um texto." })
  @IsNotEmpty({ message: "Estado é obrigatório quando o endereço é informado." })
  @IsIn(UFS, { message: "Estado deve ser uma UF válida (ex.: PB)." })
  estado!: string;

  @ApiPropertyOptional({ maxLength: 80, nullable: true })
  @Transform(aparar)
  @ValidateIf((_, valor) => informado(valor))
  @IsString({ message: "Bairro deve ser um texto." })
  @MaxLength(80, { message: "Máximo de 80 caracteres." })
  bairro?: string | null;

  @ApiPropertyOptional({ maxLength: 160, nullable: true })
  @Transform(aparar)
  @ValidateIf((_, valor) => informado(valor))
  @IsString({ message: "Logradouro deve ser um texto." })
  @MaxLength(160, { message: "Máximo de 160 caracteres." })
  logradouro?: string | null;

  @ApiPropertyOptional({ maxLength: 20, nullable: true })
  @Transform(aparar)
  @ValidateIf((_, valor) => informado(valor))
  @IsString({ message: "Número deve ser um texto." })
  @MaxLength(20, { message: "Máximo de 20 caracteres." })
  numero?: string | null;

  @ApiPropertyOptional({ example: "58000-000", nullable: true, description: "8 dígitos, com ou sem hífen." })
  @Transform(aparar)
  @ValidateIf((_, valor) => informado(valor))
  @IsString({ message: "CEP deve ser um texto." })
  @Matches(PADRAO_CEP, { message: "CEP inválido. Use 8 dígitos (ex.: 58000-000)." })
  cep?: string | null;

  @ApiPropertyOptional({ maxLength: 80, nullable: true })
  @Transform(aparar)
  @ValidateIf((_, valor) => informado(valor))
  @IsString({ message: "Complemento deve ser um texto." })
  @MaxLength(80, { message: "Máximo de 80 caracteres." })
  complemento?: string | null;
}
