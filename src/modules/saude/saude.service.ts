import { Injectable, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectConnection } from "@nestjs/mongoose";
import type { Connection } from "mongoose";
import { commitDaPlataforma, versaoDaAplicacao } from "../../common/plataforma/versao-aplicacao.js";
import type { Configuration } from "../../config/configuration.js";
import { storageConfigurado } from "../media/media-config.util.js";

/**
 * Fase 8.6 — estado do storage de mídia: se as 5 variáveis existem e a ORIGEM pública de leitura (esquema + host, sem
 * caminho). Não é segredo — é a mesma origem que aparece em toda URL de imagem devolvida pela API — e permite conferir
 * a produção (ex.: `https://media.mariela.app`) sem acesso ao painel. Nenhuma credencial, bucket ou conta é exposto.
 */
export interface StatusMidia {
  configurada: boolean;
  origemPublica: string | null;
}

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
  midia: StatusMidia;
}

@Injectable()
export class SaudeService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @Optional() private readonly configService?: ConfigService<Configuration>,
  ) {}

  private statusMidia(): StatusMidia {
    const configurada = storageConfigurado(this.configService);
    const base = this.configService?.get("storage", { infer: true })?.r2.publicBaseUrl ?? "";
    let origemPublica: string | null = null;
    try {
      origemPublica = configurada && base ? new URL(base).origin : null;
    } catch {
      origemPublica = null;
    }
    return { configurada, origemPublica };
  }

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
      midia: this.statusMidia(),
    };
  }
}
