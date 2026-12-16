import { MongooseModule } from "@nestjs/mongoose";
import type { DynamicModule } from "@nestjs/common";
import { exigirUriMongoTeste } from "./destino-mongo-teste.js";

/**
 * Base de dados MongoDB REAL, descartável e dedicada a testes. O objetivo destes testes é validar comportamento
 * genuíno do MongoDB (concorrência, índices, agregação, transações), não substituí-lo por um dublê em memória.
 *
 * Fase 8.1 (DT-05) — SEM valor padrão: `MONGODB_URI_TESTE` é obrigatória e conferida (host local ou de CI autorizado,
 * porta diferente de 27017, banco `mariela_test*`/`mariela_ci_*`/`mariela_e2e_*`, sem Atlas nem credenciais) no
 * momento em que este módulo é importado — um arquivo de teste que dependa do banco falha imediatamente, com a causa,
 * antes de abrir qualquer conexão. Ver `destino-mongo-teste.ts` e a guarda global `guarda-mongo-teste.preload.ts`.
 */
export const MONGODB_URI_TESTE = exigirUriMongoTeste();

export function mongooseModuloDeTeste(): DynamicModule {
  return MongooseModule.forRoot(MONGODB_URI_TESTE);
}
