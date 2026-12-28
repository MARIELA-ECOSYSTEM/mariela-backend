import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import type { HydratedDocument, Types } from "mongoose";
import { aplicarSerializacaoPadrao } from "../../../database/mongoose-json.util.js";
import {
  BANDEIRAS,
  MODALIDADES_TARIFA,
  ORIGENS_TARIFA,
  RESPONSAVEIS_TARIFA,
  TIPOS_TARIFA,
  type Bandeira,
  type ModalidadeTarifa,
  type OrigemTarifa,
  type ResponsavelTarifa,
  type TipoTarifa,
} from "../../adquirentes/adquirentes.constants.js";
import {
  ESTADOS_RESTAURACAO,
  STATUS_VENDA,
  TIPOS_EVENTO_VENDA,
  MODALIDADES_PAGAMENTO,
  type EstadoRestauracao,
  type ModalidadePagamento,
  type StatusVenda,
  type TipoEventoVenda,
} from "../vendas.constants.js";
import { resumoRestauracao, type ResumoRestauracaoVenda } from "../restauracao-estoque.util.js";
import { anotarParcelasSerializadas } from "../parcelas-fiado.js";
import { CLASSIFICACOES_CUSTO, type ClassificacaoCusto } from "../../produtos/schemas/custo-produto.schema.js";


/**
 * Item vendido — SNAPSHOT histórico: preços, nome e categoria são copiados no
 * momento da venda e NUNCA recalculados depois. Uma alteração futura no
 * produto (nome, preço, categoria) não altera este item.
 */
@Schema({ _id: true })
export class ItemVenda {
  @Prop({ type: String, required: true })
  produtoId!: string;

  @Prop({ type: String, required: true })
  codProduto!: string;

  @Prop({ type: String, required: true })
  nome!: string;

  @Prop({ type: String, required: true })
  categoria!: string;

  @Prop({ type: String, default: null })
  varianteId!: string | null;

  @Prop({ type: String, default: null })
  codVariante!: string | null;

  @Prop({ type: String, default: null })
  cor!: string | null;

  @Prop({ type: String, default: null })
  tamanho!: string | null;

  /**
   * URL da capa do produto no momento da venda (referência; o arquivo pode deixar de existir). Aquisições — a foto
   * exibida no histórico é resolvida na LEITURA: capa atual do produto, ou a foto histórica depois da exclusão física.
   * Não há mais cópia de foto por venda.
   */
  @Prop({ type: String, default: null })
  foto!: string | null;

  @Prop({ type: Number, required: true, min: 1 })
  quantidade!: number;

  /** Preço de tabela vigente no momento da venda. */
  @Prop({ type: Number, required: true })
  precoOriginal!: number;

  /** Preço efetivamente praticado (promoção da época já aplicada). */
  @Prop({ type: Number, required: true })
  precoPraticado!: number;

  @Prop({ type: Boolean, default: false })
  emPromocao!: boolean;

  /**
   * Valor MONETÁRIO efetivamente descontado nesta linha (já considerando a
   * quantidade) — nunca o percentual solicitado, que não é autoridade do
   * resultado. `0` quando nenhum desconto de item foi aplicado.
   */
  @Prop({ type: Number, default: 0 })
  descontoItem!: number;

  @Prop({ type: Number, required: true })
  subtotal!: number;

  /** Quantidade já devolvida deste item — nunca excede `quantidade`. */
  @Prop({ type: Number, default: 0 })
  quantidadeDevolvida!: number;

  /**
   * Aquisições — SNAPSHOT para relatórios e para reconstruir o cadastro numa devolução depois da exclusão física do
   * produto. Vendas anteriores não têm estes campos (`null`).
   */
  @Prop({ type: String, default: null })
  tamanhoId!: string | null;

  /** Aquisição de origem do lote vendido (`null` = estoque de abertura). */
  @Prop({ type: String, default: null })
  aquisicaoId!: string | null;

  @Prop({ type: String, default: null })
  fornecedorId!: string | null;

  /** Custo unitário do lote NO MOMENTO da venda (nunca recalculado; correções posteriores valem só para vendas novas). */
  @Prop({ type: Number, default: null })
  custoUnitario!: number | null;

  @Prop({ type: String, enum: [...CLASSIFICACOES_CUSTO, null], default: null })
  custoClassificacao!: ClassificacaoCusto | null;

  /**
   * Receita do item depois de TODOS os descontos: subtotal − parcela proporcional do desconto da venda (rateio em
   * centavos; o resíduo vai para o último item). Base da receita por produto/aquisição nos relatórios.
   */
  @Prop({ type: Number, default: null })
  receitaLiquida!: number | null;
}
export const ItemVendaSchema = SchemaFactory.createForClass(ItemVenda);
aplicarSerializacaoPadrao(ItemVendaSchema);

