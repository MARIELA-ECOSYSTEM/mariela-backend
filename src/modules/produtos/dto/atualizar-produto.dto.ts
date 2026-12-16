import { OmitType } from "@nestjs/swagger";
import { CriarProdutoDto } from "./criar-produto.dto.js";

/**
 * O Backoffice sempre envia o payload completo em `PUT /produtos/:id` (não é
 * uma atualização parcial) — por isso o mesmo formato de `CriarProdutoDto`,
 * e não um `PartialType`. O código do produto continua imutável (nem faz
 * parte deste DTO).
 *
 * Fase 8.1 — sem `idempotencyKey`: a chave só existe na criação. Enviada no `PUT`, é recusada (400) pelo
 * `forbidNonWhitelisted` global, em vez de ser aceita e ignorada em silêncio.
 */
export class AtualizarProdutoDto extends OmitType(CriarProdutoDto, ["idempotencyKey"] as const) {}
