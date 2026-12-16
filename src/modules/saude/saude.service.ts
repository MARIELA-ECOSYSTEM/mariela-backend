import { Injectable } from "@nestjs/common";
import { InjectConnection } from "@nestjs/mongoose";
import type { Connection } from "mongoose";
import { commitDaPlataforma, versaoDaAplicacao } from "../../common/plataforma/versao-aplicacao.js";

export interface StatusBancoDados {
  status: "up" | "down";
  readyState: number;
}

export interface StatusSaude {
  status: "ok" | "degradado";
  timestamp: string;
  uptime: number;
  /** Fase 8.1 (DT-06) — `version` do `package.json`; `null` se não puder ser lida. */
  versao: string | null;
  /** Fase 8.1 (DT-06) — `RENDER_GIT_COMMIT` (SHA, minúsculas); `null` fora do Render ou com valor inválido. */
  commit: string | null;
  database: StatusBancoDados;
}

@Injectable()
export class SaudeService {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  verificar(): StatusSaude {
    const readyState = this.connection.readyState;
    // readyState 1 = connected (ver mongoose.ConnectionStates).
    const bancoDeDadosOk = readyState === 1;

    return {
      status: bancoDeDadosOk ? "ok" : "degradado",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      versao: versaoDaAplicacao(),
      commit: commitDaPlataforma(),
      database: { status: bancoDeDadosOk ? "up" : "down", readyState },
    };
  }
}
