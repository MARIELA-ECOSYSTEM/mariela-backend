/**
 * Correção D2 (Fase 5.4, D08/BO23) — conciliação dos recebimentos com as parcelas do FIADO.
 *
 * Antes, o recebimento posterior reduzia `valorPendente` sem tocar nas parcelas (Etapa 10.11): a venda podia ter saldo
 * de R$ 50 com uma parcela de R$ 100 ainda aberta, e o Backoffice oferecia uma baixa que o Backend recusava.
 *
 * Modelo (cada parcela, no próprio documento da venda):
 *   - `valor`         — valor ORIGINAL da parcela (nunca alterado: auditoria);
 *   - `valorRecebido` — soma do que já foi aplicado à parcela;
 *   - `recebimentos`  — trilha de cada aplicação: pagamento de origem (`pagamentoId`), valor, data, forma e origem
 *                       (`recebimento` posterior distribuído ou `baixa` da parcela);
 *   - `pagoEm` / `formaPagamento` — preenchidos quando o saldo chega a zero (forma do pagamento que a quitou).
 * Derivados (nunca gravados): `saldo = valor − valorRecebido` (0 quando `pagoEm` está preenchido) e `situacao`.
 *
 * Distribuição de um recebimento posterior: parcelas com saldo, por vencimento (mais antiga primeiro; empate pelo
 * número da parcela), quitando uma antes de passar à seguinte; o resto abate parcialmente a parcela atual. Tudo em
 * centavos. Invariante: soma dos saldos das parcelas = `valorPendente` da venda (venda não cancelada com FIADO).
 */
import type { ParcelaVenda } from "./schemas/venda.schema.js";

export type SituacaoParcela = "aberta" | "parcial" | "quitada" | "cancelada";
export type OrigemRecebimentoParcela = "recebimento" | "baixa";

export interface AplicacaoNaParcela {
  numero: number;
  valor: number;
  quitou: boolean;
}

const centavos = (valor: number) => Math.round(Number(valor) * 100);
const reais = (emCentavos: number) => emCentavos / 100;

type ParcelaMutavel = Pick<ParcelaVenda, "numero" | "total" | "valor" | "vencimento" | "pagoEm" | "formaPagamento"> & {
  valorRecebido?: number | null;
  recebimentos?: { push: (item: unknown) => unknown } | unknown[];
};

/** Saldo ainda devido da parcela, em reais. Parcela com `pagoEm` está quitada (saldo 0). */
export function saldoDaParcela(parcela: Pick<ParcelaMutavel, "valor" | "pagoEm" | "valorRecebido">): number {
  if (parcela.pagoEm) return 0;
  return reais(Math.max(0, centavos(parcela.valor) - centavos(parcela.valorRecebido ?? 0)));
}

export function situacaoDaParcela(
  parcela: Pick<ParcelaMutavel, "valor" | "pagoEm" | "valorRecebido">,
  vendaCancelada: boolean,
): SituacaoParcela {
  if (saldoDaParcela(parcela) === 0) return "quitada";
  if (vendaCancelada) return "cancelada";
  return centavos(parcela.valorRecebido ?? 0) > 0 ? "parcial" : "aberta";
}

/** Soma dos saldos das parcelas (reais). */
export function saldoDasParcelas(parcelas: readonly Pick<ParcelaMutavel, "valor" | "pagoEm" | "valorRecebido">[]): number {
  return reais(parcelas.reduce((total, parcela) => total + centavos(saldoDaParcela(parcela)), 0));
}

/** Parcelas com saldo, na ordem de aplicação: vencimento mais antigo primeiro; empate pelo número da parcela. */
export function parcelasNaOrdemDeAplicacao<T extends Pick<ParcelaMutavel, "valor" | "pagoEm" | "valorRecebido" | "vencimento" | "numero">>(
  parcelas: readonly T[],
): T[] {
  return parcelas
    .filter((parcela) => saldoDaParcela(parcela) > 0)
    .sort((a, b) => new Date(a.vencimento).getTime() - new Date(b.vencimento).getTime() || a.numero - b.numero);
}

/**
 * Aplica `valor` (reais) a UMA parcela, registrando a aplicação na trilha. `valor` nunca pode passar do saldo da
 * parcela (erro de programação — os chamadores já limitam). Quitada → `pagoEm`/`formaPagamento`.
 */
