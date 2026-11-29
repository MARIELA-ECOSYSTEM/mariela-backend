import "reflect-metadata";
import { afterEach, describe, expect, it } from "bun:test";
import { Module, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { AddressInfo } from "node:net";
import { escutarHttp } from "./escutar-http.js";

/**
 * Fase F.2D — escuta real em porta efêmera (0) com uma aplicação Nest VAZIA: nenhum módulo do projeto, nenhum banco,
 * nenhuma requisição HTTP. Só confere em que endereço o servidor ficou.
 */
@Module({})
class ModuloVazio {}

let app: INestApplication | null = null;

afterEach(async () => {
  await app?.close();
  app = null;
});

async function enderecoAposEscutar(host: string | null): Promise<AddressInfo> {
  app = await NestFactory.create(ModuloVazio, { logger: false });
  await escutarHttp(app, 0, host);
  return app.getHttpServer().address() as AddressInfo;
}

describe("escutarHttp (Fase F.2D)", () => {
  it("HOST=127.0.0.1: escuta só no loopback IPv4", async () => {
    const endereco = await enderecoAposEscutar("127.0.0.1");
    expect(endereco.address).toBe("127.0.0.1");
    expect(endereco.port).toBeGreaterThan(0);
  });

  it("sem HOST: mantém o padrão anterior — endereço não especificado (todas as interfaces), como o Render exige", async () => {
    const endereco = await enderecoAposEscutar(null);
    expect(["::", "0.0.0.0"]).toContain(endereco.address);
  });
});
