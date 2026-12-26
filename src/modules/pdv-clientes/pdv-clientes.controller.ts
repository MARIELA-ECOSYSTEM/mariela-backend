import { Body, Controller, Get, Post, Query, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { PdvJwtAuthGuard } from "../pdv-auth/guards/pdv-jwt-auth.guard.js";
import { CriarClientePdvDto } from "./dto/criar-cliente-pdv.dto.js";
import { ListarClientesPdvQueryDto } from "./dto/listar-clientes-pdv-query.dto.js";
import { PdvClientesService } from "./pdv-clientes.service.js";

/**
 * Namespace `/pdv/clientes` — autenticação exclusiva do MARIELA PDV
 * (`PdvJwtAuthGuard`, NUNCA `JwtAuthGuard`/`RolesGuard` do Backoffice).
 * Existe para o vendedor localizar um cliente e, opcionalmente, vinculá-lo a
 * uma venda (`clienteId` em `POST /pdv/vendas`).
 *
 * Item 3 do backlog — o vendedor também CADASTRA um cliente novo durante o
 * atendimento (`POST`). Edição e exclusão continuam exclusivas do Backoffice
 * (`PUT/DELETE /clientes/*`): não há nenhuma outra rota de escrita aqui.
 */
@ApiTags("PDV — Clientes")
@ApiBearerAuth()
@UseGuards(PdvJwtAuthGuard)
@Controller("pdv/clientes")
export class PdvClientesController {
  constructor(private readonly pdvClientesService: PdvClientesService) {}

  @Get()
  @ApiOperation({ summary: "Busca de clientes para vincular a uma venda — busca (nome/telefone) e paginação server-side." })
  async listar(@Query() query: ListarClientesPdvQueryDto) {
    return this.pdvClientesService.listar(query);
  }

  @Post()
  @ApiOperation({
    summary:
      "Cadastro rápido de cliente pelo PDV (nome e telefone obrigatórios; data de nascimento e observação opcionais). Telefone já cadastrado → 409. Devolve o cliente no formato da busca do PDV.",
  })
  async criar(@Body() dto: CriarClientePdvDto) {
    return { data: await this.pdvClientesService.criar(dto) };
  }
}