/**
 * Snapshot histórico da tarifa aplicada a um pagamento débito/crédito (Etapa
 * 10.5) — NUNCA recalculado depois de persistido, mesmo que a tabela de
 * tarifas do adquirente mude no futuro (mesmo princípio de `ItemVenda`).
 * `_id: false`: valor embutido, não uma entidade endereçável (mesmo padrão
 * de `ItemDevolvido`/`CancelamentoVenda` abaixo) — por isso também não passa
 * por `aplicarSerializacaoPadrao` (não há `_id`/`__v` para remover).
 */
@Schema({ _id: false })
export class TarifaAplicada {
  /** Item 4 — `null` só no PIX sem adquirente (`origemConfiguracao: "SEM_ADQUIRENTE"`, isento). */
  @Prop({ type: String, default: null })
  adquirenteId!: string | null;

  @Prop({ type: String, default: null })
  adquirenteNome!: string | null;

  /** Item 4 — também "pix" (PIX com adquirente identificada). */
  @Prop({ type: String, required: true, enum: [...MODALIDADES_TARIFA, "pix"] })
  modalidade!: ModalidadeTarifa | "pix";

  @Prop({ type: Number, required: true })
  parcelas!: number;

  /** Percentual aplicado. Item 4 — `null` em PIX fixo/isento (o tipo está em `tipoTarifa`). */
  @Prop({ type: Number, default: null })
  percentual!: number | null;

  /** Valor PROCESSADO pela adquirente (com repasse, inclui o acréscimo). */
  @Prop({ type: Number, required: true })
  valorBruto!: number;

  @Prop({ type: Number, required: true })
  valorTarifa!: number;

  /** Líquido ESTIMADO (bruto processado − tarifa) — nunca o valor efetivamente recebido da adquirente. */
  @Prop({ type: Number, required: true })
  valorLiquido!: number;

  // Item 4 — campos ADITIVOS. Snapshots anteriores não os têm (leitura = `null`) e nunca são recalculados.
  @Prop({ type: String, enum: [...BANDEIRAS, null], default: null })
  bandeira!: Bandeira | null;

  @Prop({ type: String, enum: [...TIPOS_TARIFA, null], default: null })
  tipoTarifa!: TipoTarifa | null;

  @Prop({ type: String, enum: [...ORIGENS_TARIFA, null], default: null })
  origemConfiguracao!: OrigemTarifa | null;

  /** Só PIX fixo: o valor fixo aplicado (uma vez por transação). */
  @Prop({ type: Number, default: null })
  valorFixo!: number | null;

  /** Valor da linha de pagamento (compra depois dos descontos comerciais), sem acréscimo. */
  @Prop({ type: Number, default: null })
  valorOriginal!: number | null;

  /** Acréscimo repassado ao cliente (crédito acima de 3x); 0 quando a loja absorve. */
  @Prop({ type: Number, default: null })
  acrescimo!: number | null;

  /** Total cobrado do cliente nesta linha (= original + acréscimo). */
  @Prop({ type: Number, default: null })
  valorCobrado!: number | null;

  @Prop({ type: String, enum: [...RESPONSAVEIS_TARIFA, null], default: null })
  responsavel!: ResponsavelTarifa | null;

  @Prop({ type: Number, default: null })
  versaoTabela!: number | null;
}
export const TarifaAplicadaSchema = SchemaFactory.createForClass(TarifaAplicada);

@Schema({ _id: true })
export class PagamentoVenda {
  @Prop({ type: String, required: true })
  forma!: string;

  @Prop({ type: Number, required: true })
  valor!: number;

  @Prop({ type: Date, required: true })
  dataPagamento!: Date;

  @Prop({ type: Number, default: 1 })
  parcelas!: number;

  @Prop({ type: String, default: null })
  observacao!: string | null;

  /**
   * Modalidade estruturada (Etapa 10.4) — ADITIVA e OPCIONAL: `null` em
   * pagamentos legados (só `forma` livre, sem nenhuma das novas regras) e nos
   * dois únicos casos sem adquirente (`dinheiro`/`pix`, onde não é obrigatória
   * mas pode ser informada). Quando presente, é a AUTORIDADE para as regras
   * de adquirente/parcelamento — `forma` continua sendo só o texto histórico/
   * apresentacional, nunca usado para decidir regra de negócio.
   */
  @Prop({ type: String, enum: [...MODALIDADES_PAGAMENTO, null], default: null })
  modalidade!: ModalidadePagamento | null;

  /** Obrigatório quando `modalidade` é "debito"/"credito"; Item 4 — opcional no "pix"; sempre `null` em "dinheiro"/legado. */
  @Prop({ type: String, default: null })
  adquirenteId!: string | null;

  /**
   * Snapshot da tarifa (Etapa 10.5) — só existe quando `modalidade` é
   * "debito"/"credito"; sempre `null` para "dinheiro"/"pix"/legado (nunca um
   * objeto com percentual/valores zerados fingindo que houve tarifa).
   */
  @Prop({ type: TarifaAplicadaSchema, default: null })
  tarifaAplicada!: TarifaAplicada | null;

