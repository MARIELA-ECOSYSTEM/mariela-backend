import { ROTULO_BANDEIRA, type Bandeira } from "../adquirentes/adquirentes.constants.js";

/**
 * Item 4 — relatório de tarifas de adquirente a partir dos SNAPSHOTS gravados em cada pagamento (`tarifaAplicada`) e
 * dos ESTORNOS gravados nos eventos de cancelamento/devolução (`cancelamentos[].estornos`), nunca da configuração atual.
 * Somas em centavos inteiros. Não calcula lucro.
 *
 * - Vendas canceladas NÃO são excluídas: a tarifa original continua no relatório, com o acréscimo devolvido e a tarifa
 *   não recuperada (custo da loja) ao lado. Devoluções parciais refletem o que foi devolvido e o saldo remanescente.
 * - Os estornos entram no período do PAGAMENTO a que pertencem (mesmo critério do resto do relatório).
 * - PIX sem adquirente (snapshot `SEM_ADQUIRENTE`, isento) entra no bruto processado e no líquido, sem tarifa.
 * - Snapshots anteriores ao Item 4 (sem `valorOriginal`/`acrescimo`/`responsavel`): original = bruto, acréscimo = 0 e
 *   tarifa absorvida pela loja. "Líquido estimado" nunca é o valor recebido da adquirente.
 */

export interface TarifaDoPagamento {
  adquirenteId: string | null;
  adquirenteNome: string | null;
  modalidade: string;
  bandeira?: string | null;
  valorBruto: number;
  valorTarifa: number;
  valorLiquido: number;
  valorOriginal?: number | null;
  acrescimo?: number | null;
  responsavel?: string | null;
}

/** Soma dos estornos de UM pagamento (todos os eventos da venda). */
export interface EstornosDoPagamento {
  valorOriginalDevolvido: number;
  acrescimoDevolvido: number;
  tarifaNaoRecuperada: number;
  /** Soma das tarifas recuperadas (regra aprovada: a adquirente não devolve — 0). */
  tarifaRecuperada: number;
}

export interface PagamentoParaRelatorioTarifas {
  dataPagamento: Date;
  tarifaAplicada?: TarifaDoPagamento | null;
  estornos?: EstornosDoPagamento | null;
}

export interface TotaisTarifas {
  pagamentos: number;
  valorOriginal: number;
  valorProcessado: number;
  tarifas: number;
  acrescimos: number;
  liquidoEstimado: number;
  tarifasAbsorvidas: number;
  tarifasRepassadas: number;
  /** Valor original devolvido à cliente (cancelamentos e devoluções). */
  valorOriginalDevolvido: number;
  acrescimosDevolvidos: number;
  /** Acréscimos cobrados e não devolvidos (saldo remanescente). */
  acrescimosRetidos: number;
  /** Tarifa recuperada da adquirente (regra aprovada: não devolve — 0). */
  tarifasRecuperadas: number;
  /** Tarifa da parte devolvida que a adquirente não devolveu: custo da loja. */
  tarifasNaoRecuperadas: number;
}

export interface LinhaRelatorioTarifas extends TotaisTarifas {
  chave: string;
  rotulo: string;
}

export interface RelatorioTarifasCalculado {
  resumo: TotaisTarifas;
  porAdquirente: LinhaRelatorioTarifas[];
  porModalidade: LinhaRelatorioTarifas[];
  porBandeira: LinhaRelatorioTarifas[];
}

interface Acumulador {
  pagamentos: number;
  originalC: number;
  processadoC: number;
  tarifasC: number;
  acrescimosC: number;
  liquidoC: number;
  absorvidasC: number;
  repassadasC: number;
  originalDevolvidoC: number;
  acrescimosDevolvidosC: number;
  tarifasRecuperadasC: number;
  tarifasNaoRecuperadasC: number;
}

const ROTULO_MODALIDADE: Readonly<Record<string, string>> = { debito: "Débito", credito: "Crédito", pix: "PIX" };
export const CHAVE_SEM_ADQUIRENTE = "SEM_ADQUIRENTE";

const c = (valor: number | null | undefined) => Math.round(Number(valor ?? 0) * 100);
const vazio = (): Acumulador => ({
  pagamentos: 0,
  originalC: 0,
  processadoC: 0,
  tarifasC: 0,
  acrescimosC: 0,
  liquidoC: 0,
  absorvidasC: 0,
  repassadasC: 0,
  originalDevolvidoC: 0,
  acrescimosDevolvidosC: 0,
  tarifasRecuperadasC: 0,
  tarifasNaoRecuperadasC: 0,
});

function acumular(acc: Acumulador, t: TarifaDoPagamento, estornos: EstornosDoPagamento | null | undefined): void {
  const tarifaC = c(t.valorTarifa);
  acc.pagamentos += 1;
  acc.originalC += c(t.valorOriginal ?? t.valorBruto);
  acc.processadoC += c(t.valorBruto);
  acc.tarifasC += tarifaC;
  acc.acrescimosC += c(t.acrescimo);
  acc.liquidoC += c(t.valorLiquido);
  if (t.responsavel === "CLIENTE") acc.repassadasC += tarifaC;
  else acc.absorvidasC += tarifaC;
  if (estornos) {
    acc.originalDevolvidoC += c(estornos.valorOriginalDevolvido);
    acc.acrescimosDevolvidosC += c(estornos.acrescimoDevolvido);
    acc.tarifasRecuperadasC += c(estornos.tarifaRecuperada);
    acc.tarifasNaoRecuperadasC += c(estornos.tarifaNaoRecuperada);
  }
}

