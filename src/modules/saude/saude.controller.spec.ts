import { describe, expect, it } from "bun:test";
import { Test } from "@nestjs/testing";
import type { Response } from "express";
import { SaudeController } from "./saude.controller.js";
import { SaudeService, type StatusSaude } from "./saude.service.js";

/** Fake mínimo de `Response` do Express — só o suficiente para capturar o status definido pelo controller (`res.status(...)`), sem subir um servidor HTTP real. */
function respostaFalsa(): { res: Response; statusRecebido: () => number | undefined } {
  let statusRecebido: number | undefined;
  const res = { status: (codigo: number) => ((statusRecebido = codigo), res) } as unknown as Response;
  return { res, statusRecebido: () => statusRecebido };
}

async function criarController(statusFalso: StatusSaude): Promise<SaudeController> {
  const moduleRef = await Test.createTestingModule({
    controllers: [SaudeController],
    providers: [{ provide: SaudeService, useValue: { verificar: () => statusFalso } }],
  }).compile();
  return moduleRef.get(SaudeController);
}

describe("SaudeController", () => {
  it("devolve o status informado pelo SaudeService", async () => {
    const statusFalso: StatusSaude = {
      status: "ok",
      timestamp: new Date().toISOString(),
      uptime: 12.3,
      versao: "0.1.0",
      commit: null,
      database: { status: "up", readyState: 1 },
      midia: { configurada: false, origemPublica: null },
    };
    const controller = await criarController(statusFalso);
    const { res } = respostaFalsa();
    expect(controller.verificar(res)).toEqual(statusFalso);
  });

  it("Etapa 18.23 — status 'ok' responde HTTP 200", async () => {
    const statusFalso: StatusSaude = {
      status: "ok",
      timestamp: new Date().toISOString(),
      uptime: 1,
      versao: "0.1.0",
      commit: null,
      database: { status: "up", readyState: 1 },
      midia: { configurada: false, origemPublica: null },
    };
    const controller = await criarController(statusFalso);
    const { res, statusRecebido } = respostaFalsa();
    controller.verificar(res);
    expect(statusRecebido()).toBe(200);
  });

  it("Etapa 18.23 — status 'degradado' (MongoDB indisponível) responde HTTP 503, preservando o corpo rico", async () => {
    const statusFalso: StatusSaude = {
      status: "degradado",
      timestamp: new Date().toISOString(),
      uptime: 1,
      versao: "0.1.0",
      commit: null,
      database: { status: "down", readyState: 0 },
      midia: { configurada: false, origemPublica: null },
    };
    const controller = await criarController(statusFalso);
    const { res, statusRecebido } = respostaFalsa();
    const corpo = controller.verificar(res);
    expect(statusRecebido()).toBe(503);
    expect(corpo).toEqual(statusFalso);
  });
});

describe("Fase 8.6 — SaudeService.midia (origem pública de mídia, sem segredos)", () => {
  const conexao = { readyState: 1 } as never;
  const config = (r2: Record<string, string>) => ({ get: () => ({ r2 }) }) as never;
  const R2 = { accountId: "conta-ficticia", accessKeyId: "chave-ficticia", secretAccessKey: "segredo-ficticio", bucketName: "bucket-ficticio" };

  it("sem storage configurado: configurada=false e origem null", () => {
    expect(new SaudeService(conexao, config({ ...R2, accountId: "", publicBaseUrl: "https://media.exemplo.com" })).verificar().midia).toEqual({
      configurada: false,
      origemPublica: null,
    });
    expect(new SaudeService(conexao).verificar().midia).toEqual({ configurada: false, origemPublica: null });
  });

  it("com storage configurado: só a ORIGEM (sem caminho); nenhum outro valor do R2 aparece", () => {
    const status = new SaudeService(conexao, config({ ...R2, publicBaseUrl: "https://media.exemplo.com/raiz" })).verificar();
    expect(status.midia).toEqual({ configurada: true, origemPublica: "https://media.exemplo.com" });
    const texto = JSON.stringify(status);
    for (const segredo of ["conta-ficticia", "chave-ficticia", "segredo-ficticio", "bucket-ficticio", "/raiz"]) expect(texto).not.toContain(segredo);
  });
});