  /**
   * Chave de idempotência do RECEBIMENTO POSTERIOR que originou este
   * pagamento (Etapa 10.8, `VendasService.receberPagamento`) — `null` para
   * todo pagamento registrado na CRIAÇÃO da venda (que já tem sua própria
   * idempotência por Venda inteira) e para qualquer venda anterior a esta
   * etapa. Permite detectar retry de um mesmo recebimento sem duplicar o
   * pagamento nem recontar `valorPago`.
   */
  @Prop({ type: String, default: null })
  idempotencyKey!: string | null;
}
export const PagamentoVendaSchema = SchemaFactory.createForClass(PagamentoVenda);
aplicarSerializacaoPadrao(PagamentoVendaSchema);

/**
 * Correção D2 — uma aplicação de dinheiro numa parcela do FIADO (trilha de auditoria): de qual pagamento da venda veio,
 * quanto, quando, em que forma e por qual operação (recebimento posterior distribuído ou baixa da parcela).
 */
@Schema({ _id: false })
export class RecebimentoParcela {
  /** `_id` do `PagamentoVenda` de origem (o recebimento ou a baixa que gerou esta aplicação). */
  @Prop({ type: String, required: true })
  pagamentoId!: string;

  @Prop({ type: Number, required: true })
  valor!: number;

  @Prop({ type: Date, required: true })
  data!: Date;

  @Prop({ type: String, required: true })
  forma!: string;

  @Prop({ type: String, required: true, enum: ["recebimento", "baixa"] })
  origem!: "recebimento" | "baixa";
}
export const RecebimentoParcelaSchema = SchemaFactory.createForClass(RecebimentoParcela);

@Schema({ _id: true })
export class ParcelaVenda {
  @Prop({ type: Number, required: true })
  numero!: number;

  @Prop({ type: Number, required: true })
  total!: number;

  /** Valor ORIGINAL da parcela — nunca alterado (o recebido fica em `valorRecebido`; o saldo é derivado). */
  @Prop({ type: Number, required: true })
  valor!: number;

  @Prop({ type: Date, required: true })
  vencimento!: Date;

  /** `null` enquanto houver saldo — preenchido quando a parcela é QUITADA (nunca reaberta). */
  @Prop({ type: Date, default: null })
  pagoEm!: Date | null;

  /** Forma do pagamento que QUITOU a parcela (a trilha de cada aplicação está em `recebimentos`). */
  @Prop({ type: String, default: null })
  formaPagamento!: string | null;

  /** Correção D2 — soma do que já foi aplicado à parcela (recebimentos distribuídos e baixa). */
  @Prop({ type: Number, default: 0 })
  valorRecebido!: number;

  /** Correção D2 — trilha de auditoria de cada aplicação (ver `RecebimentoParcela`). */
  @Prop({ type: [RecebimentoParcelaSchema], default: [] })
  recebimentos!: Types.DocumentArray<RecebimentoParcela>;
}
export const ParcelaVendaSchema = SchemaFactory.createForClass(ParcelaVenda);
aplicarSerializacaoPadrao(ParcelaVendaSchema);

@Schema({ _id: false })
export class EventoHistoricoVenda {
  @Prop({ type: Date, required: true })
  dataHora!: Date;

  @Prop({ type: String, required: true, enum: TIPOS_EVENTO_VENDA })
  tipo!: TipoEventoVenda;

  @Prop({ type: String, required: true })
  descricao!: string;

  /** Nome de exibição (vendedor ou "Backoffice") — narrativa da venda. */
  @Prop({ type: String, required: true })
  autor!: string;
}
export const EventoHistoricoVendaSchema = SchemaFactory.createForClass(EventoHistoricoVenda);

/** Fase 60.4.3.4.18 — resumo seguro da última falha de restauração de uma linha. */
@Schema({ _id: false })
export class UltimaFalhaRestauracao {
  @Prop({ type: String, required: true })
  classe!: string;

  @Prop({ type: String, default: null })
  codigo!: string | null;

  /** Mensagem truncada e sem URIs (ver `descreverFalhaDeRestauracao`). */
  @Prop({ type: String, required: true })
  mensagem!: string;

  @Prop({ type: Date, required: true })
  em!: Date;
}
export const UltimaFalhaRestauracaoSchema = SchemaFactory.createForClass(UltimaFalhaRestauracao);

@Schema({ _id: false })
export class ItemDevolvido {
  @Prop({ type: String, required: true })
  itemId!: string;

  @Prop({ type: String, required: true })
  codProduto!: string;

  @Prop({ type: String, required: true })
  nome!: string;

  @Prop({ type: Number, required: true })
  quantidade!: number;

  @Prop({ type: Number, required: true })
  valor!: number;

