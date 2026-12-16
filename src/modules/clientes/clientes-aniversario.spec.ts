import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import type { Connection } from "mongoose";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { dataCivilNoFuso, ehAnoBissexto, inicioDoDiaNoFuso, somarDias } from "../../common/utils/data-brasilia.util.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import type { ListarClientesQueryDto } from "./dto/listar-clientes-query.dto.js";
import { ClientesModule } from "./clientes.module.js";
import { ClientesService } from "./clientes.service.js";
import { paresDeAniversarioNaJanela } from "./clientes-filtros.util.js";

/**
 * Fase 8.1 (DT-03) — aniversário em 29/02 e fuso de Brasília no filtro de aniversariantes do Backend.
 *
 * Regra: em ano NÃO bissexto, quem nasceu em 29/02 faz aniversário em 28/02; em ano bissexto, em 29/02. A data de
 * "hoje" é a civil de Brasília (`America/Sao_Paulo`, UTC−3), qualquer que seja o fuso do processo (o CI roda em UTC).
 * O Backend só tem "mes" e "semana" (hoje + 7 dias); "hoje" e "amanhã" são do Backoffice (Fase 8.3) — aqui eles são
 * cobertos como os dois primeiros dias da janela.
 */

const ISO = (instante: string) => new Date(instante);
const temPar = (pares: { mes: number; dia: number }[], mes: number, dia: number) => pares.some((p) => p.mes === mes && p.dia === dia);

describe("data-brasilia.util", () => {
  it("data civil em Brasília, independente do fuso do processo (22h30 de 28/02 em Brasília = 01/03 em UTC)", () => {
    expect(dataCivilNoFuso(ISO("2027-03-01T01:30:00Z"))).toEqual({ ano: 2027, mes: 2, dia: 28 });
    expect(dataCivilNoFuso(ISO("2027-03-01T03:00:00Z"))).toEqual({ ano: 2027, mes: 3, dia: 1 });
    expect(dataCivilNoFuso(ISO("2027-01-01T02:59:59Z"))).toEqual({ ano: 2026, mes: 12, dia: 31 });
  });

  it("início do dia em Brasília é 03:00 UTC (sem horário de verão desde 2019)", () => {
    expect(inicioDoDiaNoFuso({ ano: 2026, mes: 12, dia: 16 }).toISOString()).toBe("2026-12-16T03:00:00.000Z");
    expect(inicioDoDiaNoFuso({ ano: 2027, mes: 1, dia: 1 }).toISOString()).toBe("2027-01-01T03:00:00.000Z");
  });

  it("soma de dias atravessa mês, fevereiro (bissexto ou não) e ano", () => {
    expect(somarDias({ ano: 2027, mes: 2, dia: 28 }, 1)).toEqual({ ano: 2027, mes: 3, dia: 1 });
    expect(somarDias({ ano: 2028, mes: 2, dia: 28 }, 1)).toEqual({ ano: 2028, mes: 2, dia: 29 });
    expect(somarDias({ ano: 2026, mes: 12, dia: 31 }, 1)).toEqual({ ano: 2027, mes: 1, dia: 1 });
    expect(somarDias({ ano: 2027, mes: 1, dia: 1 }, -1)).toEqual({ ano: 2026, mes: 12, dia: 31 });
  });

  it("ano bissexto: divisível por 4, exceto séculos não divisíveis por 400", () => {
    expect([2024, 2028, 2000].map(ehAnoBissexto)).toEqual([true, true, true]);
    expect([2026, 2027, 1900, 2100].map(ehAnoBissexto)).toEqual([false, false, false, false]);
  });
});

