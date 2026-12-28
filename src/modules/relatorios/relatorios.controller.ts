import { Controller, Get, Query, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Roles } from "../../common/decorators/roles.decorator.js";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard.js";
import { RolesGuard } from "../../common/guards/roles.guard.js";
import { RelatoriosService } from "./relatorios.service.js";

/**
 * Somente leitura. Aquisições (spec v3, seção 15) — uma rota por aba; `de`/`ate` (AAAA-MM-DD, Brasília; padrão: mês
 * corrente). Receita realizada, receita potencial, valor de estoque e resultado bruto nunca são misturados.
 */
@ApiTags("Relatórios")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("ADMIN")
@Controller("relatorios")
export class RelatoriosController {
  constructor(private readonly relatoriosService: RelatoriosService) {}

  @Get("contas-a-receber")
  @ApiOperation({ summary: "Fase 8.6 — FIADO em aberto e vencido, por cliente (vendas não canceladas)." })
  async contasAReceber() {
    return { data: await this.relatoriosService.contasAReceber() };
  }

  @Get("visao-geral")
  @ApiOperation({ summary: "Visão geral: vendas e aquisições do período, estoque atual (custo real × estimado) e resultado bruto (custo real)." })
  async visaoGeral(@Query("de") de?: string, @Query("ate") ate?: string) {
    return { data: await this.relatoriosService.visaoGeral(de, ate) };
  }

  @Get("aquisicoes")
  @ApiOperation({ summary: "Por aquisição e por local: investimento, desembolso, adquiridas, em estoque, vendidas, % vendido, receitas." })
  async aquisicoes(@Query("de") de?: string, @Query("ate") ate?: string) {
    return { data: await this.relatoriosService.aquisicoes(de, ate) };
  }

  @Get("estoque")
  @ApiOperation({ summary: "Estoque atual: valor a custo real e estimado, composição e entradas/saídas por mês." })
  async estoque() {
    return { data: await this.relatoriosService.estoque() };
  }

  @Get("vendas")
  @ApiOperation({ summary: "Vendas do período: receita, evolução, por categoria/produto, vendedores e resultado bruto." })
  async vendas(@Query("de") de?: string, @Query("ate") ate?: string) {
    return { data: await this.relatoriosService.vendas(de, ate) };
  }

  @Get("tarifas")
  @ApiOperation({
    summary:
      "Item 4 — tarifas de adquirente do período (snapshots): valor processado, tarifas, acréscimos repassados, líquido estimado, tarifas absorvidas × repassadas, por adquirente, modalidade e bandeira.",
  })
  async tarifas(@Query("de") de?: string, @Query("ate") ate?: string) {
    return { data: await this.relatoriosService.tarifas(de, ate) };
  }

  @Get("produtos")
  @ApiOperation({ summary: "Desempenho de produtos no período: maior e menor giro, por categoria." })
  async produtos(@Query("de") de?: string, @Query("ate") ate?: string) {
    return { data: await this.relatoriosService.produtos(de, ate) };
  }
}
