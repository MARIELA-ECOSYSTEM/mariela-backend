import { ApiPropertyOptional, ApiProperty } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsIn, IsInt, IsNumber, IsOptional, IsPositive, IsString, Max, MaxLength, Min } from "class-validator";
import { FORMAS_PAGAMENTO, LIMITE_PARCELAS_CREDITO, MENSAGEM_FORMA_VENDA_INVALIDA, type FormaPagamento } from "../../vendas/formas-pagamento.js";
import type { Bandeira } from "../../adquirentes/adquirentes.constants.js";
import { CampoBandeira, CampoValorCobradoConfirmado } from "../../vendas/dto/campos-tarifa.dto.js";

/**
 * Uma linha de pagamento de `POST /pdv/vendas` (Fase 5.1). Espelha `PagamentoSolicitado`
 * (`modules/vendas/vendas.types.ts`).
 *
 * `forma` é um dos cinco códigos fechados de `formas-pagamento.ts` — nunca texto livre. A modalidade técnica deixou de
 * ser informada pelo chamador: ela decorre da forma. Este DTO só valida FORMATO; as regras que dependem da forma, da
 * venda ou do banco (adquirente ativa com tarifa, parcelas por forma, FIADO com cliente e no máximo uma linha, soma
 * igual ao valor final) são responsabilidade exclusiva de `VendasService`.
 */
export class PagamentoVendaPdvDto {
  @ApiProperty({ enum: FORMAS_PAGAMENTO, example: "DINHEIRO" })
  @IsIn(FORMAS_PAGAMENTO, { message: MENSAGEM_FORMA_VENDA_INVALIDA })
  forma!: FormaPagamento;

  @ApiProperty({ example: 100 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe um valor com até 2 casas decimais." })
  @IsPositive({ message: "Valor do pagamento deve ser maior que zero." })
  valor!: number;

  @ApiPropertyOptional({ example: 1, minimum: 1, maximum: LIMITE_PARCELAS_CREDITO, description: "Crédito: até o limite da adquirente. FIADO: até 12. Demais: 1." })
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

  @ApiPropertyOptional({ description: "Obrigatório nos cartões; opcional no PIX (adquirente que recebeu); proibido em dinheiro e FIADO." })
  @IsOptional()
  @IsString()
  adquirenteId?: string;

  @CampoBandeira()
  bandeira?: Bandeira | null;

  @CampoValorCobradoConfirmado()
  valorCobradoConfirmado?: number | null;
}
