import { createHash } from "node:crypto";
import { ApiException } from "../../common/exceptions/api.exception.js";
import type { VendaDocument } from "./schemas/venda.schema.js";
import type { DadosCriarVenda, Desconto } from "./vendas.types.js";

/**
 * Correção D1 (Fase 5.4, cenários F06/A24) — impressão digital da OPERAÇÃO de criação de venda.
 *
 * Uma `idempotencyKey` só pode ser reaproveitada para a MESMA operação. Antes, a repetição comparava apenas vendedor,
 * caixa e itens (Etapa 10.14): a mesma chave com outro pagamento devolvia a venda original com 201, e o PDV confirmava
 * uma forma que não foi gravada. Agora a operação inteira pedida pelo chamador vira uma forma canônica, cujo SHA-256 é
 * gravado na venda (`idempotencyFingerprint`) junto com a chave — a comparação continua correta depois de reiniciar o
 * processo e entre instâncias.
 *
 * Forma canônica (versão `v1`) — tudo o que define a operação, exceto a própria chave:
 *   - vendedor, caixa e cliente (ausente = `null`);
 *   - itens NA ORDEM enviada: produto, variante, tamanho, quantidade e desconto do item;
 *   - desconto da venda;
 *   - linhas de pagamento NA ORDEM enviada (a primeira linha recebida é a forma principal da venda): forma, valor em
 *     centavos, adquirente e parcelas;
 *   - observações (da venda e de cada linha).
 * Objetos são montados com chaves em ordem fixa — a ordem das propriedades no JSON recebido não importa; a ordem das
 * LISTAS importa, porque muda a operação (forma principal, ordem dos itens gravados).
 *
 * Equivalências semânticas (e só elas): desconto ausente, `null` ou de valor 0 = sem desconto; `descontoVenda` como
 * número puro = `{ tipo: "valor", valor }` (mesma interpretação de `resolverDesconto`); `parcelas` ausente = 1 nas formas
 * de parcela única (DINHEIRO, PIX, débito, FIADO — mesmo padrão de `validarLinhasDaVenda`/`validarPagamentoEstruturado`);
 * no crédito, ausente continua ausente (o crédito sem parcelas é inválido); valores monetários comparados em centavos.
 */
export const VERSAO_IMPRESSAO_DIGITAL = "v1";

const FORMAS_DE_PARCELA_UNICA = new Set<string>(["DINHEIRO", "PIX", "CARTAO_DE_DEBITO", "FIADO"]);

function centavos(valor: number): number {
  return Math.round(Number(valor) * 100);
}

function texto(valor: string | null | undefined): string {
  return typeof valor === "string" ? valor.trim() : "";
}

function descontoCanonico(desconto: number | Desconto | null | undefined): { tipo: string; valor: number } | null {
  if (desconto === undefined || desconto === null) return null;
  const bruto = typeof desconto === "number" ? { tipo: "valor", valor: desconto } : desconto;
  const valor = Number(bruto.valor);
  if (!Number.isFinite(valor) || valor === 0) return null;
  // Percentual com até 4 casas, valor em R$ em centavos — elimina ruído de ponto flutuante sem juntar intenções diferentes.
  return { tipo: String(bruto.tipo), valor: bruto.tipo === "percentual" ? Math.round(valor * 10_000) : centavos(valor) };
}

function parcelasCanonicas(forma: string, parcelas: number | null | undefined): number | null {
  if (parcelas === undefined || parcelas === null) return FORMAS_DE_PARCELA_UNICA.has(forma) ? 1 : null;
  return Number(parcelas);
}

/** Forma canônica da operação de criação — exportada só para os testes. */
export function operacaoCanonica(dados: DadosCriarVenda): unknown {
  return {
    versao: VERSAO_IMPRESSAO_DIGITAL,
    vendedorId: String(dados.vendedorId),
    caixaId: String(dados.caixaId),
    clienteId: dados.clienteId ? String(dados.clienteId) : null,
    itens: dados.itens.map((item) => ({
      produtoId: String(item.produtoId),
      varianteId: String(item.varianteId),
      tamanhoId: String(item.tamanhoId),
      quantidade: Number(item.quantidade),
      desconto: descontoCanonico(item.desconto),
    })),
    descontoVenda: descontoCanonico(dados.descontoVenda),
    pagamentos: (dados.pagamentos ?? []).map((pagamento) => ({
      forma: String(pagamento.forma),
      valor: centavos(pagamento.valor),
      adquirenteId: pagamento.adquirenteId ? String(pagamento.adquirenteId) : null,
      parcelas: parcelasCanonicas(String(pagamento.forma), pagamento.parcelas),
      observacao: texto(pagamento.observacao),
      // Item 4 — bandeira e total confirmado mudam a operação. Só entram quando informados: uma linha sem eles (todas
      // as anteriores ao Item 4) mantém exatamente a forma canônica de antes, e o replay de uma chave antiga continua.
      ...(pagamento.bandeira ? { bandeira: String(pagamento.bandeira) } : {}),
      ...(pagamento.valorCobradoConfirmado !== undefined && pagamento.valorCobradoConfirmado !== null
        ? { valorCobradoConfirmado: centavos(pagamento.valorCobradoConfirmado) }
        : {}),
    })),
    observacao: texto(dados.observacao),
  };
}

