import { ApiProperty } from "@nestjs/swagger";
import { IsUUID } from "class-validator";
import { CabecalhoAquisicaoDto } from "./cabecalho-aquisicao.dto.js";

/** Cria a aquisição em RASCUNHO (nenhuma movimentação de estoque). Idempotente pela chave. */
export class CriarAquisicaoDto extends CabecalhoAquisicaoDto {
  @ApiProperty({ example: "3fa85f64-5717-4562-b3fc-2c963f66afa6" })
  @IsUUID("all", { message: "idempotencyKey deve ser um UUID." })
  idempotencyKey!: string;
}
