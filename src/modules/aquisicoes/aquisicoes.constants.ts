export const CHAVE_SEQUENCIA_AQUISICAO = "aquisicao";
export const PREFIXO_CODIGO_AQUISICAO = "AQ";
export const DIGITOS_CODIGO_AQUISICAO = 6;

/** Limites de tamanho de uma aquisição (proteção da transação de confirmação). */
export const MAXIMO_ITENS_AQUISICAO = 200;
export const MAXIMO_COMBINACOES_ITEM = 60;

export const UFS = [
  "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS", "MG", "PA",
  "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO",
] as const;
