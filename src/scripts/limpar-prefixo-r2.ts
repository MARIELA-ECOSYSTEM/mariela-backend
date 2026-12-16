import "reflect-metadata";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { executarLimpezaPrefixo } from "./limpar-prefixo-r2.comando.js";

/**
 * Fase 7.6.2 — exclui do R2 os objetos sintéticos sob o prefixo de ambiente (`R2_KEY_PREFIX`). Dry-run por padrão.
 *
 *   bun run midias:limpar-prefixo --prefixo homologacao-fase76            (dry-run: só lista)
 *   bun run midias:limpar-prefixo --prefixo homologacao-fase76 --apply    (exclui e confirma)
 *
 * Executado com `--no-env-file`: as variáveis vêm só do terminal de quem executa. Ver `limpar-prefixo-r2.comando.ts`.
 */
async function bootstrap(): Promise<void> {
  process.exitCode = await executarLimpezaPrefixo({
    argv: process.argv.slice(2),
    variaveis: process.env,
    escrever: (linha) => console.log(linha),
    execucao: { arquivoDeEntrada: fileURLToPath(import.meta.url), variaveis: process.env, existeArquivo: existsSync },
  });
}

void bootstrap();
