/**
 * Fase 8.1 (DT-03) — datas CIVIS (ano/mês/dia) no fuso da loja, independentes do fuso do processo.
 *
 * O `main.ts` fixa `TZ=America/Sao_Paulo` no servidor, mas os testes (e o CI, em UTC) não passam por ele. Para que um
 * filtro de calendário ("aniversariantes da semana") dê o mesmo resultado em qualquer processo, o dia de hoje é obtido
 * por `Intl.DateTimeFormat` com o fuso EXPLÍCITO, e a aritmética de dias é feita sobre a data civil (meio-dia UTC,
 * imune a horário de verão), nunca somando milissegundos a um instante.
 */
export const FUSO_DA_LOJA = "America/Sao_Paulo";

export interface DataCivil {
  ano: number;
  /** 1–12 */
  mes: number;
  /** 1–31 */
  dia: number;
}

const formatadores = new Map<string, Intl.DateTimeFormat>();

function formatador(fuso: string): Intl.DateTimeFormat {
  let existente = formatadores.get(fuso);
  if (!existente) {
    existente = new Intl.DateTimeFormat("en-US", {
      timeZone: fuso,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hourCycle: "h23",
    });
    formatadores.set(fuso, existente);
  }
  return existente;
}

function partesNoFuso(instante: Date, fuso: string): DataCivil & { hora: number; minuto: number; segundo: number } {
  const valores: Record<string, number> = {};
  for (const parte of formatador(fuso).formatToParts(instante)) {
    if (parte.type !== "literal") valores[parte.type] = Number(parte.value);
  }
  return {
    ano: valores["year"]!,
    mes: valores["month"]!,
    dia: valores["day"]!,
    hora: valores["hour"]!,
    minuto: valores["minute"]!,
    segundo: valores["second"]!,
  };
}

/** Data civil de `instante` no fuso informado (padrão: o da loja). */
export function dataCivilNoFuso(instante: Date, fuso: string = FUSO_DA_LOJA): DataCivil {
  const { ano, mes, dia } = partesNoFuso(instante, fuso);
  return { ano, mes, dia };
}

/** `data` deslocada de `dias` dias de calendário (atravessa mês e ano). */
export function somarDias(data: DataCivil, dias: number): DataCivil {
  const meioDia = new Date(Date.UTC(data.ano, data.mes - 1, data.dia, 12) + dias * 86_400_000);
  return { ano: meioDia.getUTCFullYear(), mes: meioDia.getUTCMonth() + 1, dia: meioDia.getUTCDate() };
}

export function ehAnoBissexto(ano: number): boolean {
  return (ano % 4 === 0 && ano % 100 !== 0) || ano % 400 === 0;
}

/** Instante em que `data` começa (00:00:00.000) no fuso informado. */
export function inicioDoDiaNoFuso(data: DataCivil, fuso: string = FUSO_DA_LOJA): Date {
  const alvo = Date.UTC(data.ano, data.mes - 1, data.dia);
  let instante = alvo;
  // Duas aproximações bastam para qualquer fuso real (a 2ª corrige uma eventual mudança de deslocamento no dia).
  for (let i = 0; i < 2; i += 1) {
    const p = partesNoFuso(new Date(instante), fuso);
    const comoUtc = Date.UTC(p.ano, p.mes - 1, p.dia, p.hora, p.minuto, p.segundo);
    instante = alvo - (comoUtc - instante);
  }
  return new Date(instante);
}
