import { Body, Controller, Get, HttpCode, HttpStatus, Post, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { PdvJwtAuthGuard } from "../pdv-auth/guards/pdv-jwt-auth.guard.js";
import { PreviaPagamentoDto } from "../vendas/dto/previa-pagamento.dto.js";
import { PdvPagamentosService } from "./pdv-pagamentos.service.js";

/**
 * Namespace `/pdv/pagamentos` (Fase 59) — autenticação exclusiva do MARIELA PDV (`PdvJwtAuthGuard`, NUNCA
 * `JwtAuthGuard`/`RolesGuard` do Backoffice). Expõe ao vendedor apenas o necessário para montar os pagamentos de
 * `POST /pdv/vendas`. Nada aqui grava: a administração continua exclusiva do Backoffice (`/adquirentes`, ADMIN).
 */
@ApiTags("PDV — Pagamentos")
@ApiBearerAuth()
@UseGuards(PdvJwtAuthGuard)
@Controller("pdv/pagamentos")
export class PdvPagamentosController {
  constructor(private readonly pdvPagamentosService: PdvPagamentosService) {}

  @Get("formas")
  @ApiOperation({ summary: "Formas de pagamento aceitas na venda (pagamentos[].forma): códigos fixos, com rótulo e regras." })
  listarFormas() {
    return this.pdvPagamentosService.listarFormas();
  }

  @Get("adquirentes")
  @ApiOperation({ summary: "Adquirentes ativas com as modalidades, bandeiras e parcelamentos disponíveis (sem tarifas)." })
  async listarAdquirentes() {
    return this.pdvPagamentosService.listarAdquirentes();
  }

  @Post("previa")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Prévia de um pagamento: valor original, acréscimo (crédito acima de 3x), total para o cliente e quem arca com a tarifa. Nunca o percentual. Nada é gravado.",
  })
  async previa(@Body() dto: PreviaPagamentoDto) {
    return { data: await this.pdvPagamentosService.previa(dto) };
  }
}