  /**
   * Etapa 10.13 — marca se o estoque desta linha JÁ foi fisicamente
   * devolvido (`ProdutosService.ajustarQuantidadeTamanho`). `false` até a
   * restauração de fato acontecer; vira `true` via uma atualização atômica
   * dedicada (`VendasRepository.marcarItemRestaurado`), NUNCA junto
   * com a gravação do cancelamento em si — isso é o que permite recuperar um
   * cancelamento que persistiu mas caiu antes de restaurar o estoque (ou
   * restaurou só parte dos itens) sem jamais devolver a mesma unidade duas
   * vezes num retry/reconciliação. `default: true` para qualquer venda
   * cancelada ANTES desta etapa (nunca existiram sem estoque já restaurado
   * pelo fluxo síncrono antigo) — nunca reabre uma restauração antiga.
   *
   * Etapa 10.22 — CORREÇÃO: só vira `true` DEPOIS que
   * `ProdutosService.ajustarQuantidadeTamanho` confirma sucesso (nunca antes,
   * como acontecia até esta etapa). Ver `restaurando` abaixo para a
   * reivindicação que torna isso seguro sob concorrência.
   */
  /**
   * Fase 60.4.3.4.18 — SEM `default`. Até esta fase o padrão era `true`, o que fazia um documento SEM o campo ser lido
   * como "estoque já restaurado" — uma restauração nunca confirmada podia ficar invisível. Fase 60.4.3.4.18.3 — sem
   * `estadoRestauracao` explícito, `restaurado` falso ou ausente é histórico INDETERMINADO (`classificarRestauracao`),
   * nunca pendente nem concluído. Toda linha criada pelo código atual grava `false` e `estadoRestauracao` explicitamente.
   */
  @Prop({ type: Boolean })
  restaurado?: boolean;

  /**
   * Etapa 10.22 — reivindicação EM ANDAMENTO desta linha: `true` entre o
   * momento em que uma chamada "ganha o direito" de tentar restaurar o
   * estoque físico (CAS `restaurado:false AND restaurando≠true` →
   * `restaurando:true`, ver `VendasRepository.reivindicarRestauracaoDeItem`)
   * e o momento em que essa tentativa termina (sucesso → `restaurado:true`;
   * falha → volta a `false`, liberando para nova tentativa). Sem este campo,
   * a reivindicação teria que virar `restaurado:true` imediatamente — a
   * causa raiz do bug corrigido nesta etapa (item marcado restaurado sem o
   * estoque físico ter sido de fato incrementado). `default: false` — nunca
   * existe reivindicação em andamento para vendas anteriores a esta etapa.
   *
   * Risco residual aceito (mesma classe de limitação já assumida em todo o
   * módulo sem transação multi-documento): um crash do processo exatamente
   * entre a reivindicação e a finalização deixaria este campo preso em
   * `true` para sempre, sem retry automático — nenhum mecanismo de
   * expiração/lease foi introduzido (fora do escopo desta correção).
   */
  @Prop({ type: Boolean, default: false })
  restaurando!: boolean;

  /**
   * Fase 60.4.3.4.18 — estado explícito da restauração (ver `ESTADOS_RESTAURACAO`). Sem `default` de propósito.
   * Fase 60.4.3.4.18.3 — sua PRESENÇA (com valor válido) é o que prova que a linha foi gravada pelo código transacional:
   * sem ele, a linha é indeterminada (`classificarRestauracao`) e nenhum caminho devolve seu estoque.
   */
  @Prop({ type: String, enum: ESTADOS_RESTAURACAO })
  estadoRestauracao?: EstadoRestauracao;

  /** Tentativas de restauração já feitas (sucesso ou falha). */
  @Prop({ type: Number, default: 0 })
  tentativas!: number;

  @Prop({ type: Date, default: null })
  ultimaTentativaEm!: Date | null;

  /** Quando a reconciliação automática pode tentar de novo (`null` = imediatamente / não agendada). */
  @Prop({ type: Date, default: null })
  proximaTentativaEm!: Date | null;

  @Prop({ type: Date, default: null })
  restauradoEm!: Date | null;

  /** Dados SEGUROS da última falha (classe/código/mensagem curta) — nunca stack trace, segredo ou dado pessoal. */
  @Prop({ type: UltimaFalhaRestauracaoSchema, default: null })
  ultimaFalha!: UltimaFalhaRestauracao | null;
}
export const ItemDevolvidoSchema = SchemaFactory.createForClass(ItemDevolvido);

/**
 * Item 4 — estorno de UM pagamento num evento de cancelamento/devolução (`estorno-cancelamento.ts`). Registro ADICIONAL,
 * gravado junto com o evento e nunca alterado: o pagamento original e o snapshot da tarifa dele não mudam. Separa o
 * valor original devolvido, o acréscimo devolvido à cliente e a tarifa não recuperada da adquirente.
 */
@Schema({ _id: false })
export class EstornoPagamento {
  /** `_id` do pagamento original em `Venda.pagamentos`. */
  @Prop({ type: String, required: true })
  pagamentoId!: string;

