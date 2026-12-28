import type { Bandeira, OrigemTarifa, ResponsavelTarifa } from "../adquirentes/adquirentes.constants.js";

/**
 * Fase 59 — projeções de LEITURA do PDV sobre a configuração de pagamento. O vendedor escolhe a adquirente, a bandeira
 * e o parcelamento autorizado; o frontend NUNCA calcula tarifa.
 *
 * Item 4 — os percentuais deixaram de ser enviados ao PDV (a vendedora não vê a configuração interna da tarifa): só as
 * combinações disponíveis. O acréscimo do crédito acima de 3x vem da prévia (`PreviaPagamentoPdv`), em valores.
 *
 * Omite tudo que é administrativo: `observacao`, `nomeNormalizado`, `excluidoEm`, datas, versão e ids das linhas.
 */
export interface OpcaoParcelamentoPdv {
  parcelas: number;
  /** Bandeiras aceitas nesta quantidade de parcelas (todas, quando há tarifa padrão). */
  bandeiras: Bandeira[];
}

export interface ModalidadesAdquirentePdv {
  /** `null` = débito indisponível nesta adquirente. */
  debito: { bandeiras: Bandeira[] } | null;
  /** `null` = nenhuma opção de crédito configurada. Opções em ordem crescente de parcelas. */
  credito: { opcoes: OpcaoParcelamentoPdv[] } | null;
  /** Item 4 — toda adquirente ativa recebe PIX (a tarifa, se houver, é interna da loja). */
  pix: { disponivel: true };
}

export interface AdquirentePdv {
  id: string;
  nome: string;
  modalidades: ModalidadesAdquirentePdv;
}

/**
 * Item 4 — prévia de um pagamento para o PDV: só o necessário para a venda (valores e quem arca com a tarifa). Nunca o
 * percentual, o valor da tarifa nem o líquido.
 */
export interface PreviaPagamentoPdv {
  forma: string;
  adquirenteId: string | null;
  bandeira: Bandeira | null;
  parcelas: number;
  valorOriginal: number;
  acrescimo: number;
  valorCobrado: number;
  /** `true` = crédito acima de 3x: o total inclui o acréscimo e precisa ser confirmado (`valorCobradoConfirmado`). */
  repasseAoCliente: boolean;
  /** `null` = sem tarifa de adquirente. */
  responsavel: ResponsavelTarifa | null;
  /** Tarifa específica da bandeira ou padrão (útil para o operador conferir; nunca o valor). `null` sem tarifa. */
  origemConfiguracao: OrigemTarifa | null;
}
