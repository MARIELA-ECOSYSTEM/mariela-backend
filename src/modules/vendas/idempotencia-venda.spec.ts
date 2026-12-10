import { describe, expect, it } from "bun:test";
import { impressaoDigitalDaCriacao, operacaoCanonica } from "./idempotencia-venda.js";
import type { DadosCriarVenda } from "./vendas.types.js";

/** Correção D1 (Fase 5.4) — impressão digital da operação de criação de venda (unitário, sem banco). */
const base: DadosCriarVenda = {
  clienteId: "cliente-1",
  vendedorId: "vendedora-1",
  caixaId: "caixa-1",
  itens: [
    { produtoId: "p1", varianteId: "v1", tamanhoId: "t1", quantidade: 2, desconto: { tipo: "percentual", valor: 10 } },
    { produtoId: "p2", varianteId: "v2", tamanhoId: "t2", quantidade: 1 },
  ],
  descontoVenda: { tipo: "valor", valor: 5 },
  pagamentos: [
    { forma: "PIX", valor: 50 },
    { forma: "CARTAO_DE_CREDITO", valor: 100.5, adquirenteId: "adq-1", parcelas: 3 },
    { forma: "FIADO", valor: 30, parcelas: 2 },
  ],
  idempotencyKey: "chave-1",
};
const impressao = (dados: DadosCriarVenda) => impressaoDigitalDaCriacao(dados);

describe("impressão digital da criação de venda (Correção D1)", () => {
  it("é determinística e versionada", () => {
    expect(impressao(base)).toBe(impressao(structuredClone(base)));
    expect(impressao(base)).toMatch(/^v1:[0-9a-f]{64}$/);
  });

  it("não depende da chave de idempotência nem da ordem das propriedades", () => {
    const reordenado = JSON.parse(
      JSON.stringify({
        pagamentos: base.pagamentos.map((p) => Object.fromEntries(Object.entries(p).reverse())),
        itens: base.itens.map((i) => Object.fromEntries(Object.entries(i).reverse())),
        idempotencyKey: "outra-chave",
        descontoVenda: base.descontoVenda,
        caixaId: base.caixaId,
        vendedorId: base.vendedorId,
        clienteId: base.clienteId,
      }),
    ) as DadosCriarVenda;
    expect(impressao(reordenado)).toBe(impressao(base));
  });

  it("equivalências semânticas: desconto numérico = {tipo: valor}; desconto zero/ausente = sem desconto; parcelas ausentes = 1 nas formas de parcela única; centavos", () => {
    expect(impressao({ ...base, descontoVenda: 5 })).toBe(impressao(base));
    expect(impressao({ ...base, descontoVenda: undefined })).toBe(impressao({ ...base, descontoVenda: { tipo: "valor", valor: 0 } }));
    expect(impressao({ ...base, pagamentos: [{ forma: "PIX", valor: 50, parcelas: 1 }, base.pagamentos[1]!, base.pagamentos[2]!] })).toBe(impressao(base));
    expect(impressao({ ...base, pagamentos: [{ forma: "PIX", valor: 50.0000001 }, base.pagamentos[1]!, base.pagamentos[2]!] })).toBe(impressao(base));
    expect(impressao({ ...base, clienteId: undefined })).toBe(impressao({ ...base, clienteId: null }));
  });

  const diferentes: Array<[string, DadosCriarVenda]> = [
    ["forma", { ...base, pagamentos: [{ forma: "DINHEIRO", valor: 50 }, base.pagamentos[1]!, base.pagamentos[2]!] }],
    ["valor (um centavo)", { ...base, pagamentos: [{ forma: "PIX", valor: 50.01 }, base.pagamentos[1]!, base.pagamentos[2]!] }],
    ["adquirente", { ...base, pagamentos: [base.pagamentos[0]!, { ...base.pagamentos[1]!, adquirenteId: "adq-2" }, base.pagamentos[2]!] }],
    ["parcelas do cartão", { ...base, pagamentos: [base.pagamentos[0]!, { ...base.pagamentos[1]!, parcelas: 2 }, base.pagamentos[2]!] }],
    ["crédito sem parcelas × 1 parcela", { ...base, pagamentos: [base.pagamentos[0]!, { ...base.pagamentos[1]!, parcelas: undefined }, base.pagamentos[2]!] }],
    ["parcelas do fiado", { ...base, pagamentos: [base.pagamentos[0]!, base.pagamentos[1]!, { ...base.pagamentos[2]!, parcelas: 3 }] }],
    ["ordem dos pagamentos", { ...base, pagamentos: [base.pagamentos[1]!, base.pagamentos[0]!, base.pagamentos[2]!] }],
    ["pagamento a mais", { ...base, pagamentos: [...base.pagamentos, { forma: "DINHEIRO", valor: 1 }] }],
    ["cliente", { ...base, clienteId: "cliente-2" }],
    ["sem cliente", { ...base, clienteId: null }],
    ["vendedor", { ...base, vendedorId: "vendedora-2" }],
    ["caixa", { ...base, caixaId: "caixa-2" }],
    ["quantidade", { ...base, itens: [{ ...base.itens[0]!, quantidade: 3 }, base.itens[1]!] }],
    ["tamanho", { ...base, itens: [{ ...base.itens[0]!, tamanhoId: "t9" }, base.itens[1]!] }],
    ["variante", { ...base, itens: [{ ...base.itens[0]!, varianteId: "v9" }, base.itens[1]!] }],
    ["produto", { ...base, itens: [{ ...base.itens[0]!, produtoId: "p9" }, base.itens[1]!] }],
    ["desconto do item", { ...base, itens: [{ ...base.itens[0]!, desconto: { tipo: "percentual", valor: 11 } }, base.itens[1]!] }],
    ["tipo do desconto do item", { ...base, itens: [{ ...base.itens[0]!, desconto: { tipo: "valor", valor: 10 } }, base.itens[1]!] }],
    ["desconto da venda", { ...base, descontoVenda: { tipo: "valor", valor: 6 } }],
    ["ordem dos itens", { ...base, itens: [base.itens[1]!, base.itens[0]!] }],
    ["observação da venda", { ...base, observacao: "x" }],
  ];
  for (const [nome, dados] of diferentes) {
    it(`muda quando muda: ${nome}`, () => {
      expect(impressao(dados)).not.toBe(impressao(base));
    });
  }

  it("a forma canônica não contém a chave de idempotência", () => {
    expect(JSON.stringify(operacaoCanonica(base))).not.toContain("chave-1");
  });
});
