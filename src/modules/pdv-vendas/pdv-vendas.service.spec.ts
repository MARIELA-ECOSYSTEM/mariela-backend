import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ConfigModule } from "@nestjs/config";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { Types, type Connection } from "mongoose";
import configuration from "../../config/configuration.js";
import { validateEnv } from "../../config/env.validation.js";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { CaixasService } from "../caixas/caixas.service.js";
import type { CriarClienteDto } from "../clientes/dto/criar-cliente.dto.js";
import { ClientesService } from "../clientes/clientes.service.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import type { CriarProdutoDto } from "../produtos/dto/criar-produto.dto.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import type { CriarVendedorDto } from "../vendedores/dto/criar-vendedor.dto.js";
import { VendedoresService } from "../vendedores/vendedores.service.js";
import { VendasService } from "../vendas/vendas.service.js";
import type { FormaPagamento } from "../vendas/formas-pagamento.js";
import { PdvVendasModule } from "./pdv-vendas.module.js";
import { PdvVendasService } from "./pdv-vendas.service.js";
import type { CriarVendaPdvDto } from "./dto/criar-venda-pdv.dto.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";

// `VendedoresController`/`ProdutosController`/`CaixasController` (importados
// transitivamente) usam `JwtAuthGuard` do ADMIN via `@UseGuards`, que precisa
// de um `JwtService` GLOBAL para resolver — nada a ver com o PDV.
const JWT_ADMIN_MODULO_DE_TESTE = JwtModule.register({
  global: true,
  secret: "segredo-admin-de-teste",
  signOptions: { expiresIn: "15m" },
});

let contador = 0;
function sufixo(): string {
  contador += 1;
  return String(contador);
}

function uuid(): string {
  return `pdv-venda-teste-${Date.now()}-${sufixo()}`;
}

/**
 * Equivalente a `await expect(promise).rejects.toThrow(ApiException)`, mas
 * via try/catch manual — usado neste arquivo porque o matcher `.rejects` do
 * bun:test se mostrou instável (timeout esporádico só ao rodar o arquivo
 * INTEIRO, nunca isoladamente) quando encadeado logo após várias operações
 * reais de MongoDB na mesma suíte (ver "Problemas encontrados" no relatório
 * da Etapa 05 do PDV). O comportamento verificado é idêntico.
 */
async function esperarRejeicao(promessa: Promise<unknown>): Promise<void> {
  let erro: unknown = null;
  try {
    await promessa;
  } catch (capturado) {
    erro = capturado;
  }
  expect(erro).toBeInstanceOf(ApiException);
}

