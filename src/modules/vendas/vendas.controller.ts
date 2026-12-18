import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { CurrentUser } from "../../common/decorators/current-user.decorator.js";
import { Roles } from "../../common/decorators/roles.decorator.js";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard.js";
import { RolesGuard } from "../../common/guards/roles.guard.js";
import { VendasService } from "./vendas.service.js";
import { BaixarParcelaDto } from "./dto/baixar-parcela.dto.js";
import { CancelamentoDto } from "./dto/cancelamento.dto.js";
import { ListarVendasQueryDto } from "./dto/listar-vendas-query.dto.js";
import { RegistrarRecebimentoDto } from "./dto/registrar-recebimento.dto.js";

/**
 * Controller fino, SOMENTE CONSULTA + as duas ações administrativas já
 * previstas no contrato do Backoffice (baixa de parcela, cancelamento).
 *
 * Deliberadamente NÃO existe `POST /vendas`: a criação de venda pertence ao
 * futuro MARIELA PDV. `VendasService.criar` existe e é funcional, mas nenhuma
 * rota HTTP o expõe — ver "Decisões" no relatório final.
 */
@ApiTags("Vendas")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("ADMIN")
@Controller("vendas")
export class VendasController {
  constructor(private readonly vendasService: VendasService) {}

  /**
   * Fase 8.6 (G-06) — SEMPRE o contrato paginado/facetado (`page`/`limit` com padrão 1/20, máximo 100). O contrato
   * LEGADO da Etapa 18.25 (zero parâmetros → array COMPLETO de vendas, sem limite) foi removido: o Backoffice passou a
   * paginar e filtrar no servidor e era o único consumidor; o PDV não lista vendas.
   */
  @Get()
  @ApiOperation({ summary: "Lista vendas paginadas, com busca, facetas e ordenação (padrão: página 1, 20 por página)." })
  async listar(@Query() query: ListarVendasQueryDto) {
    return this.vendasService.listar(query);
  }

  @Get("estatisticas")
  @ApiOperation({ summary: "Estatísticas agregadas de faturamento, vendas em aberto e canceladas." })
  async estatisticas() {
    return { data: await this.vendasService.estatisticas() };
  }

  /**
   * Fase 60.4.3.4.18 — consulta do operador: linhas de cancelamento/devolução cujo estoque AINDA não foi devolvido
   * (pendente, em nova tentativa ou requerendo intervenção). Somente leitura; ADMIN (guards da classe). Até
   * `LIMITE_VENDAS_PENDENCIAS` vendas por consulta (`totalVendas` informa o total real).
   */
  @Get("restauracoes-estoque/pendentes")
  @ApiOperation({ summary: "Lista itens de cancelamentos/devoluções com estoque ainda não restaurado (operador)." })
  async pendenciasRestauracaoEstoque() {
    return { data: await this.vendasService.listarPendenciasDeRestauracao(LIMITE_VENDAS_PENDENCIAS) };
  }

  /** Fase 8.6 (C-08) — efeitos pós-cancelamento ainda pendentes (somente leitura; ADMIN). */
  @Get("efeitos-pendentes")
  @ApiOperation({ summary: "Lista efeitos de cancelamentos/devoluções ainda pendentes (caixa, totais, auditoria)." })
  async efeitosPendentes() {
    return { data: await this.vendasService.listarEfeitosPendentes(LIMITE_VENDAS_PENDENCIAS) };
  }

  @Get(":id")
  @ApiOperation({ summary: "Detalhe da venda: itens, pagamentos, parcelas e histórico." })
  async obter(@Param("id") id: string) {
    return { data: await this.vendasService.obterPorId(id) };
  }

  @Post(":id/parcelas/:parcelaId/baixa")
  @ApiOperation({ summary: "Registra a baixa de uma parcela em aberto — o valor recebido entra no caixa do momento." })
  async baixarParcela(
    @Param("id") id: string,
    @Param("parcelaId") parcelaId: string,
    @Body() dto: BaixarParcelaDto,
    @CurrentUser("sub") usuarioId: string,
  ) {
    return { data: await this.vendasService.baixarParcela(id, parcelaId, dto, usuarioId) };
  }

  @Post(":id/recebimentos")
  @ApiOperation({ summary: "Registra um recebimento posterior contra o saldo pendente de uma venda EM_PAGAMENTO." })
  async receberPagamento(@Param("id") id: string, @Body() dto: RegistrarRecebimentoDto, @CurrentUser("sub") usuarioId: string) {
    return { data: await this.vendasService.receberPagamento(id, dto, usuarioId) };
  }

  @Post(":id/cancelamento")
  @ApiOperation({ summary: "Cancela a venda (integral) ou registra devolução parcial de itens — nunca apaga o histórico." })
  async cancelar(@Param("id") id: string, @Body() dto: CancelamentoDto, @CurrentUser("sub") usuarioId: string) {
    return { data: await this.vendasService.cancelar(id, dto, usuarioId) };
  }

  /**
   * Fase 60.4.3.4.18 — nova tentativa SOLICITADA pelo operador de devolver o estoque ainda pendente da venda (inclusive
   * linhas `requer_intervencao`). Não repete o cancelamento, não exige chave, não toca caixa nem agregados; seguro
   * para repetir (cada linha é devolvida no máximo uma vez). Responde 200 com a venda atualizada — o resultado está em
   * `restauracaoEstoque` (pode continuar `pendente`/`requer_intervencao` se a falha persistir).
   */
  /** Fase 8.6 (C-08) — conclui os efeitos pós-cancelamento pendentes da venda (sem a chave da operação original). */
  @Post(":id/efeitos-pendentes/conclusao")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Conclui os efeitos pendentes de cancelamentos/devoluções da venda (operador)." })
  async concluirEfeitosPendentes(@Param("id") id: string, @CurrentUser("sub") usuarioId: string) {
    return { data: await this.vendasService.concluirEfeitosPendentes(id, usuarioId) };
  }

  @Post(":id/restauracao-estoque/reconciliacao")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Tenta novamente devolver ao estoque os itens cancelados/devolvidos ainda pendentes (operador)." })
  async reconciliarRestauracaoEstoque(@Param("id") id: string, @CurrentUser("sub") usuarioId: string) {
    return { data: await this.vendasService.reconciliarRestauracaoEstoque(id, usuarioId) };
  }
}

/** Fase 60.4.3.4.18 — máximo de vendas listadas por consulta de pendências de restauração. */
const LIMITE_VENDAS_PENDENCIAS = 100;
