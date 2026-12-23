import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post, Put, Query, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Roles } from "../../common/decorators/roles.decorator.js";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard.js";
import { RolesGuard } from "../../common/guards/roles.guard.js";
import { AquisicoesService } from "./aquisicoes.service.js";
import { AtualizarCabecalhoAquisicaoDto } from "./dto/atualizar-cabecalho-aquisicao.dto.js";
import { CriarAquisicaoDto } from "./dto/criar-aquisicao.dto.js";
import { ItemAquisicaoDto, PreviaPrecoDto } from "./dto/item-aquisicao.dto.js";
import { ListarAquisicoesQueryDto, UltimoCustoQueryDto } from "./dto/listar-aquisicoes-query.dto.js";

/** Aquisições (spec v3) — administrativo: exige ADMIN autenticado (mesmo padrão de Produtos e Estoque). */
@ApiTags("Aquisições")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("ADMIN")
@Controller("aquisicoes")
export class AquisicoesController {
  constructor(private readonly aquisicoesService: AquisicoesService) {}

  @Post()
  @ApiOperation({ summary: "Cria uma aquisição em rascunho (idempotente pela chave; nenhuma movimentação de estoque)." })
  async criar(@Body() dto: CriarAquisicaoDto) {
    return { data: await this.aquisicoesService.criar(dto) };
  }

  @Get()
  @ApiOperation({ summary: "Lista as aquisições (período da compra, busca por local/cidade/código, situação)." })
  async listar(@Query() query: ListarAquisicoesQueryDto) {
    return this.aquisicoesService.listar(query);
  }

  @Post("previa-preco")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Prévia da formação de preço (caminho do percentual ou do preço final). Nada é gravado." })
  previa(@Body() dto: PreviaPrecoDto) {
    return { data: this.aquisicoesService.previa(dto) };
  }

  @Get("ultimo-custo")
  @ApiOperation({ summary: "Último custo de um modelo (mesmo nome e categoria) — só informativo." })
  async ultimoCusto(@Query() query: UltimoCustoQueryDto) {
    return { data: await this.aquisicoesService.ultimoCusto(query) };
  }

  @Get(":id")
  @ApiOperation({ summary: "Detalhe da aquisição, com o estado atual de cada produto." })
  async obter(@Param("id") id: string) {
    return { data: await this.aquisicoesService.obter(id) };
  }

  @Patch(":id")
  @ApiOperation({ summary: "Edita os dados gerais (data, local, valor operacional…). Rascunho ou confirmada." })
  async atualizar(@Param("id") id: string, @Body() dto: AtualizarCabecalhoAquisicaoDto) {
    return { data: await this.aquisicoesService.atualizarCabecalho(id, dto) };
  }

  @Put(":id/itens/:produtoId")
  @ApiOperation({ summary: "Inclui ou substitui o item de um produto (quantidades-alvo). Na confirmada, ajusta o estoque." })
  async definirItem(@Param("id") id: string, @Param("produtoId") produtoId: string, @Body() dto: ItemAquisicaoDto) {
    return { data: await this.aquisicoesService.definirItem(id, produtoId, dto) };
  }

  @Delete(":id/itens/:produtoId")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Remove o item. Na confirmada, exige que nenhuma peça tenha saído do estoque." })
  async removerItem(@Param("id") id: string, @Param("produtoId") produtoId: string, @Query("versao", ParseIntPipe) versao: number) {
    return { data: await this.aquisicoesService.removerItem(id, produtoId, versao) };
  }

  @Post(":id/confirmar")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Confirma o rascunho: entrada de todo o estoque numa única transação (idempotente)." })
  async confirmar(@Param("id") id: string, @Body("versao", ParseIntPipe) versao: number) {
    return { data: await this.aquisicoesService.confirmar(id, versao) };
  }

  @Delete(":id")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Descarta um rascunho. Os produtos criados continuam cadastrados, sem estoque." })
  async descartar(@Param("id") id: string) {
    await this.aquisicoesService.descartar(id);
    return { data: { id } };
  }
}
