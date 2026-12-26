import { ApiPropertyOptional, ApiProperty } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import { IsDateString, IsNotEmpty, IsObject, IsOptional, IsString, MaxLength, ValidateNested } from "class-validator";
import { EnderecoClienteDto } from "./endereco-cliente.dto.js";

/**
 * Espelha `ClientePayload` do Backoffice (`src/types/cliente.ts`): o código e
 * os agregados de compras NUNCA fazem parte do payload — são gerados/mantidos
 * pelo backend. O formato do telefone (com máscara) é preservado tal como
 * enviado pelo formulário; a validação de dígitos (10 ou 11) e a checagem de
 * duplicidade acontecem no service, não aqui (são regras que dependem de
 * normalização, não de formato bruto do campo).
 */
export class CriarClienteDto {
  @ApiProperty({ example: "Maria Souza", maxLength: 120 })
  // Item 3 do backlog — apara ANTES de validar: nome só com espaços passava no `@IsNotEmpty`, virava "" no service e
  // estourava o `required` do Mongoose (500, com um código de cliente consumido). Agora é 400 no campo, como os demais.
  @Transform(({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: "Nome é obrigatório." })
  @MaxLength(120, { message: "Máximo de 120 caracteres." })
  nome!: string;

  @ApiPropertyOptional({ example: "https://…", nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(400, { message: "Máximo de 400 caracteres." })
  foto?: string | null;

  @ApiProperty({ example: "(83) 99999-9999", maxLength: 20 })
  @IsString()
  @IsNotEmpty({ message: "Telefone é obrigatório." })
  @MaxLength(20, { message: "Máximo de 20 caracteres." })
  telefone!: string;

  @ApiPropertyOptional({ example: "1998-05-20", nullable: true, description: "Data em ISO (YYYY-MM-DD)." })
  @IsOptional()
  @IsDateString({}, { message: "Data de nascimento inválida." })
  dataNascimento?: string | null;

  @ApiPropertyOptional({ example: "Prefere entrega à tarde." })
  @IsOptional()
  @IsString()
  @MaxLength(400, { message: "Máximo de 400 caracteres." })
  observacao?: string;

  /**
   * Etapa 6.1 — endereço opcional. Ausente ou `null` = cliente sem endereço. Como o `PUT` recebe o cadastro
   * COMPLETO (ver `AtualizarClienteDto`), omitir ou enviar `null` na edição REMOVE o endereço gravado.
   */
  @ApiPropertyOptional({ type: EnderecoClienteDto, nullable: true })
  @IsOptional()
  @IsObject({ message: "Endereço deve ser um objeto." })
  @ValidateNested()
  @Type(() => EnderecoClienteDto)
  endereco?: EnderecoClienteDto | null;
}