  @Prop({ type: String, required: true })
  forma!: string;

  @Prop({ type: String, default: null })
  adquirenteId!: string | null;

  @Prop({ type: String, default: null })
  adquirenteNome!: string | null;

  @Prop({ type: String, default: null })
  modalidade!: string | null;

  @Prop({ type: String, default: null })
  bandeira!: string | null;

  @Prop({ type: Number, required: true, min: 0 })
  valorOriginalDevolvido!: number;

  @Prop({ type: Number, required: true, min: 0 })
  acrescimoDevolvido!: number;

  /** Original + acréscimo: o que volta para a cliente neste pagamento. */
  @Prop({ type: Number, required: true, min: 0 })
  valorDevolvidoCliente!: number;

  @Prop({ type: Number, required: true, min: 0 })
  tarifaNaoRecuperada!: number;

  /** Regra aprovada: a adquirente não devolve a tarifa — sempre 0 (sem estado pendente de recuperação). */
  @Prop({ type: Number, required: true, min: 0, default: 0 })
  tarifaRecuperada!: number;
}
export const EstornoPagamentoSchema = SchemaFactory.createForClass(EstornoPagamento);

/**
 * Etapa 10.22 — CORREÇÃO: um EVENTO de cancelamento/devolução (nunca mais "o"
 * cancelamento da venda — uma venda pode ter vários, um por devolução
 * parcial). Agora vive em `Venda.cancelamentos` (array, append-only) em vez
 * de um único campo sobrescrito a cada chamada — ver histórico do bug
 * corrigido no relatório desta etapa. `_id: true` (mudou de `false`): cada
 * evento precisa de identidade própria e estável para que
 * `VendasRepository.reivindicarRestauracaoDeItem`/`marcarItemRestaurado`
 * consigam escopar corretamente `arrayFilters` de DOIS níveis (evento + item)
 * — o mesmo `itemId` pode aparecer em mais de um evento (devoluções parciais
 * sucessivas do mesmo item da venda).
 */
@Schema({ _id: true })
export class CancelamentoVenda {
  /** Identidade própria do evento (`_id: true`) — atribuída pelo Mongoose, nunca por `@Prop` (mesmo padrão de `criadoEm`/`atualizadoEm` em `Venda`). */
  _id!: Types.ObjectId;

  @Prop({ type: String, required: true, enum: ["integral", "parcial"] })
  tipo!: "integral" | "parcial";

  @Prop({ type: String, required: true })
  motivo!: string;

  @Prop({ type: Date, required: true })
  dataHora!: Date;

  @Prop({ type: String, required: true })
  autor!: string;

  @Prop({ type: Number, required: true })
  valorDevolvido!: number;

  @Prop({ type: [ItemDevolvidoSchema], default: [] })
  itens!: ItemDevolvido[];

  /**
   * Chave de idempotência do CANCELAMENTO (Etapa 10.13) — `null` para
   * cancelamentos legados (sem chave) ou qualquer venda anterior a esta
   * etapa. Permite reconhecer um retry da MESMA operação lógica (mesmo
   * `vendaId` + mesma chave) e reconciliar efeitos faltantes (estoque/caixa)
   * em vez de rejeitar com "venda já cancelada" ou, pior, tentar cancelar de
   * novo.
   */
  @Prop({ type: String, default: null })
  idempotencyKey!: string | null;

  /**
   * Fase 22.4 — assinatura da SOLICITAÇÃO original (tipo + itens pedidos, com a quantidade PEDIDA — não a aplicada
   * depois do limite ao restante), em JSON canônico. Reconhece o retry legítimo de uma devolução parcial limitada ou com
   * item já sem restante. Opcional e sem `default`: eventos anteriores não têm o campo e continuam pela comparação
   * legada. Interno — nunca serializado na resposta HTTP.
   */
  @Prop({ type: String, required: false })
  assinaturaSolicitacao?: string;

  /**
   * Fase 22.6.3 — `true` em todo evento criado a partir desta fase: os efeitos posteriores dele (caixa, agregados,
   * auditoria) são acompanhados por `Venda.efeitosPendentesCancelamento`, então a AUSÊNCIA de pendência prova a
   * conclusão. Eventos anteriores não têm o campo — para eles a ausência não prova nada (`nao_rastreados`). Interno.
   */
  @Prop({ type: Boolean, required: false })
  efeitosRastreados?: boolean;

  /**
   * Item 4 — rateio do estorno entre os pagamentos efetivamente recebidos (um item por pagamento com devolução), com o
   * acréscimo devolvido e a tarifa não recuperada separados. O caixa lança um movimento por item, na forma do pagamento.
   */
  @Prop({ type: [EstornoPagamentoSchema], default: [] })
  estornos!: EstornoPagamento[];

