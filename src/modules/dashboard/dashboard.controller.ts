import { Controller, Get, Query, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Roles } from "../../common/decorators/roles.decorator.js";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard.js";
import { RolesGuard } from "../../common/guards/roles.guard.js";
import { DashboardService } from "./dashboard.service.js";
import { ResumoDashboardQueryDto } from "./dto/resumo-dashboard-query.dto.js";

/**
 * Somente leitura.
 */
@ApiTags("Dashboard")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("ADMIN")
@Controller("dashboard")
export class DashboardController {
  constructor(private readonly dashboardService: DashboardService) {}

  @Get("resumo")
  @ApiOperation({ summary: "Dashboard simples: vendas de hoje e do mês, estoque a custo (real × estimado), aquisições do mês, aptos à exclusão." })
  async resumo(@Query() query: ResumoDashboardQueryDto) {
    return { data: await this.dashboardService.resumo(query.mes) };
  }
}
