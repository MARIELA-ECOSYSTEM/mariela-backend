import { forwardRef, Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { AdquirentesModule } from "../adquirentes/adquirentes.module.js";
import { CaixasModule } from "../caixas/caixas.module.js";
import { ClientesModule } from "../clientes/clientes.module.js";
import { ProdutosModule } from "../produtos/produtos.module.js";
import { SequenciasModule } from "../sequencias/sequencias.module.js";
import { MovimentacaoEstoque, MovimentacaoEstoqueSchema } from "../estoque/schemas/movimentacao-estoque.schema.js";
import { VendedoresModule } from "../vendedores/vendedores.module.js";
import { MediaStorageModule } from "../media/media-storage.module.js";
import { FotosVendaService } from "./fotos/fotos-venda.service.js";
import { reconciliacaoEstoqueConfigProvider } from "./reconciliacao-estoque.config.js";
import { ReconciliacaoEstoqueWorker } from "./reconciliacao-estoque.worker.js";
import { VendasController } from "./vendas.controller.js";
import { VendasRepository } from "./vendas.repository.js";
import { VendasService } from "./vendas.service.js";
import { EventoVenda, EventoVendaSchema } from "./schemas/evento-venda.schema.js";
import { Venda, VendaSchema } from "./schemas/venda.schema.js";

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Venda.name, schema: VendaSchema },
      { name: EventoVenda.name, schema: EventoVendaSchema },
      // Fase 60.4.3.4.15 (F04) — ledger de estoque gravado na mesma transação da venda/restauração.
      { name: MovimentacaoEstoque.name, schema: MovimentacaoEstoqueSchema },
    ]),
    SequenciasModule,
    // Reutilizados pelo domínio de Vendas: preço/estoque (Produtos), snapshot
    // de identidade (Clientes/Vendedores) e lançamento financeiro (Caixa) —
    // mesmo padrão de reuso cross-módulo já estabelecido nos módulos anteriores.
    // Fase 55.3.2 — `forwardRef`: desde a Fase 55.2, `ProdutosModule →
    // ConfiguracoesModule → VendasModule → ProdutosModule` é um ciclo de import
    // ESM. As duas outras arestas já usam `forwardRef`; esta, direta, falhava
    // ("Cannot access 'ProdutosModule' before initialization") sempre que o
    // ponto de entrada carregava `ProdutosModule` antes de `VendasModule` (ex.:
    // `fornecedores.service.spec.ts` isolado). Só adia a avaliação da
    // referência — mesmas instâncias de providers, mesmo grafo do NestJS.
    forwardRef(() => ProdutosModule),
    ClientesModule,
    VendedoresModule,
    // Fase 55.2 — `forwardRef` criado para o ciclo `VendasModule → CaixasModule → ConfiguracoesModule → VendasModule`.
    // A Fase 5.1 desfez esse ciclo (retirou o cadastro de formas); o `forwardRef` foi mantido — inofensivo sem ciclo —
    // para proteger a ordem de avaliação ESM caso um ciclo volte a existir.
    forwardRef(() => CaixasModule),
    // Consulta de adquirente/tabela de tarifas para validar pagamentos
    // estruturados (Etapa 10.4) — só leitura, nunca acesso direto ao Mongo de
    // Adquirentes a partir de Vendas (mesmo padrão de reuso cross-módulo já
    // usado para Produtos/Clientes/Vendedores/Caixa acima).
    AdquirentesModule,
    // Fase 7.1 — storage de mídia para as cópias reduzidas das fotos vendidas (`FotosVendaService`).
    MediaStorageModule,
    // Fase 5.1 — `ConfiguracoesModule` saiu: a forma de pagamento é um código fechado (`formas-pagamento.ts`), não mais
    // conferido contra a lista editável das Configurações.
  ],
  controllers: [VendasController],
  // Fase 60.4.3.4.18 — configuração e worker da reconciliação persistente de estoque em cancelamentos.
  // Fase 7.1 — `FotosVendaService`: cópia reduzida da foto vendida, gerada depois da venda confirmada.
  providers: [VendasService, VendasRepository, reconciliacaoEstoqueConfigProvider, ReconciliacaoEstoqueWorker, FotosVendaService],
  exports: [VendasService, VendasRepository],
})
export class VendasModule {}