  /** Item 4 — `true` quando `estornos` foi calculado na gravação (eventos anteriores não têm o rateio). Interno. */
  @Prop({ type: Boolean, required: false })
  rateioRegistrado?: boolean;
}
export const CancelamentoVendaSchema = SchemaFactory.createForClass(CancelamentoVenda);
aplicarSerializacaoPadrao(CancelamentoVendaSchema, ["assinaturaSolicitacao", "efeitosRastreados", "rateioRegistrado"]);

/**
 * Fase 22.6.3 — situação dos efeitos OBRIGATÓRIOS posteriores à gravação de um evento de cancelamento/devolução,
 * exposta em cada item de `cancelamentos[]` da resposta (`efeitosPosteriores`). Efeitos obrigatórios: lançamento no
 * caixa, reversão dos agregados de vendedor/cliente (só quando o evento levou a venda a cancelada) e registro de
 * auditoria. A devolução de ESTOQUE não entra: tem estado próprio por linha (`itens[].estadoRestauracao`) e no resumo
 * `restauracaoEstoque`.
 *   - `pendentes`: há ao menos um efeito obrigatório registrado como pendente para este evento (repetir a mesma
 *     operação, com a mesma `idempotencyKey`, conclui só o que falta);
 *   - `concluidos`: evento acompanhado desde a gravação, com chave, e sem nenhuma pendência;
 *   - `nao_rastreados`: evento anterior ao acompanhamento (ou sem `idempotencyKey`) — não há como afirmar conclusão.
 */
export const SITUACOES_EFEITOS_POSTERIORES = ["pendentes", "concluidos", "nao_rastreados"] as const;
export type SituacaoEfeitosPosteriores = (typeof SITUACOES_EFEITOS_POSTERIORES)[number];

export function situacaoDosEfeitosPosteriores(
  evento: { _id: unknown; idempotencyKey?: string | null; efeitosRastreados?: boolean },
  pendencias: readonly { eventoId: string }[],
): SituacaoEfeitosPosteriores {
  const eventoId = String(evento._id);
  // Evidência de pendência vence sempre — inclusive num evento sem chave ou sem o marcador.
  if (pendencias.some((pendencia) => pendencia.eventoId === eventoId)) return "pendentes";
  if (evento.efeitosRastreados !== true || !evento.idempotencyKey) return "nao_rastreados";
  return "concluidos";
}

/**
 * Fase 22.6.2 — efeitos de um evento de cancelamento/devolução executados DEPOIS da gravação do evento. "auditoria" só
 * existe em vendas gravadas antes da remoção da auditoria genérica (spec v3, seção 14): é lido e apenas retirado.
 */
export const EFEITOS_POS_CANCELAMENTO = ["caixa", "agregados", "auditoria"] as const;
export type EfeitoPosCancelamento = (typeof EFEITOS_POS_CANCELAMENTO)[number];

/**
 * Fase 22.6.2 — um efeito posterior AINDA NÃO concluído de um evento de `cancelamentos[]`. Gravado na MESMA escrita
 * que cria o evento (nunca existe evento sem as pendências dele) e retirado só por quem conclui o efeito
 * (`VendasRepository.retirarEfeitoPendente`, condicional). Enquanto a entrada existir, o efeito está pendente e
 * visível no banco; a repetição com a mesma `idempotencyKey` (ou qualquer cancelamento posterior da venda) o retoma.
 * Interno — nunca serializado na resposta HTTP.
 */
@Schema({ _id: true })
export class EfeitoPendenteCancelamento {
  _id!: Types.ObjectId;

  @Prop({ type: String, required: true, enum: EFEITOS_POS_CANCELAMENTO })
  efeito!: EfeitoPosCancelamento;

  /** `_id` do evento em `cancelamentos[]` a que o efeito pertence. */
  @Prop({ type: String, required: true })
  eventoId!: string;

  /** Autor da operação original (registros antigos; não é mais usado). */
  @Prop({ type: String, default: null })
  usuarioId!: string | null;

  @Prop({ type: Date, required: true })
  registradoEm!: Date;
}
export const EfeitoPendenteCancelamentoSchema = SchemaFactory.createForClass(EfeitoPendenteCancelamento);
aplicarSerializacaoPadrao(EfeitoPendenteCancelamentoSchema);

/**
 * Contrato alinhado a `VendaDetalhe`/`VendaResumo` (`src/types/venda.ts`).
 * A venda é criada exclusivamente pelo futuro MARIELA PDV (ver
 * `VendasService.criar` — não exposto por nenhuma rota HTTP nesta etapa); o
 * Backoffice só consulta e administra baixa de parcela/cancelamento.
 *
 * Documento único por venda (itens/pagamentos/parcelas/histórico embutidos):
 * volume real de uma boutique não justifica collections separadas.
 */
