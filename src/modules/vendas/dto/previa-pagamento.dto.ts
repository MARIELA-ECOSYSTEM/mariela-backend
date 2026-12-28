import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsIn, IsInt, IsNumber, IsOptional, IsPositive, IsString, Max, Min } from "class-validator";
import type { Bandeira } from "../../adquirentes/adquirentes.constants.js";
import {
  FORMAS_PAGAMENTO_RECEBIMENTO,
  LIMITE_PARCELAS_CREDITO,
  MENSAGEM_FORMA_RECEBIMENTO_INVALIDA,
  type FormaPagamentoRecebimento,
} from "../formas-pagamento.js";
import { CampoBandeira } from "./campos-tarifa.dto.js";

/**
 * Item 4 — corpo da PRÉVIA de um pagamento (`POST /pdv/pagamentos/previa` e `POST /vendas/pagamentos/previa`). `valor`
 * é o valor da linha (a compra já com os descontos comerciais). Mesmas regras da confirmação; nada é gravado.
 */
export class PreviaPagamentoDto {
  @ApiProperty({ enum: FORMAS_PAGAMENTO_RECEBIMENTO, example: "CARTAO_DE_CREDITO" })
  @IsIn(FORMAS_PAGAMENTO_RECEBIMENTO, { message: MENSAGEM_FORMA_RECEBIMENTO_INVALIDA })
  forma!: FormaPagamentoRecebimento;

  @ApiProperty({ example: 100 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um valor com até 2 casas decimais." })
  @IsPositive({ message: "Valor do pagamento deve ser maior que zero." })
  valor!: number;

  @ApiPropertyOptional({ example: 6, minimum: 1, maximum: LIMITE_PARCELAS_CREDITO })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(LIMITE_PARCELAS_CREDITO)
  parcelas?: number;

  @ApiPropertyOptional({ description: "Obrigatório nos cartões; opcional no PIX." })
  @IsOptional()
  @IsString()
  adquirenteId?: string;

  @CampoBandeira()
  bandeira?: Bandeira | null;
}
