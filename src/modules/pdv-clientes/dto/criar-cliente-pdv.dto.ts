import { PickType } from "@nestjs/swagger";
import { CriarClienteDto } from "../../clientes/dto/criar-cliente.dto.js";

/**
 * Item 3 do backlog — cadastro RÁPIDO de cliente pelo PDV (`POST /pdv/clientes`). Subconjunto do `CriarClienteDto` do
 * Backoffice, com os MESMOS decoradores (herdados pelo `PickType`, nenhuma validação duplicada): `nome` e `telefone`
 * obrigatórios; `dataNascimento` e `observacao` opcionais.
 *
 * Fora daqui de propósito (recusados com 400 pelo `forbidNonWhitelisted` global):
 *   - `foto`: exige o fluxo de upload de mídia, que o PDV não tem;
 *   - `endereco`: objeto de 7 campos (cidade/UF obrigatórias quando informado) — não cabe no cadastro rápido do
 *     atendimento; continua editável no Backoffice.
 * A validação de dígitos do telefone e a recusa de telefone duplicado (409) ficam em `ClientesService.criar`.
 */
export class CriarClientePdvDto extends PickType(CriarClienteDto, [
  "nome",
  "telefone",
  "dataNascimento",
  "observacao",
] as const) {}
