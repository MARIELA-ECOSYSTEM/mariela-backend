import { ApiProperty } from "@nestjs/swagger";
import { IsNotEmpty, IsString, MaxLength, MinLength } from "class-validator";

/** Fase 8.6 (D-10) — mesmas faixas do provisionamento de ADMIN (`seed:admin`/`admin:criar`): 8 a 200 caracteres. */
export const SENHA_ADMIN_MINIMA = 8;
export const SENHA_ADMIN_MAXIMA = 200;

/** Fase 8.6 (D-10) — `POST /auth/senha`: o ADMIN autenticado troca a PRÓPRIA senha. */
export class AlterarSenhaDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: "Informe a senha atual." })
  @MaxLength(SENHA_ADMIN_MAXIMA, { message: "Senha excede o tamanho máximo permitido." })
  senhaAtual!: string;

  @ApiProperty({ minLength: SENHA_ADMIN_MINIMA, maxLength: SENHA_ADMIN_MAXIMA })
  @IsString()
  @MinLength(SENHA_ADMIN_MINIMA, { message: `A nova senha deve ter ao menos ${SENHA_ADMIN_MINIMA} caracteres.` })
  @MaxLength(SENHA_ADMIN_MAXIMA, { message: `A nova senha deve ter no máximo ${SENHA_ADMIN_MAXIMA} caracteres.` })
  novaSenha!: string;
}
