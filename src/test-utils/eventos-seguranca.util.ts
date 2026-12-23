import { spyOn } from "bun:test";
import { destinoEventosSeguranca } from "../common/logger/evento-seguranca.js";

/** Uma linha de segurança capturada (o que iria para o log técnico). */
export interface EventoSegurancaCapturado {
  tipo: string;
  linha: Record<string, unknown>;
}

function comoTexto(valor: unknown): string {
  if (valor !== null && typeof valor === "object" && "toHexString" in valor && typeof valor.toHexString === "function") {
    return (valor as { toHexString(): string }).toHexString();
  }
  return String(valor);
}

/**
 * Aquisições (spec v3, seção 14) — os eventos de segurança saíram do banco (`eventos_auth`/`eventos_pdv_auth`) e vão
 * para o log técnico. Os testes observam o destino das linhas no lugar da coleção. Chame `restaurar()` ao final.
 */
export function capturarEventosSeguranca() {
  const capturados: EventoSegurancaCapturado[] = [];
  const espiao = spyOn(destinoEventosSeguranca, "registrar").mockImplementation((tipo, linha) => {
    capturados.push({ tipo, linha });
  });
  return {
    capturados,
    /** Linhas do usuário (ADMIN) ou vendedor (PDV), opcionalmente de um tipo. */
    de(id: unknown, tipo?: string): Record<string, unknown>[] {
      const alvo = comoTexto(id);
      return capturados
        .filter((c) => (tipo === undefined || c.tipo === tipo) && (c.linha["usuarioId"] === alvo || c.linha["vendedorId"] === alvo))
        .map((c) => c.linha);
    },
    restaurar(): void {
      espiao.mockRestore();
    },
  };
}