export function aplicarNaParcela(
  parcela: ParcelaMutavel,
  valor: number,
  registro: { pagamentoId: string; data: Date; forma: string; origem: OrigemRecebimentoParcela },
): AplicacaoNaParcela {
  const saldo = centavos(saldoDaParcela(parcela));
  const aplicado = centavos(valor);
  if (aplicado <= 0 || aplicado > saldo) {
    throw new Error(`Aplicação inválida na parcela ${parcela.numero}: ${reais(aplicado)} com saldo ${reais(saldo)}.`);
  }
  parcela.valorRecebido = reais(centavos(parcela.valorRecebido ?? 0) + aplicado);
  (parcela.recebimentos as { push: (item: unknown) => unknown }).push({
    pagamentoId: registro.pagamentoId,
    valor: reais(aplicado),
    data: registro.data,
    forma: registro.forma,
    origem: registro.origem,
  });
  const quitou = aplicado === saldo;
  if (quitou) {
    parcela.pagoEm = registro.data;
    parcela.formaPagamento = registro.forma;
  }
  return { numero: parcela.numero, valor: reais(aplicado), quitou };
}

/**
 * Distribui um recebimento posterior entre as parcelas com saldo (ver ordem acima). Devolve as aplicações feitas.
 * O chamador garante `valor ≤ valorPendente`; como a soma dos saldos é o próprio `valorPendente`, o valor sempre cabe.
 * Venda sem parcelas (sem FIADO): nada a distribuir.
 */
export function distribuirRecebimento(
  parcelas: readonly ParcelaMutavel[],
  valor: number,
  registro: { pagamentoId: string; data: Date; forma: string },
): AplicacaoNaParcela[] {
  let restante = centavos(valor);
  const aplicacoes: AplicacaoNaParcela[] = [];
  for (const parcela of parcelasNaOrdemDeAplicacao(parcelas)) {
    if (restante <= 0) break;
    const parte = Math.min(restante, centavos(saldoDaParcela(parcela)));
    aplicacoes.push(aplicarNaParcela(parcela, reais(parte), { ...registro, origem: "recebimento" }));
    restante -= parte;
  }
  if (parcelas.length > 0 && restante > 0) {
    throw new Error(`Recebimento de ${valor} excede o saldo das parcelas em ${reais(restante)}.`);
  }
  return aplicacoes;
}

/**
 * `true` quando `pagamento` é a BAIXA desta parcela — prova pela trilha da parcela (pagamento de origem + origem
 * `baixa`). Usado para reconhecer o replay de uma baixa com a mesma `idempotencyKey`.
 */
export function baixaDestaParcela(
  parcela: { recebimentos?: readonly { pagamentoId: string; origem: string }[] | null },
  pagamento: { _id?: unknown },
): boolean {
  const id = String(pagamento._id);
  return (parcela.recebimentos ?? []).some((aplicacao) => aplicacao.pagamentoId === id && aplicacao.origem === "baixa");
}

/** Texto do histórico da venda: "parcela 1/3 (100.00, quitada), parcela 2/3 (50.00)". */
export function descreverDistribuicao(aplicacoes: readonly AplicacaoNaParcela[], total: number): string {
  return aplicacoes
    .map((a) => `parcela ${a.numero}/${total} (${a.valor.toFixed(2)}${a.quitou ? ", quitada" : ""})`)
    .join(", ");
}

/**
 * Serialização (`toJSON` da venda): acrescenta `saldo` e `situacao` a cada parcela já serializada. `valor`,
 * `valorRecebido`, `pagoEm`, `formaPagamento` e `recebimentos` vêm do documento.
 */
export function anotarParcelasSerializadas(ret: Record<string, unknown>, statusVenda: unknown): void {
  const parcelas = ret["parcelas"];
  if (!Array.isArray(parcelas)) return;
  const cancelada = statusVenda === "cancelada";
  for (const parcela of parcelas as Record<string, unknown>[]) {
    const base = {
      valor: Number(parcela["valor"]),
      pagoEm: (parcela["pagoEm"] as Date | null | undefined) ?? null,
      valorRecebido: Number(parcela["valorRecebido"] ?? 0),
    };
    parcela["valorRecebido"] = base.valorRecebido;
    parcela["saldo"] = saldoDaParcela(base);
    parcela["situacao"] = situacaoDaParcela(base, cancelada);
    if (!Array.isArray(parcela["recebimentos"])) parcela["recebimentos"] = [];
  }
}