describe("paresDeAniversarioNaJanela (regra do 29/02)", () => {
  it("ano NÃO bissexto: a janela que contém 28/02 inclui quem nasceu em 29/02", () => {
    const pares = paresDeAniversarioNaJanela(ISO("2027-02-25T15:00:00Z"), 7); // 25/02 a 04/03/2027
    expect(temPar(pares, 2, 28)).toBe(true);
    expect(temPar(pares, 2, 29)).toBe(true);
    expect(temPar(pares, 3, 4)).toBe(true);
  });

  it("ano NÃO bissexto, hoje = 28/02: 29/02 é aniversário HOJE", () => {
    const pares = paresDeAniversarioNaJanela(ISO("2027-02-28T15:00:00Z"), 0);
    expect(pares).toEqual([{ mes: 2, dia: 28 }, { mes: 2, dia: 29 }]);
  });

  it("ano NÃO bissexto, hoje = 27/02: 29/02 é aniversário AMANHÃ (2º dia da janela)", () => {
    const pares = paresDeAniversarioNaJanela(ISO("2027-02-27T15:00:00Z"), 1);
    expect(pares).toEqual([{ mes: 2, dia: 27 }, { mes: 2, dia: 28 }, { mes: 2, dia: 29 }]);
  });

  it("ano NÃO bissexto, janela a partir de 01/03: 29/02 já passou e não entra", () => {
    const pares = paresDeAniversarioNaJanela(ISO("2027-03-01T15:00:00Z"), 7);
    expect(temPar(pares, 2, 29)).toBe(false);
    expect(temPar(pares, 2, 28)).toBe(false);
  });

  it("ano bissexto: 29/02 é um dia normal da janela; 28/02 não arrasta o 29/02", () => {
    expect(paresDeAniversarioNaJanela(ISO("2028-02-28T15:00:00Z"), 0)).toEqual([{ mes: 2, dia: 28 }]);
    expect(paresDeAniversarioNaJanela(ISO("2028-02-29T15:00:00Z"), 0)).toEqual([{ mes: 2, dia: 29 }]);
    const pares = paresDeAniversarioNaJanela(ISO("2028-02-25T15:00:00Z"), 7); // 25/02 a 03/03/2028
    expect(pares.filter((p) => p.mes === 2 && p.dia === 29)).toHaveLength(1);
    expect(pares).toHaveLength(8);
  });

  it("fuso de Brasília: às 23h30 de 28/02/2027 (já 01/03 em UTC) a janela ainda começa em 28/02 e inclui 29/02", () => {
    const pares = paresDeAniversarioNaJanela(ISO("2027-03-01T02:30:00Z"), 0);
    expect(pares).toEqual([{ mes: 2, dia: 28 }, { mes: 2, dia: 29 }]);
  });

  it("limite de ano: 28/12 a 04/01, sem perder a virada", () => {
    const pares = paresDeAniversarioNaJanela(ISO("2026-12-28T15:00:00Z"), 7);
    expect(pares).toEqual([
      { mes: 12, dia: 28 }, { mes: 12, dia: 29 }, { mes: 12, dia: 30 }, { mes: 12, dia: 31 },
      { mes: 1, dia: 1 }, { mes: 1, dia: 2 }, { mes: 1, dia: 3 }, { mes: 1, dia: 4 },
    ]);
  });

  it("limite de mês: 28/04 a 05/05", () => {
    const pares = paresDeAniversarioNaJanela(ISO("2026-04-28T15:00:00Z"), 7);
    expect(pares[0]).toEqual({ mes: 4, dia: 28 });
    expect(pares[2]).toEqual({ mes: 4, dia: 30 });
    expect(pares[3]).toEqual({ mes: 5, dia: 1 });
    expect(pares.at(-1)).toEqual({ mes: 5, dia: 5 });
  });
});

const JWT_MODULO_DE_TESTE = JwtModule.register({ global: true, secret: "segredo-de-teste", signOptions: { expiresIn: "15m" } });

function queryPadrao(extra: Partial<ListarClientesQueryDto>): ListarClientesQueryDto {
  return { ordenarPor: "nome", ordem: "asc", recencia: [], historico: [], aniversario: [], observacao: [], page: 1, limit: 50, ...extra };
}

