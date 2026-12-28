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
 * Espelha `BaixaParcelaPayload` (`src/types/venda.ts`).
 *
 * Fase 5.1 — `formaPagamento` passou a ser OBRIGATÓRIA e um dos códigos fechados de `formas-pagamento.ts`, menos FIADO.
 * Antes, ausente = "a forma já registrada na venda"; com a forma fechada esse atalho deixou de existir (a forma da
 * venda pode ser FIADO, ou um texto histórico, e nenhum dos dois pode quitar uma parcela). O Backoffice já envia a
 * forma em toda baixa desde a v0.1.7. A modalidade técnica deixou de ser informada: decorre da forma.
 *
 * `valor`, quando informado, é validado contra o valor da própria parcela (uma parcela é quitada por inteiro ou não é
 * quitada — ver relatório da Etapa 10.11 sobre por que não existe baixa parcial de uma parcela).
 */
export class BaixarParcelaDto {
  @ApiProperty({ enum: FORMAS_PAGAMENTO_RECEBIMENTO, example: "PIX" })
  @IsIn(FORMAS_PAGAMENTO_RECEBIMENTO, { message: MENSAGEM_FORMA_RECEBIMENTO_INVALIDA })
  formaPagamento!: FormaPagamentoRecebimento;

  @ApiPropertyOptional({ description: "Deve corresponder exatamente ao valor da parcela quando informado." })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um valor com até 2 casas decimais." })
  @IsPositive({ message: "Valor deve ser maior que zero." })
  valor?: number;

  @ApiPropertyOptional({ description: "Obrigatório nos cartões; opcional no PIX (adquirente que recebeu); proibido em dinheiro." })
  @IsOptional()
  @IsString()
  adquirenteId?: string;

  @CampoBandeira()
  bandeira?: Bandeira | null;

  @CampoValorCobradoConfirmado()
  valorCobradoConfirmado?: number | null;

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

  /**
   * Etapa 10.22 — OBRIGATÓRIA: operação financeira administrativa, sem proteção nenhuma contra duplo-clique/retry de
   * rede sem uma chave. Tipo TS permanece opcional de propósito (`?:`) — `VendasService.baixarParcela` também é chamado
   * internamente (testes, reconciliação) fora do `ValidationPipe`.
   */
  @ApiProperty({ description: "Protege contra retry duplicado — obrigatória desde a Etapa 10.22." })
  @IsString()
  @IsNotEmpty({ message: "idempotencyKey é obrigatória." })
  @MaxLength(200)
  idempotencyKey?: string;
}
