import { Module } from "@nestjs/common";
import { AdquirentesModule } from "../adquirentes/adquirentes.module.js";
import { PdvAuthModule } from "../pdv-auth/pdv-auth.module.js";
import { VendasModule } from "../vendas/vendas.module.js";
import { VendedoresModule } from "../vendedores/vendedores.module.js";
import { PdvPagamentosController } from "./pdv-pagamentos.controller.js";
import { PdvPagamentosService } from "./pdv-pagamentos.service.js";

/**
 * Fase 59 — não cria collection nem schema: reutiliza `adquirentes` pelo módulo
 * dono (mesma instância de service usada pelo Backoffice e por `VendasService`).
 * Fase 5.1 — as formas vêm da lista fixa `modules/vendas/formas-pagamento.ts`
 * (não mais de `configuracoes`), então `ConfiguracoesModule` saiu.
 *
 * `PdvAuthModule` disponibiliza `PdvJwtAuthGuard`; `VendedoresModule` é
 * importado explicitamente pelo mesmo motivo já documentado em
 * `pdv-clientes.module.ts`: o guard depende de `VendedoresRepository`, resolvido
 * no escopo do módulo que o consome.
 */
@Module({
  // Item 4 — `VendasModule` para a prévia de pagamento (`VendasService.previaPagamento`, o MESMO cálculo da venda).
  imports: [PdvAuthModule, VendedoresModule, AdquirentesModule, VendasModule],
  controllers: [PdvPagamentosController],
  providers: [PdvPagamentosService],
})
export class PdvPagamentosModule {}