describe("ClientesService — filtro de aniversário no MongoDB real (29/02 e Brasília)", () => {
  let moduleRef: TestingModule;
  let service: ClientesService;
  let connection: Connection;
  let telefone = 0;
  const prefixo = `Aniv81-${Date.now()}`;

  /** Nascimentos fixos; o nome identifica cada um no resultado. */
  const NASCIMENTOS: Record<string, string> = {
    "Nasc 29-02": "2000-02-29",
    "Nasc 28-02": "1990-02-28",
    "Nasc 01-03": "1991-03-01",
    "Nasc 27-02": "1992-02-27",
    "Nasc 07-03": "1993-03-07",
    "Nasc 31-12": "1994-12-31",
    "Nasc 04-01": "1995-01-04",
    "Nasc 05-01": "1996-01-05",
  };

  async function semana(agora: string): Promise<string[]> {
    setSystemTime(new Date(agora));
    const resultado = await service.listar(queryPadrao({ busca: prefixo, aniversario: ["semana"] }));
    return resultado.data.map((c) => c.nome.replace(`${prefixo} `, "")).sort();
  }

  async function mes(agora: string): Promise<string[]> {
    setSystemTime(new Date(agora));
    const resultado = await service.listar(queryPadrao({ busca: prefixo, aniversario: ["mes"] }));
    return resultado.data.map((c) => c.nome.replace(`${prefixo} `, "")).sort();
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, ClientesModule] }).compile();
    service = moduleRef.get(ClientesService);
    connection = moduleRef.get(getConnectionToken());
    for (const [nome, dataNascimento] of Object.entries(NASCIMENTOS)) {
      telefone += 1;
      await service.criar({ nome: `${prefixo} ${nome}`, telefone: `8481${String(telefone).padStart(6, "0")}`, dataNascimento }, null);
    }
  });

  afterEach(() => {
    setSystemTime();
  });

  afterAll(async () => {
    setSystemTime();
    await connection.collection("clientes").deleteMany({ nome: { $regex: `^${prefixo}` } });
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: "cliente" });
    await connection.collection("eventos_cliente").deleteMany({});
    await moduleRef.close();
  });

  it("ano NÃO bissexto (2027), hoje = 28/02: 29/02 entra junto com 28/02; janela até 07/03", async () => {
    expect(await semana("2027-02-28T12:00:00-03:00")).toEqual(["Nasc 01-03", "Nasc 07-03", "Nasc 28-02", "Nasc 29-02"]);
  });

  it("ano NÃO bissexto (2027), hoje = 01/03: 29/02 e 28/02 já passaram", async () => {
    expect(await semana("2027-03-01T12:00:00-03:00")).toEqual(["Nasc 01-03", "Nasc 07-03"]);
  });

  it("ano bissexto (2028), hoje = 28/02: 29/02 entra como dia próprio (amanhã); 27/02 não", async () => {
    expect(await semana("2028-02-28T12:00:00-03:00")).toEqual(["Nasc 01-03", "Nasc 28-02", "Nasc 29-02"]);
  });

  it("ano bissexto (2028), hoje = 01/03: 29/02 já passou (não é antecipado para 28/02)", async () => {
    expect(await semana("2028-03-01T12:00:00-03:00")).toEqual(["Nasc 01-03", "Nasc 07-03"]);
  });

  it("fuso de Brasília: 23h30 de 28/02/2027 (01/03 em UTC) ainda é 28/02 — 29/02 e 28/02 entram", async () => {
    expect(await semana("2027-03-01T02:30:00Z")).toEqual(["Nasc 01-03", "Nasc 07-03", "Nasc 28-02", "Nasc 29-02"]);
  });

  it("fuso de Brasília: 00h30 de 01/03/2027 (03h30 UTC) já é 01/03 — 28/02 e 29/02 saem", async () => {
    expect(await semana("2027-03-01T03:30:00Z")).toEqual(["Nasc 01-03", "Nasc 07-03"]);
  });

  it("limite de ano: hoje = 28/12/2026 → 31/12 e 04/01 entram; 05/01 (dia +8) não", async () => {
    expect(await semana("2026-12-28T12:00:00-03:00")).toEqual(["Nasc 04-01", "Nasc 31-12"]);
  });

  it("mês corrente em Brasília: 23h de 31/01 (fevereiro em UTC) ainda é janeiro", async () => {
    expect(await mes("2027-02-01T02:00:00Z")).toEqual(["Nasc 04-01", "Nasc 05-01"]);
    expect(await mes("2027-02-01T03:30:00Z")).toEqual(["Nasc 27-02", "Nasc 28-02", "Nasc 29-02"]);
  });
});