@Schema({
  collection: "vendas",
  versionKey: "__v",
  // Sem isto, Mongoose NUNCA lança VersionError em .save() concorrente (o
  // default e apenas incrementar __v, nao checa-lo) -- salvarComRetentativa
  // dependia disto para funcionar de verdade; sem ele, dois saves
  // concorrentes se sobrescreviam silenciosamente (ultimo escreve vence).
  optimisticConcurrency: true,
  timestamps: { createdAt: "criadoEm", updatedAt: "atualizadoEm" },
})
export class Venda {
  @Prop({ type: String, required: true, unique: true })
  codigo!: string;

  /** Mesmo valor numérico de `codigo`, formatado com 6 dígitos para exibição ao operador do PDV. */
  @Prop({ type: String, required: true, unique: true })
  numero!: string;

  @Prop({ type: Date, required: true })
  dataVenda!: Date;

  @Prop({ type: String, default: null })
  clienteId!: string | null;

  @Prop({ type: String, required: true })
  clienteNome!: string;

  @Prop({ type: String, required: true })
  vendedorId!: string;

  @Prop({ type: String, required: true })
  vendedorNome!: string;

  @Prop({ type: String, default: null })
  caixaId!: string | null;

  @Prop({ type: String, default: null })
  caixaCodigo!: string | null;

  @Prop({ type: [ItemVendaSchema], default: [] })
  itens!: Types.DocumentArray<ItemVenda>;

  @Prop({ type: Number, required: true })
  totalItens!: number;

  @Prop({ type: Number, required: true })
  valorBruto!: number;

  @Prop({ type: Number, default: 0 })
  descontoPromocional!: number;

  /** Desconto concedido pelo operador no momento da venda — campo já previsto no contrato, não recalculado. */
  @Prop({ type: Number, default: 0 })
  descontoVenda!: number;

  @Prop({ type: Number, default: 0 })
  descontoTotal!: number;

  @Prop({ type: Number, required: true })
  valorFinal!: number;

  @Prop({ type: Number, default: 0 })
  valorPago!: number;

  @Prop({ type: Number, default: 0 })
  valorPendente!: number;

  @Prop({ type: Number, default: 0 })
  valorDevolvido!: number;

  @Prop({ type: Boolean, default: false })
  temPromocao!: boolean;

  @Prop({ type: Boolean, default: false })
  temDesconto!: boolean;

  /** Forma de pagamento principal (a primeira/única) — exibida na listagem sem precisar abrir o detalhe. */
  @Prop({ type: String, required: true })
  formaPagamento!: string;

  @Prop({ type: String, trim: true, maxlength: 400, default: "" })
  observacao!: string;

  @Prop({ type: [PagamentoVendaSchema], default: [] })
  pagamentos!: Types.DocumentArray<PagamentoVenda>;

  @Prop({ type: [ParcelaVendaSchema], default: [] })
  parcelas!: Types.DocumentArray<ParcelaVenda>;

  @Prop({ type: [EventoHistoricoVendaSchema], default: [] })
  historico!: EventoHistoricoVenda[];

  /**
   * LEGADO — campo congelado a partir da Etapa 10.22, nunca mais escrito.
   * Existia como "o" (único) cancelamento da venda antes desta etapa;
   * substituído por `cancelamentos` (array, abaixo) porque um objeto único
   * sobrescrito a cada devolução parcial perdia histórico e podia perder o
   * rastreamento de itens ainda pendentes de restauração de estoque (ver
   * relatório da correção). Mantido só para permitir LEITURA de qualquer
   * documento eventualmente já persistido antes desta etapa — nenhuma
   * migração foi executada (sem acesso a produção neste ambiente; ver
   * relatório, seção "Compatibilidade com documentos existentes").
   */
  @Prop({ type: CancelamentoVendaSchema, default: null })
  cancelamento!: CancelamentoVenda | null;

  /**
   * Etapa 10.22 — histórico completo de eventos de cancelamento/devolução
   * (substituiu `cancelamento`, acima). Append-only: `VendasService.cancelar`
   * sempre ADICIONA um novo evento, nunca sobrescreve os anteriores — uma
   * venda pode acumular várias devoluções parciais ao longo do tempo, cada
   * uma preservada com seus próprios itens e seu próprio estado de
   * restauração de estoque por item.
   */
  @Prop({ type: [CancelamentoVendaSchema], default: [] })
  cancelamentos!: Types.DocumentArray<CancelamentoVenda>;

  /**
   * Fase 22.6.2 — efeitos posteriores (caixa, agregados, auditoria) de eventos de `cancelamentos[]` ainda não
   * concluídos. Vazio = nada pendente. Vendas canceladas antes desta fase não têm entradas: nunca são reprocessadas
   * (nenhum efeito é reaplicado sem prova de que está pendente). Interno — oculto na serialização.
   */
  @Prop({ type: [EfeitoPendenteCancelamentoSchema], default: [] })
  efeitosPendentesCancelamento!: Types.DocumentArray<EfeitoPendenteCancelamento>;

  @Prop({ type: String, required: true, enum: STATUS_VENDA, default: "em_pagamento" })
  status!: StatusVenda;

