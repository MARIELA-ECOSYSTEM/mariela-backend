import type { INestApplication } from "@nestjs/common";

/**
 * Fase F.2D — sobe o servidor HTTP na porta e, se informado, só no IP `host` (ex.: `127.0.0.1` = só loopback).
 * `host` nulo mantém exatamente a chamada anterior (`listen(port)`, todas as interfaces), que é o que o Render exige.
 * Isolado de `main.ts` só para ser testável (o `main.ts` executa o bootstrap ao ser importado).
 */
export async function escutarHttp(app: INestApplication, port: number, host: string | null): Promise<void> {
  if (host) {
    await app.listen(port, host);
    return;
  }
  await app.listen(port);
}
