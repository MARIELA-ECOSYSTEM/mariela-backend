import { Body, Controller, Delete, HttpCode, HttpStatus, Param, Post, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiTags } from "@nestjs/swagger";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsMongoId } from "class-validator";
import { Roles } from "../../common/decorators/roles.decorator.js";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard.js";
import { RolesGuard } from "../../common/guards/roles.guard.js";
import { ExclusaoProdutosService, LIMITE_EXCLUSAO_EM_LOTE } from "./exclusao-produtos.service.js";

export class ExclusaoEmLoteDto {
  @ApiProperty({ type: [String], description: `Ids dos produtos (até ${LIMITE_EXCLUSAO_EM_LOTE} por requisição).` })
  @IsArray({ message: "Informe a lista de produtos." })
  @ArrayMinSize(1, { message: "Informe ao menos um produto." })
  @ArrayMaxSize(LIMITE_EXCLUSAO_EM_LOTE, { message: `No máximo ${LIMITE_EXCLUSAO_EM_LOTE} produtos por requisição.` })
  @IsMongoId({ each: true, message: "Id de produto inválido." })
  ids!: string[];
}

/**
 * Aquisições (spec v3, seção 12) — exclusão FÍSICA do cadastro operacional (individual e em lote). Fica no módulo de
 * mídia porque a exclusão preserva a foto principal (R2) antes de apagar o produto.
 */
@ApiTags("Produtos")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("ADMIN")
@Controller("produtos")
export class ExclusaoProdutosController {
  constructor(private readonly exclusaoProdutos: ExclusaoProdutosService) {}

  @Post("exclusao")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Exclui fisicamente um lote de produtos aptos (uma transação por produto; relatório de bloqueios)." })
  async excluirEmLote(@Body() dto: ExclusaoEmLoteDto) {
    return { data: await this.exclusaoProdutos.excluirEmLote(dto.ids) };
  }

  @Delete(":id")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Exclui fisicamente o produto (7 dias zerado; aquisições, vendas e movimentações são preservadas)." })
  async excluir(@Param("id") id: string) {
    const resultado = await this.exclusaoProdutos.excluir(id);
    return { data: { id, resultado } };
  }
}