/** `v1:<sha256 hex>` da forma canônica — gravado em `Venda.idempotencyFingerprint`. */
export function impressaoDigitalDaCriacao(dados: DadosCriarVenda): string {
  const hash = createHash("sha256").update(JSON.stringify(operacaoCanonica(dados))).digest("hex");
  return `${VERSAO_IMPRESSAO_DIGITAL}:${hash}`;
}

/** Resumo do que foi EFETIVAMENTE gravado sob a chave — devolvido no 409 para o PDV mostrar a venda verdadeira. */
export interface VendaRegistradaResumo {
  id: string;
  codigo: string;
  status: string;
  dataVenda: string;
  clienteNome: string;
  valorFinal: number;
  valorPago: number;
  valorPendente: number;
  formaPagamento: string;
  pagamentos: { forma: string; valor: number; adquirenteId: string | null; parcelas: number }[];
  parcelasFiado: number;
  itens: { nome: string; cor: string | null; tamanho: string | null; quantidade: number }[];
}

export function resumoVendaRegistrada(venda: VendaDocument): VendaRegistradaResumo {
  return {
    id: String(venda.id),
    codigo: venda.codigo,
    status: venda.status,
    dataVenda: new Date(venda.dataVenda).toISOString(),
    clienteNome: venda.clienteNome,
    valorFinal: venda.valorFinal,
    valorPago: venda.valorPago,
    valorPendente: venda.valorPendente,
    formaPagamento: venda.formaPagamento,
    pagamentos: venda.pagamentos.map((pagamento) => ({
      forma: pagamento.forma,
      valor: pagamento.valor,
      adquirenteId: pagamento.adquirenteId ? String(pagamento.adquirenteId) : null,
      parcelas: pagamento.parcelas ?? 1,
    })),
    parcelasFiado: venda.parcelas?.length ?? 0,
    itens: venda.itens.map((item) => ({ nome: item.nome, cor: item.cor, tamanho: item.tamanho, quantidade: item.quantidade })),
  };
}

export const MENSAGEM_CONFLITO_IDEMPOTENCIA_VENDA =
  "Esta chave de idempotência já foi usada para registrar uma venda com dados diferentes. Nada foi registrado agora.";

/**
 * 409 `IDEMPOTENCY_KEY_CONFLICT`. A venda já gravada sob a chave só é descrita em `detalhes.vendaRegistrada` para o
 * MESMO vendedor que a registrou (nunca expõe a venda de outra vendedora por uma chave coincidente).
 */
export function conflitoDeIdempotenciaDaVenda(existente: VendaDocument, vendedorId: string | null): ApiException {
  const mesmaVendedora = vendedorId !== null && String(existente.vendedorId) === String(vendedorId);
  return ApiException.idempotencyConflict(
    mesmaVendedora
      ? `${MENSAGEM_CONFLITO_IDEMPOTENCIA_VENDA} A venda registrada com esta chave é ${existente.codigo}.`
      : MENSAGEM_CONFLITO_IDEMPOTENCIA_VENDA,
    mesmaVendedora ? { vendaRegistrada: resumoVendaRegistrada(existente) } : undefined,
  );
}

/** Conflito ANTES de existir venda gravada: outra requisição com a mesma chave e dados diferentes ainda em andamento. */
export function conflitoDeIdempotenciaEmAndamento(): ApiException {
  return ApiException.idempotencyConflict(
    "Esta chave de idempotência está sendo usada agora por outra venda com dados diferentes. Nada foi registrado por esta requisição.",
  );
}

/**
 * `true` quando a venda gravada sob a chave corresponde EXATAMENTE à operação pedida. Venda sem impressão digital
 * (gravada antes da correção D1) nunca é considerada a mesma operação: sem a prova, o conservador é o 409 — o PDV
 * então mostra o que está gravado, em vez de confirmar algo que não pode ser verificado.
 */
export function ehMesmaOperacao(existente: VendaDocument, impressaoDigital: string): boolean {
  return typeof existente.idempotencyFingerprint === "string" && existente.idempotencyFingerprint === impressaoDigital;
}