describe("PdvVendasService (integração — MongoDB real)", () => {
  let moduleRef: TestingModule;
  let service: PdvVendasService;
  let vendasService: VendasService;
  let produtosService: ProdutosService;
  let configuracoesService: ConfiguracoesService;
  let vendedoresService: VendedoresService;
  let clientesService: ClientesService;
  let caixasService: CaixasService;
  let connection: Connection;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        mongooseModuloDeTeste(),
        ConfigModule.forRoot({ isGlobal: true, load: [configuration], validate: validateEnv }),
        JWT_ADMIN_MODULO_DE_TESTE,
        PdvVendasModule,
      ],
    }).compile();
    service = moduleRef.get(PdvVendasService);
    vendasService = moduleRef.get(VendasService);
    produtosService = moduleRef.get(ProdutosService);
    configuracoesService = moduleRef.get(ConfiguracoesService);
    vendedoresService = moduleRef.get(VendedoresService);
    clientesService = moduleRef.get(ClientesService);
    caixasService = moduleRef.get(CaixasService);
    connection = moduleRef.get(getConnectionToken());
    // Fase 54.2 — pré-requisito para `produtosService.adicionarVariante`/`ajustarQuantidadeTamanho`.
    await garantirItemConfiguracao(configuracoesService, "cores", "Azul");
    await garantirItemConfiguracao(configuracoesService, "tamanhos", "M");
    await garantirItemConfiguracao(configuracoesService, "categorias", "Vestidos");
  });

  afterAll(async () => {
    await connection.collection("vendas").deleteMany({});
    await connection.collection("produtos").deleteMany({});
    await connection.collection("vendedores").deleteMany({});
    await connection.collection("clientes").deleteMany({});
    await connection.collection("caixas").deleteMany({});
    await connection.collection("movimentos_caixa").deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: { $in: ["venda", "produto", "vendedor", "cliente", "caixa"] } });
    await moduleRef.close();
  });

  async function criarProdutoComEstoque(precoVenda: number, quantidade: number, extra: Partial<CriarProdutoDto> = {}) {
    const s = sufixo();
    const produto = await produtosService.criar(
      { nome: `Produto PDV Venda ${s}`, categoria: "Vestidos", precoVenda, ehNovidade: false, ...extra },
    );
    const variante = await produtosService.adicionarVariante(produto.id, { cor: "Azul" });
    const varianteId = String(variante._id);
    const { tamanhoId } = await produtosService.ajustarQuantidadeTamanho(produto.id, varianteId, {
      tamanho: "M",
      delta: quantidade,
      exigirExistente: false,
    });
    return { produtoId: produto.id, varianteId, tamanhoId, precoVenda };
  }

  async function criarVendedor(ativo = true) {
    const s = sufixo();
    const dto: CriarVendedorDto = { nome: `Vendedor PDV Venda ${s}`, telefone: `1194${String(contador).padStart(6, "0")}`, ativo, senha: "senha123" };
    return vendedoresService.criar(dto);
  }

  async function criarCliente() {
    const s = sufixo();
    const dto: CriarClienteDto = { nome: `Cliente PDV Venda ${s}`, telefone: `8392${String(contador).padStart(6, "0")}` };
    return clientesService.criar(dto);
  }

  async function abrirCaixa() {
    return caixasService.abrir({ valorInicial: 1000, observacao: "" });
  }

  /**
   * Fase 22.8.9.12 — antes, `fechar(id, { valorInformado: saldoTotal })` sem observação também conferia o saldo de
   * TODAS as formas (o fechamento recusava qualquer diferença). O fechamento agora confere só o dinheiro físico, então
   * a mesma verificação do saldo total é feita explicitamente e o caixa fecha com o dinheiro que estaria na gaveta.
   */
  async function fecharConferindoSaldo(caixaId: string, saldoTotalEsperado: number) {
    const { resumo } = await caixasService.obterDetalhe(caixaId);
    expect(resumo.saldoEsperado).toBe(saldoTotalEsperado);
    await caixasService.fechar(caixaId, { valorInformado: resumo.dinheiroEsperado });
  }

  function payloadPadrao(extra: Partial<CriarVendaPdvDto> & Pick<CriarVendaPdvDto, "itens" | "pagamentos">): CriarVendaPdvDto {
    return { idempotencyKey: uuid(), ...extra };
  }

  describe("caixa resolvido do backend", () => {
    it("sem nenhum caixa aberto, rejeita com erro claro (não cria venda)", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();

      await esperarRejeicao(
        service.criar(vendedor.id, payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [] })),
      );
    });

    it("com caixa aberto, a venda é vinculada a ELE (nunca escolhido pelo cliente)", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [{ forma: "DINHEIRO", valor: 100 }] }),
      );
      expect(venda.caixaId).toBe(caixa.id);
      await fecharConferindoSaldo(caixa.id, 1100);
    });
  });

  describe("criação básica", () => {
    it("vendedor da venda é o vendedor autenticado (parâmetro), nunca um valor do payload", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const outroVendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      // Mesmo que o objeto JS "vazasse" um vendedorId (impossível via DTO real,
      // ver forbidNonWhitelisted testado no e2e) — o parâmetro da função é a
      // única fonte usada.
      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [{ forma: "DINHEIRO", valor: 100 }] }),
      );
      expect(venda.vendedorId).toBe(vendedor.id);
      expect(venda.vendedorId).not.toBe(outroVendedor.id);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("sem clienteId, a venda é registrada como Consumidor final", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [{ forma: "DINHEIRO", valor: 100 }] }),
      );
      expect(venda.clienteId).toBeNull();
      expect(venda.clienteNome).toBe("Consumidor final");
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("com clienteId válido, a venda usa o cliente real (nome vindo do banco, não do payload)", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({ clienteId: cliente.id, itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [{ forma: "DINHEIRO", valor: 100 }] }),
      );
      expect(venda.clienteId).toBe(cliente.id);
      expect(venda.clienteNome).toBe(cliente.nome);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("clienteId inexistente propaga erro do domínio de Vendas (não cria venda)", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await esperarRejeicao(
        service.criar(
          vendedor.id,
          payloadPadrao({ clienteId: "65f1a2b3c4d5e6f7a8b9c0d1", itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [] }),
        ),
      );
      await fecharConferindoSaldo(caixa.id, 1000);
    });
  });

  describe("preço e estoque (delegados ao domínio de Vendas — nunca recalculados aqui)", () => {
    it("preço praticado usa a promoção quando ativa (precoEfetivo, não o preço de tabela)", async () => {
      const produto = await criarProdutoComEstoque(200, 5);
      await produtosService.definirPromocao(produto.produtoId, { ehPromocao: true, precoPromocional: 150 });
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [{ forma: "PIX", valor: 150 }] }),
      );
      expect(venda.itens[0]?.precoPraticado).toBe(150);
      expect(venda.valorFinal).toBe(150);
      await fecharConferindoSaldo(caixa.id, 1150);
    });

    it("estoque é baixado corretamente (confirmado no banco)", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await service.criar(
        vendedor.id,
        payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }], pagamentos: [{ forma: "DINHEIRO", valor: 200 }] }),
      );

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(3);
      await fecharConferindoSaldo(caixa.id, 1200);
    });

    it("estoque insuficiente é rejeitado (400) e não baixa nada", async () => {
      const produto = await criarProdutoComEstoque(100, 1);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await esperarRejeicao(
        service.criar(
          vendedor.id,
          payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 5 }], pagamentos: [] }),
        ),
      );

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      expect(atualizado.variantes[0]!.tamanhos[0]!.quantidade).toBe(1);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("produto/variante/tamanho inexistentes são rejeitados", async () => {
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      await esperarRejeicao(
        service.criar(vendedor.id, payloadPadrao({ itens: [{ produtoId: "65f1a2b3c4d5e6f7a8b9c0d1", varianteId: "x", tamanhoId: "y", quantidade: 1 }], pagamentos: [] })),
      );
      await fecharConferindoSaldo(caixa.id, 1000);
    });
  });

  describe("itens duplicados", () => {
    it("rejeita duas linhas apontando para o mesmo produto/variante/tamanho", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await esperarRejeicao(
        service.criar(
          vendedor.id,
          payloadPadrao({
            itens: [
              { produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 },
              { produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 },
            ],
            pagamentos: [],
          }),
        ),
      );

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      expect(atualizado.variantes[0]!.tamanhos[0]!.quantidade).toBe(5);
      await fecharConferindoSaldo(caixa.id, 1000);
    });
  });

  describe("desconto", () => {
    it("desconto válido reduz o valor final corretamente", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          // Fase 55.9 — o service recebe o DTO já transformado (o `number` legado
          // vira `{ tipo: "valor", valor }` no `@Transform` de `CriarVendaPdvDto`).
          descontoVenda: { tipo: "valor", valor: 10 },
          pagamentos: [{ forma: "DINHEIRO", valor: 90 }],
        }),
      );
      expect(venda.valorBruto).toBe(100);
      expect(venda.descontoVenda).toBe(10);
      expect(venda.valorFinal).toBe(90);
      await fecharConferindoSaldo(caixa.id, 1090);
    });

    it("desconto acima do subtotal é rejeitado", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await esperarRejeicao(
        service.criar(
          vendedor.id,
          payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], descontoVenda: { tipo: "valor", valor: 1000 }, pagamentos: [] }),
        ),
      );
      await fecharConferindoSaldo(caixa.id, 1000);
    });
  });

  describe("pagamento parcial e total", () => {
    it("pagamento parcial: status em_pagamento, caixa recebe só o valor pago, pendente correto", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({
          clienteId: cliente.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 200 }, { forma: "FIADO", valor: 300 }],
        }),
      );
      expect(venda.status).toBe("em_pagamento");
      expect(venda.valorFinal).toBe(500);
      expect(venda.valorPago).toBe(200);
      expect(venda.valorPendente).toBe(300);

      const detalheCaixa = await caixasService.obterDetalhe(caixa.id);
      expect(detalheCaixa.resumo.totalVendas).toBe(200);
      expect(detalheCaixa.resumo.saldoEsperado).toBe(1200);
      await fecharConferindoSaldo(caixa.id, 1200);
    });

    it("pagamento total: status concluida, caixa recebe o valor cheio", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [{ forma: "DINHEIRO", valor: 500 }] }),
      );
      expect(venda.status).toBe("concluida");
      expect(venda.valorPendente).toBe(0);

      const detalheCaixa = await caixasService.obterDetalhe(caixa.id);
      expect(detalheCaixa.resumo.totalVendas).toBe(500);
      expect(detalheCaixa.resumo.saldoEsperado).toBe(1500);
      await fecharConferindoSaldo(caixa.id, 1500);
    });
  });

  describe("movimento de caixa", () => {
    it("registra exatamente um movimento correto (tipo, sentido, valor, caixaId)", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [{ forma: "PIX", valor: 300 }] }),
      );

      const movimentos = await connection.collection("movimentos_caixa").find({ vendaId: venda.id }).toArray();
      expect(movimentos).toHaveLength(1);
      expect(movimentos[0]!["tipo"]).toBe("venda");
      expect(movimentos[0]!["sentido"]).toBe("entrada");
      expect(movimentos[0]!["valor"]).toBe(300);
      expect(String(movimentos[0]!["caixaId"])).toBe(caixa.id);
      await fecharConferindoSaldo(caixa.id, 1300);
    });
  });

  describe("agregados de cliente/vendedor", () => {
    it("atualiza compras/totalComprado/ultimaCompra do cliente e vendas/totalVendido/ultimaVenda do vendedor", async () => {
      const produto = await criarProdutoComEstoque(150, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({ clienteId: cliente.id, itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [{ forma: "DINHEIRO", valor: 150 }] }),
      );

      const clienteAtualizado = await clientesService.obterPorId(cliente.id);
      expect(clienteAtualizado.compras).toBe(1);
      expect(clienteAtualizado.totalComprado).toBe(150);
      expect(clienteAtualizado.ultimaCompra?.toISOString()).toBe(venda.dataVenda.toISOString());

      const vendedorAtualizado = await vendedoresService.obterPorId(vendedor.id);
      expect(vendedorAtualizado.vendas).toBe(1);
      expect(vendedorAtualizado.totalVendido).toBe(150);
      await fecharConferindoSaldo(caixa.id, 1150);
    });
  });

  describe("snapshot histórico", () => {
    it("alterar o produto depois da venda não muda o histórico já gravado", async () => {
      const produto = await criarProdutoComEstoque(200, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [{ forma: "DINHEIRO", valor: 200 }] }),
      );
      const nomeOriginal = venda.itens[0]!.nome;
      const precoOriginal = venda.itens[0]!.precoPraticado;

      await produtosService.atualizar(produto.produtoId, { nome: "Nome Totalmente Diferente", categoria: "Vestidos", precoVenda: 999 });

      const vendaFresca = await vendasService.obterPorId(venda.id);
      expect(vendaFresca.itens[0]!.nome).toBe(nomeOriginal);
      expect(vendaFresca.itens[0]!.precoPraticado).toBe(precoOriginal);
      expect(vendaFresca.itens[0]!.nome).not.toBe("Nome Totalmente Diferente");
      await fecharConferindoSaldo(caixa.id, 1200);
    });
  });

  describe("idempotência", () => {
    it("retry sequencial com a mesma chave devolve a MESMA venda (não duplica)", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const payload = payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [{ forma: "DINHEIRO", valor: 100 }] });

      const primeira = await service.criar(vendedor.id, payload);
      const segunda = await service.criar(vendedor.id, payload);

      expect(segunda.id).toBe(primeira.id);
      const total = await connection.collection("vendas").countDocuments({ idempotencyKey: payload.idempotencyKey });
      expect(total).toBe(1);

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      expect(atualizado.variantes[0]!.tamanhos[0]!.quantidade).toBe(4);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("duas requisições CONCORRENTES com a mesma chave: uma única venda, uma baixa de estoque, um movimento de caixa, um conjunto de agregados", async () => {
      const produto = await criarProdutoComEstoque(120, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const payload = payloadPadrao({
        clienteId: cliente.id,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 120 }],
      });

      const [a, b] = await Promise.all([service.criar(vendedor.id, payload), service.criar(vendedor.id, payload)]);
      expect(a.id).toBe(b.id);

      const totalVendas = await connection.collection("vendas").countDocuments({ idempotencyKey: payload.idempotencyKey });
      expect(totalVendas).toBe(1);

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      expect(atualizado.variantes[0]!.tamanhos[0]!.quantidade).toBe(4); // baixou 1, não 2

      const movimentos = await connection.collection("movimentos_caixa").find({ vendaId: a.id }).toArray();
      expect(movimentos).toHaveLength(1);

      const vendedorAtualizado = await vendedoresService.obterPorId(vendedor.id);
      expect(vendedorAtualizado.vendas).toBe(1);
      expect(vendedorAtualizado.totalVendido).toBe(120);

      const clienteAtualizado = await clientesService.obterPorId(cliente.id);
      expect(clienteAtualizado.compras).toBe(1);
      expect(clienteAtualizado.totalComprado).toBe(120);

      await fecharConferindoSaldo(caixa.id, 1120);
    });
  });

  describe("concorrência de estoque (chaves diferentes disputando a última unidade)", () => {
    it("duas vendas concorrentes por 1 unidade: uma aprovada, uma rejeitada, estoque final = 0", async () => {
      const produto = await criarProdutoComEstoque(100, 1);
      const vendedorA = await criarVendedor();
      const vendedorB = await criarVendedor();
      const caixa = await abrirCaixa();

      const item = { produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 };
      const resultados = await Promise.allSettled([
        service.criar(vendedorA.id, payloadPadrao({ itens: [item], pagamentos: [{ forma: "DINHEIRO", valor: 100 }] })),
        service.criar(vendedorB.id, payloadPadrao({ itens: [item], pagamentos: [{ forma: "DINHEIRO", valor: 100 }] })),
      ]);

      const sucesso = resultados.filter((r) => r.status === "fulfilled");
      const falha = resultados.filter((r) => r.status === "rejected");
      expect(sucesso).toHaveLength(1);
      expect(falha).toHaveLength(1);

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      expect(atualizado.variantes[0]!.tamanhos[0]!.quantidade).toBe(0);
      await fecharConferindoSaldo(caixa.id, 1100);
    });
  });

  describe("resposta", () => {
    it("contém id, código, status, itens, valores, pagamentos, dataVenda, vendedor, caixa", async () => {
      const produto = await criarProdutoComEstoque(80, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }], pagamentos: [{ forma: "DINHEIRO", valor: 80 }] }),
      );

      expect(venda.id).toBeTruthy();
      expect(venda.codigo).toMatch(/^VENDA-\d{4}-\d{2}-\d{2}-\d{4}$/);
      expect(venda.status).toBe("concluida");
      expect(venda.itens).toHaveLength(1);
      expect(venda.valorFinal).toBe(80);
      expect(venda.valorPago).toBe(80);
      expect(venda.valorPendente).toBe(0);
      expect(venda.pagamentos).toHaveLength(1);
      expect(venda.dataVenda).toBeInstanceOf(Date);
      expect(venda.vendedorId).toBe(vendedor.id);
      expect(venda.vendedorNome).toBe(vendedor.nome);
      expect(venda.caixaId).toBe(caixa.id);
      expect(venda.caixaCodigo).toBe(caixa.codigo);
      await fecharConferindoSaldo(caixa.id, 1080);
    });
  });

  describe("formas de pagamento fechadas (Fase 5.1) — regra herdada de VendasService", () => {
    it("rejeita forma fora dos códigos (texto livre) — mesma regra de VendasService, nenhuma implementação própria no PDV", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      // Grafia antiga: não é mais aceita em operação nova. O teste simula um cliente desatualizado que envia texto
      // livre, por isso a asserção de tipo deliberada (Etapa 5.9: os specs passaram a ser checados pelo tsc).
      const formaInexistente = "Dinheiro" as unknown as FormaPagamento;

      // Fase 55.2.1 — `.rejects.toThrow()` encadeado diretamente após várias
      // operações reais de MongoDB nesta mesma suíte já era conhecido como
      // instável (ver `esperarRejeicao`, linhas 44-50 deste arquivo, Etapa 05
      // do PDV) — causa raiz real da falha intermitente "Operation
      // interrupted because client was closed" relatada na Fase 55.2 (não
      // uma questão de ciclo de módulos/conexão Mongoose, como investigado e
      // descartado na Fase 55.2.1). Try/catch manual, mesmo padrão já
      // estabelecido neste arquivo, evita o matcher instável.
      let erroCapturado: unknown;
      try {
        await service.criar(
          vendedor.id,
          payloadPadrao({
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: formaInexistente, valor: 100 }],
          }),
        );
      } catch (erro) {
        erroCapturado = erro;
      }
      expect(erroCapturado).toBeInstanceOf(ApiException);
      expect(JSON.stringify((erroCapturado as ApiException).getResponse())).toContain("Forma de pagamento inválida");

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      expect(atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!.quantidade).toBe(5); // nenhum efeito parcial
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("cria venda normalmente com um código válido — comportamento idêntico ao de VendasService.criar", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "PIX", valor: 100 }],
        }),
      );
      expect(venda.pagamentos[0]!.forma).toBe("PIX");
      await fecharConferindoSaldo(caixa.id, 1100);
    });
  });
  describe("Aquisições — snapshots do item da venda (custo, lote, receita)", () => {
    it("grava custo e classificação do lote NO MOMENTO da venda; correção posterior não muda a venda", async () => {
      // Produto de abertura: 1ª entrada congela custo estimado = 120 ÷ 2,4 = 50.
      const produto = await criarProdutoComEstoque(120, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({ itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }], pagamentos: [{ forma: "DINHEIRO", valor: 240 }] }),
      );
      const item = venda.itens[0]!;
      expect(item).toMatchObject({ custoUnitario: 50, custoClassificacao: "estimado", aquisicaoId: null, tamanhoId: produto.tamanhoId, receitaLiquida: 240 });

      // Correção do custo do lote depois da venda: a venda continua com o custo do momento.
      await connection.collection("produtos").updateOne({ _id: new Types.ObjectId(venda.itens[0]!.produtoId) }, { $set: { "custo.unitario": 70 } });
      const relida = await vendasService.obterPorId(venda.id);
      expect(relida.itens[0]!.custoUnitario).toBe(50);
      await fecharConferindoSaldo(caixa.id, 1240);
    });

    it("rateia o desconto da venda entre os itens em centavos (resíduo no último item)", async () => {
      const a = await criarProdutoComEstoque(100, 5);
      const b = await criarProdutoComEstoque(50, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        vendedor.id,
        payloadPadrao({
          itens: [
            { produtoId: a.produtoId, varianteId: a.varianteId, tamanhoId: a.tamanhoId, quantidade: 1 },
            { produtoId: b.produtoId, varianteId: b.varianteId, tamanhoId: b.tamanhoId, quantidade: 1 },
          ],
          descontoVenda: { tipo: "valor", valor: 10 },
          pagamentos: [{ forma: "DINHEIRO", valor: 140 }],
        }),
      );
      expect(venda.valorFinal).toBe(140);
      // 10 × 100/150 = 6,666… → 6,66 no 1º; resíduo 3,34 no último.
      expect(venda.itens.map((item) => item.receitaLiquida)).toEqual([93.34, 46.66]);
      expect(venda.itens.reduce((soma, item) => soma + (item.receitaLiquida ?? 0), 0)).toBeCloseTo(140, 10);
      await fecharConferindoSaldo(caixa.id, 1140);
    });
  });
});
