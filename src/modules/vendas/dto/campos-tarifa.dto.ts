import { applyDecorators } from "@nestjs/common";
import { ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsIn, IsNumber, IsPositive, ValidateIf } from "class-validator";
import { BANDEIRAS } from "../../adquirentes/adquirentes.constants.js";

/**
 * Item 4 — campos de pagamento comuns a `POST /pdv/vendas` (cada linha), `POST /vendas/:id/recebimentos` e
 * `POST /vendas/:id/parcelas/:pid/baixa`. Só FORMATO aqui; as regras (bandeira só nos cartões, acréscimo exigido acima
 * de 3x) ficam no `VendasService`. Nenhum destes campos determina a tarifa: o Backend sempre recalcula.
 */
export function CampoBandeira(): PropertyDecorator {
  return applyDecorators(
    ApiPropertyOptional({
      enum: BANDEIRAS,
      nullable: true,
      description: "Só cartões. Ausente = só a tarifa padrão da modalidade/parcelas pode ser aplicada.",
    }),
    ValidateIf((_, valor) => valor !== undefined && valor !== null),
    IsIn(BANDEIRAS, { message: `Bandeira inválida. Use: ${BANDEIRAS.join(", ")}.` }),
  );
}

export function CampoValorCobradoConfirmado(): PropertyDecorator {
  return applyDecorators(
    ApiPropertyOptional({
      example: 105.26,
      nullable: true,
      description:
        "Crédito acima de 3x: o total COM acréscimo mostrado ao cliente (da prévia). Obrigatório quando há acréscimo; o Backend recalcula e recusa (409 ACRESCIMO_NAO_CONFIRMADO) se divergir.",
    }),
    ValidateIf((_, valor) => valor !== undefined && valor !== null),
    Type(() => Number),
    IsNumber({ maxDecimalPlaces: 2 }, { message: "Informe o total cobrado com até 2 casas decimais." }),
    IsPositive({ message: "O total cobrado deve ser maior que zero." }),
  );
}
