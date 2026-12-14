import type { EnderecoCliente } from "../clientes.types.js";
import type { EnderecoClienteDto } from "../dto/endereco-cliente.dto.js";

/**
 * Só dígitos — usada para comparar telefones de forma independente da máscara
 * ("(83) 99999-9999" vs "83999999999" devem contar como o mesmo número).
 * A representação exibida/persistida ao cliente nunca usa este valor.
 */
export function normalizarTelefone(telefone: string): string {
  return telefone.replace(/\D/g, "");
}

/** "58000000" ou "58000-000" → "58000-000". Só chamada com CEP já validado (8 dígitos). */
export function normalizarCep(cep: string): string {
  const digitos = cep.replace(/\D/g, "");
  return `${digitos.slice(0, 5)}-${digitos.slice(5, 8)}`;
}

function opcional(valor: string | null | undefined): string | null {
  const aparado = valor?.trim() ?? "";
  return aparado.length > 0 ? aparado : null;
}

/**
 * Etapa 6.1 — DTO já validado → endereço gravado. `null`/ausente → `null` (cliente sem endereço).
 * Cidade e estado chegam obrigatoriamente preenchidos (garantido pelo `EnderecoClienteDto`).
 */
export function normalizarEndereco(dto: EnderecoClienteDto | null | undefined): EnderecoCliente | null {
  if (!dto) return null;
  const cep = opcional(dto.cep);
  return {
    cidade: dto.cidade.trim(),
    estado: dto.estado.trim().toUpperCase(),
    bairro: opcional(dto.bairro),
    logradouro: opcional(dto.logradouro),
    numero: opcional(dto.numero),
    cep: cep === null ? null : normalizarCep(cep),
    complemento: opcional(dto.complemento),
  };
}