  /** Protege a CRIAÇÃO (futuro PDV) contra retry/duplicidade — único quando informado. */
  @Prop({ type: String, default: null })
  idempotencyKey!: string | null;

  /**
   * Correção D1 (Fase 5.4) — `v1:<sha256>` da operação pedida sob `idempotencyKey` (ver `idempotencia-venda.ts`).
   * Uma repetição da chave só devolve esta venda se a impressão digital for IGUAL; diferente → 409. Interno — oculto na
   * serialização. `null` = venda sem chave ou gravada antes da correção (repetição dela → 409, nunca um 201 sem prova).
   */
  @Prop({ type: String, default: null })
  idempotencyFingerprint!: string | null;

  criadoEm!: Date;
  atualizadoEm!: Date;
}

export type VendaDocument = HydratedDocument<Venda>;
export const VendaSchema = SchemaFactory.createForClass(Venda);

/**
 * Fase 60.4.3.4.18 — resumo DERIVADO (nunca persistido) da restauração de estoque, serializado em toda venda (`toJSON`
 * com `virtuals: true`). Aditivo: nenhum campo existente muda. Quando a consulta exclui `cancelamentos` (projeções
 * enxutas de listagem/dashboard), o virtual devolve `undefined` e some do JSON — nunca um "concluído" inventado.
 */
VendaSchema.virtual("restauracaoEstoque").get(function (this: VendaDocument): ResumoRestauracaoVenda | undefined {
  if (!this.isSelected("cancelamentos")) return undefined;
  return resumoRestauracao(this.cancelamentos);
});
aplicarSerializacaoPadrao(VendaSchema, ["efeitosPendentesCancelamento", "idempotencyFingerprint"]);

/**
 * Fase 22.6.3 — anota cada evento serializado de `cancelamentos[]` com `efeitosPosteriores` (ver
 * `situacaoDosEfeitosPosteriores`), ANTES de a serialização padrão ocultar `efeitosPendentesCancelamento`: o cliente
 * recebe só o indicador por evento, nunca a estrutura interna. Projeções que não trazem `cancelamentos` E
 * `efeitosPendentesCancelamento` (listagens enxutas) ficam SEM o indicador — nunca um "concluídos" sem base.
 */
{
  const opcoesPadrao = VendaSchema.get("toJSON") as { transform: (doc: unknown, ret: Record<string, unknown>, opcoes: unknown) => unknown };
  const transformarPadrao = opcoesPadrao.transform;
  VendaSchema.set("toJSON", {
    ...opcoesPadrao,
    transform: ((doc: unknown, ret: Record<string, unknown>, opcoes: unknown) => {
      anotarEfeitosPosteriores(doc as VendaDocument, ret);
      return transformarPadrao(doc, ret, opcoes);
    }) as never,
  });
}

/**
 * Correção D2 — cada parcela serializada ganha `saldo` e `situacao` (derivados; ver `parcelas-fiado.ts`). Projeções sem
 * `parcelas` ficam como estão.
 */
{
  const opcoesAtuais = VendaSchema.get("toJSON") as { transform: (doc: unknown, ret: Record<string, unknown>, opcoes: unknown) => unknown };
  const transformarAnterior = opcoesAtuais.transform;
  VendaSchema.set("toJSON", {
    ...opcoesAtuais,
    transform: ((doc: unknown, ret: Record<string, unknown>, opcoes: unknown) => {
      const resultado = transformarAnterior(doc, ret, opcoes) as Record<string, unknown>;
      anotarParcelasSerializadas(resultado, resultado["status"]);
      return resultado;
    }) as never,
  });
}

function anotarEfeitosPosteriores(venda: VendaDocument, ret: Record<string, unknown>): void {
  if (typeof venda?.isSelected !== "function") return;
  if (!venda.isSelected("cancelamentos") || !venda.isSelected("efeitosPendentesCancelamento")) return;
  const serializados = ret["cancelamentos"];
  if (!Array.isArray(serializados) || !Array.isArray(venda.cancelamentos)) return;
  const pendencias = (venda.efeitosPendentesCancelamento ?? []).map((pendencia) => ({ eventoId: pendencia.eventoId }));
  for (const serializado of serializados as Record<string, unknown>[]) {
    const original = venda.cancelamentos.find((evento) => String(evento._id) === serializado["id"]);
    if (!original) continue; // sem o documento de origem não há base para afirmar nada: fica sem o indicador.
    serializado["efeitosPosteriores"] = situacaoDosEfeitosPosteriores(original, pendencias);
  }
}

VendaSchema.index({ status: 1 });
VendaSchema.index({ criadoEm: 1 });
VendaSchema.index({ dataVenda: 1 });
VendaSchema.index({ vendedorId: 1 });
VendaSchema.index({ clienteId: 1 });
VendaSchema.index({ caixaId: 1 });
VendaSchema.index({ idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } });
