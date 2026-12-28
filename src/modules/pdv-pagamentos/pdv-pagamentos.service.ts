import { Injectable } from "@nestjs/common";
import { BANDEIRAS, type Bandeira } from "../adquirentes/adquirentes.constants.js";
import { AdquirentesService, type AdquirenteRespostaPublica } from "../adquirentes/adquirentes.service.js";
import type { PreviaPagamentoDto } from "../vendas/dto/previa-pagamento.dto.js";
import { listarFormasPagamento, type RegraFormaPagamento } from "../vendas/formas-pagamento.js";
import { VendasService } from "../vendas/vendas.service.js";
import type { AdquirentePdv, OpcaoParcelamentoPdv, PreviaPagamentoPdv } from "./pdv-pagamentos.types.js";

/**
 * Fase 59 — camada de ADAPTAÇÃO entre o MARIELA PDV e a configuração de pagamento (mesmo papel de
 * `PdvClientesService`): NÃO é uma segunda fonte de regras. As formas vêm da lista fixa
 * `modules/vendas/formas-pagamento.ts`, as adquirentes de `AdquirentesService` e a prévia de
 * `VendasService.previaPagamento` — exatamente o que `VendasService` valida e calcula ao criar a venda. Nada aqui
 * grava configuração.
 */
@Injectable()
export class PdvPagamentosService {
  constructor(
    private readonly adquirentesService: AdquirentesService,
    private readonly vendasService: VendasService,
  ) {}

  /** As cinco formas aceitas em `POST /pdv/vendas`, na ordem oficial, com rótulo e regras. */
  listarFormas(): RegraFormaPagamento[] {
    return listarFormasPagamento();
  }

  /** Item 4 — todas as adquirentes ativas (todas recebem PIX), com as combinações de cartão disponíveis, sem percentuais. */
  async listarAdquirentes(): Promise<AdquirentePdv[]> {
    const ativas = await this.adquirentesService.listarAtivasParaVenda();
    return ativas.map(paraAdquirentePdv);
  }

  /** Item 4 — prévia restrita ao que a venda precisa (nunca percentual, tarifa ou líquido). */
  async previa(dto: PreviaPagamentoDto): Promise<PreviaPagamentoPdv> {
    const previa = await this.vendasService.previaPagamento(dto);
    return {
      forma: previa.forma,
      adquirenteId: previa.adquirenteId,
      bandeira: previa.tarifa?.bandeira ?? null,
      parcelas: previa.parcelas,
      valorOriginal: previa.valorOriginal,
      acrescimo: previa.acrescimo,
      valorCobrado: previa.valorCobrado,
      repasseAoCliente: previa.acrescimo > 0,
      responsavel: previa.responsavel,
      origemConfiguracao: previa.tarifa?.origemConfiguracao ?? null,
    };
  }
}

/** Bandeiras aceitas numa combinação: todas quando há tarifa padrão; senão, só as que têm tarifa específica. */
function bandeirasDa(tabela: AdquirenteRespostaPublica["tabelaTarifas"], modalidade: "debito" | "credito", parcelas: number): Bandeira[] {
  const linhas = tabela.filter((t) => t.modalidade === modalidade && t.parcelas === parcelas);
  if (linhas.some((t) => t.bandeira === null || t.bandeira === undefined)) return [...BANDEIRAS];
  return BANDEIRAS.filter((b) => linhas.some((t) => t.bandeira === b));
}

function paraAdquirentePdv(adquirente: AdquirenteRespostaPublica): AdquirentePdv {
  const tabela = adquirente.tabelaTarifas;
  const bandeirasDebito = bandeirasDa(tabela, "debito", 1);
  const parcelasCredito = [...new Set(tabela.filter((t) => t.modalidade === "credito").map((t) => t.parcelas))].sort((a, b) => a - b);
  const opcoesCredito: OpcaoParcelamentoPdv[] = parcelasCredito.map((parcelas) => ({ parcelas, bandeiras: bandeirasDa(tabela, "credito", parcelas) }));
  return {
    id: adquirente.id,
    nome: adquirente.nome,
    modalidades: {
      debito: bandeirasDebito.length > 0 ? { bandeiras: bandeirasDebito } : null,
      credito: opcoesCredito.length > 0 ? { opcoes: opcoesCredito } : null,
      pix: { disponivel: true },
    },
  };
}
