import type { ResultadoTarifa } from "../adquirentes/tarifas/resolver-tarifa.js";
import type { TipoDesconto } from "./vendas.constants.js";

/**
 * Snapshot histórico da tarifa efetivamente aplicada a um pagamento (Etapa 10.5; Item 4) — NUNCA recalculado depois.
 * Se a tabela de tarifas do adquirente mudar amanhã, este pagamento continua preservando a configuração, a versão e os
 * valores vigentes quando foi registrado. É exatamente o `ResultadoTarifa` do cálculo central. Dinheiro, FIADO e PIX sem
 * adquirente nunca têm snapshot (`null`).
 */
export type TarifaAplicada = ResultadoTarifa;

/**
 * Item 4 — resultado de `VendasService.previaPagamento`. `tarifa` é o cálculo completo (só o Backoffice o vê); o PDV
 * recebe apenas os valores de apresentação (original, acréscimo, total, responsável).
 */
export interface PreviaPagamento {
  forma: string;
  parcelas: number;
  adquirenteId: string | null;
  valorOriginal: number;
  acrescimo: number;
  valorCobrado: number;
  /** `null` = sem tarifa de adquirente (dinheiro, PIX sem adquirente). */
  responsavel: ResultadoTarifa["responsavel"] | null;
  tarifa: ResultadoTarifa | null;
}

/**
 * Formato compartilhado de desconto — usado tanto para o desconto de um item
 * quanto para o desconto da venda. Representa a INTENÇÃO solicitada (um
 * percentual ou um valor absoluto); o backend sempre resolve essa intenção
 * para um valor monetário concreto antes de persistir — o percentual NUNCA é
 * a autoridade do valor final (ver `VendasService.resolverDesconto`).
 */
export interface Desconto {
  tipo: TipoDesconto;
  valor: number;
}

/**
 * Item solicitado na criação interna de uma venda — o service resolve preço,
 * snapshot e baixa de estoque a partir de `produtoId`/`varianteId`/`tamanhoId`.
 * Nunca aceitar preço/subtotal enviados pelo chamador.
 */
export interface ItemVendaSolicitado {
  produtoId: string;
  varianteId: string;
  tamanhoId: string;
  quantidade: number;
  /** Desconto sobre o preço PRATICADO desta linha (após promoção) — nunca sobre o preço de tabela. Opcional. */
  desconto?: Desconto;
}

/**
 * Fase 5.1 — `forma` é um dos códigos fechados de `formas-pagamento.ts` e é a autoridade das regras (adquirente,
 * parcelas, troco, gaveta). Tipada como `string` de propósito: `VendasService` também é chamado fora do
 * `ValidationPipe` (testes, PDV) e valida o código ele mesmo, nunca confiando no chamador. A modalidade técnica não é
 * mais informada: `VendasService` a deriva da forma e a grava no pagamento (`PagamentoVenda.modalidade`).
 */
export interface PagamentoSolicitado {
  forma: string;
  valor: number;
  parcelas?: number;
  observacao?: string;
  /** Cartões: obrigatória. PIX: a adquirente do PIX (opcional — sem ela, o PIX fica sem tarifa registrada). */
  adquirenteId?: string;
  /** Item 4 — só cartões; um dos códigos fixos. Ausente = só a tarifa padrão da modalidade/parcelas vale. */
  bandeira?: string | null;
  /**
   * Item 4 — total COM acréscimo que o operador mostrou e confirmou com o cliente (crédito acima de 3x). Só serve de
   * conferência: o Backend recalcula e recusa (409 `ACRESCIMO_NAO_CONFIRMADO`) se não for o total vigente.
   */
  valorCobradoConfirmado?: number | null;
}

/**
 * Entrada de `VendasService.receberPagamento` (Etapa 10.8) — um RECEBIMENTO
 * POSTERIOR contra o saldo pendente (`valorPendente`) de uma venda já criada.
 * Estende `PagamentoSolicitado` exatamente (mesmos campos, mesma validação de
 * forma/adquirente/tarifa via `validarPagamentoEstruturado` — nenhuma
 * duplicação; FIADO recusado), acrescida só de `idempotencyKey`, opcional, para proteger o
 * recebimento contra retry (mesmo padrão de `DadosCriarVenda.idempotencyKey`).
 */
export interface DadosReceberPagamento extends PagamentoSolicitado {
  idempotencyKey?: string;
}

/**
 * Entrada do único ponto de criação de venda (`VendasService.criar`) — NÃO
 * exposto por nenhuma rota HTTP nesta etapa (ver relatório): a criação
 * pertence ao futuro MARIELA PDV. Usado hoje apenas pelos testes de
 * integração, exatamente como pedido pela tarefa ("criar uma venda de teste
 * pelo mecanismo interno apropriado").
 */
export interface DadosCriarVenda {
  clienteId?: string | null;
  vendedorId: string;
  caixaId: string;
  itens: ItemVendaSolicitado[];
  /**
   * Desconto concedido pelo operador sobre o subtotal da venda (já com os
   * descontos de item aplicados) — validado contra esse subtotal. Um
   * `number` puro é retrocompatível: interpretado como `{tipo:"valor", valor}`
   * (mesmo contrato que este campo sempre teve antes desta etapa).
   */
  descontoVenda?: number | Desconto;
  /**
   * Fase 5.1 — TODAS as linhas da venda, que somam exatamente o valor final: as recebidas no momento (DINHEIRO, PIX,
   * cartões) e, no máximo, uma linha FIADO com o saldo que a cliente fica devendo (dividido em `parcelas`, 1 a 12).
   * Substitui o antigo `totalParcelas` e o saldo pendente implícito (pagamentos menores que o total).
   */
  pagamentos: PagamentoSolicitado[];
  observacao?: string;
  idempotencyKey?: string;
}

/**
 * Formato de entrada de `VendasRepository.criar` — já com preços resolvidos,
 * estoque baixado e totais calculados pelo service. Deliberadamente não reusa
 * a classe `@Schema` (mesmo padrão dos demais módulos).
 */
export interface DadosPersistirVenda {
  codigo: string;
  numero: string;
  dataVenda: Date;
  clienteId: string | null;
  clienteNome: string;
  vendedorId: string;
  vendedorNome: string;
  caixaId: string | null;
  caixaCodigo: string | null;
  itens: unknown[];
  totalItens: number;
  valorBruto: number;
  descontoPromocional: number;
  descontoVenda: number;
  descontoTotal: number;
  valorFinal: number;
  valorPago: number;
  valorPendente: number;
  valorDevolvido: number;
  temPromocao: boolean;
  temDesconto: boolean;
  formaPagamento: string;
  observacao: string;
  pagamentos: unknown[];
  parcelas: unknown[];
  historico: unknown[];
  /** Etapa 10.22 — sempre `[]` na criação; `cancelamento` (legado) nunca é escrito a partir desta etapa (default `null` do schema). */
  cancelamentos: unknown[];
  status: "em_pagamento" | "concluida";
  idempotencyKey: string | null;
  /** Correção D1 — impressão digital da operação (`idempotencia-venda.ts`); `null` sem `idempotencyKey`. */
  idempotencyFingerprint: string | null;
}
