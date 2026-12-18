import { dataCivilNoFuso, inicioDoDiaNoFuso } from "../../common/utils/data-brasilia.util.js";
import { saldoDaParcela, situacaoDaParcela } from "../vendas/parcelas-fiado.js";
import type { VendaDocument } from "../vendas/schemas/venda.schema.js";

/**
 * Fase 8.6 (C-13) — relatório "Contas a receber": o FIADO em aberto de vendas não canceladas, por cliente. Uma parcela
 * está VENCIDA quando o vencimento é anterior ao início do dia civil de HOJE em Brasília (vence hoje = ainda não
 * venceu). Só leitura; nunca altera vendas.
 */
export interface ParcelaAReceber {
  numero: number;
  total: number;
  vencimento: Date;
  valor: number;
  valorRecebido: number;
  saldo: number;
  situacao: string;
  vencida: boolean;
  /** Dias de atraso (0 se não vencida), contados em dias civis de Brasília. */
  diasEmAtraso: number;
}

export interface VendaAReceber {
  vendaId: string;
  codigo: string;
  dataVenda: Date;
  saldo: number;
  parcelas: ParcelaAReceber[];
}

export interface ClienteAReceber {
  clienteId: string | null;
  clienteNome: string;
  totalEmAberto: number;
  totalVencido: number;
  parcelasEmAberto: number;
  parcelasVencidas: number;
  /** Vencimento mais próximo entre as parcelas em aberto (inclusive vencidas). */
  proximoVencimento: Date | null;
  vendas: VendaAReceber[];
}

export interface ContasAReceber {
  geradoEm: string;
  resumo: { totalEmAberto: number; totalVencido: number; clientes: number; parcelasEmAberto: number; parcelasVencidas: number };
  clientes: ClienteAReceber[];
}

const MS_POR_DIA = 24 * 60 * 60 * 1000;
const centavos = (valor: number) => Math.round(valor * 100);
const reais = (valor: number) => Math.round(valor) / 100;

export function montarContasAReceber(vendas: readonly VendaDocument[], agora = new Date()): ContasAReceber {
  const inicioDeHoje = inicioDoDiaNoFuso(dataCivilNoFuso(agora));
  const porCliente = new Map<string, ClienteAReceber & { emAbertoC: number; vencidoC: number }>();
  for (const venda of vendas) {
    if (venda.status === "cancelada") continue;
    const parcelas: ParcelaAReceber[] = [];
    let saldoVendaC = 0;
    for (const parcela of venda.parcelas ?? []) {
      const saldo = saldoDaParcela(parcela);
      if (saldo === 0) continue;
      const vencida = parcela.vencimento.getTime() < inicioDeHoje.getTime();
      const inicioDoVencimento = inicioDoDiaNoFuso(dataCivilNoFuso(parcela.vencimento));
      parcelas.push({
        numero: parcela.numero,
        total: parcela.total,
        vencimento: parcela.vencimento,
        valor: parcela.valor,
        valorRecebido: parcela.valorRecebido ?? 0,
        saldo,
        situacao: situacaoDaParcela(parcela, false),
        vencida,
        diasEmAtraso: vencida ? Math.round((inicioDeHoje.getTime() - inicioDoVencimento.getTime()) / MS_POR_DIA) : 0,
      });
      saldoVendaC += centavos(saldo);
    }
    if (parcelas.length === 0) continue;
    const chave = venda.clienteId ?? `sem-cliente:${venda.clienteNome}`;
    const cliente =
      porCliente.get(chave) ??
      {
        clienteId: venda.clienteId,
        clienteNome: venda.clienteNome,
        totalEmAberto: 0,
        totalVencido: 0,
        parcelasEmAberto: 0,
        parcelasVencidas: 0,
        proximoVencimento: null,
        vendas: [],
        emAbertoC: 0,
        vencidoC: 0,
      };
    for (const parcela of parcelas) {
      cliente.emAbertoC += centavos(parcela.saldo);
      cliente.parcelasEmAberto += 1;
      if (parcela.vencida) {
        cliente.vencidoC += centavos(parcela.saldo);
        cliente.parcelasVencidas += 1;
      }
      if (!cliente.proximoVencimento || parcela.vencimento < cliente.proximoVencimento) cliente.proximoVencimento = parcela.vencimento;
    }
    cliente.vendas.push({ vendaId: venda.id, codigo: venda.codigo, dataVenda: venda.dataVenda, saldo: reais(saldoVendaC), parcelas });
    porCliente.set(chave, cliente);
  }
  const clientes = [...porCliente.values()]
    .map(({ emAbertoC, vencidoC, ...cliente }) => ({ ...cliente, totalEmAberto: reais(emAbertoC), totalVencido: reais(vencidoC) }))
    // Quem tem valor vencido primeiro (maior primeiro); depois pelo vencimento mais próximo.
    .sort(
      (a, b) =>
        b.totalVencido - a.totalVencido ||
        (a.proximoVencimento?.getTime() ?? Infinity) - (b.proximoVencimento?.getTime() ?? Infinity) ||
        a.clienteNome.localeCompare(b.clienteNome, "pt-BR"),
    );
  const soma = (f: (c: ClienteAReceber) => number) => reais(clientes.reduce((t, c) => t + centavos(f(c)), 0));
  return {
    geradoEm: agora.toISOString(),
    resumo: {
      totalEmAberto: soma((c) => c.totalEmAberto),
      totalVencido: soma((c) => c.totalVencido),
      clientes: clientes.length,
      parcelasEmAberto: clientes.reduce((t, c) => t + c.parcelasEmAberto, 0),
      parcelasVencidas: clientes.reduce((t, c) => t + c.parcelasVencidas, 0),
    },
    clientes,
  };
}