function totais(acc: Acumulador): TotaisTarifas {
  return {
    pagamentos: acc.pagamentos,
    valorOriginal: acc.originalC / 100,
    valorProcessado: acc.processadoC / 100,
    tarifas: acc.tarifasC / 100,
    acrescimos: acc.acrescimosC / 100,
    liquidoEstimado: acc.liquidoC / 100,
    tarifasAbsorvidas: acc.absorvidasC / 100,
    tarifasRepassadas: acc.repassadasC / 100,
    valorOriginalDevolvido: acc.originalDevolvidoC / 100,
    acrescimosDevolvidos: acc.acrescimosDevolvidosC / 100,
    acrescimosRetidos: (acc.acrescimosC - acc.acrescimosDevolvidosC) / 100,
    tarifasRecuperadas: acc.tarifasRecuperadasC / 100,
    tarifasNaoRecuperadas: acc.tarifasNaoRecuperadasC / 100,
  };
}

function linhas(mapa: Map<string, { rotulo: string; acc: Acumulador }>): LinhaRelatorioTarifas[] {
  return [...mapa.entries()]
    .map(([chave, { rotulo, acc }]) => ({ chave, rotulo, ...totais(acc) }))
    .sort((a, b) => b.valorProcessado - a.valorProcessado || a.rotulo.localeCompare(b.rotulo));
}

/**
 * Agrega os pagamentos com snapshot cuja data está em `[inicio, fim)`. Cartões sem bandeira → "Não registrada"; PIX
 * sem adquirente → "Sem adquirente".
 */
export function montarRelatorioTarifas(pagamentos: readonly PagamentoParaRelatorioTarifas[], inicio: Date, fim: Date): RelatorioTarifasCalculado {
  const resumo = vazio();
  const porAdquirente = new Map<string, { rotulo: string; acc: Acumulador }>();
  const porModalidade = new Map<string, { rotulo: string; acc: Acumulador }>();
  const porBandeira = new Map<string, { rotulo: string; acc: Acumulador }>();
  const entrada = (mapa: Map<string, { rotulo: string; acc: Acumulador }>, chave: string, rotulo: string) => {
    const atual = mapa.get(chave) ?? { rotulo, acc: vazio() };
    mapa.set(chave, atual);
    return atual.acc;
  };

  for (const pagamento of pagamentos) {
    const t = pagamento.tarifaAplicada;
    if (!t) continue;
    const data = new Date(pagamento.dataPagamento).getTime();
    if (data < inicio.getTime() || data >= fim.getTime()) continue;
    const e = pagamento.estornos;
    acumular(resumo, t, e);
    const semAdquirente = !t.adquirenteId;
    acumular(
      entrada(porAdquirente, semAdquirente ? CHAVE_SEM_ADQUIRENTE : String(t.adquirenteId), semAdquirente ? "Sem adquirente" : (t.adquirenteNome ?? String(t.adquirenteId))),
      t,
      e,
    );
    acumular(entrada(porModalidade, t.modalidade, ROTULO_MODALIDADE[t.modalidade] ?? t.modalidade), t, e);
    if (t.modalidade !== "pix") {
      const bandeira = (t.bandeira ?? null) as Bandeira | null;
      acumular(entrada(porBandeira, bandeira ?? "NAO_REGISTRADA", bandeira ? ROTULO_BANDEIRA[bandeira] : "Não registrada"), t, e);
    }
  }

  return { resumo: totais(resumo), porAdquirente: linhas(porAdquirente), porModalidade: linhas(porModalidade), porBandeira: linhas(porBandeira) };
}

/** Soma os estornos de uma venda por `pagamentoId` (todos os eventos). */
export function estornosPorPagamento(
  cancelamentos: readonly { estornos?: readonly { pagamentoId: string; valorOriginalDevolvido: number; acrescimoDevolvido: number; tarifaNaoRecuperada: number; tarifaRecuperada?: number | null }[] | null }[] | null | undefined,
): Map<string, EstornosDoPagamento> {
  const mapa = new Map<string, EstornosDoPagamento>();
  for (const evento of cancelamentos ?? []) {
    for (const e of evento.estornos ?? []) {
      const atual = mapa.get(e.pagamentoId) ?? { valorOriginalDevolvido: 0, acrescimoDevolvido: 0, tarifaNaoRecuperada: 0, tarifaRecuperada: 0 };
      mapa.set(e.pagamentoId, {
        valorOriginalDevolvido: (c(atual.valorOriginalDevolvido) + c(e.valorOriginalDevolvido)) / 100,
        acrescimoDevolvido: (c(atual.acrescimoDevolvido) + c(e.acrescimoDevolvido)) / 100,
        tarifaNaoRecuperada: (c(atual.tarifaNaoRecuperada) + c(e.tarifaNaoRecuperada)) / 100,
        tarifaRecuperada: (c(atual.tarifaRecuperada) + c(e.tarifaRecuperada)) / 100,
      });
    }
  }
  return mapa;
}
