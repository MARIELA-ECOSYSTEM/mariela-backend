import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsPositive, IsString, Max, MaxLength, Min } from "class-validator";
import {
  FORMAS_PAGAMENTO_RECEBIMENTO,
  LIMITE_PARCELAS_CREDITO,
  MENSAGEM_FORMA_RECEBIMENTO_INVALIDA,
  type FormaPagamentoRecebimento,
} from "../formas-pagamento.js";
import type { Bandeira } from "../../adquirentes/adquirentes.constants.js";
import { CampoBandeira, CampoValorCobradoConfirmado } from "./campos-tarifa.dto.js";

/**
 * Contrato de `POST /vendas/:id/recebimentos` (Etapa 10.8) — um RECEBIMENTO POSTERIOR contra o saldo pendente de uma
 * venda EM_PAGAMENTO.
 *
 * Fase 5.1 — `forma` é um dos códigos fechados de `formas-pagamento.ts`, menos FIADO (receber o saldo não pode gerar um
 * novo fiado). A modalidade técnica deixou de ser informada: decorre da forma. As regras que dependem do banco
 * (adquirente ativa, tarifa configurada para as parcelas) continuam exclusivas de `VendasService`.
 *
 * `idempotencyKey` — Etapa 10.22: OBRIGATÓRIA. O Backoffice já sempre envia esta chave desde a Etapa 18.30.
 */
export class RegistrarRecebimentoDto {
  @ApiProperty({ enum: FORMAS_PAGAMENTO_RECEBIMENTO, example: "DINHEIRO" })
  @IsIn(FORMAS_PAGAMENTO_RECEBIMENTO, { message: MENSAGEM_FORMA_RECEBIMENTO_INVALIDA })
  forma!: FormaPagamentoRecebimento;

  @ApiProperty({ example: 100 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um valor com até 2 casas decimais." })
  @IsPositive({ message: "Valor do recebimento deve ser maior que zero." })
  valor!: number;

  @ApiPropertyOptional({ example: 1, minimum: 1, maximum: LIMITE_PARCELAS_CREDITO, description: "Crédito: até o limite da adquirente. Demais: 1." })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(LIMITE_PARCELAS_CREDITO)
  parcelas?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  observacao?: string;

  @ApiPropertyOptional({ description: "Obrigatório nos cartões; opcional no PIX (adquirente que recebeu); proibido em dinheiro." })
  @IsOptional()
  @IsString()
  adquirenteId?: string;

  @CampoBandeira()
  bandeira?: Bandeira | null;

  @CampoValorCobradoConfirmado()
  valorCobradoConfirmado?: number | null;

  /** Tipo TS permanece opcional de propósito (`?:`) — `VendasService.receberPagamento` também é chamado internamente (testes) fora do `ValidationPipe`. */
  @ApiProperty({ description: "Protege contra retry duplicado — obrigatória desde a Etapa 10.22." })
  @IsString()
  @IsNotEmpty({ message: "idempotencyKey é obrigatória." })
  @MaxLength(200)
  idempotencyKey?: string;
}
