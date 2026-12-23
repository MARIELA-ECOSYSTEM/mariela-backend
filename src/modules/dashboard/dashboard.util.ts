/**
 * Lógica de calendário e agregação pura do Dashboard — espelha exatamente
 * `src/services/mock/dashboard.mock.ts` (a especificação de fato do
 * contrato), com uma única melhoria deliberada: os recortes de data usam
 * intervalos semiabertos `[inicio, fim)` em vez de comparações `>=` sem limite
 * superior — mesmo resultado para dados reais, sem a armadilha clássica de
 * `23:59:59.999`.
 */
import { dataCivilNoFuso, inicioDoDiaNoFuso, somarDias } from "../../common/utils/data-brasilia.util.js";
import { arredondarMoeda } from "../produtos/utils/precos.util.js";
import { MESES_DISPONIVEIS } from "./dashboard.constants.js";
import type { MesReferencia } from "./dashboard.types.js";

export interface IntervaloData {
  inicio: Date;
  fim: Date;
}

/**
 * Aquisições — o calendário do Dashboard é o da LOJA (`FUSO_DA_LOJA`, Brasília), como nos Relatórios e em "vendas de
 * hoje": não depende do `TZ` do processo (o Dockerfile fixa Brasília, mas CI e scripts rodam em UTC).
 */
function chaveDe(ano: number, mes: number): string {
  return `${ano}-${String(mes).padStart(2, "0")}`;
}

/** Chave `YYYY-MM` do instante no fuso da loja. */
export function chaveMes(data: Date): string {
  const civil = dataCivilNoFuso(data);
  return chaveDe(civil.ano, civil.mes);
}

export function labelMes(chave: string): string {
  const [ano, mes] = chave.split("-").map(Number);
  const data = new Date(ano!, mes! - 1, 1);
  return data.toLocaleDateString("pt-BR", { month: "long", year: "numeric" });
}

export function calcularMesesDisponiveis(agora: Date = new Date()): MesReferencia[] {
  const hoje = dataCivilNoFuso(agora);
  const lista: MesReferencia[] = [];
  for (let i = 0; i < MESES_DISPONIVEIS; i += 1) {
    const indice = hoje.ano * 12 + (hoje.mes - 1) - i;
    const valor = chaveDe(Math.floor(indice / 12), (indice % 12) + 1);
    lista.push({ valor, label: labelMes(valor) });
  }
  return lista;
}

export function calcularMesAnterior(chave: string): string {
  const [ano, mes] = chave.split("-").map(Number) as [number, number];
  return mes === 1 ? chaveDe(ano - 1, 12) : chaveDe(ano, mes - 1);
}

/** Resolve o mês solicitado contra os disponíveis; fora do intervalo cai no mês atual (mesmo comportamento do mock). */
export function resolverMesReferencia(mesSolicitado: string | undefined, disponiveis: MesReferencia[]): string {
  if (mesSolicitado && disponiveis.some((mes) => mes.valor === mesSolicitado)) return mesSolicitado;
  return disponiveis[0]!.valor;
}

/** Intervalo semiaberto `[inicio do mês, início do mês seguinte)` (00:00 no fuso da loja) a partir de `YYYY-MM`. */
export function limitesDoMes(chave: string): IntervaloData {
  const [ano, mes] = chave.split("-").map(Number) as [number, number];
  const [anoSeguinte, mesSeguinte] = mes === 12 ? [ano + 1, 1] : [ano, mes + 1];
  return {
    inicio: inicioDoDiaNoFuso({ ano, mes, dia: 1 }),
    fim: inicioDoDiaNoFuso({ ano: anoSeguinte, mes: mesSeguinte, dia: 1 }),
  };
}

/** `[hoje 00:00, amanhã 00:00)` no fuso da loja. */
export function limitesDeHoje(agora: Date = new Date()): IntervaloData {
  const hoje = dataCivilNoFuso(agora);
  return { inicio: inicioDoDiaNoFuso(hoje), fim: inicioDoDiaNoFuso(somarDias(hoje, 1)) };
}

/** Janela móvel de 7 dias terminando hoje (inclusive): `[hoje - 6 dias, amanhã)`, no fuso da loja. */
export function limitesDaSemana(agora: Date = new Date()): IntervaloData {
  const hoje = dataCivilNoFuso(agora);
  return { inicio: inicioDoDiaNoFuso(somarDias(hoje, -6)), fim: inicioDoDiaNoFuso(somarDias(hoje, 1)) };
}

export function somarValorFinal(vendas: { valorFinal: number }[]): number {
  return arredondarMoeda(vendas.reduce((total, venda) => total + venda.valorFinal, 0));
}

export function diasNoMes(chave: string): number {
  const [ano, mes] = chave.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(ano, mes, 0)).getUTCDate();
}
