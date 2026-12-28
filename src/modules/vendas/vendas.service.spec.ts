import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { saldoDaParcela } from "./parcelas-fiado.js";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { randomUUID } from "node:crypto";
import { Error as MongooseErrors, Types, type Connection } from "mongoose";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { erroDe, executarComConflitosDeVersao } from "../../test-utils/conflito-versao.util.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { inserirMidiaDiretamente } from "../../test-utils/media-storage-falso.util.js";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { AdquirentesService } from "../adquirentes/adquirentes.service.js";
import type { CriarAdquirenteDto } from "../adquirentes/dto/criar-adquirente.dto.js";
import { CaixasService } from "../caixas/caixas.service.js";
import { MovimentosCaixaRepository } from "../caixas/movimentos-caixa.repository.js";
import { ClientesService } from "../clientes/clientes.service.js";
import type { CriarClienteDto } from "../clientes/dto/criar-cliente.dto.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import type { CriarProdutoDto } from "../produtos/dto/criar-produto.dto.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import type { CriarVendedorDto } from "../vendedores/dto/criar-vendedor.dto.js";
import { VendedoresService } from "../vendedores/vendedores.service.js";
import type { DadosCriarVenda } from "./vendas.types.js";
import { listarFormasPagamento } from "./formas-pagamento.js";
import type { ListarVendasQueryDto } from "./dto/listar-vendas-query.dto.js";
import { VendasModule } from "./vendas.module.js";
import { VendasRepository } from "./vendas.repository.js";
import { VendasService } from "./vendas.service.js";
import { VendedoresRepository } from "../vendedores/vendedores.repository.js";
import { MAXIMO_TENTATIVAS_TRANSACAO } from "../../database/transacao.util.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";

const JWT_MODULO_DE_TESTE = JwtModule.register({
  global: true,
  secret: "segredo-de-teste",
  signOptions: { expiresIn: "15m" },
});

let contador = 0;
function sufixo(): string {
  contador += 1;
  return String(contador);
}

describe("VendasService (integração — MongoDB real)", () => {
  let moduleRef: TestingModule;
  let service: VendasService;
  let produtosService: ProdutosService;
  let vendedoresService: VendedoresService;
  let clientesService: ClientesService;
  let caixasService: CaixasService;
  let adquirentesService: AdquirentesService;
  let configuracoesService: ConfiguracoesService;
  let connection: Connection;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, VendasModule],
    }).compile();
    service = moduleRef.get(VendasService);
    produtosService = moduleRef.get(ProdutosService);
    vendedoresService = moduleRef.get(VendedoresService);
    clientesService = moduleRef.get(ClientesService);
    caixasService = moduleRef.get(CaixasService);
    adquirentesService = moduleRef.get(AdquirentesService);
    configuracoesService = moduleRef.get(ConfiguracoesService);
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
    await connection.collection("adquirentes").deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: { $in: ["venda", "produto", "vendedor", "cliente", "caixa"] } });
    await moduleRef.close();
  });

  async function criarProdutoComEstoque(precoVenda: number, quantidade: number, extra: Partial<CriarProdutoDto> = {}) {
    const s = sufixo();
    const produto = await produtosService.criar(
      { nome: `Produto Venda ${s}`, categoria: "Vestidos", precoVenda, ehNovidade: false, ...extra },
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

  /**
   * Fase 8.1 (DT-01) — produto com saldo não pode mais ser excluído (409 `PRODUCT_HAS_STOCK`). Para os cenários de
   * "produto excluído depois da venda", o saldo que sobrou é zerado antes (pela mesma porta usada pela fixture acima)
   * e só então o produto é excluído — exatamente o que a operação real precisa fazer.
   */
  async function zerarEstoqueERemoverVariante(produto: { produtoId: string; varianteId: string; tamanhoId: string }) {
    const atual = await produtosService.obterPorId(produto.produtoId);
    const saldo = atual.variantes.id(produto.varianteId)?.tamanhos.id(produto.tamanhoId)?.quantidade ?? 0;
    if (saldo > 0) {
      await produtosService.ajustarQuantidadeTamanho(produto.produtoId, produto.varianteId, {
        tamanhoId: produto.tamanhoId,
        delta: -saldo,
        exigirExistente: true,
      });
    }
    // Aquisições — um produto EXCLUÍDO agora é reconstruído na devolução; a "referência ausente" que estes testes
    // precisam é a de uma variante removida de um produto normal (continua indo para intervenção).
    await produtosService.removerVariante(produto.produtoId, produto.varianteId);
  }

  async function criarVendedor(ativo = true) {
    const s = sufixo();
    const dto: CriarVendedorDto = { nome: `Vendedor Venda ${s}`, telefone: `1197${String(contador).padStart(6, "0")}`, ativo, senha: "senha123" };
    return vendedoresService.criar(dto);
  }

  async function criarCliente() {
    const s = sufixo();
    const dto: CriarClienteDto = { nome: `Cliente Venda ${s}`, telefone: `8390${String(contador).padStart(6, "0")}` };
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

  async function criarAdquirente(extra: Partial<CriarAdquirenteDto> = {}) {
    const s = sufixo();
    return adquirentesService.criar({ nome: `Adquirente Venda ${s}`, ...extra });
  }

  function queryPadrao(extra: Partial<ListarVendasQueryDto> = {}): ListarVendasQueryDto {
    return {
      ordenarPor: "data",
      ordem: "desc",
      status: [],
      periodo: [],
      vendedor: [],
      cliente: [],
      pagamento: [],
      caixa: [],
      valor: [],
      condicoes: [],
      financeiro: [],
      page: 1,
      limit: 20,
      ...extra,
    };
  }

  describe("Fase 7 — foto histórica do item = principal da galeria da variante vendida", () => {
    it("sem fotos copia null; foto de OUTRA variante não conta; a da variante é copiada; a principal marcada prevalece; vendas anteriores mantêm a cópia", async () => {
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const dados = (): DadosCriarVenda => ({
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
      });

      const vendidas: number[] = [];
      try {
        const semFoto = await service.criar(dados(), null);
        vendidas.push(100);
        expect(semFoto.itens[0]!.foto).toBeNull();

        // Imagem de outra variante (não a vendida): a cópia continua null.
        await inserirMidiaDiretamente(connection, produto.produtoId, { ordem: 0, url: "https://midia.exemplo.com/outra.jpg", varianteId: new Types.ObjectId().toHexString() });
        const outraVariante = await service.criar(dados(), null);
        vendidas.push(100);
        expect(outraVariante.itens[0]!.foto).toBeNull();

        await inserirMidiaDiretamente(connection, produto.produtoId, { ordem: 0, url: "https://midia.exemplo.com/azul-1.jpg", varianteId: produto.varianteId });
        const marcada = await inserirMidiaDiretamente(connection, produto.produtoId, { ordem: 1, url: "https://midia.exemplo.com/azul-2.jpg", varianteId: produto.varianteId });
        const primeira = await service.criar(dados(), null);
        vendidas.push(100);
        expect(primeira.itens[0]!.foto).toBe("https://midia.exemplo.com/azul-1.jpg");

        await connection
          .collection("produtos")
          .updateOne(
            { _id: new Types.ObjectId(produto.produtoId), "variantes._id": new Types.ObjectId(produto.varianteId) },
            { $set: { "variantes.$.midiaPrincipalId": marcada } },
          );
        const comPrincipal = await service.criar(dados(), null);
        vendidas.push(100);
        expect(comPrincipal.itens[0]!.foto).toBe("https://midia.exemplo.com/azul-2.jpg");

        const relida = await connection.collection<{ _id: Types.ObjectId; itens: { foto: string | null }[] }>("vendas").findOne({ _id: new Types.ObjectId(primeira.id) });
        expect(relida!.itens[0]!.foto).toBe("https://midia.exemplo.com/azul-1.jpg");
      } finally {
        // Fecha o caixa mesmo se uma asserção falhar: um caixa aberto contaminaria os demais testes do arquivo.
        await fecharConferindoSaldo(caixa.id, 1000 + vendidas.reduce((total, valor) => total + valor, 0));
      }
    });
  });
  describe("criação (mecanismo interno)", () => {
    it("cria a venda com código/número sequenciais, baixa o estoque e marca CONCLUIDA quando totalmente paga", async () => {
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const dados: DadosCriarVenda = {
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
      };
      const venda = await service.criar(dados, "admin-teste");

      expect(venda.codigo).toMatch(/^VENDA-\d{4}-\d{2}-\d{2}-\d{4}$/);
      expect(venda.numero).toMatch(/^\d{6}$/);
      expect(venda.status).toBe("concluida");
      expect(venda.valorFinal).toBe(200);
      expect(venda.valorPago).toBe(200);
      expect(venda.valorPendente).toBe(0);

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(8);
      await fecharConferindoSaldo(caixa.id, 1200);
    });

    it("o código usa a data LOCAL (America/Sao_Paulo) da venda, não a UTC — 22:30 de 10/03 local é 11/03 em UTC", async () => {
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const dados: DadosCriarVenda = {
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
      };

      // Relógio e fuso fixados só em volta da criação; tudo o mais (produto, caixa) usa o relógio real.
      const tzOriginal = process.env["TZ"];
      process.env["TZ"] = "America/Sao_Paulo"; // UTC-3 em março/2026 (sem horário de verão)
      setSystemTime(new Date("2026-03-11T01:30:00.000Z")); // = 10/03/2026 22:30 em São Paulo
      try {
        const instante = new Date();
        expect(instante.toISOString().slice(0, 10)).toBe("2026-03-11"); // UTC já virou o dia…
        expect(instante.getDate()).toBe(10); // …mas o fuso local ainda não (garante que o cenário realmente diferencia os dois)

        const venda = await service.criar(dados, "admin-teste");
        expect(venda.codigo).toMatch(/^VENDA-2026-03-10-\d{4}$/);
        expect(venda.dataVenda.toISOString()).toBe("2026-03-11T01:30:00.000Z"); // instante persistido continua intacto (UTC)
      } finally {
        setSystemTime();
        if (tzOriginal === undefined) delete process.env["TZ"];
        else process.env["TZ"] = tzOriginal;
      }
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("marca EM_PAGAMENTO com uma parcela cobrindo o valor pendente quando o pagamento é parcial", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
        },
        null,
      );

      expect(venda.status).toBe("em_pagamento");
      expect(venda.valorPendente).toBe(200);
      expect(venda.parcelas).toHaveLength(1);
      expect(venda.parcelas[0]?.valor).toBe(200);
      expect(venda.parcelas[0]?.pagoEm).toBeNull();
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("gera N parcelas a partir da linha FIADO (estilo Crediário)", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "FIADO", valor: 300, parcelas: 3 }],
        },
        null,
      );

      expect(venda.parcelas).toHaveLength(3);
      const somaParcelas = venda.parcelas.reduce((total, p) => total + p.valor, 0);
      expect(Number(somaParcelas.toFixed(2))).toBe(300);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("preço praticado usa a promoção quando ativa (preço vigente, não o de tabela)", async () => {
      const produto = await criarProdutoComEstoque(200, 5);
      await produtosService.definirPromocao(produto.produtoId, { ehPromocao: true, precoPromocional: 150 });
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "PIX", valor: 150 }],
        },
        null,
      );

      expect(venda.itens[0]?.precoPraticado).toBe(150);
      expect(venda.itens[0]?.emPromocao).toBe(true);
      expect(venda.descontoPromocional).toBe(50);
      expect(venda.temPromocao).toBe(true);
      await fecharConferindoSaldo(caixa.id, 1150);
    });

    it("aplica e valida descontoVenda contra o subtotal", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          descontoVenda: 10,
          pagamentos: [{ forma: "DINHEIRO", valor: 90 }],
        },
        null,
      );
      expect(venda.valorFinal).toBe(90);
      expect(venda.temDesconto).toBe(true);

      await expect(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            descontoVenda: 1000,
            pagamentos: [],
          },
          null,
        ),
      ).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1090);
    });

    it("rejeita estoque insuficiente e não baixa nenhum item", async () => {
      const produto = await criarProdutoComEstoque(100, 1);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await expect(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 5 }],
            pagamentos: [],
          },
          null,
        ),
      ).rejects.toThrow(ApiException);

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(1);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("rejeita vendedor inativo", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor(false);
      const caixa = await abrirCaixa();

      await expect(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [],
          },
          null,
        ),
      ).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("rejeita caixa fechado", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      await fecharConferindoSaldo(caixa.id, 1000);

      await expect(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [],
          },
          null,
        ),
      ).rejects.toThrow(ApiException);
    });

    it("idempotencyKey repetida devolve a mesma venda, sem baixar estoque de novo", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const chave = `venda-idem-${Date.now()}`;

      const dados: DadosCriarVenda = {
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
        idempotencyKey: chave,
      };
      const primeira = await service.criar(dados, null);
      const segunda = await service.criar(dados, null);

      expect(segunda.id).toBe(primeira.id);
      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(4);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("duas vendas concorrentes disputando a última unidade: só uma consegue baixar o estoque", async () => {
      const produto = await criarProdutoComEstoque(100, 1);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const item = { produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 };
      const resultados = await Promise.allSettled([
        service.criar({ vendedorId: vendedor.id, caixaId: caixa.id, itens: [item], pagamentos: [{ forma: "DINHEIRO", valor: 100 }] }, null),
        service.criar({ vendedorId: vendedor.id, caixaId: caixa.id, itens: [item], pagamentos: [{ forma: "DINHEIRO", valor: 100 }] }, null),
      ]);

      const sucesso = resultados.filter((r) => r.status === "fulfilled");
      const falha = resultados.filter((r) => r.status === "rejected");
      expect(sucesso).toHaveLength(1);
      expect(falha).toHaveLength(1);

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(0);
      await fecharConferindoSaldo(caixa.id, 1100);
    });
  });

  describe("desconto por item e desconto da venda (Etapa 10.3)", () => {
    it("sem desconto: descontoItem é 0 e subtotal é o preço praticado × quantidade", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
        },
        null,
      );
      expect(venda.itens[0]?.descontoItem).toBe(0);
      expect(venda.itens[0]?.subtotal).toBe(200);
      expect(venda.temDesconto).toBe(false);
      await fecharConferindoSaldo(caixa.id, 1200);
    });

    it("desconto por item em R$ (valor absoluto)", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 1,
              desconto: { tipo: "valor", valor: 15 },
            },
          ],
          pagamentos: [{ forma: "DINHEIRO", valor: 85 }],
        },
        null,
      );
      expect(venda.itens[0]?.descontoItem).toBe(15);
      expect(venda.itens[0]?.subtotal).toBe(85);
      expect(venda.valorFinal).toBe(85);
      expect(venda.temDesconto).toBe(true);
      await fecharConferindoSaldo(caixa.id, 1085);
    });

    it("desconto por item em % — considera a quantidade (preço praticado × quantidade é a base, não o unitário)", async () => {
      const produto = await criarProdutoComEstoque(50, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 3,
              desconto: { tipo: "percentual", valor: 10 },
            },
          ],
          pagamentos: [{ forma: "FIADO", valor: 135 }],
        },
        null,
      );
      // base = 50 × 3 = 150; 10% = 15; subtotal = 135 (seção 7 do pedido).
      expect(venda.itens[0]?.descontoItem).toBe(15);
      expect(venda.itens[0]?.subtotal).toBe(135);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("desconto por item sobre produto em promoção incide sobre o preço PRATICADO, nunca sobre o de tabela", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      await produtosService.definirPromocao(produto.produtoId, { ehPromocao: true, precoPromocional: 80 });
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 1,
              desconto: { tipo: "percentual", valor: 10 },
            },
          ],
          pagamentos: [{ forma: "FIADO", valor: 72 }],
        },
        null,
      );
      // precoOriginal=100, precoPraticado=80 (promoção) → 10% do item incide
      // sobre 80 (= 8), NUNCA sobre 100 (que daria 10). Resultado: 80-8=72,
      // exatamente o exemplo da seção 1 do pedido.
      expect(venda.itens[0]?.precoOriginal).toBe(100);
      expect(venda.itens[0]?.precoPraticado).toBe(80);
      expect(venda.itens[0]?.descontoItem).toBe(8);
      expect(venda.itens[0]?.subtotal).toBe(72);
      expect(venda.descontoPromocional).toBe(20);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("desconto da venda em R$ (objeto {tipo:'valor', valor})", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          descontoVenda: { tipo: "valor", valor: 20 },
          pagamentos: [{ forma: "DINHEIRO", valor: 80 }],
        },
        null,
      );
      expect(venda.descontoVenda).toBe(20);
      expect(venda.valorFinal).toBe(80);
      await fecharConferindoSaldo(caixa.id, 1080);
    });

    it("desconto da venda em % (objeto {tipo:'percentual', valor})", async () => {
      const produto = await criarProdutoComEstoque(200, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          descontoVenda: { tipo: "percentual", valor: 15 },
          pagamentos: [{ forma: "FIADO", valor: 170 }],
        },
        null,
      );
      // subtotalVenda=200; 15% = 30; valorFinal = 170.
      expect(venda.descontoVenda).toBe(30);
      expect(venda.valorFinal).toBe(170);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("payload legado: descontoVenda como number puro continua funcionando (retrocompatibilidade)", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          descontoVenda: 25,
          pagamentos: [{ forma: "DINHEIRO", valor: 75 }],
        },
        null,
      );
      expect(venda.descontoVenda).toBe(25);
      expect(venda.valorFinal).toBe(75);
      await fecharConferindoSaldo(caixa.id, 1075);
    });

    it("desconto de 100% (item) zera o subtotal daquela linha, sem ficar negativo", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 1,
              desconto: { tipo: "percentual", valor: 100 },
            },
          ],
          pagamentos: [],
        },
        null,
      );
      expect(venda.itens[0]?.descontoItem).toBe(100);
      expect(venda.itens[0]?.subtotal).toBe(0);
      expect(venda.valorFinal).toBe(0);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("desconto de item acima de 100% é rejeitado", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await expect(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [
              {
                produtoId: produto.produtoId,
                varianteId: produto.varianteId,
                tamanhoId: produto.tamanhoId,
                quantidade: 1,
                desconto: { tipo: "percentual", valor: 101 },
              },
            ],
            pagamentos: [],
          },
          null,
        ),
      ).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("desconto de venda acima de 100% é rejeitado", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await expect(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            descontoVenda: { tipo: "percentual", valor: 101 },
            pagamentos: [],
          },
          null,
        ),
      ).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("desconto monetário de item maior que a base (preço praticado × quantidade) é rejeitado", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await expect(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [
              {
                produtoId: produto.produtoId,
                varianteId: produto.varianteId,
                tamanhoId: produto.tamanhoId,
                quantidade: 1,
                desconto: { tipo: "valor", valor: 101 },
              },
            ],
            pagamentos: [],
          },
          null,
        ),
      ).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("desconto monetário da venda maior que o subtotal é rejeitado", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await expect(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            descontoVenda: { tipo: "valor", valor: 101 },
            pagamentos: [],
          },
          null,
        ),
      ).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("desconto de item negativo é rejeitado", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await expect(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [
              {
                produtoId: produto.produtoId,
                varianteId: produto.varianteId,
                tamanhoId: produto.tamanhoId,
                quantidade: 1,
                desconto: { tipo: "valor", valor: -10 },
              },
            ],
            pagamentos: [],
          },
          null,
        ),
      ).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("desconto da venda negativo é rejeitado", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await expect(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            descontoVenda: { tipo: "valor", valor: -1 },
            pagamentos: [],
          },
          null,
        ),
      ).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("desconto por item + desconto da venda combinados: aplica na ordem correta (item primeiro, depois venda)", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 2,
              desconto: { tipo: "percentual", valor: 10 },
            },
          ],
          // base do item = 100×2=200; desconto item 10% = 20; subtotalItem = 180.
          // subtotalVenda = 180; desconto venda 10% = 18; valorFinal = 162.
          descontoVenda: { tipo: "percentual", valor: 10 },
          pagamentos: [{ forma: "FIADO", valor: 162 }],
        },
        null,
      );
      expect(venda.itens[0]?.descontoItem).toBe(20);
      expect(venda.itens[0]?.subtotal).toBe(180);
      expect(venda.descontoVenda).toBe(18);
      expect(venda.valorFinal).toBe(162);
      expect(venda.descontoTotal).toBe(38); // 20 (item) + 18 (venda), sem promoção
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("múltiplos itens com descontos diferentes: cada um calculado independentemente", async () => {
      const produtoA = await criarProdutoComEstoque(100, 5);
      const produtoB = await criarProdutoComEstoque(50, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produtoA.produtoId,
              varianteId: produtoA.varianteId,
              tamanhoId: produtoA.tamanhoId,
              quantidade: 1,
              desconto: { tipo: "percentual", valor: 20 },
            },
            {
              produtoId: produtoB.produtoId,
              varianteId: produtoB.varianteId,
              tamanhoId: produtoB.tamanhoId,
              quantidade: 2,
              desconto: { tipo: "valor", valor: 10 },
            },
          ],
          pagamentos: [{ forma: "FIADO", valor: 170 }],
        },
        null,
      );
      const itemA = venda.itens.find((item) => item.produtoId === produtoA.produtoId)!;
      const itemB = venda.itens.find((item) => item.produtoId === produtoB.produtoId)!;
      expect(itemA.descontoItem).toBe(20); // 100 × 20%
      expect(itemA.subtotal).toBe(80);
      expect(itemB.descontoItem).toBe(10); // valor fixo sobre a base 100 (50×2)
      expect(itemB.subtotal).toBe(90);
      expect(venda.valorFinal).toBe(170); // 80 + 90
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("ignora valorFinal forjado no payload e recalcula do zero (backend é a autoridade)", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const dadosForjados = {
        clienteId: cliente.id,
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "FIADO", valor: 100 }],
        valorFinal: 999999,
        subtotal: 999999,
      } as unknown as DadosCriarVenda;

      const venda = await service.criar(dadosForjados, null);
      expect(venda.valorFinal).toBe(100);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("arredondamento determinístico: percentual com dízima resulta em 2 casas decimais, sem resíduo negativo", async () => {
      const produto = await criarProdutoComEstoque(10, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 3,
              desconto: { tipo: "percentual", valor: 33.33 },
            },
          ],
          pagamentos: [{ forma: "FIADO", valor: 20 }],
        },
        null,
      );
      // base = 10×3 = 30; 33,33% de 30 = 9,999 → arredonda para 10.
      expect(venda.itens[0]?.descontoItem).toBe(10);
      expect(Number.isInteger(venda.itens[0]!.descontoItem * 100)).toBe(true); // no máximo 2 casas decimais
      expect(venda.itens[0]!.subtotal).toBeGreaterThanOrEqual(0);
      expect(venda.valorFinal).toBeGreaterThanOrEqual(0);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("Etapa 18.17 — arredondamento de meio-centavo exato usa Math.round (arredondarMoeda), nunca Number(toFixed(2))", async () => {
      // base = 100 (preço × quantidade); 0,015% de 100 = 0,015 exatamente —
      // Number((0.015).toFixed(2)) daria 0.01, divergindo de arredondarMoeda
      // (produtos/utils/precos.util.ts), que dá 0.02. Mesma classe de bug já
      // corrigida em caixas/dinheiro.util.ts na Etapa 18.16.
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 1,
              desconto: { tipo: "percentual", valor: 0.015 },
            },
          ],
          pagamentos: [{ forma: "FIADO", valor: 99.98 }],
        },
        null,
      );
      expect(venda.itens[0]?.descontoItem).toBe(0.02);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("snapshot: descontoItem persiste no documento e é recuperável via obterPorId", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 1,
              desconto: { tipo: "valor", valor: 12 },
            },
          ],
          pagamentos: [{ forma: "FIADO", valor: 88 }],
        },
        null,
      );

      const recarregada = await service.obterPorId(venda.id);
      expect(recarregada.itens[0]?.descontoItem).toBe(12);
      expect(recarregada.itens[0]?.subtotal).toBe(88);
      await fecharConferindoSaldo(caixa.id, 1000);
    });
  });

  describe("modalidade de pagamento, adquirente e parcelamento (Etapa 10.4)", () => {
    describe("modalidades", () => {
      it("dinheiro válido", async () => {
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
          },
          null,
        );
        expect(venda.status).toBe("concluida");
        expect(venda.pagamentos[0]?.modalidade).toBe("dinheiro");
        await fecharConferindoSaldo(caixa.id, 1100);
      });

      it("pix válido", async () => {
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "PIX", valor: 100 }],
          },
          null,
        );
        expect(venda.pagamentos[0]?.modalidade).toBe("pix");
        await fecharConferindoSaldo(caixa.id, 1100);
      });

      it("débito válido", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.99 }] });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, valor: 100 }],
          },
          null,
        );
        expect(venda.pagamentos[0]?.modalidade).toBe("debito");
        await fecharConferindoSaldo(caixa.id, 1100);
      });

      it("crédito válido", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 3, percentual: 5.19 }] });
        const produto = await criarProdutoComEstoque(300, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3, valor: 300 }],
          },
          null,
        );
        expect(venda.pagamentos[0]?.modalidade).toBe("credito");
        expect(venda.pagamentos[0]?.parcelas).toBe(3);
        await fecharConferindoSaldo(caixa.id, 1300);
      });

      it("modalidade inválida é rejeitada (nunca confia no que o cliente enviou)", async () => {
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        await expect(
          service.criar(
            {
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
              pagamentos: [{ forma: "BOLETO", valor: 100 }],
            },
            null,
          ),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });
    });

    describe("adquirente", () => {
      it("débito sem adquirenteId é rejeitado", async () => {
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        await expect(
          service.criar(
            {
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
              pagamentos: [{ forma: "CARTAO_DE_DEBITO", valor: 100 }],
            },
            null,
          ),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("crédito sem adquirenteId é rejeitado", async () => {
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        await expect(
          service.criar(
            {
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
              pagamentos: [{ forma: "CARTAO_DE_CREDITO", parcelas: 1, valor: 100 }],
            },
            null,
          ),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("adquirente inexistente → NOT_FOUND", async () => {
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        await expect(
          service.criar(
            {
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
              pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: "65f1a2b3c4d5e6f7a8b9c0d1", valor: 100 }],
            },
            null,
          ),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("adquirente inativa → VALIDATION_ERROR", async () => {
        const adquirente = await criarAdquirente({
          ativo: false,
          tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.99 }],
        });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        await expect(
          service.criar(
            {
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
              pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, valor: 100 }],
            },
            null,
          ),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("dinheiro com adquirenteId é rejeitado", async () => {
        const adquirente = await criarAdquirente();
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        await expect(
          service.criar(
            {
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
              pagamentos: [{ forma: "DINHEIRO", adquirenteId: adquirente.id, valor: 100 }],
            },
            null,
          ),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("Item 4 — pix com adquirenteId é ACEITO e registra a tarifa PIX dela (isenta por padrão); bandeira no PIX é recusada", async () => {
        const adquirente = await criarAdquirente();
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const base = {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        };

        await expect(service.criar({ ...base, pagamentos: [{ forma: "PIX", adquirenteId: adquirente.id, bandeira: "VISA", valor: 100 }] }, null)).rejects.toThrow(
          ApiException,
        );
        const venda = await service.criar({ ...base, pagamentos: [{ forma: "PIX", adquirenteId: adquirente.id, valor: 100 }] }, null);
        expect(venda.pagamentos[0]?.adquirenteId).toBe(adquirente.id);
        expect(venda.pagamentos[0]?.tarifaAplicada).toMatchObject({ modalidade: "pix", tipoTarifa: "ISENTO", valorTarifa: 0, valorLiquido: 100, responsavel: "LOJA" });
        await fecharConferindoSaldo(caixa.id, 1100);
      });
    });

    describe("débito", () => {
      it("débito 1x válido", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.99 }] });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, parcelas: 1, valor: 100 }],
          },
          null,
        );
        expect(venda.pagamentos[0]?.parcelas).toBe(1);
        await fecharConferindoSaldo(caixa.id, 1100);
      });

      it("débito 2x é rejeitado (débito é sempre 1x)", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.99 }] });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        await expect(
          service.criar(
            {
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
              pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, parcelas: 2, valor: 100 }],
            },
            null,
          ),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("débito sem tarifa configurada para esta adquirente é rejeitado", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        await expect(
          service.criar(
            {
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
              pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, valor: 100 }],
            },
            null,
          ),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });
    });

    describe("crédito", () => {
      it("crédito sem parcelas é rejeitado", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        await expect(
          service.criar(
            {
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
              pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, valor: 100 }],
            },
            null,
          ),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("crédito 0x é rejeitado", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        await expect(
          service.criar(
            {
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
              pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 0, valor: 100 }],
            },
            null,
          ),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("crédito 25x é rejeitado", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        await expect(
          service.criar(
            {
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
              pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 25, valor: 100 }],
            },
            null,
          ),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("crédito 1x válido se configurado", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 100 }],
          },
          null,
        );
        expect(venda.pagamentos[0]?.parcelas).toBe(1);
        await fecharConferindoSaldo(caixa.id, 1100);
      });

      it("crédito 6x válido se configurado", async () => {
        const adquirente = await criarAdquirente({
          tabelaTarifas: [
            { modalidade: "credito", parcelas: 1, percentual: 3.49 },
            { modalidade: "credito", parcelas: 6, percentual: 6.99 },
          ],
        });
        const produto = await criarProdutoComEstoque(300, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            // Item 4 — acima de 3x o cliente paga o acréscimo (gross-up de 6,99% sobre 300 = 322,55), confirmado.
            pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 6, valor: 300, valorCobradoConfirmado: 322.55 }],
          },
          null,
        );
        expect(venda.pagamentos[0]?.parcelas).toBe(6);
        expect(venda.pagamentos[0]?.valor).toBe(300);
        expect(venda.pagamentos[0]?.tarifaAplicada).toMatchObject({ valorOriginal: 300, acrescimo: 22.55, valorCobrado: 322.55, responsavel: "CLIENTE" });
        await fecharConferindoSaldo(caixa.id, 1300);
      });

      it("crédito 5x é rejeitado se NÃO configurado (mesmo dentro do intervalo 1–12 — a configuração é a autoridade)", async () => {
        const adquirente = await criarAdquirente({
          tabelaTarifas: [
            { modalidade: "credito", parcelas: 1, percentual: 3.49 },
            { modalidade: "credito", parcelas: 2, percentual: 4.49 },
            { modalidade: "credito", parcelas: 3, percentual: 5.19 },
            { modalidade: "credito", parcelas: 6, percentual: 6.99 },
          ],
        });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        await expect(
          service.criar(
            {
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
              pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 5, valor: 100 }],
            },
            null,
          ),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("Item 4 — crédito 12x (teto) válido se configurado, com gross-up; 13x é recusado", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 12, percentual: 15.99 }] });
        const produto = await criarProdutoComEstoque(2400, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const base = {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        };

        await expect(
          service.criar({ ...base, pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 13, valor: 2400 }] }, null),
        ).rejects.toThrow(ApiException);
        const venda = await service.criar(
          { ...base, pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 12, valor: 2400, valorCobradoConfirmado: 2856.8 }] },
          null,
        );
        expect(venda.pagamentos[0]?.parcelas).toBe(12);
        expect(venda.pagamentos[0]?.tarifaAplicada).toMatchObject({ valorCobrado: 2856.8, valorTarifa: 456.8, valorLiquido: 2400 });
        await fecharConferindoSaldo(caixa.id, 3400);
      });
    });

    describe("múltiplos pagamentos", () => {
      it("PIX + crédito", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 2, percentual: 4.49 }] });
        const produto = await criarProdutoComEstoque(300, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [
              { forma: "PIX", valor: 100 },
              { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 2, valor: 200 },
            ],
          },
          null,
        );
        expect(venda.valorPago).toBe(300);
        expect(venda.status).toBe("concluida");
        await fecharConferindoSaldo(caixa.id, 1300);
      });

      it("dinheiro + débito", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.99 }] });
        const produto = await criarProdutoComEstoque(300, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [
              { forma: "DINHEIRO", valor: 150 },
              { forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, valor: 150 },
            ],
          },
          null,
        );
        expect(venda.valorPago).toBe(300);
        await fecharConferindoSaldo(caixa.id, 1300);
      });

      it("crédito + crédito com adquirentes diferentes", async () => {
        const adquirenteA = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
        const adquirenteB = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 3, percentual: 5.19 }] });
        const produto = await criarProdutoComEstoque(300, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [
              { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirenteA.id, parcelas: 1, valor: 100 },
              { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirenteB.id, parcelas: 3, valor: 200 },
            ],
          },
          null,
        );
        expect(venda.pagamentos[0]?.adquirenteId).toBe(adquirenteA.id);
        expect(venda.pagamentos[1]?.adquirenteId).toBe(adquirenteB.id);
        expect(venda.valorPago).toBe(300);
        await fecharConferindoSaldo(caixa.id, 1300);
      });

      it("soma dos pagamentos com formas diferentes (DINHEIRO + CARTAO_DE_CREDITO): a modalidade de cada linha decorre da forma", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
        const produto = await criarProdutoComEstoque(300, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [
              { forma: "DINHEIRO", valor: 100 },
              { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 200 },
            ],
          },
          null,
        );
        expect(venda.valorPago).toBe(300);
        expect(venda.pagamentos[0]?.modalidade).toBe("dinheiro");
        expect(venda.pagamentos[1]?.modalidade).toBe("credito");
        await fecharConferindoSaldo(caixa.id, 1300);
      });
    });

    describe("compatibilidade", () => {
      it("DINHEIRO: a modalidade decorre da forma, sem adquirente", async () => {
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 100, parcelas: 1 }],
          },
          null,
        );
        expect(venda.status).toBe("concluida");
        expect(venda.pagamentos[0]?.modalidade).toBe("dinheiro");
        expect(venda.pagamentos[0]?.adquirenteId).toBeNull();
        await fecharConferindoSaldo(caixa.id, 1100);
      });

      it("PIX sem nenhum campo além de forma e valor funciona ponta a ponta", async () => {
        const produto = await criarProdutoComEstoque(200, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "PIX", valor: 200 }],
          },
          null,
        );
        expect(venda.valorFinal).toBe(200);
        expect(venda.status).toBe("concluida");
        await fecharConferindoSaldo(caixa.id, 1200);
      });

      it("descontos da Etapa 10.3 continuam funcionando junto com pagamento estruturado", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.99 }] });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [
              {
                produtoId: produto.produtoId,
                varianteId: produto.varianteId,
                tamanhoId: produto.tamanhoId,
                quantidade: 1,
                desconto: { tipo: "percentual", valor: 10 },
              },
            ],
            pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, valor: 90 }],
          },
          null,
        );
        expect(venda.itens[0]?.descontoItem).toBe(10);
        expect(venda.valorFinal).toBe(90);
        expect(venda.valorPago).toBe(90);
        await fecharConferindoSaldo(caixa.id, 1090);
      });

      it("idempotência continua funcionando com pagamento estruturado", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const chave = `venda-modalidade-idem-${Date.now()}`;

        const dados: DadosCriarVenda = {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 100 }],
          idempotencyKey: chave,
        };
        const primeira = await service.criar(dados, null);
        const segunda = await service.criar(dados, null);
        expect(segunda.id).toBe(primeira.id);
        await fecharConferindoSaldo(caixa.id, 1100);
      });

      it("estoque continua protegido contra concorrência com pagamento estruturado", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
        const produto = await criarProdutoComEstoque(100, 1);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const item = { produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 };
        const pagamentos: DadosCriarVenda["pagamentos"] = [
          { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 100 },
        ];
        const resultados = await Promise.allSettled([
          service.criar({ vendedorId: vendedor.id, caixaId: caixa.id, itens: [item], pagamentos }, null),
          service.criar({ vendedorId: vendedor.id, caixaId: caixa.id, itens: [item], pagamentos }, null),
        ]);

        const sucesso = resultados.filter((r) => r.status === "fulfilled");
        expect(sucesso).toHaveLength(1);

        const atualizado = await produtosService.obterPorId(produto.produtoId);
        const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
        expect(tamanho.quantidade).toBe(0);
        await fecharConferindoSaldo(caixa.id, 1100);
      });
    });

    describe("persistência", () => {
      it("modalidade, adquirenteId e parcelas são persistidos e recuperáveis via obterPorId", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 3, percentual: 5.49 }] });
        const produto = await criarProdutoComEstoque(400, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3, valor: 400 }],
          },
          null,
        );

        const recarregada = await service.obterPorId(venda.id);
        expect(recarregada.pagamentos[0]?.modalidade).toBe("credito");
        expect(recarregada.pagamentos[0]?.adquirenteId).toBe(adquirente.id);
        expect(recarregada.pagamentos[0]?.parcelas).toBe(3);
        await fecharConferindoSaldo(caixa.id, 1400);
      });

      // As duas linhas abaixo eram testes de FRONTEIRA da Etapa 10.4 ("nenhum
      // tarifaAplicada/valorLiquido é criado NESTA etapa") — a Etapa 10.5,
      // implementada agora, tem como objetivo EXATAMENTE cruzar essa
      // fronteira (CONFLITO reportado no relatório desta etapa). Atualizados
      // para afirmar o comportamento novo, correto, em vez de removidos.
      it("tarifaAplicada é criado dentro do pagamento estruturado (Etapa 10.5)", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 100 }],
          },
          null,
        );
        expect(venda.pagamentos[0]?.tarifaAplicada).not.toBeNull();
        expect(venda.pagamentos[0]?.tarifaAplicada?.adquirenteId).toBe(adquirente.id);
        expect(venda.pagamentos[0]?.tarifaAplicada?.adquirenteNome).toBe(adquirente.nome);
        expect(venda.pagamentos[0]?.tarifaAplicada?.percentual).toBe(3.49);
        await fecharConferindoSaldo(caixa.id, 1100);
      });

      it("valorLiquido só existe DENTRO de tarifaAplicada — nunca como campo solto no pagamento — e nunca reduz valorPago", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 100 }],
          },
          null,
        );
        // Nenhum campo `valorLiquido` solto no pagamento — só existe aninhado em `tarifaAplicada` (seção 15 do pedido: não inventar campos além do contrato).
        expect((venda.pagamentos[0] as unknown as Record<string, unknown>)["valorLiquido"]).toBeUndefined();
        expect(venda.pagamentos[0]?.tarifaAplicada?.valorLiquido).toBe(96.51);
        // Valor pago pelo cliente continua sendo o BRUTO — tarifa nunca reduz o que o cliente pagou (seção 1 do pedido).
        expect(venda.valorPago).toBe(100);
        expect(venda.pagamentos[0]?.valor).toBe(100);
        await fecharConferindoSaldo(caixa.id, 1100);
      });
    });
  });

  describe("cálculo de tarifa e valor líquido (Etapa 10.5)", () => {
    it("A. crédito 1x: R$100 a 3,49% → tarifa R$3,49, líquido R$96,51", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 100 }],
        },
        null,
      );
      const tarifa = venda.pagamentos[0]?.tarifaAplicada;
      expect(tarifa?.valorTarifa).toBe(3.49);
      expect(tarifa?.valorLiquido).toBe(96.51);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("B. crédito 3x (loja absorve): configurado a 5%, R$300 → tarifa R$15, líquido R$285", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 3, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3, valor: 300 }],
        },
        null,
      );
      const tarifa = venda.pagamentos[0]?.tarifaAplicada;
      expect(tarifa?.percentual).toBe(5);
      expect(tarifa?.valorTarifa).toBe(15);
      expect(tarifa?.valorLiquido).toBe(285);
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("C. crédito 12x usa a tarifa de 12x, nunca a de 1x", async () => {
      const adquirente = await criarAdquirente({
        tabelaTarifas: [
          { modalidade: "credito", parcelas: 1, percentual: 3.49 },
          { modalidade: "credito", parcelas: 12, percentual: 7.99 },
        ],
      });
      const produto = await criarProdutoComEstoque(1200, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          // Item 4 — 12x: gross-up de 7,99% sobre 1200 = 1304,21 (confirmado pelo operador).
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 12, valor: 1200, valorCobradoConfirmado: 1304.21 }],
        },
        null,
      );
      const tarifa = venda.pagamentos[0]?.tarifaAplicada;
      expect(tarifa?.percentual).toBe(7.99);
      expect(tarifa?.percentual).not.toBe(3.49);
      expect(tarifa?.valorTarifa).toBe(104.21); // 1304,21 × 7,99% = 104,21 — sobre o total cobrado, nunca sobre os 1200
      expect(tarifa?.valorLiquido).toBe(1200);
      await fecharConferindoSaldo(caixa.id, 2200);
    });

    it("D. débito: configurado a 1,99%, R$500 → tarifa R$9,95, líquido R$490,05", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.99 }] });
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, valor: 500 }],
        },
        null,
      );
      const tarifa = venda.pagamentos[0]?.tarifaAplicada;
      expect(tarifa?.valorTarifa).toBe(9.95);
      expect(tarifa?.valorLiquido).toBe(490.05);
      await fecharConferindoSaldo(caixa.id, 1500);
    });

    it("E. PIX sem adquirente: snapshot isento SEM_ADQUIRENTE (sem tarifa, sem adquirente fictícia)", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "PIX", valor: 100 }],
        },
        null,
      );
      expect(venda.pagamentos[0]?.tarifaAplicada).toMatchObject({ adquirenteId: null, adquirenteNome: null, modalidade: "pix", origemConfiguracao: "SEM_ADQUIRENTE", tipoTarifa: "ISENTO", valorTarifa: 0, acrescimo: 0 });
      expect(venda.pagamentos[0]?.tarifaAplicada).toMatchObject({ valorBruto: 100, valorLiquido: 100, valorCobrado: 100 });
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("F. Dinheiro: tarifaAplicada é null", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
        },
        null,
      );
      expect(venda.pagamentos[0]?.tarifaAplicada).toBeNull();
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("G. múltiplos pagamentos: PIX sem tarifa, débito e crédito com tarifas PRÓPRIAS — nunca uma tarifa sobre o total combinado", async () => {
      const adquirenteDebito = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 2 }] });
      const adquirenteCredito = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 4 }] });
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [
            { forma: "PIX", valor: 100 },
            { forma: "CARTAO_DE_DEBITO", adquirenteId: adquirenteDebito.id, valor: 100 },
            { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirenteCredito.id, parcelas: 1, valor: 100 },
          ],
        },
        null,
      );
      expect(venda.pagamentos[0]?.tarifaAplicada).toMatchObject({ adquirenteId: null, origemConfiguracao: "SEM_ADQUIRENTE", tipoTarifa: "ISENTO", valorTarifa: 0, acrescimo: 0 }); // PIX
      expect(venda.pagamentos[1]?.tarifaAplicada?.valorBruto).toBe(100); // Débito — base é o PRÓPRIO pagamento (100), não os 300 da venda
      expect(venda.pagamentos[1]?.tarifaAplicada?.valorTarifa).toBe(2);
      expect(venda.pagamentos[2]?.tarifaAplicada?.valorBruto).toBe(100); // Crédito — idem
      expect(venda.pagamentos[2]?.tarifaAplicada?.valorTarifa).toBe(4);
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("H. snapshot histórico: alterar a tabela de tarifas do adquirente NÃO afeta uma venda já criada", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 3, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3, valor: 300 }],
        },
        null,
      );
      expect(venda.pagamentos[0]?.tarifaAplicada?.percentual).toBe(5);

      // Muda a tabela do adquirente DEPOIS da venda já criada.
      await adquirentesService.atualizar(adquirente.id, { tabelaTarifas: [{ modalidade: "credito", parcelas: 3, percentual: 7 }] });

      const vendaRecarregada = await service.obterPorId(venda.id);
      expect(vendaRecarregada.pagamentos[0]?.tarifaAplicada?.percentual).toBe(5); // continua 5%, nunca 7%
      expect(vendaRecarregada.pagamentos[0]?.tarifaAplicada?.valorTarifa).toBe(15); // continua R$15, nunca R$21
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("I. valorPago é sempre a soma dos valores BRUTOS — a tarifa nunca reduz o que o cliente pagou", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 3, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3, valor: 300 }],
        },
        null,
      );
      expect(venda.pagamentos[0]?.valor).toBe(300); // bruto, nunca 285
      expect(venda.valorPago).toBe(300);
      expect(venda.valorFinal).toBe(300);
      expect(venda.status).toBe("concluida");
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("J. valor pendente calculado sobre o bruto: venda R$500, pagamento crédito R$300 (5% tarifa) → pendente R$200", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 300 }, { forma: "FIADO", valor: 200 }],
        },
        null,
      );
      expect(venda.valorPago).toBe(300);
      expect(venda.valorPendente).toBe(200);
      expect(venda.pagamentos[0]?.tarifaAplicada?.valorTarifa).toBe(15);
      expect(venda.pagamentos[0]?.tarifaAplicada?.valorLiquido).toBe(285);
      expect(venda.status).toBe("em_pagamento");
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("K. PIX sem adquirente → snapshot isento SEM_ADQUIRENTE", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "PIX", valor: 100 }],
        },
        null,
      );
      expect(venda.pagamentos[0]?.tarifaAplicada).toMatchObject({ adquirenteId: null, origemConfiguracao: "SEM_ADQUIRENTE", tipoTarifa: "ISENTO", valorTarifa: 0, acrescimo: 0 });
      expect(venda.pagamentos[0]?.modalidade).toBe("pix");
      expect(venda.valorFinal).toBe(100);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("L. precisão decimal: vários valores/percentuais não sofrem truncamento", async () => {
      const casos: { valorBruto: number; percentual: number }[] = [
        { valorBruto: 20.5, percentual: 1.99 },
        { valorBruto: 99.9, percentual: 3.49 },
        { valorBruto: 299.99, percentual: 4.37 },
        { valorBruto: 1000.01, percentual: 5.99 },
      ];

      for (const caso of casos) {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: caso.percentual }] });
        const produto = await criarProdutoComEstoque(caso.valorBruto, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, valor: caso.valorBruto }],
          },
          null,
        );

        const valorTarifaEsperado = Number(((caso.valorBruto * caso.percentual) / 100).toFixed(2));
        const valorLiquidoEsperado = Number((caso.valorBruto - valorTarifaEsperado).toFixed(2));
        const tarifa = venda.pagamentos[0]?.tarifaAplicada;
        expect(tarifa?.valorTarifa).toBe(valorTarifaEsperado);
        expect(tarifa?.valorLiquido).toBe(valorLiquidoEsperado);
        // Nunca truncado (ex.: parseInt/Math.floor produziriam sempre um inteiro).
        expect(Number.isInteger(tarifa!.valorTarifa * 100)).toBe(true); // no máximo 2 casas decimais
        await fecharConferindoSaldo(caixa.id, 1000 + caso.valorBruto);
      }
    });

    it("M. idempotência: retry com a mesma chave devolve a MESMA venda, com o MESMO snapshot de tarifa (sem recálculo divergente)", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const chave = `venda-tarifa-idem-${Date.now()}`;

      const dados: DadosCriarVenda = {
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 100 }],
        idempotencyKey: chave,
      };
      const primeira = await service.criar(dados, null);
      const segunda = await service.criar(dados, null);

      expect(segunda.id).toBe(primeira.id);
      expect(segunda.pagamentos[0]?.tarifaAplicada?.valorTarifa).toBe(primeira.pagamentos[0]?.tarifaAplicada?.valorTarifa);
      expect(segunda.pagamentos[0]?.tarifaAplicada?.percentual).toBe(3.49);

      const total = await connection.collection("vendas").countDocuments({ idempotencyKey: chave });
      expect(total).toBe(1);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("N. concorrência: duas requisições concorrentes disputando a última unidade continuam funcionando com pagamento tarifado", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
      const produto = await criarProdutoComEstoque(100, 1);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const item = { produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 };
      const pagamentos: DadosCriarVenda["pagamentos"] = [
        { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 100 },
      ];
      const resultados = await Promise.allSettled([
        service.criar({ vendedorId: vendedor.id, caixaId: caixa.id, itens: [item], pagamentos }, null),
        service.criar({ vendedorId: vendedor.id, caixaId: caixa.id, itens: [item], pagamentos }, null),
      ]);

      const sucesso = resultados.filter((r) => r.status === "fulfilled");
      expect(sucesso).toHaveLength(1);
      if (sucesso[0]?.status === "fulfilled") {
        expect(sucesso[0].value.pagamentos[0]?.tarifaAplicada?.valorTarifa).toBe(3.49);
      }

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(0);
      await fecharConferindoSaldo(caixa.id, 1100);
    });
  });

  describe("1 movimento de caixa por pagamento (Etapa 10.6)", () => {
    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    it("A. venda com 1 pagamento → 1 movimento", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
        },
        null,
      );
      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos).toHaveLength(1);
      expect(movimentos[0]?.["valor"]).toBe(100);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("B. venda com 2 pagamentos → 2 movimentos", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [
            { forma: "DINHEIRO", valor: 100 },
            { forma: "PIX", valor: 200 },
          ],
        },
        null,
      );
      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos).toHaveLength(2);
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("C. venda com 3 pagamentos → 3 movimentos", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [
            { forma: "DINHEIRO", valor: 100 },
            { forma: "PIX", valor: 100 },
            { forma: "PIX", valor: 100 },
          ],
        },
        null,
      );
      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos).toHaveLength(3);
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("D. PIX + débito + crédito → 3 movimentos independentes, cada um com sua forma/valor corretos", async () => {
      const adquirenteDebito = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 2 }] });
      const adquirenteCredito = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 3, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [
            { forma: "PIX", valor: 200 },
            { forma: "CARTAO_DE_DEBITO", adquirenteId: adquirenteDebito.id, valor: 150 },
            { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirenteCredito.id, parcelas: 3, valor: 150 },
          ],
        },
        null,
      );
      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos).toHaveLength(3);
      const valores = movimentos.map((m) => m["valor"]).sort((a, b) => (a as number) - (b as number));
      expect(valores).toEqual([150, 150, 200]);
      expect(movimentos.every((m) => m["tipo"] === "venda" && m["sentido"] === "entrada")).toBe(true);
      await fecharConferindoSaldo(caixa.id, 1500);
    });

    it("E. crédito parcelado: 1 movimento com o valor BRUTO — parcelas continuam disponíveis via a Venda, não duplicadas no movimento", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 3, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3, valor: 300 }],
        },
        null,
      );
      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos).toHaveLength(1);
      expect(movimentos[0]?.["valor"]).toBe(300); // bruto, nunca 285 (líquido)
      // parcelas continuam recuperáveis via a Venda (snapshot completo) — o movimento não duplica esse dado.
      expect(venda.pagamentos[0]?.parcelas).toBe(3);
      expect(movimentos[0]?.["parcelas"]).toBeUndefined();
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("F. crédito com tarifa: tarifa/valor líquido NÃO alteram o valor do movimento nem valorPago", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 300 }],
        },
        null,
      );
      expect(venda.pagamentos[0]?.tarifaAplicada?.valorLiquido).toBe(285);
      expect(venda.valorPago).toBe(300);

      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos[0]?.["valor"]).toBe(300); // nunca 285

      const detalheCaixa = await caixasService.obterDetalhe(caixa.id);
      expect(detalheCaixa.resumo.totalVendas).toBe(300); // nunca 285
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("G. pagamento parcial: só o valor efetivamente recebido gera movimento — nenhum movimento do saldo pendente", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "PIX", valor: 200 }, { forma: "FIADO", valor: 300 }],
        },
        null,
      );
      expect(venda.valorPago).toBe(200);
      expect(venda.valorPendente).toBe(300);

      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos).toHaveLength(1);
      expect(movimentos[0]?.["valor"]).toBe(200);
      const somaMovimentos = movimentos.reduce((total, m) => total + (m["valor"] as number), 0);
      expect(somaMovimentos).toBe(200); // nunca 500, nunca 300
      await fecharConferindoSaldo(caixa.id, 1200);
    });

    it("H. múltiplos pagamentos + saldo pendente: N movimentos, nenhum do saldo pendente", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [
            { forma: "DINHEIRO", valor: 100 },
            { forma: "PIX", valor: 150 },
            { forma: "FIADO", valor: 250 },
          ],
        },
        null,
      );
      expect(venda.valorPago).toBe(250);
      expect(venda.valorPendente).toBe(250);

      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos).toHaveLength(2);
      const soma = movimentos.reduce((total, m) => total + (m["valor"] as number), 0);
      expect(soma).toBe(250); // exatamente o pago; o pendente nunca vira movimento
      await fecharConferindoSaldo(caixa.id, 1250);
    });

    it("I. venda com DINHEIRO + PIX: cada pagamento gera seu movimento com o código da forma", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [
            { forma: "DINHEIRO", valor: 150 },
            { forma: "PIX", valor: 150 },
          ],
        },
        null,
      );
      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos).toHaveLength(2);
      const formas = movimentos.map((m) => m["formaPagamento"]).sort();
      expect(formas).toEqual(["DINHEIRO", "PIX"]);
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("J. retry com a mesma idempotencyKey (múltiplos pagamentos): nenhuma venda duplicada, movimentos permanecem os mesmos N", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const chave = `venda-caixa-retry-${Date.now()}`;

      const dados: DadosCriarVenda = {
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [
          { forma: "DINHEIRO", valor: 100 },
          { forma: "PIX", valor: 200 },
        ],
        idempotencyKey: chave,
      };

      const primeira = await service.criar(dados, null);
      const movimentosAntes = await movimentosDaVenda(primeira.id);
      expect(movimentosAntes).toHaveLength(2);

      const segunda = await service.criar(dados, null);
      expect(segunda.id).toBe(primeira.id);

      const totalVendas = await connection.collection("vendas").countDocuments({ idempotencyKey: chave });
      expect(totalVendas).toBe(1);

      const movimentosDepois = await movimentosDaVenda(primeira.id);
      expect(movimentosDepois).toHaveLength(2); // não duplicou
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("K. retry após venda criada mas com movimentos INCOMPLETOS: recria só o que falta, nunca duplica o que já existe", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const chave = `venda-caixa-incompleto-${Date.now()}`;

      const dados: DadosCriarVenda = {
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [
          { forma: "DINHEIRO", valor: 100 },
          { forma: "PIX", valor: 200 },
        ],
        idempotencyKey: chave,
      };

      const venda = await service.criar(dados, null);
      const movimentosOriginais = await movimentosDaVenda(venda.id);
      expect(movimentosOriginais).toHaveLength(2);

      // Simula "processo morreu antes de criar todos os movimentos": apaga
      // manualmente o movimento do pagamento de índice 1 (PIX, R$200),
      // mantendo o de índice 0 (Dinheiro, R$100) intacto.
      const movimentoPix = movimentosOriginais.find((m) => m["formaPagamento"] === "PIX")!;
      await connection.collection("movimentos_caixa").deleteOne({ _id: movimentoPix["_id"] });
      const apagouSoUm = await movimentosDaVenda(venda.id);
      expect(apagouSoUm).toHaveLength(1);

      // Retry com a MESMA idempotencyKey: a venda já existe (não recria),
      // mas o movimento faltante deve ser recriado; o existente não duplica.
      const retry = await service.criar(dados, null);
      expect(retry.id).toBe(venda.id);

      const movimentosFinais = await movimentosDaVenda(venda.id);
      expect(movimentosFinais).toHaveLength(2); // recriou o que faltava
      const formas = movimentosFinais.map((m) => m["formaPagamento"]).sort();
      expect(formas).toEqual(["DINHEIRO", "PIX"]);
      const somaFinal = movimentosFinais.reduce((total, m) => total + (m["valor"] as number), 0);
      expect(somaFinal).toBe(300);

      // O movimento de Dinheiro original NUNCA foi duplicado (mesmo _id de antes).
      const movimentoDinheiroOriginalId = String(movimentosOriginais.find((m) => m["formaPagamento"] === "DINHEIRO")!["_id"]);
      const movimentosDinheiro = movimentosFinais.filter((m) => m["formaPagamento"] === "DINHEIRO");
      expect(movimentosDinheiro).toHaveLength(1);
      expect(String(movimentosDinheiro[0]!["_id"])).toBe(movimentoDinheiroOriginalId);

      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("L. concorrência real: duas chamadas concorrentes registrando o MESMO pagamento (mesma idempotencyKey) resultam em exatamente 1 movimento", async () => {
      await criarProdutoComEstoque(100, 5);
      const caixa = await abrirCaixa();
      const chaveMovimento = `venda-concorrencia-caixa-${Date.now()}:pagamento:0`;

      // Simula duas requisições genuinamente concorrentes chegando ao mesmo
      // ponto de registro de caixa (ex.: dois processos/instâncias, onde a
      // deduplicação em memória de `VendasService.criar` não ajudaria) —
      // exercita diretamente `CaixasService.registrarMovimentoDeVenda`, o
      // MESMO método que `garantirMovimentosDeCaixa` chama por pagamento.
      const criarMovimento = () =>
        caixasService.registrarMovimentoDeVenda({
          caixaId: caixa.id,
          tipo: "venda",
          descricao: "Venda concorrência · Dinheiro",
          referencia: "REF-CONCORRENCIA",
          vendaId: "venda-fake-concorrencia",
          vendaCodigo: "VENDA-FAKE",
          formaPagamento: "DINHEIRO",
          valor: 100,
          observacao: "",
          idempotencyKey: chaveMovimento,
        });

      await Promise.all([criarMovimento(), criarMovimento()]);

      const movimentos = await connection.collection("movimentos_caixa").find({ idempotencyKey: chaveMovimento }).toArray();
      expect(movimentos).toHaveLength(1);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("M. resumo do caixa continua somando corretamente todos os movimentos de uma venda multi-pagamento", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [
            { forma: "DINHEIRO", valor: 100 },
            { forma: "PIX", valor: 200 },
            { forma: "PIX", valor: 200 },
          ],
        },
        null,
      );
      const detalheCaixa = await caixasService.obterDetalhe(caixa.id);
      expect(detalheCaixa.resumo.totalVendas).toBe(500);
      expect(detalheCaixa.resumo.saldoEsperado).toBe(1500);
      expect(detalheCaixa.resumo.quantidadeMovimentacoes).toBe(3);
      expect(detalheCaixa.resumo.quantidadeVendas).toBe(1); // 3 movimentos, mas 1 única venda (dedupe por vendaId)
      await fecharConferindoSaldo(caixa.id, 1500);
    });

    it("N. listagem de movimentos do caixa exibe os múltiplos movimentos da mesma venda corretamente", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [
            { forma: "DINHEIRO", valor: 100 },
            { forma: "PIX", valor: 200 },
          ],
        },
        null,
      );

      const listagem = await caixasService.listarMovimentos(caixa.id, { tipo: [], ordem: "desc", page: 1, limit: 20 });
      const daVenda = listagem.data.filter((m) => m.vendaId === venda.id);
      expect(daVenda).toHaveLength(2);
      expect(listagem.meta.total).toBeGreaterThanOrEqual(2);
      await fecharConferindoSaldo(caixa.id, 1300);
    });
  });

  describe("integração com Caixa: somente o valor recebido entra", () => {
    it("registra no caixa só o valor pago, não o valor total da venda", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 200 }, { forma: "FIADO", valor: 300 }],
        },
        null,
      );

      const detalheCaixa = await caixasService.obterDetalhe(caixa.id);
      expect(detalheCaixa.resumo.totalVendas).toBe(200);
      expect(detalheCaixa.resumo.saldoEsperado).toBe(1200);
      await fecharConferindoSaldo(caixa.id, 1200);
    });

    it("venda sem nenhum pagamento no ato não lança nada no caixa", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "FIADO", valor: 100 }],
        },
        null,
      );

      const detalheCaixa = await caixasService.obterDetalhe(caixa.id);
      expect(detalheCaixa.resumo.totalVendas).toBe(0);
      expect(detalheCaixa.resumo.saldoEsperado).toBe(1000);
      await fecharConferindoSaldo(caixa.id, 1000);
    });
  });

  describe("integração com Cliente/Vendedor: agregados", () => {
    it("incrementa compras/totalComprado/ultimaCompra do cliente e vendas/totalVendido/ultimaVenda do vendedor", async () => {
      const produto = await criarProdutoComEstoque(150, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 150 }],
        },
        null,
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

    it("EM_PAGAMENTO também conta nos agregados (só cancelada não conta)", async () => {
      const produto = await criarProdutoComEstoque(150, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 50 }, { forma: "FIADO", valor: 100 }],
        },
        null,
      );

      const vendedorAtualizado = await vendedoresService.obterPorId(vendedor.id);
      expect(vendedorAtualizado.vendas).toBe(1);
      expect(vendedorAtualizado.totalVendido).toBe(150);
      await fecharConferindoSaldo(caixa.id, 1050);
    });
  });

  describe("baixa de parcela", () => {
    it("baixa a parcela, zera o pendente, marca CONCLUIDA e lança o recebimento no caixa", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
        },
        null,
      );
      expect(venda.status).toBe("em_pagamento");
      const parcelaId = String(venda.parcelas[0]!._id);

      const atualizada = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "PIX" });
      expect(atualizada.status).toBe("concluida");
      expect(atualizada.valorPendente).toBe(0);
      expect(atualizada.parcelas.filter((parcela) => parcela.pagoEm).length).toBe(1);

      const detalheCaixa = await caixasService.obterDetalhe(caixa.id);
      // Etapa 18.2 — o Caixa não distingue mais "venda à vista" de "recebimento
      // de parcela": os 100 do ato + os 200 da baixa da parcela são ambos
      // `tipo: "venda"`, somados em `totalVendas`.
      expect(detalheCaixa.resumo.totalVendas).toBe(300);
      expect(detalheCaixa.resumo).not.toHaveProperty("recebimentos"); // Fase 8.6 (C-06)
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("rejeita baixar uma parcela já paga", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
        },
        null,
      );
      const parcelaId = String(venda.parcelas[0]!._id);
      await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO" });
      await expect(service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO" })).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("lança NOT_FOUND para parcela inexistente", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
        },
        null,
      );
      await expect(service.baixarParcela(venda.id, "65f1a2b3c4d5e6f7a8b9c0d1", { formaPagamento: "DINHEIRO" })).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1100);
    });
  });

  describe("cancelamento e devolução", () => {
    it("cancelamento integral devolve o estoque, reverte agregados e lança saída no caixa limitada ao recebido", async () => {
      const produto = await criarProdutoComEstoque(200, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 400 }],
        },
        null,
      );

      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Desistência do cliente" }, "admin-teste");
      expect(cancelada.status).toBe("cancelada");
      expect(cancelada.valorDevolvido).toBe(400);
      expect(cancelada.cancelamentos[0]?.tipo).toBe("integral");

      const produtoAtualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = produtoAtualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(5);

      const clienteAtualizado = await clientesService.obterPorId(cliente.id);
      expect(clienteAtualizado.compras).toBe(0);
      expect(clienteAtualizado.totalComprado).toBe(0);
      expect(clienteAtualizado.ultimaCompra).toBeNull();

      const vendedorAtualizado = await vendedoresService.obterPorId(vendedor.id);
      expect(vendedorAtualizado.vendas).toBe(0);
      expect(vendedorAtualizado.totalVendido).toBe(0);

      const detalheCaixa = await caixasService.obterDetalhe(caixa.id);
      expect(detalheCaixa.resumo.devolucoes).toBe(400);
      expect(detalheCaixa.resumo.saldoEsperado).toBe(1000);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("cancelamento nunca devolve ao caixa mais do que foi recebido", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 50 }, { forma: "FIADO", valor: 250 }],
        },
        null,
      );
      expect(venda.status).toBe("em_pagamento");

      await service.cancelar(venda.id, { tipo: "integral", motivo: "Cancelado antes de pagar tudo" }, null);

      const detalheCaixa = await caixasService.obterDetalhe(caixa.id);
      // Recebeu 50 (entrada "venda") e devolve no máximo 50 (nunca 300).
      expect(detalheCaixa.resumo.totalVendas).toBe(50);
      expect(detalheCaixa.resumo.devolucoes).toBe(50);
      expect(detalheCaixa.resumo.saldoEsperado).toBe(1000);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("devolução parcial devolve só o item solicitado, mantém a venda ativa e não mexe nos agregados", async () => {
      const produtoA = await criarProdutoComEstoque(100, 5);
      const produtoB = await criarProdutoComEstoque(50, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            { produtoId: produtoA.produtoId, varianteId: produtoA.varianteId, tamanhoId: produtoA.tamanhoId, quantidade: 1 },
            { produtoId: produtoB.produtoId, varianteId: produtoB.varianteId, tamanhoId: produtoB.tamanhoId, quantidade: 1 },
          ],
          // Pagamento PARCIAL de propósito: a venda precisa continuar
          // EM_PAGAMENTO para provar que uma devolução parcial (que não
          // devolve TODOS os itens) não muda o status por si só.
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 50 }],
        },
        null,
      );
      expect(venda.status).toBe("em_pagamento");
      const itemDevolvidoId = String(venda.itens[1]!._id);

      const devolvida = await service.cancelar(venda.id, { tipo: "parcial", motivo: "Item errado", itens: [{ itemId: itemDevolvidoId, quantidade: 1 }] }, null);
      expect(devolvida.status).toBe("em_pagamento");
      expect(devolvida.valorDevolvido).toBe(50);

      const produtoBAtualizado = await produtosService.obterPorId(produtoB.produtoId);
      const tamanhoB = produtoBAtualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produtoB.tamanhoId)!;
      expect(tamanhoB.quantidade).toBe(5);

      const vendedorAtualizado = await vendedoresService.obterPorId(vendedor.id);
      expect(vendedorAtualizado.vendas).toBe(1);
      expect(vendedorAtualizado.totalVendido).toBe(150);
      // Recebeu 100 (venda) e devolveu 50 (devolução parcial, limitado ao pago) → saldo 1000 + 100 - 50.
      await fecharConferindoSaldo(caixa.id, 1050);
    });

    it("rejeita cancelar uma venda já cancelada", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
        },
        null,
      );
      await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste" }, null);
      await expect(service.cancelar(venda.id, { tipo: "integral", motivo: "De novo" }, null)).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1000);
    });
  });

  describe("consulta: listar, obter, estatísticas", () => {
    it("busca por código encontra a venda", async () => {
      const produto = await criarProdutoComEstoque(120, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 120 }],
        },
        null,
      );
      const resultado = await service.listar(queryPadrao({ busca: venda.codigo }));
      expect(resultado.data).toHaveLength(1);
      await fecharConferindoSaldo(caixa.id, 1120);
    });

    it("filtro status=concluida e facet de vendedor funcionam", async () => {
      const produto = await criarProdutoComEstoque(120, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 120 }],
        },
        null,
      );
      const resultado = await service.listar(queryPadrao({ busca: vendedor.nome, status: ["concluida"] }));
      expect(resultado.data.length).toBeGreaterThanOrEqual(1);
      const facetVendedor = resultado.facets["vendedor"] ?? [];
      expect(facetVendedor.some((opcao) => opcao.valor === vendedor.id)).toBe(true);
      await fecharConferindoSaldo(caixa.id, 1120);
    });

    it("Fase 29B.2 — página 1 e página 2 trazem vendas diferentes, com meta consistente", async () => {
      const produto = await criarProdutoComEstoque(60, 10);
      const vendedor = await criarVendedor();
      for (let indice = 0; indice < 5; indice += 1) {
        const caixa = await abrirCaixa();
        await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 60 }],
          },
          null,
        );
        await fecharConferindoSaldo(caixa.id, 1060);
      }

      // `busca` de Vendas casa por vendedorNome (entre outros) — um vendedor
      // recém-criado com nome único isola exatamente estas 5 vendas.
      const primeiraPagina = await service.listar(queryPadrao({ busca: vendedor.nome, limit: 2, page: 1 }));
      const segundaPagina = await service.listar(queryPadrao({ busca: vendedor.nome, limit: 2, page: 2 }));
      expect(primeiraPagina.data).toHaveLength(2);
      expect(segundaPagina.data).toHaveLength(2);
      expect(primeiraPagina.meta.total).toBe(5);
      expect(primeiraPagina.meta.totalPages).toBe(3);
      expect(primeiraPagina.data[0]?.id).not.toBe(segundaPagina.data[0]?.id);
    });

    it("Fase 29B.2 — página além do total: data vazio, meta consistente, sem erro", async () => {
      const produto = await criarProdutoComEstoque(70, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 70 }],
        },
        null,
      );

      const resultado = await service.listar(queryPadrao({ busca: vendedor.nome, page: 999, limit: 20 }));
      expect(resultado.data).toEqual([]);
      expect(resultado.meta.total).toBe(1);
      expect(resultado.meta.page).toBe(999);
      expect(resultado.meta.totalPages).toBe(1);
      await fecharConferindoSaldo(caixa.id, 1070);
    });

    it("Fase 8.6 (G-06) — com mais de 20 vendas, percorrer as páginas traz TODAS, sem repetir nem perder nenhuma", async () => {
      // Substitui os testes de `listarTodas()` (contrato legado removido): a garantia de "nenhuma venda fica de fora"
      // passa a ser da paginação.
      const produto = await criarProdutoComEstoque(50, 30);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const totalNovas = 22; // > LIMITE_PADRAO (20) de ListarVendasQueryDto
      for (let i = 0; i < totalNovas; i += 1) {
        await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 50 }],
          },
          null,
        );
      }

      const totalNoBanco = await connection.collection("vendas").countDocuments({});
      expect(totalNoBanco).toBeGreaterThan(20);
      const primeira = await service.listar(queryPadrao({ page: 1, limit: 20 }));
      expect(primeira.data).toHaveLength(20);
      expect(primeira.meta.total).toBe(totalNoBanco);

      const ids = new Set<string>();
      for (let pagina = 1; pagina <= (primeira.meta.totalPages ?? 1); pagina += 1) {
        const resultado = await service.listar(queryPadrao({ page: pagina, limit: 20 }));
        for (const venda of resultado.data) ids.add(venda.id);
      }
      expect(ids.size).toBe(totalNoBanco);

      await fecharConferindoSaldo(caixa.id, 1000 + totalNovas * 50);
    });

    it("obterPorId lança NOT_FOUND para venda inexistente", async () => {
      await expect(service.obterPorId("65f1a2b3c4d5e6f7a8b9c0d1")).rejects.toThrow(ApiException);
    });

    it("estatísticas somam faturamento e excluem canceladas (bruto e líquido caem pelo mesmo valor quando não há devolução)", async () => {
      const produto = await criarProdutoComEstoque(80, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 80 }],
        },
        null,
      );
      const antes = await service.estatisticas();
      await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste stats" }, null);
      const depois = await service.estatisticas();

      expect(depois.vendasCanceladas).toBe(antes.vendasCanceladas + 1);
      expect(depois.faturamento).toBeLessThanOrEqual(antes.faturamento);
      // Venda cancelada some INTEIRAMENTE dos dois indicadores (Fase 29B.1).
      expect(depois.faturamentoBruto).toBeCloseTo(antes.faturamentoBruto - 80, 2);
      expect(depois.faturamentoLiquido).toBeCloseTo(antes.faturamentoLiquido - 80, 2);
      // Campo legado `faturamento` continua igual ao líquido (compatibilidade retroativa).
      expect(depois.faturamento).toBeCloseTo(depois.faturamentoLiquido, 2);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("devolução parcial reduz faturamentoLiquido em /vendas/estatisticas sem reduzir faturamentoBruto", async () => {
      const produtoA = await criarProdutoComEstoque(150, 5);
      const produtoB = await criarProdutoComEstoque(50, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            { produtoId: produtoA.produtoId, varianteId: produtoA.varianteId, tamanhoId: produtoA.tamanhoId, quantidade: 1 },
            { produtoId: produtoB.produtoId, varianteId: produtoB.varianteId, tamanhoId: produtoB.tamanhoId, quantidade: 1 },
          ],
          pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
        },
        null,
      );
      const itemDevolvidoId = String(venda.itens[1]!._id);
      const antes = await service.estatisticas();

      const devolvida = await service.cancelar(
        venda.id,
        { tipo: "parcial", motivo: "Teste stats devolução parcial", itens: [{ itemId: itemDevolvidoId, quantidade: 1 }] },
        null,
      );
      expect(devolvida.status).not.toBe("cancelada"); // só 1 dos 2 itens voltou.
      expect(devolvida.valorDevolvido).toBe(50);

      const depois = await service.estatisticas();
      // valorFinal (200) continua contando inteiro no bruto — só o líquido cai 50.
      expect(depois.faturamentoBruto).toBeCloseTo(antes.faturamentoBruto, 2);
      expect(depois.faturamentoLiquido).toBeCloseTo(antes.faturamentoLiquido - 50, 2);
      await fecharConferindoSaldo(caixa.id, 1150);
    });
  });

  describe("venda fiada: cliente obrigatório quando houver saldo pendente (Etapa 10.7)", () => {
    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    async function esperarValidacaoClienteId(promessa: Promise<unknown>): Promise<void> {
      let erro: unknown = null;
      try {
        await promessa;
      } catch (capturado) {
        erro = capturado;
      }
      expect(erro).toBeInstanceOf(ApiException);
      const apiErro = erro as ApiException;
      expect(apiErro.code).toBe("VALIDATION_ERROR");
      expect(apiErro.errors.some((e) => e.field === "clienteId")).toBe(true);
    }

    it("A. venda totalmente paga sem cliente → sucesso (Consumidor final pode pagar à vista)", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
        },
        null,
      );
      expect(venda.clienteId).toBeNull();
      expect(venda.clienteNome).toBe("Consumidor final");
      expect(venda.valorPendente).toBe(0);
      expect(venda.status).toBe("concluida");
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("B. venda totalmente paga com cliente → sucesso", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
        },
        null,
      );
      expect(venda.clienteId).toBe(cliente.id);
      expect(venda.valorPendente).toBe(0);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("C. venda parcial sem cliente → rejeitada com VALIDATION_ERROR no campo clienteId", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await esperarValidacaoClienteId(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
          },
          null,
        ),
      );
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("D. venda parcial com cliente → sucesso", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
        },
        null,
      );
      expect(venda.valorPendente).toBe(200);
      expect(venda.status).toBe("em_pagamento");
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("E. múltiplos pagamentos + pendente sem cliente → rejeitada", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await esperarValidacaoClienteId(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [
              { forma: "DINHEIRO", valor: 100 },
              { forma: "PIX", valor: 150 },
              { forma: "FIADO", valor: 250 },
            ],
          },
          null,
        ),
      );
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("F. múltiplos pagamentos + pendente com cliente → sucesso", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [
            { forma: "DINHEIRO", valor: 100 },
            { forma: "PIX", valor: 150 },
            { forma: "FIADO", valor: 250 },
          ],
        },
        null,
      );
      expect(venda.valorPago).toBe(250);
      expect(venda.valorPendente).toBe(250);
      await fecharConferindoSaldo(caixa.id, 1250);
    });

    it("G. crédito com tarifa + pendente sem cliente → rejeitada", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await esperarValidacaoClienteId(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 300 }, { forma: "FIADO", valor: 200 }],
          },
          null,
        ),
      );
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("H. crédito com tarifa + pendente com cliente → sucesso (tarifa nunca entra no saldo devedor)", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 300 }, { forma: "FIADO", valor: 200 }],
        },
        null,
      );
      // Pendente = 500 - 300 = 200 (sobre o BRUTO), nunca 500 - 285 (líquido).
      expect(venda.valorPendente).toBe(200);
      expect(venda.pagamentos[0]?.tarifaAplicada?.valorLiquido).toBe(285);
      expect(venda.valorPago).toBe(300);
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("I. clienteId=null com pendente → rejeitada", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await esperarValidacaoClienteId(
        service.criar(
          {
            clienteId: null,
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
          },
          null,
        ),
      );
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("J. clienteId ausente com pendente → rejeitada", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await esperarValidacaoClienteId(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
          },
          null,
        ),
      );
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it('K. clienteId="" (string vazia) com pendente → rejeitada', async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await esperarValidacaoClienteId(
        service.criar(
          {
            clienteId: "",
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
          },
          null,
        ),
      );
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("L. clienteId inexistente → NOT_FOUND (nunca confundido com a validação de pendente)", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      let erro: unknown = null;
      try {
        await service.criar(
          {
            clienteId: "65f1a2b3c4d5e6f7a8b9c0d1",
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
          },
          null,
        );
      } catch (capturado) {
        erro = capturado;
      }
      expect(erro).toBeInstanceOf(ApiException);
      expect((erro as ApiException).code).toBe("NOT_FOUND");
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("M. venda rejeitada por pendente sem cliente não baixa estoque", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      await esperarValidacaoClienteId(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 500 }],
          },
          null,
        ),
      );

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(5); // estoque intacto
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("N. venda rejeitada por pendente sem cliente não cria movimento de caixa nem documento de venda", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const totalVendasAntes = await connection.collection("vendas").countDocuments({});
      const totalMovimentosAntes = await connection.collection("movimentos_caixa").countDocuments({});

      await esperarValidacaoClienteId(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
          },
          null,
        ),
      );

      const totalVendasDepois = await connection.collection("vendas").countDocuments({});
      const totalMovimentosDepois = await connection.collection("movimentos_caixa").countDocuments({});
      expect(totalVendasDepois).toBe(totalVendasAntes); // nenhum documento de venda criado
      expect(totalMovimentosDepois).toBe(totalMovimentosAntes); // nenhum movimento de caixa criado
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("O. venda válida parcial (com cliente) cria movimento SÓ dos pagamentos efetivamente recebidos", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 200 }, { forma: "FIADO", valor: 300 }],
        },
        null,
      );
      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos).toHaveLength(1);
      expect(movimentos[0]?.["valor"]).toBe(200); // nunca 500 (o pendente não vira movimento)
      await fecharConferindoSaldo(caixa.id, 1200);
    });

    it("P. valorPago continua bruto, independente da tarifa, mesmo em venda fiada com cliente", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 300 }, { forma: "FIADO", valor: 200 }],
        },
        null,
      );
      expect(venda.valorPago).toBe(300); // bruto, nunca 285 (líquido)
      expect(venda.pagamentos[0]?.valor).toBe(300);
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("Q. valorPendente é sempre calculado contra o BRUTO, nunca contra o líquido", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 10 }] });
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 400 }, { forma: "FIADO", valor: 600 }],
        },
        null,
      );
      // Bruto pago = 400 (líquido seria 360, com 10% de tarifa) → pendente = 1000-400 = 600, nunca 1000-360=640.
      expect(venda.pagamentos[0]?.tarifaAplicada?.valorLiquido).toBe(360);
      expect(venda.valorPendente).toBe(600);
      await fecharConferindoSaldo(caixa.id, 1400);
    });

    it("R. venda exatamente quitada (valorPago === valorFinal) → cliente não é obrigatório", async () => {
      const produto = await criarProdutoComEstoque(150, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 150 }],
        },
        null,
      );
      expect(venda.valorPago).toBe(venda.valorFinal);
      expect(venda.valorPendente).toBe(0);
      expect(venda.clienteId).toBeNull();
      expect(venda.status).toBe("concluida");
      await fecharConferindoSaldo(caixa.id, 1150);
    });

    // S. Regressão da suíte inteira: verificada rodando este arquivo completo
    // (777+ testes pré-existentes das Etapas 10.1–10.6, todos ajustados nesta
    // etapa para fornecer `clienteId` onde a venda de teste tem saldo
    // pendente — ver relatório) mais os 18 testes A–R acima, todos passando
    // juntos sem nenhuma exclusão/alteração de expectativa fora do escopo
    // desta regra.
  });

  describe("recebimento posterior de venda EM_PAGAMENTO (Etapa 10.8)", () => {
    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    async function venderFiado(valorItem: number, valorPagoNaCriacao: number) {
      const produto = await criarProdutoComEstoque(valorItem, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          // Fase 5.1 — o saldo que fica para receber depois é a linha FIADO (as linhas somam o valor final).
          pagamentos: [
            ...(valorPagoNaCriacao > 0 ? [{ forma: "DINHEIRO", valor: valorPagoNaCriacao }] : []),
            ...(valorItem > valorPagoNaCriacao ? [{ forma: "FIADO", valor: valorItem - valorPagoNaCriacao }] : []),
          ],
        },
        null,
      );
      return { venda, produto, vendedor, cliente, caixa };
    }

    it("A. venda criada com saldo pendente fica EM_PAGAMENTO com valorPendente correto", async () => {
      const { venda, caixa } = await venderFiado(1000, 500);
      expect(venda.status).toBe("em_pagamento");
      expect(venda.valorPago).toBe(500);
      expect(venda.valorPendente).toBe(500);
      await fecharConferindoSaldo(caixa.id, 1500);
    });

    it("B. recebimento parcial reduz o pendente e mantém EM_PAGAMENTO", async () => {
      const { venda, caixa } = await venderFiado(1000, 500);
      const atualizada = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 250 });
      expect(atualizada.valorPago).toBe(750);
      expect(atualizada.valorPendente).toBe(250);
      expect(atualizada.status).toBe("em_pagamento");
      await fecharConferindoSaldo(caixa.id, 1750);
    });

    it("C. segundo recebimento continua reduzindo o pendente corretamente", async () => {
      const { venda, caixa } = await venderFiado(1000, 500);
      await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 250 });
      const depoisDoSegundo = await service.receberPagamento(venda.id, { forma: "PIX", valor: 150 });
      expect(depoisDoSegundo.valorPago).toBe(900);
      expect(depoisDoSegundo.valorPendente).toBe(100);
      expect(depoisDoSegundo.status).toBe("em_pagamento");
      await fecharConferindoSaldo(caixa.id, 1900);
    });

    it("D. recebimento que quita exatamente o saldo conclui a venda", async () => {
      const { venda, caixa } = await venderFiado(1000, 600);
      const quitada = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 400 });
      expect(quitada.valorPago).toBe(1000);
      expect(quitada.valorPendente).toBe(0);
      expect(quitada.status).toBe("concluida");
      await fecharConferindoSaldo(caixa.id, 2000);
    });

    it("E. recebimento acima do saldo é rejeitado sem alterar venda/estoque/caixa/pagamentos", async () => {
      const { venda, caixa, produto } = await venderFiado(1000, 700);
      const pagamentosAntes = venda.pagamentos.length;
      const movimentosAntes = await movimentosDaVenda(venda.id);

      await expect(service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 301 })).rejects.toThrow(ApiException);

      const recarregada = await service.obterPorId(venda.id);
      expect(recarregada.valorPago).toBe(700);
      expect(recarregada.valorPendente).toBe(300);
      expect(recarregada.pagamentos).toHaveLength(pagamentosAntes);

      const atualizadoProduto = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizadoProduto.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(4); // estoque intacto (já baixado 1 na criação, não baixa de novo nem desfaz)

      const movimentosDepois = await movimentosDaVenda(venda.id);
      expect(movimentosDepois).toHaveLength(movimentosAntes.length); // nenhum movimento novo
      await fecharConferindoSaldo(caixa.id, 1700);
    });

    it("F. recebimento em venda já CONCLUIDA é rejeitado, sem novo movimento de caixa", async () => {
      const { venda, caixa } = await venderFiado(500, 500); // já nasce quitada
      expect(venda.status).toBe("concluida");
      const movimentosAntes = await movimentosDaVenda(venda.id);

      await expect(service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 10 })).rejects.toThrow(ApiException);

      const movimentosDepois = await movimentosDaVenda(venda.id);
      expect(movimentosDepois).toHaveLength(movimentosAntes.length);
      await fecharConferindoSaldo(caixa.id, 1500);
    });

    it("G. recebimento em venda CANCELADA é rejeitado", async () => {
      const { venda, caixa } = await venderFiado(1000, 500);
      await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste 10.8" }, null);

      await expect(service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 100 })).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("H. recebimento em dinheiro não exige adquirente e tarifaAplicada é null", async () => {
      const { venda, caixa } = await venderFiado(1000, 500);
      const atualizada = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 200 });
      const recebido = atualizada.pagamentos[atualizada.pagamentos.length - 1]!;
      expect(recebido.tarifaAplicada).toBeNull();
      expect(recebido.modalidade).toBe("dinheiro");
      await fecharConferindoSaldo(caixa.id, 1700);
    });

    it("I. recebimento em PIX não exige adquirente e tarifaAplicada é null", async () => {
      const { venda, caixa } = await venderFiado(1000, 500);
      const atualizada = await service.receberPagamento(venda.id, { forma: "PIX", valor: 200 });
      const recebido = atualizada.pagamentos[atualizada.pagamentos.length - 1]!;
      expect(recebido.tarifaAplicada).toMatchObject({ adquirenteId: null, origemConfiguracao: "SEM_ADQUIRENTE", tipoTarifa: "ISENTO", valorTarifa: 0, acrescimo: 0 });
      await fecharConferindoSaldo(caixa.id, 1700);
    });

    it("J. recebimento em débito com adquirente calcula a tarifa corretamente", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.99 }] });
      const { venda, caixa } = await venderFiado(1000, 500);
      const atualizada = await service.receberPagamento(
        venda.id,
        { forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, valor: 500 },
      );
      const recebido = atualizada.pagamentos[atualizada.pagamentos.length - 1]!;
      expect(recebido.tarifaAplicada?.valorTarifa).toBe(9.95);
      expect(recebido.tarifaAplicada?.valorLiquido).toBe(490.05);
      await fecharConferindoSaldo(caixa.id, 2000);
    });

    it("K. recebimento em crédito com adquirente exige parcelas e calcula a tarifa", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 3, percentual: 5 }] });
      const { venda, caixa } = await venderFiado(1000, 500);
      const atualizada = await service.receberPagamento(
        venda.id,
        { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3, valor: 500 },
      );
      const recebido = atualizada.pagamentos[atualizada.pagamentos.length - 1]!;
      expect(recebido.tarifaAplicada?.parcelas).toBe(3);
      expect(recebido.tarifaAplicada?.valorTarifa).toBe(25);
      await fecharConferindoSaldo(caixa.id, 2000);
    });

    it("L. tarifa é calculada sobre o valor BRUTO deste recebimento (nunca sobre o total da venda)", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 10 }] });
      const { venda, caixa } = await venderFiado(1000, 600);
      const atualizada = await service.receberPagamento(
        venda.id,
        { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 400 },
      );
      const recebido = atualizada.pagamentos[atualizada.pagamentos.length - 1]!;
      expect(recebido.tarifaAplicada?.valorBruto).toBe(400); // nunca 1000
      expect(recebido.tarifaAplicada?.valorTarifa).toBe(40); // 10% de 400, nunca de 1000
      await fecharConferindoSaldo(caixa.id, 2000);
    });

    it("M. tarifa nunca reduz valorPago — o recebimento soma sempre o BRUTO", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 10 }] });
      const { venda, caixa } = await venderFiado(1000, 600);
      const atualizada = await service.receberPagamento(
        venda.id,
        { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 400 },
      );
      expect(atualizada.valorPago).toBe(1000); // 600 + 400 (bruto), nunca 600 + 360
      await fecharConferindoSaldo(caixa.id, 2000);
    });

    it("N. tarifa nunca reduz valorPendente — pendente calculado contra o bruto", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 10 }] });
      const { venda, caixa } = await venderFiado(1000, 300);
      const atualizada = await service.receberPagamento(
        venda.id,
        { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 400 },
      );
      // pago = 300 + 400 = 700 (bruto); pendente = 1000 - 700 = 300, nunca 1000 - (300+360)=340.
      expect(atualizada.valorPago).toBe(700);
      expect(atualizada.valorPendente).toBe(300);
      await fecharConferindoSaldo(caixa.id, 1700);
    });

    it("O. o movimento de Caixa do recebimento usa o valor BRUTO, nunca o líquido pós-tarifa", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
      const { venda, caixa } = await venderFiado(1000, 900);
      await service.receberPagamento(venda.id, { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 100 });

      const movimentos = await movimentosDaVenda(venda.id);
      // Etapa 18.2 — o movimento do recebimento posterior é `tipo: "venda"`
      // (mesmo tipo do pagamento inicial); distinguido aqui pelo valor (100),
      // já que os 900 do ato geraram um movimento `tipo: "venda"` separado.
      const doRecebimento = movimentos.find((m) => m["tipo"] === "venda" && m["valor"] === 100);
      expect(doRecebimento?.["valor"]).toBe(100); // nunca 96.51
      await fecharConferindoSaldo(caixa.id, 2000);
    });

    it("P. múltiplos recebimentos sucessivos convergem corretamente para a quitação", async () => {
      const { venda, caixa } = await venderFiado(1000, 100);
      await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300 });
      await service.receberPagamento(venda.id, { forma: "PIX", valor: 300 });
      const final = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300 });
      expect(final.valorPago).toBe(1000);
      expect(final.valorPendente).toBe(0);
      expect(final.status).toBe("concluida");
      await fecharConferindoSaldo(caixa.id, 2000);
    });

    it("Q. histórico preserva cada recebimento individualmente identificável (nunca agregado em um só)", async () => {
      const { venda, caixa } = await venderFiado(1000, 100);
      await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300 });
      const final = await service.receberPagamento(venda.id, { forma: "PIX", valor: 600 });

      expect(final.pagamentos).toHaveLength(3); // criação + 2 recebimentos
      expect(final.pagamentos[0]?.valor).toBe(100);
      expect(final.pagamentos[1]?.valor).toBe(300);
      expect(final.pagamentos[1]?.forma).toBe("DINHEIRO");
      expect(final.pagamentos[2]?.valor).toBe(600);
      expect(final.pagamentos[2]?.forma).toBe("PIX");
      // Cada um com sua própria data — não uma data única compartilhada por engano.
      expect(final.pagamentos[0]?.dataPagamento).toBeInstanceOf(Date);
      expect(final.pagamentos[1]?.dataPagamento).toBeInstanceOf(Date);
      await fecharConferindoSaldo(caixa.id, 2000);
    });

    it("R. idempotência: retry com a mesma idempotencyKey não duplica o pagamento nem recontabiliza valorPago", async () => {
      const { venda, caixa } = await venderFiado(1000, 500);
      const chave = `recebimento-idem-${Date.now()}`;

      const primeira = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 200, idempotencyKey: chave });
      const segunda = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 200, idempotencyKey: chave });

      expect(primeira.valorPago).toBe(700);
      expect(segunda.valorPago).toBe(700); // não virou 900
      expect(segunda.pagamentos.filter((p) => p.idempotencyKey === chave)).toHaveLength(1);

      const movimentos = await movimentosDaVenda(venda.id);
      // Etapa 10.13: a chave derivada agora é prefixada pela venda
      // (`${vendaId}:recebimento:${chave}`) para sustentar a unicidade
      // GLOBAL do índice de MovimentoCaixa (não mais por caixa).
      const doRecebimento = movimentos.filter((m) => m["idempotencyKey"] === `${venda.id}:recebimento:${chave}`);
      expect(doRecebimento).toHaveLength(1); // também não duplicou no caixa
      await fecharConferindoSaldo(caixa.id, 1700);
    });

    it("S. retry recupera um movimento de caixa faltante sem duplicar o pagamento já persistido", async () => {
      const { venda, caixa } = await venderFiado(1000, 500);
      const chave = `recebimento-retry-${Date.now()}`;

      const primeira = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 200, idempotencyKey: chave });
      const movimentosOriginais = await movimentosDaVenda(primeira.id);
      const doRecebimentoOriginal = movimentosOriginais.find((m) => m["idempotencyKey"] === `${venda.id}:recebimento:${chave}`)!;
      expect(doRecebimentoOriginal).toBeDefined();

      // Simula "processo morreu depois de salvar a venda, antes de lançar o caixa".
      await connection.collection("movimentos_caixa").deleteOne({ _id: doRecebimentoOriginal["_id"] });

      const retry = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 200, idempotencyKey: chave });
      expect(retry.valorPago).toBe(700); // não recontou

      const movimentosFinais = await movimentosDaVenda(retry.id);
      const recriado = movimentosFinais.filter((m) => m["idempotencyKey"] === `${venda.id}:recebimento:${chave}`);
      expect(recriado).toHaveLength(1); // recriou o que faltava, sem duplicar
      await fecharConferindoSaldo(caixa.id, 1700);
    });

    it("T. concorrência: duas requisições disputando o mesmo saldo nunca resultam em valorPendente negativo nem excedem valorFinal", async () => {
      const { venda, caixa } = await venderFiado(1000, 500); // pendente = 500

      const resultados = await Promise.allSettled([
        service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300 }),
        service.receberPagamento(venda.id, { forma: "PIX", valor: 300 }),
      ]);

      const sucesso = resultados.filter((r) => r.status === "fulfilled");
      const falha = resultados.filter((r) => r.status === "rejected");
      expect(sucesso).toHaveLength(1); // só um dos dois cabia no saldo de 500
      expect(falha).toHaveLength(1);

      const final = await service.obterPorId(venda.id);
      expect(final.valorPago).toBe(800); // 500 + 300, nunca 500+600=1100
      expect(final.valorPendente).toBe(200); // nunca negativo
      expect(final.valorPago).toBeLessThanOrEqual(final.valorFinal);
      await fecharConferindoSaldo(caixa.id, 1800);
    });

    it("U. recebimento posterior não baixa estoque novamente", async () => {
      const { venda, caixa, produto } = await venderFiado(1000, 500);
      const antes = await produtosService.obterPorId(produto.produtoId);
      const tamanhoAntes = antes.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!.quantidade;

      await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 500 });

      const depois = await produtosService.obterPorId(produto.produtoId);
      const tamanhoDepois = depois.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!.quantidade;
      expect(tamanhoDepois).toBe(tamanhoAntes); // estoque inalterado pelo recebimento
      await fecharConferindoSaldo(caixa.id, 2000);
    });

    it("V. recebimento posterior não recalcula desconto/valorFinal da venda (snapshot preservado)", async () => {
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          descontoVenda: { tipo: "percentual", valor: 10 }, // valorFinal = 900
          pagamentos: [{ forma: "DINHEIRO", valor: 500 }, { forma: "FIADO", valor: 400 }],
        },
        null,
      );
      expect(venda.valorFinal).toBe(900);
      expect(venda.descontoVenda).toBe(100);

      const atualizada = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 400 });
      expect(atualizada.valorFinal).toBe(900); // inalterado
      expect(atualizada.descontoVenda).toBe(100); // inalterado
      expect(atualizada.itens[0]?.precoPraticado).toBe(1000); // snapshot do item inalterado
      expect(atualizada.status).toBe("concluida");
      await fecharConferindoSaldo(caixa.id, 1900);
    });

    it("W. tarifa de um pagamento anterior nunca é recalculada por um recebimento posterior diferente", async () => {
      const adquirenteOriginal = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
      const adquirenteNovo = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 1.99 }] });
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirenteOriginal.id, parcelas: 1, valor: 600 }, { forma: "FIADO", valor: 400 }],
        },
        null,
      );
      const tarifaOriginalAntes = venda.pagamentos[0]!.tarifaAplicada!.valorTarifa;
      expect(tarifaOriginalAntes).toBe(20.94); // 600 × 3,49%

      const final = await service.receberPagamento(
        venda.id,
        { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirenteNovo.id, parcelas: 1, valor: 400 },
      );
      // O pagamento ORIGINAL continua com sua própria tarifa, intocada.
      expect(final.pagamentos[0]?.tarifaAplicada?.valorTarifa).toBe(20.94);
      expect(final.pagamentos[0]?.tarifaAplicada?.percentual).toBe(3.49);
      // O NOVO recebimento tem sua própria tarifa, independente.
      expect(final.pagamentos[1]?.tarifaAplicada?.valorTarifa).toBe(7.96); // 400 × 1,99%
      expect(final.pagamentos[1]?.tarifaAplicada?.percentual).toBe(1.99);
      await fecharConferindoSaldo(caixa.id, 2000);
    });

    // X. Regressão completa: verificada rodando este arquivo inteiro (testes
    // A–W acima somados a toda a suíte pré-existente das Etapas 10.1–10.7),
    // todos passando juntos, sem nenhuma alteração de expectativa fora do
    // escopo desta etapa.
  });

  describe("cancelamento e devolução: valor efetivo e concorrência (Etapa 10.9)", () => {
    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    it("A. cancelamento de venda normal (paga integralmente) devolve o valor cheio", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
        },
        null,
      );
      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste A" }, null);
      expect(cancelada.status).toBe("cancelada");
      expect(cancelada.valorDevolvido).toBe(100);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("B. cancelamento de venda EM_PAGAMENTO: devolução baseada no valor efetivo, nunca no saldo pendente", async () => {
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 600 }, { forma: "FIADO", valor: 400 }],
        },
        null,
      );
      expect(venda.status).toBe("em_pagamento");
      expect(venda.valorPendente).toBe(400);

      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste B" }, null);
      // Valor econômico do item devolvido é 1000 (o item inteiro), mas o
      // pendente (400) nunca vira dinheiro devolvido no caixa — só o
      // efetivamente pago (600) pode retornar como saída.
      expect(cancelada.valorDevolvido).toBe(1000);
      const detalheCaixa = await caixasService.obterDetalhe(caixa.id);
      expect(detalheCaixa.resumo.devolucoes).toBe(600); // nunca 1000, nunca 400
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("C. cancelamento de venda CONCLUIDA restaura estoque uma única vez", async () => {
      const produto = await criarProdutoComEstoque(200, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 400 }],
        },
        null,
      );
      expect(venda.status).toBe("concluida");
      await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste C" }, null);

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(5); // voltou exatamente ao original
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("D. venda já cancelada rejeita novo cancelamento sem efeitos colaterais", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
        },
        null,
      );
      await service.cancelar(venda.id, { tipo: "integral", motivo: "Primeiro" }, null);
      const movimentosAntes = await movimentosDaVenda(venda.id);

      await expect(service.cancelar(venda.id, { tipo: "integral", motivo: "Segundo" }, null)).rejects.toThrow(ApiException);

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(5); // não restaurou de novo
      const movimentosDepois = await movimentosDaVenda(venda.id);
      expect(movimentosDepois).toHaveLength(movimentosAntes.length); // nenhum movimento novo
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("E./F. restauração de estoque acontece e é única para múltiplos itens/quantidades (G/H)", async () => {
      const produtoA = await criarProdutoComEstoque(50, 10);
      const produtoB = await criarProdutoComEstoque(30, 8);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            { produtoId: produtoA.produtoId, varianteId: produtoA.varianteId, tamanhoId: produtoA.tamanhoId, quantidade: 3 },
            { produtoId: produtoB.produtoId, varianteId: produtoB.varianteId, tamanhoId: produtoB.tamanhoId, quantidade: 2 },
          ],
          pagamentos: [{ forma: "DINHEIRO", valor: 210 }],
        },
        null,
      );
      await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste E/F/G/H" }, null);

      const atualizadoA = await produtosService.obterPorId(produtoA.produtoId);
      const tamanhoA = atualizadoA.variantes[0]!.tamanhos.find((t) => String(t._id) === produtoA.tamanhoId)!;
      expect(tamanhoA.quantidade).toBe(10); // 7 (10-3) + 3 devolvidos

      const atualizadoB = await produtosService.obterPorId(produtoB.produtoId);
      const tamanhoB = atualizadoB.variantes[0]!.tamanhos.find((t) => String(t._id) === produtoB.tamanhoId)!;
      expect(tamanhoB.quantidade).toBe(8); // 6 (8-2) + 2 devolvidos
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("I. item com descontoItem em R$: devolução usa o valor efetivo (subtotal), nunca precoPraticado bruto", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 1,
              desconto: { tipo: "valor", valor: 20 },
            },
          ],
          pagamentos: [{ forma: "DINHEIRO", valor: 80 }],
        },
        null,
      );
      expect(venda.itens[0]?.subtotal).toBe(80);
      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste I" }, null);
      expect(cancelada.valorDevolvido).toBe(80); // nunca 100
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("J. item com descontoItem em % já resolvido no snapshot: devolução parcial usa o valor unitário efetivo", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 2,
              desconto: { tipo: "percentual", valor: 10 },
            },
          ],
          pagamentos: [{ forma: "DINHEIRO", valor: 180 }],
        },
        null,
      );
      // base = 100×2 = 200; 10% = 20; subtotal = 180 → unitário efetivo = 90.
      expect(venda.itens[0]?.subtotal).toBe(180);
      const itemId = String(venda.itens[0]!._id);

      const devolvida = await service.cancelar(venda.id, { tipo: "parcial", motivo: "Teste J", itens: [{ itemId, quantidade: 1 }] }, null);
      expect(devolvida.valorDevolvido).toBe(90); // nunca 100 (precoOriginal) nem 100 (precoPraticado)
      await fecharConferindoSaldo(caixa.id, 1090);
    });

    it("K. produto em promoção + descontoItem: devolução usa o valor efetivo pós-promoção e pós-desconto", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      await produtosService.definirPromocao(produto.produtoId, { ehPromocao: true, precoPromocional: 80 });
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 1,
              desconto: { tipo: "percentual", valor: 10 },
            },
          ],
          pagamentos: [{ forma: "DINHEIRO", valor: 72 }],
        },
        null,
      );
      // precoOriginal=100, precoPraticado=80 (promoção), descontoItem=8 (10% de 80), subtotal=72.
      expect(venda.itens[0]?.precoOriginal).toBe(100);
      expect(venda.itens[0]?.precoPraticado).toBe(80);
      expect(venda.itens[0]?.subtotal).toBe(72);

      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste K" }, null);
      expect(cancelada.valorDevolvido).toBe(72); // nunca 100, nunca 80
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("L. devolução parcial de 1 de 2 unidades devolve exatamente o valor efetivo unitário", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      await produtosService.definirPromocao(produto.produtoId, { ehPromocao: true, precoPromocional: 80 });
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 2,
              desconto: { tipo: "percentual", valor: 10 },
            },
          ],
          pagamentos: [{ forma: "DINHEIRO", valor: 144 }],
        },
        null,
      );
      // base = 80×2=160; desconto 10% = 16; subtotal = 144 (exemplo do pedido: 72/unidade).
      expect(venda.itens[0]?.subtotal).toBe(144);
      const itemId = String(venda.itens[0]!._id);

      const devolvida = await service.cancelar(venda.id, { tipo: "parcial", motivo: "Teste L", itens: [{ itemId, quantidade: 1 }] }, null);
      expect(devolvida.valorDevolvido).toBe(72); // nunca 80, 100 ou 144
      await fecharConferindoSaldo(caixa.id, 1072);
    });

    it("M. devolução integral (via tipo parcial pedindo tudo) devolve o valor total efetivo", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            {
              produtoId: produto.produtoId,
              varianteId: produto.varianteId,
              tamanhoId: produto.tamanhoId,
              quantidade: 2,
              desconto: { tipo: "percentual", valor: 10 },
            },
          ],
          pagamentos: [{ forma: "DINHEIRO", valor: 180 }],
        },
        null,
      );
      const itemId = String(venda.itens[0]!._id);
      const devolvida = await service.cancelar(venda.id, { tipo: "parcial", motivo: "Teste M", itens: [{ itemId, quantidade: 2 }] }, null);
      expect(devolvida.valorDevolvido).toBe(180);
      expect(devolvida.status).toBe("cancelada"); // todos os itens devolvidos → venda cancelada
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("N. descontoVenda é rateado proporcionalmente ao valor efetivo de cada item", async () => {
      const produtoA = await criarProdutoComEstoque(100, 5);
      const produtoB = await criarProdutoComEstoque(200, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            { produtoId: produtoA.produtoId, varianteId: produtoA.varianteId, tamanhoId: produtoA.tamanhoId, quantidade: 1 },
            { produtoId: produtoB.produtoId, varianteId: produtoB.varianteId, tamanhoId: produtoB.tamanhoId, quantidade: 1 },
          ],
          descontoVenda: { tipo: "valor", valor: 30 },
          pagamentos: [{ forma: "DINHEIRO", valor: 270 }],
        },
        null,
      );
      // subtotalVenda = 300; descontoVenda = 30 → fator = 270/300 = 0.9.
      // A: 100×0.9=90; B: 200×0.9=180 (exemplo exato do pedido).
      const itemA = venda.itens.find((i) => i.produtoId === produtoA.produtoId)!;
      const itemB = venda.itens.find((i) => i.produtoId === produtoB.produtoId)!;

      const devolvidaA = await service.cancelar(
        venda.id,
        { tipo: "parcial", motivo: "Teste N (A)", itens: [{ itemId: String(itemA._id), quantidade: 1 }] },
        null,
      );
      // Etapa 10.22 — `cancelamentos` é um ARRAY de eventos: cada devolução
      // parcial ADICIONA um novo evento (nunca sobrescreve o anterior).
      // `cancelamentos[N].valorDevolvido` é o valor DESTE evento específico
      // (não o acumulado da venda, que é `venda.valorDevolvido`).
      expect(devolvidaA.cancelamentos).toHaveLength(1);
      expect(devolvidaA.cancelamentos[0]?.valorDevolvido).toBe(90);

      const devolvidaB = await service.cancelar(
        venda.id,
        { tipo: "parcial", motivo: "Teste N (B)", itens: [{ itemId: String(itemB._id), quantidade: 1 }] },
        null,
      );
      // O primeiro evento (A) continua preservado — nunca sobrescrito pelo segundo (B).
      expect(devolvidaB.cancelamentos).toHaveLength(2);
      expect(devolvidaB.cancelamentos[0]?.valorDevolvido).toBe(90);
      expect(devolvidaB.cancelamentos[1]?.valorDevolvido).toBe(180);
      expect(devolvidaB.valorDevolvido).toBe(270); // acumulado: 90 (A) + 180 (B)
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("O. múltiplos pagamentos (PIX + Débito + Crédito): cancelamento preserva todos e devolve o valor efetivo total", async () => {
      const adquirenteDebito = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 2 }] });
      const adquirenteCredito = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 4 }] });
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [
            { forma: "PIX", valor: 100 },
            { forma: "CARTAO_DE_DEBITO", adquirenteId: adquirenteDebito.id, valor: 100 },
            { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirenteCredito.id, parcelas: 1, valor: 100 },
          ],
        },
        null,
      );
      expect(venda.valorPago).toBe(300);

      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste O" }, null);
      expect(cancelada.valorDevolvido).toBe(300);
      expect(cancelada.pagamentos).toHaveLength(3); // histórico dos 3 pagamentos preservado
      expect(cancelada.pagamentos.map((p) => p.forma).sort()).toEqual(["CARTAO_DE_CREDITO", "CARTAO_DE_DEBITO", "PIX"]);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("P. tarifa de adquirente não reduz o valor devolvido ao cliente", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 10 }] });
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 1000 }],
        },
        null,
      );
      expect(venda.pagamentos[0]?.tarifaAplicada?.valorLiquido).toBe(900); // 1000 - 10%

      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste P" }, null);
      expect(cancelada.valorDevolvido).toBe(1000); // bruto, nunca 900
      const detalheCaixa = await caixasService.obterDetalhe(caixa.id);
      expect(detalheCaixa.resumo.devolucoes).toBe(1000); // nunca 900
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("Q. valorLiquido nunca é usado como valor devido ao cliente — pagamento histórico permanece intocado", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 500 }],
        },
        null,
      );
      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste Q" }, null);
      // O pagamento histórico continua com sua própria tarifa/valorLiquido — nunca recalculado nem usado como devolução.
      expect(cancelada.pagamentos[0]?.tarifaAplicada?.valorLiquido).toBe(475);
      expect(cancelada.pagamentos[0]?.valor).toBe(500);
      expect(cancelada.valorDevolvido).toBe(500);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("R. histórico (itens, pagamentos, tarifas, cliente, vendedor, caixa) é preservado após o cancelamento", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
      const produto = await criarProdutoComEstoque(200, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 200 }],
        },
        null,
      );
      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste R" }, null);

      expect(cancelada.itens).toHaveLength(1);
      expect(cancelada.itens[0]?.nome).toBe(venda.itens[0]?.nome);
      expect(cancelada.pagamentos[0]?.adquirenteId).toBe(adquirente.id);
      expect(cancelada.pagamentos[0]?.tarifaAplicada?.percentual).toBe(3.49);
      expect(cancelada.clienteId).toBe(cliente.id);
      expect(cancelada.vendedorId).toBe(vendedor.id);
      expect(cancelada.caixaId).toBe(caixa.id);
      expect(cancelada.dataVenda).toEqual(venda.dataVenda);
      expect(cancelada.cancelamentos).toHaveLength(1);
      expect(cancelada.cancelamentos[0]?.itens[0]?.quantidade).toBe(1);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("S. retry: repetir o cancelamento (mesma chamada) é rejeitado sem duplicar efeitos", async () => {
      const produto = await criarProdutoComEstoque(150, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 150 }],
        },
        null,
      );
      await service.cancelar(venda.id, { tipo: "integral", motivo: "Primeira tentativa" }, null);
      await expect(service.cancelar(venda.id, { tipo: "integral", motivo: "Retry" }, null)).rejects.toThrow(ApiException);

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(5);
      const detalheCaixa = await caixasService.obterDetalhe(caixa.id);
      expect(detalheCaixa.resumo.devolucoes).toBe(150); // não dobrou
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("T./V./W. concorrência: duas requisições cancelando a MESMA venda — só uma vence, estoque e caixa refletem uma única devolução", async () => {
      const produto = await criarProdutoComEstoque(100, 3);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 3 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 300 }],
        },
        null,
      );

      const resultados = await Promise.allSettled([
        service.cancelar(venda.id, { tipo: "integral", motivo: "Concorrente 1" }, null),
        service.cancelar(venda.id, { tipo: "integral", motivo: "Concorrente 2" }, null),
      ]);

      const sucesso = resultados.filter((r) => r.status === "fulfilled");
      const falha = resultados.filter((r) => r.status === "rejected");
      expect(sucesso).toHaveLength(1);
      expect(falha).toHaveLength(1);

      // V. estoque restaurado uma ÚNICA vez (nunca 6, sempre 3).
      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(3);

      // W. um único movimento de cancelamento no caixa (nunca dois).
      const movimentos = await movimentosDaVenda(venda.id);
      const decancelamento = movimentos.filter((m) => m["tipo"] === "cancelamento");
      expect(decancelamento).toHaveLength(1);
      expect(decancelamento[0]?.["valor"]).toBe(300);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("T2. concorrência: duas devoluções parciais do MESMO item disputando a mesma quantidade restante", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
        },
        null,
      );
      const itemId = String(venda.itens[0]!._id);

      const resultados = await Promise.allSettled([
        service.cancelar(venda.id, { tipo: "parcial", motivo: "Concorrente A", itens: [{ itemId, quantidade: 2 }] }, null),
        service.cancelar(venda.id, { tipo: "parcial", motivo: "Concorrente B", itens: [{ itemId, quantidade: 2 }] }, null),
      ]);

      const sucesso = resultados.filter((r) => r.status === "fulfilled");
      expect(sucesso).toHaveLength(1); // a segunda não encontra mais quantidade disponível

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(5); // nunca 7 (restaurado só as 2 unidades reais)
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("U. venda CANCELADA continua rejeitando recebimento posterior (regressão Etapa 10.8)", async () => {
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 500 }, { forma: "FIADO", valor: 500 }],
        },
        null,
      );
      await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste U" }, null);

      await expect(service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 100 })).rejects.toThrow(ApiException);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    // X. Regressão completa: verificada rodando este arquivo inteiro (testes
    // A–U/T2 acima somados a toda a suíte pré-existente das Etapas 10.1–10.8),
    // todos passando juntos, sem nenhuma alteração de expectativa fora do
    // escopo desta etapa.
  });

  describe("consolidação do ciclo financeiro: caixa atual vs. caixa original (Etapa 10.10)", () => {
    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    it("receberPagamento usa o caixa ATUALMENTE aberto quando o caixa original da venda já foi fechado", async () => {
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixaOriginal = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixaOriginal.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 400 }, { forma: "FIADO", valor: 600 }],
        },
        null,
      );
      expect(venda.caixaId).toBe(caixaOriginal.id);

      // Fecha o caixa da venda original — dias depois, o cliente volta para pagar.
      await fecharConferindoSaldo(caixaOriginal.id, 1400);
      const caixaAtual = await abrirCaixa();

      const atualizada = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 600 });
      expect(atualizada.valorPago).toBe(1000);
      expect(atualizada.status).toBe("concluida");

      // O movimento vai para o caixa ATUAL — nunca para o original (já fechado).
      // Etapa 18.2 — o movimento gerado por `receberPagamento` é `tipo: "venda"`
      // (não existe mais `"recebimento_parcela"` como tipo distinto); como o
      // caixa original só teve os 400 do ato, filtramos pelo caixaId atual
      // para achar especificamente o movimento dos 600 recebidos depois.
      const movimentos = await movimentosDaVenda(venda.id);
      const doRecebimento = movimentos.find((m) => m["tipo"] === "venda" && String(m["caixaId"]) === caixaAtual.id);
      expect(doRecebimento).toBeTruthy();
      expect(doRecebimento?.["valor"]).toBe(600);
      expect(String(doRecebimento?.["caixaId"])).not.toBe(caixaOriginal.id);

      const detalheAtual = await caixasService.obterDetalhe(caixaAtual.id);
      expect(detalheAtual.resumo.totalVendas).toBe(600);
      expect(detalheAtual.resumo).not.toHaveProperty("recebimentos"); // Fase 8.6 (C-06)
      await fecharConferindoSaldo(caixaAtual.id, 1600);
    });

    it("receberPagamento sem nenhum caixa aberto é rejeitado sem alterar a venda", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 300 }, { forma: "FIADO", valor: 200 }],
        },
        null,
      );
      await caixasService.fechar(caixa.id, { valorInformado: 1300 }); // nenhum caixa fica aberto agora

      await expect(service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 100 })).rejects.toThrow(ApiException);

      const recarregada = await service.obterPorId(venda.id);
      expect(recarregada.valorPago).toBe(300); // não mutou a venda antes de falhar
      expect(recarregada.valorPendente).toBe(200);

      // Deixa um caixa aberto de novo para não quebrar os testes seguintes do arquivo.
      const caixaFinal = await abrirCaixa();
      await fecharConferindoSaldo(caixaFinal.id, 1000);
    });

    it("baixarParcela usa o caixa ATUALMENTE aberto quando o caixa original da venda já foi fechado", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixaOriginal = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixaOriginal.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
        },
        null,
      );
      const parcelaId = String(venda.parcelas[0]!._id);

      await fecharConferindoSaldo(caixaOriginal.id, 1100);
      const caixaAtual = await abrirCaixa();

      const atualizada = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "PIX" });
      expect(atualizada.status).toBe("concluida");

      // Etapa 18.2 — `tipo: "venda"` para os dois movimentos agora (o do ato e
      // o da baixa); distinguido pelo caixaId, que é exatamente o que este
      // teste verifica (a baixa vai para o caixa ATUAL, nunca o original).
      const movimentos = await movimentosDaVenda(venda.id);
      const daBaixa = movimentos.find((m) => m["tipo"] === "venda" && String(m["caixaId"]) === caixaAtual.id);
      expect(daBaixa).toBeTruthy();
      expect(String(daBaixa?.["caixaId"])).toBe(caixaAtual.id);
      expect(String(daBaixa?.["caixaId"])).not.toBe(caixaOriginal.id);
      await fecharConferindoSaldo(caixaAtual.id, 1200);
    });

    it("baixarParcela sem nenhum caixa aberto é rejeitado sem alterar a venda", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
        },
        null,
      );
      const parcelaId = String(venda.parcelas[0]!._id);
      await fecharConferindoSaldo(caixa.id, 1100);

      await expect(service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO" })).rejects.toThrow(ApiException);

      const recarregada = await service.obterPorId(venda.id);
      expect(recarregada.parcelas[0]?.pagoEm).toBeNull(); // parcela não foi mutada antes de falhar

      const caixaFinal = await abrirCaixa();
      await fecharConferindoSaldo(caixaFinal.id, 1000);
    });

    it("idempotência do recebimento continua segura mesmo com o caixa resolvido dinamicamente: retry não duplica nem recontabiliza", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 200 }, { forma: "FIADO", valor: 300 }],
        },
        null,
      );
      const chave = `recebimento-10.10-retry-${Date.now()}`;

      const primeira = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 100, idempotencyKey: chave });
      const segunda = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 100, idempotencyKey: chave });
      expect(primeira.valorPago).toBe(300);
      expect(segunda.valorPago).toBe(300); // não dobrou

      const movimentos = await movimentosDaVenda(venda.id);
      const doRecebimento = movimentos.filter((m) => m["idempotencyKey"] === `${venda.id}:recebimento:${chave}`);
      expect(doRecebimento).toHaveLength(1);
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    // Regressão completa (X): rodar este arquivo inteiro junto com a suíte
    // completa do projeto — nenhuma expectativa das Etapas 10.1–10.9 foi
    // alterada por esta consolidação, apenas o ponto de resolução do caixa em
    // `receberPagamento`/`baixarParcela` (antes `venda.caixaId`, agora o
    // caixa atualmente aberto).
  });

  describe("cancelamento no caixa atual + baixa de parcela estruturada (Etapa 10.11)", () => {
    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    describe("cancelamento: caixa atual, nunca venda.caixaId", () => {
      it("A. Caixa A fechado + Caixa B aberto: cancelamento lança o movimento no Caixa B, nenhum no Caixa A", async () => {
        const produto = await criarProdutoComEstoque(200, 5);
        const vendedor = await criarVendedor();
        const caixaA = await abrirCaixa();

        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixaA.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
          },
          null,
        );
        expect(venda.caixaId).toBe(caixaA.id); // venda.caixaId continua sendo o caixa ORIGINAL

        await fecharConferindoSaldo(caixaA.id, 1200);
        const caixaB = await abrirCaixa();

        const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste A" }, null);
        expect(cancelada.status).toBe("cancelada");
        expect(cancelada.caixaId).toBe(caixaA.id); // venda.caixaId NUNCA muda de significado

        const movimentos = await movimentosDaVenda(venda.id);
        const doCancelamento = movimentos.find((m) => m["tipo"] === "cancelamento");
        expect(String(doCancelamento?.["caixaId"])).toBe(caixaB.id);
        expect(String(doCancelamento?.["caixaId"])).not.toBe(caixaA.id);
        await caixasService.fechar(caixaB.id, { valorInformado: 800 }); // 1000 - 200 devolvidos
      });

      it("B. nenhum caixa aberto: cancelamento rejeitado, venda e estoque intactos, nenhum movimento", async () => {
        const produto = await criarProdutoComEstoque(150, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 150 }],
          },
          null,
        );
        await caixasService.fechar(caixa.id, { valorInformado: 1150 }); // nenhum caixa fica aberto

        await expect(service.cancelar(venda.id, { tipo: "integral", motivo: "Teste B" }, null)).rejects.toThrow(ApiException);

        const recarregada = await service.obterPorId(venda.id);
        expect(recarregada.status).toBe("concluida"); // não mudou
        const atualizado = await produtosService.obterPorId(produto.produtoId);
        const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
        expect(tamanho.quantidade).toBe(4); // estoque intacto (não devolvido)
        const movimentos = await movimentosDaVenda(venda.id);
        expect(movimentos.filter((m) => m["tipo"] === "cancelamento")).toHaveLength(0);

        const caixaFinal = await abrirCaixa();
        await fecharConferindoSaldo(caixaFinal.id, 1000);
      });

      it("C. cancelamento concorrente: estoque restaurado uma única vez (com caixa atual)", async () => {
        const produto = await criarProdutoComEstoque(100, 3);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 3 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 300 }],
          },
          null,
        );

        const resultados = await Promise.allSettled([
          service.cancelar(venda.id, { tipo: "integral", motivo: "Concorrente 1" }, null),
          service.cancelar(venda.id, { tipo: "integral", motivo: "Concorrente 2" }, null),
        ]);
        expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(resultados.filter((r) => r.status === "rejected")).toHaveLength(1);

        const atualizado = await produtosService.obterPorId(produto.produtoId);
        const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
        expect(tamanho.quantidade).toBe(3); // nunca 6

        const movimentos = await movimentosDaVenda(venda.id);
        expect(movimentos.filter((m) => m["tipo"] === "cancelamento")).toHaveLength(1);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("D. cancelamento com descontoItem devolve o valor efetivo (subtotal), no caixa atual", async () => {
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [
              {
                produtoId: produto.produtoId,
                varianteId: produto.varianteId,
                tamanhoId: produto.tamanhoId,
                quantidade: 1,
                desconto: { tipo: "valor", valor: 20 },
              },
            ],
            pagamentos: [{ forma: "DINHEIRO", valor: 80 }],
          },
          null,
        );
        const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste D" }, null);
        expect(cancelada.valorDevolvido).toBe(80); // nunca 100
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("E. cancelamento com descontoVenda preserva o rateio proporcional (Etapa 10.9), no caixa atual", async () => {
        const produtoA = await criarProdutoComEstoque(100, 5);
        const produtoB = await criarProdutoComEstoque(200, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [
              { produtoId: produtoA.produtoId, varianteId: produtoA.varianteId, tamanhoId: produtoA.tamanhoId, quantidade: 1 },
              { produtoId: produtoB.produtoId, varianteId: produtoB.varianteId, tamanhoId: produtoB.tamanhoId, quantidade: 1 },
            ],
            descontoVenda: { tipo: "valor", valor: 30 },
            pagamentos: [{ forma: "DINHEIRO", valor: 270 }],
          },
          null,
        );
        const itemA = venda.itens.find((i) => i.produtoId === produtoA.produtoId)!;
        const devolvida = await service.cancelar(
          venda.id,
          { tipo: "parcial", motivo: "Teste E", itens: [{ itemId: String(itemA._id), quantidade: 1 }] },
          null,
        );
        expect(devolvida.cancelamentos[0]?.valorDevolvido).toBe(90); // 100 × (270/300)
        await caixasService.fechar(caixa.id, { valorInformado: 1180 }); // 1000 + 270 - 90
      });

      it("F. tarifa de adquirente nunca reduz o valor devolvido, no caixa atual", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 10 }] });
        const produto = await criarProdutoComEstoque(1000, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1, valor: 1000 }],
          },
          null,
        );
        const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste F" }, null);
        expect(cancelada.valorDevolvido).toBe(1000); // bruto, nunca 900 (líquido)
        const detalhe = await caixasService.obterDetalhe(caixa.id);
        expect(detalhe.resumo.devolucoes).toBe(1000);
        await fecharConferindoSaldo(caixa.id, 1000);
      });
    });

    describe("baixarParcela: pagamento estruturado + tarifa + caixa atual", () => {
      async function venderComUmaParcela(valorItem: number, valorPagoNaCriacao: number) {
        const produto = await criarProdutoComEstoque(valorItem, 5);
        const vendedor = await criarVendedor();
        const cliente = await criarCliente();
        const caixa = await abrirCaixa();
        const venda = await service.criar(
          {
            clienteId: cliente.id,
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: valorPagoNaCriacao }, { forma: "FIADO", valor: valorItem - valorPagoNaCriacao }],
          },
          null,
        );
        const parcelaId = String(venda.parcelas[0]!._id);
        return { venda, parcelaId, caixa };
      }

      it("G. baixa em DINHEIRO com { valor } de confirmação — tarifaAplicada null", async () => {
        const { venda, parcelaId, caixa } = await venderComUmaParcela(300, 100); // parcela = 200
        const atualizada = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO", valor: 200 });
        expect(atualizada.status).toBe("concluida");
        expect(atualizada.pagamentos[atualizada.pagamentos.length - 1]?.tarifaAplicada).toBeNull();
        expect(atualizada.pagamentos[atualizada.pagamentos.length - 1]?.modalidade).toBe("dinheiro");
        await fecharConferindoSaldo(caixa.id, 1300);
      });

      it("H. dinheiro: funciona, tarifaAplicada null", async () => {
        const { venda, parcelaId, caixa } = await venderComUmaParcela(300, 100);
        const atualizada = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO" });
        expect(atualizada.status).toBe("concluida");
        expect(atualizada.pagamentos[atualizada.pagamentos.length - 1]?.tarifaAplicada).toBeNull();
        await fecharConferindoSaldo(caixa.id, 1300);
      });

      it("I. PIX: funciona, tarifaAplicada null", async () => {
        const { venda, parcelaId, caixa } = await venderComUmaParcela(300, 100);
        const atualizada = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "PIX" });
        expect(atualizada.status).toBe("concluida");
        expect(atualizada.pagamentos[atualizada.pagamentos.length - 1]?.tarifaAplicada).toMatchObject({ adquirenteId: null, origemConfiguracao: "SEM_ADQUIRENTE", tipoTarifa: "ISENTO", valorTarifa: 0, acrescimo: 0 });
        await fecharConferindoSaldo(caixa.id, 1300);
      });

      it("J. débito + adquirente: tarifa calculada corretamente", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.99 }] });
        const { venda, parcelaId, caixa } = await venderComUmaParcela(500, 300); // parcela = 200
        const atualizada = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id });
        const pagamento = atualizada.pagamentos[atualizada.pagamentos.length - 1]!;
        expect(pagamento.tarifaAplicada?.valorTarifa).toBe(3.98); // 200 × 1,99%
        expect(pagamento.tarifaAplicada?.valorLiquido).toBe(196.02);
        await fecharConferindoSaldo(caixa.id, 1500);
      });

      it("K. crédito 3x + adquirente: usa a tarifa da configuração 3x", async () => {
        const adquirente = await criarAdquirente({
          tabelaTarifas: [
            { modalidade: "credito", parcelas: 1, percentual: 3.49 },
            { modalidade: "credito", parcelas: 3, percentual: 5 },
          ],
        });
        const { venda, parcelaId, caixa } = await venderComUmaParcela(1200, 600); // parcela = 600
        const atualizada = await service.baixarParcela(
          venda.id,
          parcelaId,
          { formaPagamento: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3 },
        );
        const pagamento = atualizada.pagamentos[atualizada.pagamentos.length - 1]!;
        expect(pagamento.tarifaAplicada?.percentual).toBe(5);
        expect(pagamento.tarifaAplicada?.valorTarifa).toBe(30); // 600 × 5%, nunca a de 1x (3,49%)
        await fecharConferindoSaldo(caixa.id, 2200);
      });

      it("L. crédito sem adquirente é rejeitado (VALIDATION_ERROR)", async () => {
        const { venda, parcelaId, caixa } = await venderComUmaParcela(300, 100);
        await expect(service.baixarParcela(venda.id, parcelaId, { formaPagamento: "CARTAO_DE_CREDITO", parcelas: 1 })).rejects.toThrow(ApiException);
        await caixasService.fechar(caixa.id, { valorInformado: 1100 }); // parcela não foi baixada, nada mudou
      });

      it("M. crédito com parcelamento NÃO configurado é rejeitado", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] });
        const { venda, parcelaId, caixa } = await venderComUmaParcela(300, 100);
        await expect(
          service.baixarParcela(venda.id, parcelaId, { formaPagamento: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3 }),
        ).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1100);
      });

      it("N. adquirente inativa é rejeitada", async () => {
        const adquirente = await criarAdquirente({ ativo: false, tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.99 }] });
        const { venda, parcelaId, caixa } = await venderComUmaParcela(300, 100);
        await expect(service.baixarParcela(venda.id, parcelaId, { formaPagamento: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id })).rejects.toThrow(
          ApiException,
        );
        await fecharConferindoSaldo(caixa.id, 1100);
      });

      it("O. adquirente inexistente retorna NOT_FOUND", async () => {
        const { venda, parcelaId, caixa } = await venderComUmaParcela(300, 100);
        let erro: unknown = null;
        try {
          await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "CARTAO_DE_DEBITO", adquirenteId: "65f1a2b3c4d5e6f7a8b9c0d1" });
        } catch (capturado) {
          erro = capturado;
        }
        expect(erro).toBeInstanceOf(ApiException);
        expect((erro as ApiException).code).toBe("NOT_FOUND");
        await fecharConferindoSaldo(caixa.id, 1100);
      });

      it("P. valor informado maior que o valor da parcela é rejeitado", async () => {
        const { venda, parcelaId, caixa } = await venderComUmaParcela(300, 100); // parcela = 200
        await expect(service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO", valor: 201 })).rejects.toThrow(ApiException);
        const recarregada = await service.obterPorId(venda.id);
        expect(recarregada.parcelas[0]?.pagoEm).toBeNull(); // não baixou nada
        await fecharConferindoSaldo(caixa.id, 1100);
      });

      it("Q. duas baixas concorrentes da mesma parcela: só uma consome o saldo", async () => {
        const { venda, parcelaId, caixa } = await venderComUmaParcela(300, 100);
        const resultados = await Promise.allSettled([
          service.baixarParcela(venda.id, parcelaId, { formaPagamento: "PIX" }),
          service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO" }),
        ]);
        expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(resultados.filter((r) => r.status === "rejected")).toHaveLength(1);

        const final = await service.obterPorId(venda.id);
        expect(final.valorPago).toBe(300); // 100 + 200, nunca 100+400
        expect(final.valorPendente).toBe(0);
        expect(final.status).toBe("concluida");
        await fecharConferindoSaldo(caixa.id, 1300);
      });

      it("R. retry idempotente: não duplica pagamento nem movimento de caixa", async () => {
        const { venda, parcelaId, caixa } = await venderComUmaParcela(300, 100);
        const chave = `baixa-parcela-retry-${Date.now()}`;

        const primeira = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "PIX", idempotencyKey: chave });
        const segunda = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "PIX", idempotencyKey: chave });
        expect(primeira.valorPago).toBe(300);
        expect(segunda.valorPago).toBe(300); // não dobrou
        expect(segunda.pagamentos.filter((p) => p.idempotencyKey === chave)).toHaveLength(1);

        const movimentos = await movimentosDaVenda(venda.id);
        const daBaixa = movimentos.filter((m) => m["idempotencyKey"] === `${venda.id}:parcela:${chave}`);
        expect(daBaixa).toHaveLength(1);
        await fecharConferindoSaldo(caixa.id, 1300);
      });

      it("S. caixa original fechado + caixa atual aberto: movimento lançado no caixa atual", async () => {
        const { venda, parcelaId, caixa: caixaOriginal } = await venderComUmaParcela(300, 100);
        await fecharConferindoSaldo(caixaOriginal.id, 1100);
        const caixaAtual = await abrirCaixa();

        const atualizada = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO" });
        expect(atualizada.status).toBe("concluida");

        // Etapa 18.2 — os dois movimentos agora são `tipo: "venda"`; distinguido pelo caixaId.
        const movimentos = await movimentosDaVenda(venda.id);
        const daBaixa = movimentos.find((m) => m["tipo"] === "venda" && String(m["caixaId"]) === caixaAtual.id);
        expect(daBaixa).toBeTruthy();
        expect(String(daBaixa?.["caixaId"])).toBe(caixaAtual.id);
        expect(String(daBaixa?.["caixaId"])).not.toBe(caixaOriginal.id);
        await fecharConferindoSaldo(caixaAtual.id, 1200);
      });

      it("T. nenhum caixa aberto: rejeição sem mutação", async () => {
        const { venda, parcelaId, caixa } = await venderComUmaParcela(300, 100);
        await caixasService.fechar(caixa.id, { valorInformado: 1100 }); // nenhum caixa fica aberto

        await expect(service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO" })).rejects.toThrow(ApiException);

        const recarregada = await service.obterPorId(venda.id);
        expect(recarregada.parcelas[0]?.pagoEm).toBeNull();
        expect(recarregada.status).toBe("em_pagamento");

        const caixaFinal = await abrirCaixa();
        await fecharConferindoSaldo(caixaFinal.id, 1000);
      });

      it("U. tarifa não altera valorPago, valorPendente, valorFinal nem o valor do movimento de caixa", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 10 }] });
        const { venda, parcelaId, caixa } = await venderComUmaParcela(1000, 600); // parcela = 400
        const atualizada = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1 });

        expect(atualizada.valorPago).toBe(1000); // bruto, nunca 960
        expect(atualizada.valorPendente).toBe(0);
        expect(atualizada.valorFinal).toBe(1000);

        // Etapa 18.2 — distinguido pelo valor (400), já que o pagamento inicial (600) também é `tipo: "venda"`.
        const movimentos = await movimentosDaVenda(venda.id);
        const daBaixa = movimentos.find((m) => m["tipo"] === "venda" && m["valor"] === 400);
        expect(daBaixa?.["valor"]).toBe(400); // bruto, nunca 360 (líquido)
        await fecharConferindoSaldo(caixa.id, 2000);
      });

      it("V. snapshot da tarifa permanece histórico mesmo após alterar a tabela do adquirente", async () => {
        const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 5 }] });
        const { venda, parcelaId, caixa } = await venderComUmaParcela(500, 300); // parcela = 200
        await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 1 });

        await adquirentesService.atualizar(adquirente.id, { tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 9 }] });

        const recarregada = await service.obterPorId(venda.id);
        const pagamento = recarregada.pagamentos[recarregada.pagamentos.length - 1]!;
        expect(pagamento.tarifaAplicada?.percentual).toBe(5); // continua 5%, nunca 9%
        expect(pagamento.tarifaAplicada?.valorTarifa).toBe(10); // continua R$10, nunca R$18
        await fecharConferindoSaldo(caixa.id, 1500);
      });
    });
  });

  describe("auditoria de consistência financeira: receberPagamento × baixarParcela (Etapa 10.12)", () => {
    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    async function vendaFiadaDe1000Em2x() {
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "FIADO", valor: 1000, parcelas: 2 }],
        },
        null,
      );
      return { venda, caixa, parcela1Id: String(venda.parcelas[0]!._id), parcela2Id: String(venda.parcelas[1]!._id) };
    }

    it("CRÍTICO (Correção D2): receberPagamento quita a parcela 1; ela não aceita nova baixa; a parcela 2 quita o resto; valorPago nunca passa de valorFinal", async () => {
      // Venda com 2 parcelas de 500. Antes da Correção D2 o recebimento não tocava em `parcelas[]` (Etapa 10.11) e
      // só a checagem da Etapa 10.12 impedia pagar além do total; agora o recebimento é distribuído nas parcelas.
      const { venda, caixa, parcela1Id, parcela2Id } = await vendaFiadaDe1000Em2x();
      expect(venda.valorFinal).toBe(1000);
      expect(venda.valorPago).toBe(0);
      expect(venda.parcelas.map((p) => p.valor)).toEqual([500, 500]);

      const aposRecebimento = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 500 });
      expect(aposRecebimento.valorPago).toBe(500);
      expect(aposRecebimento.valorPendente).toBe(500);
      expect(aposRecebimento.parcelas[0]?.pagoEm).not.toBeNull(); // quitada pelo recebimento
      expect(aposRecebimento.parcelas[0]?.valorRecebido).toBe(500);
      expect(aposRecebimento.parcelas[1]?.pagoEm).toBeNull();

      // A parcela 1 está quitada: nova baixa é recusada.
      await expect(service.baixarParcela(venda.id, parcela1Id, { formaPagamento: "DINHEIRO" })).rejects.toThrow("Esta parcela já está quitada.");

      const aposBaixa2 = await service.baixarParcela(venda.id, parcela2Id, { formaPagamento: "DINHEIRO" });
      expect(aposBaixa2.valorPago).toBe(1000);
      expect(aposBaixa2.valorPendente).toBe(0);
      expect(aposBaixa2.status).toBe("concluida");

      const final = await service.obterPorId(venda.id);
      expect(final.valorPago).toBe(1000); // nunca 1500
      expect(final.valorPago).toBeLessThanOrEqual(final.valorFinal);
      expect(final.parcelas.every((p) => p.pagoEm)).toBe(true);
      await fecharConferindoSaldo(caixa.id, 2000);
    });

    it("CRÍTICO (Correção D2): receberPagamento parcial reduz o SALDO da parcela; a baixa cobra só o saldo", async () => {
      // 2 parcelas de 500; recebimento de 300 → parcela 1 com saldo 200. A baixa da parcela 1 cobra 200 (não 500).
      const { venda, caixa, parcela1Id, parcela2Id } = await vendaFiadaDe1000Em2x();
      await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300 });

      const aposBaixa1 = await service.baixarParcela(venda.id, parcela1Id, { formaPagamento: "DINHEIRO" });
      expect(aposBaixa1.valorPago).toBe(500); // 300 + 200
      expect(aposBaixa1.valorPendente).toBe(500);
      expect(aposBaixa1.pagamentos.at(-1)?.valor).toBe(200);

      const aposBaixa2 = await service.baixarParcela(venda.id, parcela2Id, { formaPagamento: "DINHEIRO" });
      expect(aposBaixa2.valorPago).toBe(1000);
      await expect(service.baixarParcela(venda.id, parcela2Id, { formaPagamento: "DINHEIRO" })).rejects.toThrow(ApiException);

      const final = await service.obterPorId(venda.id);
      expect(final.valorPago).toBe(1000); // nunca 1300
      expect(final.valorPago).toBeLessThanOrEqual(final.valorFinal);
      await fecharConferindoSaldo(caixa.id, 2000);
    });

    it("valorPago nunca excede valorFinal mesmo sob concorrência entre receberPagamento e baixarParcela", async () => {
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "FIADO", valor: 1000, parcelas: 2 }],
          // (FIADO acima) 2 parcelas de 500
        },
        null,
      );
      const parcela1Id = String(venda.parcelas[0]!._id);

      // Concorrência: um recebimento livre de 500 e a baixa da parcela 1
      // (também 500) disputando o MESMO saldo de 1000 (2×500).
      const resultados = await Promise.allSettled([
        service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 500 }),
        service.baixarParcela(venda.id, parcela1Id, { formaPagamento: "DINHEIRO" }),
      ]);

      const final = await service.obterPorId(venda.id);
      expect(final.valorPago).toBeLessThanOrEqual(final.valorFinal); // invariante fundamental — nunca 1000+500=1500
      expect(final.valorPendente).toBeGreaterThanOrEqual(0); // nunca negativo
      // Correção D2 — em qualquer ordem da corrida, o saldo das parcelas continua igual ao saldo da venda.
      expect(final.parcelas.reduce((t, p) => t + Math.round(p.valor * 100) - Math.round((p.pagoEm ? p.valor : (p.valorRecebido ?? 0)) * 100), 0)).toBe(Math.round(final.valorPendente * 100));

      // Como ambas operações pagam exatamente 500 (a soma bate exatamente com
      // valorFinal=1000), as duas PODEM coexistir legitimamente se
      // intercalarem corretamente — o que a correção garante é o invariante
      // acima, não necessariamente que as duas sempre sejam aceitas.
      const sucesso = resultados.filter((r) => r.status === "fulfilled");
      expect(sucesso.length).toBeGreaterThanOrEqual(1);
      await fecharConferindoSaldo(caixa.id, 1000 + final.valorPago); // Correção D2: a baixa pode perder a corrida (parcela já quitada pelo recebimento)
    });

    it("movimentos de caixa refletem exatamente o valorPago final, sem sobra nem falta", async () => {
      const { venda, caixa, parcela2Id } = await vendaFiadaDe1000Em2x();

      await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 500 }); // quita a parcela 1
      const final = await service.baixarParcela(venda.id, parcela2Id, { formaPagamento: "DINHEIRO" });
      expect(final.valorPago).toBe(1000);

      const movimentos = await movimentosDaVenda(venda.id);
      const somaMovimentos = movimentos.reduce((total, m) => total + (m["valor"] as number), 0);
      expect(somaMovimentos).toBe(final.valorPago); // caixa reflete exatamente o pago, sem duplicar
      await fecharConferindoSaldo(caixa.id, 2000);
    });
  });

  describe("idempotência financeira global e recuperação de cancelamento (Etapa 10.13)", () => {
    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    describe("idempotência cross-caixa", () => {
      it("receberPagamento: retry após troca de caixa não cria um segundo movimento", async () => {
        const produto = await criarProdutoComEstoque(1000, 5);
        const vendedor = await criarVendedor();
        const cliente = await criarCliente();
        const caixaA = await abrirCaixa();
        const venda = await service.criar(
          {
            clienteId: cliente.id,
            vendedorId: vendedor.id,
            caixaId: caixaA.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 400 }, { forma: "FIADO", valor: 600 }],
          },
          null,
        );
        const chave = `cross-caixa-recebimento-${Date.now()}`;

        const primeira = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300, idempotencyKey: chave });
        expect(primeira.valorPago).toBe(700);
        const movimentosAntes = await movimentosDaVenda(venda.id);
        const doRecebimento = movimentosAntes.find((m) => m["idempotencyKey"] === `${venda.id}:recebimento:${chave}`);
        expect(String(doRecebimento?.["caixaId"])).toBe(caixaA.id);

        await fecharConferindoSaldo(caixaA.id, 1700);
        const caixaB = await abrirCaixa();

        const retry = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300, idempotencyKey: chave });
        expect(retry.valorPago).toBe(700); // não dobrou

        const movimentosDepois = await movimentosDaVenda(venda.id);
        const doRecebimentoTodos = movimentosDepois.filter((m) => m["idempotencyKey"] === `${venda.id}:recebimento:${chave}`);
        expect(doRecebimentoTodos).toHaveLength(1); // exatamente 1 movimento no total
        expect(String(doRecebimentoTodos[0]?.["caixaId"])).toBe(caixaA.id); // continua no Caixa A
        expect(movimentosDepois.some((m) => String(m["caixaId"]) === caixaB.id)).toBe(false); // nada criado no Caixa B
        await fecharConferindoSaldo(caixaB.id, 1000);
      });

      it("baixarParcela: retry após troca de caixa não cria um segundo movimento", async () => {
        const produto = await criarProdutoComEstoque(300, 5);
        const vendedor = await criarVendedor();
        const cliente = await criarCliente();
        const caixaA = await abrirCaixa();
        const venda = await service.criar(
          {
            clienteId: cliente.id,
            vendedorId: vendedor.id,
            caixaId: caixaA.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
          },
          null,
        );
        const parcelaId = String(venda.parcelas[0]!._id);
        const chave = `cross-caixa-parcela-${Date.now()}`;

        const primeira = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO", idempotencyKey: chave });
        expect(primeira.status).toBe("concluida");

        await fecharConferindoSaldo(caixaA.id, 1300);
        const caixaB = await abrirCaixa();

        const retry = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO", idempotencyKey: chave });
        expect(retry.valorPago).toBe(300); // não dobrou

        const movimentos = await movimentosDaVenda(venda.id);
        const daBaixa = movimentos.filter((m) => m["idempotencyKey"] === `${venda.id}:parcela:${chave}`);
        expect(daBaixa).toHaveLength(1);
        expect(String(daBaixa[0]?.["caixaId"])).toBe(caixaA.id);
        expect(movimentos.some((m) => String(m["caixaId"]) === caixaB.id)).toBe(false);
        await fecharConferindoSaldo(caixaB.id, 1000);
      });

      it("cancelamento: retry após troca de caixa não cria um segundo movimento (estoque já restaurado permanece intacto)", async () => {
        const produto = await criarProdutoComEstoque(200, 5);
        const vendedor = await criarVendedor();
        const caixaA = await abrirCaixa();
        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixaA.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
          },
          null,
        );
        const chave = `cross-caixa-cancelamento-${Date.now()}`;

        const primeira = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste cross-caixa", idempotencyKey: chave }, null);
        expect(primeira.status).toBe("cancelada");

        await fecharConferindoSaldo(caixaA.id, 1000);
        const caixaB = await abrirCaixa();

        const retry = await service.cancelar(venda.id, { tipo: "integral", motivo: "Retry", idempotencyKey: chave }, null);
        expect(retry.status).toBe("cancelada");

        const movimentos = await movimentosDaVenda(venda.id);
        // Item 4 — um movimento por pagamento estornado, com chave derivada por pagamento (`…:cancelamento:<chave>:<pagamentoId>`).
        const doCancelamento = movimentos.filter((m) => String(m["idempotencyKey"] ?? "").startsWith(`${venda.id}:cancelamento:${chave}:`));
        expect(doCancelamento).toHaveLength(1);
        expect(String(doCancelamento[0]?.["caixaId"])).toBe(caixaA.id);
        expect(movimentos.some((m) => String(m["caixaId"]) === caixaB.id)).toBe(false);

        const atualizado = await produtosService.obterPorId(produto.produtoId);
        const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
        expect(tamanho.quantidade).toBe(5); // restaurado uma única vez
        await fecharConferindoSaldo(caixaB.id, 1000);
      });
    });

    describe("cancelamento: idempotência e recuperação de crash", () => {
      it("A. dois cancelamentos concorrentes com a MESMA chave: ambos convergem, 1 movimento, estoque restaurado uma vez", async () => {
        const produto = await criarProdutoComEstoque(150, 4);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 300 }],
          },
          null,
        );
        const chave = `cancelamento-concorrente-mesma-chave-${Date.now()}`;

        const resultados = await Promise.allSettled([
          service.cancelar(venda.id, { tipo: "integral", motivo: "Concorrente A", idempotencyKey: chave }, null),
          service.cancelar(venda.id, { tipo: "integral", motivo: "Concorrente B", idempotencyKey: chave }, null),
        ]);
        // Mesma chave = mesma operação: NENHUMA das duas é rejeitada.
        expect(resultados.every((r) => r.status === "fulfilled")).toBe(true);

        const atualizado = await produtosService.obterPorId(produto.produtoId);
        const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
        expect(tamanho.quantidade).toBe(4); // nunca 6 (restaurado só uma vez)

        const movimentos = await movimentosDaVenda(venda.id);
        expect(movimentos.filter((m) => m["tipo"] === "cancelamento")).toHaveLength(1);

        const final = await service.obterPorId(venda.id);
        expect(final.status).toBe("cancelada");
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("B. dois cancelamentos concorrentes com chaves DIFERENTES: só um vence, o outro é rejeitado", async () => {
        const produto = await criarProdutoComEstoque(150, 4);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 300 }],
          },
          null,
        );

        const resultados = await Promise.allSettled([
          service.cancelar(venda.id, { tipo: "integral", motivo: "Chave A", idempotencyKey: "chave-A" }, null),
          service.cancelar(venda.id, { tipo: "integral", motivo: "Chave B", idempotencyKey: "chave-B" }, null),
        ]);
        expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(resultados.filter((r) => r.status === "rejected")).toHaveLength(1);

        const atualizado = await produtosService.obterPorId(produto.produtoId);
        const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
        expect(tamanho.quantidade).toBe(4); // restaurado só uma vez

        const movimentos = await movimentosDaVenda(venda.id);
        expect(movimentos.filter((m) => m["tipo"] === "cancelamento")).toHaveLength(1);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("C./E./F. retry recupera cancelamento cujo estoque/movimento ainda não haviam sido concluídos (crash simulado)", async () => {
        const produto = await criarProdutoComEstoque(150, 4);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 300 }],
          },
          null,
        );
        const chave = `cancelamento-crash-${Date.now()}`;

        const primeira = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste crash", idempotencyKey: chave }, null);
        expect(primeira.status).toBe("cancelada");
        const antesDoCrash = await produtosService.obterPorId(produto.produtoId);
        expect(antesDoCrash.variantes[0]!.tamanhos[0]!.quantidade).toBe(4); // já restaurado normalmente

        // Simula "processo morreu ENTRE persistir a venda cancelada e
        // restaurar o estoque/lançar o caixa": desfaz manualmente os efeitos
        // (como se eles nunca tivessem acontecido), mas preserva o registro
        // `cancelamento` já persistido — exatamente o estado que um crash
        // real deixaria para trás.
        await connection
          .collection("produtos")
          .updateOne({ _id: new Types.ObjectId(produto.produtoId) }, { $inc: { "variantes.0.tamanhos.0.quantidade": -2 } });
        const movimentosAntes = await movimentosDaVenda(venda.id);
        await connection.collection("movimentos_caixa").deleteMany({ vendaId: venda.id, tipo: "cancelamento" });
        // Fase 60.4.3.4.18.3 — o estado simulado inclui `estadoRestauracao: "pendente"`: é o que o código atual grava
        // numa linha cuja devolução não foi confirmada. `restaurado:false` sem estado explícito agora é histórico
        // indeterminado e, de propósito, nunca é devolvido automaticamente (ver `classificarRestauracao`).
        await connection
          .collection("vendas")
          .updateOne(
            { _id: new Types.ObjectId(venda.id) },
            {
              $set: {
                "cancelamentos.$[].itens.$[].restaurado": false,
                "cancelamentos.$[].itens.$[].restaurando": false,
                "cancelamentos.$[].itens.$[].estadoRestauracao": "pendente",
              },
            },
          );

        const meioDoCrash = await produtosService.obterPorId(produto.produtoId);
        expect(meioDoCrash.variantes[0]!.tamanhos[0]!.quantidade).toBe(2); // "desfeito" — simula que nunca restaurou
        const semMovimento = await movimentosDaVenda(venda.id);
        expect(semMovimento.filter((m) => m["tipo"] === "cancelamento")).toHaveLength(0);
        expect(movimentosAntes.filter((m) => m["tipo"] === "cancelamento")).toHaveLength(1); // só para referência do que existia antes de apagar

        // Retry com a MESMA chave: reconhecido como replay, reconcilia o que falta.
        const retry = await service.cancelar(venda.id, { tipo: "integral", motivo: "Retry pós-crash", idempotencyKey: chave }, null);
        expect(retry.status).toBe("cancelada");

        const depoisDoRetry = await produtosService.obterPorId(produto.produtoId);
        expect(depoisDoRetry.variantes[0]!.tamanhos[0]!.quantidade).toBe(4); // restaurado de novo — nunca 6 (dobrado)

        const movimentosFinais = await movimentosDaVenda(venda.id);
        expect(movimentosFinais.filter((m) => m["tipo"] === "cancelamento")).toHaveLength(1); // recriado, nunca duplicado
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("D. retry após cancelamento já 100% concluído (mesma chave) apenas reconhece o replay, sem efeito adicional", async () => {
        const produto = await criarProdutoComEstoque(150, 4);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 300 }],
          },
          null,
        );
        const chave = `cancelamento-retry-simples-${Date.now()}`;

        await service.cancelar(venda.id, { tipo: "integral", motivo: "Primeira", idempotencyKey: chave }, null);
        const retry = await service.cancelar(venda.id, { tipo: "integral", motivo: "Retry", idempotencyKey: chave }, null);
        expect(retry.status).toBe("cancelada");
        expect(retry.cancelamentos[0]?.valorDevolvido).toBe(300); // H. consistência do valor devolvido

        const atualizado = await produtosService.obterPorId(produto.produtoId);
        expect(atualizado.variantes[0]!.tamanhos[0]!.quantidade).toBe(4);
        const movimentos = await movimentosDaVenda(venda.id);
        expect(movimentos.filter((m) => m["tipo"] === "cancelamento")).toHaveLength(1);
        await fecharConferindoSaldo(caixa.id, 1000);
      });

      it("venda cancelada por chave diferente/ausente continua rejeitando um segundo cancelamento (compatibilidade legada)", async () => {
        const produto = await criarProdutoComEstoque(100, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
          },
          null,
        );
        // Primeiro cancelamento SEM chave (payload legado).
        await service.cancelar(venda.id, { tipo: "integral", motivo: "Legado, sem chave" }, null);

        // Um segundo cancelamento, mesmo COM chave, nunca é tratado como
        // replay de uma operação que não tinha chave nenhuma.
        await expect(
          service.cancelar(venda.id, { tipo: "integral", motivo: "Retry com chave nova", idempotencyKey: "chave-nova" }, null),
        ).rejects.toThrow(ApiException);

        // E um cancelamento legado (sem chave) sobre uma venda JÁ cancelada
        // (mesmo que originalmente cancelada COM chave) também sempre rejeita.
        const produto2 = await criarProdutoComEstoque(100, 5);
        const venda2 = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto2.produtoId, varianteId: produto2.varianteId, tamanhoId: produto2.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
          },
          null,
        );
        await service.cancelar(venda2.id, { tipo: "integral", motivo: "Com chave", idempotencyKey: "alguma-chave" }, null);
        await expect(service.cancelar(venda2.id, { tipo: "integral", motivo: "Retry sem chave" }, null)).rejects.toThrow(ApiException);
        await fecharConferindoSaldo(caixa.id, 1000);
      });
    });

    describe("regressão", () => {
      it("vendas e cancelamentos sem idempotencyKey continuam funcionando exatamente como antes", async () => {
        const produto = await criarProdutoComEstoque(200, 5);
        const vendedor = await criarVendedor();
        const caixa = await abrirCaixa();
        const venda = await service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
          },
          null,
        );
        const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Sem chave" }, null);
        expect(cancelada.status).toBe("cancelada");
        expect(cancelada.valorDevolvido).toBe(200);

        const atualizado = await produtosService.obterPorId(produto.produtoId);
        expect(atualizado.variantes[0]!.tamanhos[0]!.quantidade).toBe(5);
        await fecharConferindoSaldo(caixa.id, 1000);
      });
    });
  });

  describe("conflito de chave e migração de índice (Etapa 10.14)", () => {
    it("L. venda A e venda B com a mesma idempotencyKey: a segunda é rejeitada por conflito, nunca devolve a venda errada", async () => {
      const produtoA = await criarProdutoComEstoque(100, 5);
      const produtoB = await criarProdutoComEstoque(200, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const chave = `chave-reusada-entre-vendas-${Date.now()}`;

      const vendaA = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produtoA.produtoId, varianteId: produtoA.varianteId, tamanhoId: produtoA.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
          idempotencyKey: chave,
        },
        null,
      );
      expect(vendaA.valorFinal).toBe(100);

      // Venda B usa a MESMA chave, mas é um pedido genuinamente diferente
      // (outro item, outro valor) — nunca deve ser confundida com a venda A.
      await expect(
        service.criar(
          {
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produtoB.produtoId, varianteId: produtoB.varianteId, tamanhoId: produtoB.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
            idempotencyKey: chave,
          },
          null,
        ),
      ).rejects.toThrow(ApiException);

      // Nem o estoque do produto B foi baixado, nem uma segunda venda foi criada.
      const produtoBAtualizado = await produtosService.obterPorId(produtoB.produtoId);
      expect(produtoBAtualizado.variantes[0]!.tamanhos[0]!.quantidade).toBe(5);
      const totalVendas = await connection.collection("vendas").countDocuments({ idempotencyKey: chave });
      expect(totalVendas).toBe(1); // só a venda A
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("retry genuíno da MESMA venda (idênticos itens/vendedor/caixa) com a mesma chave continua funcionando como replay", async () => {
      const produto = await criarProdutoComEstoque(150, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const chave = `retry-genuino-${Date.now()}`;
      const dados: DadosCriarVenda = {
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 150 }],
        idempotencyKey: chave,
      };

      const primeira = await service.criar(dados, null);
      const segunda = await service.criar(dados, null);
      expect(segunda.id).toBe(primeira.id);
      await fecharConferindoSaldo(caixa.id, 1150);
    });

  describe("Correção D1 (Fase 5.4, F06/A24) — a chave de idempotência só vale para a MESMA operação", () => {
    // Um teste que falhe no meio nunca deixa o caixa aberto para os seguintes (só um caixa aberto por vez).
    afterEach(async () => {
      const aberto = await caixasService.obterAtual();
      if (aberto) await caixasService.fechar(aberto.id, { valorInformado: aberto.resumo.dinheiroEsperado });
    });

    /**
     * Cenário-base: cliente, dois itens (um com desconto de item), desconto da venda e três linhas — DINHEIRO,
     * CARTÃO DE CRÉDITO 2x numa adquirente e FIADO 2x. Total: 2 × 100 (−10 no item) + 50 = 240 − 20 = 220.
     */
    async function montarCenario() {
      const produtoA = await criarProdutoComEstoque(100, 10);
      const produtoB = await criarProdutoComEstoque(50, 10);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const outroCliente = await criarCliente();
      const tarifas = [
        { modalidade: "credito" as const, parcelas: 1, percentual: 3 },
        { modalidade: "credito" as const, parcelas: 2, percentual: 4 },
        { modalidade: "credito" as const, parcelas: 3, percentual: 5 },
      ];
      const adquirente = await criarAdquirente({ tabelaTarifas: tarifas });
      const outraAdquirente = await criarAdquirente({ tabelaTarifas: tarifas });
      const caixa = await abrirCaixa();
      const chave = `d1-${Date.now()}-${sufixo()}`;
      const base: DadosCriarVenda = {
        clienteId: cliente.id,
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [
          { produtoId: produtoA.produtoId, varianteId: produtoA.varianteId, tamanhoId: produtoA.tamanhoId, quantidade: 2, desconto: { tipo: "valor", valor: 10 } },
          { produtoId: produtoB.produtoId, varianteId: produtoB.varianteId, tamanhoId: produtoB.tamanhoId, quantidade: 1 },
        ],
        descontoVenda: { tipo: "valor", valor: 20 },
        pagamentos: [
          { forma: "DINHEIRO", valor: 100 },
          { forma: "CARTAO_DE_CREDITO", valor: 70, adquirenteId: adquirente.id, parcelas: 2 },
          { forma: "FIADO", valor: 50, parcelas: 2 },
        ],
        idempotencyKey: chave,
      };
      return { produtoA, produtoB, vendedor, cliente, outroCliente, adquirente, outraAdquirente, caixa, chave, base };
    }

    async function retrato(chave: string, produtoIds: string[], caixaId: string) {
      const vendas = await connection.collection("vendas").find({ idempotencyKey: chave }).toArray();
      const estoques = [];
      for (const id of produtoIds) estoques.push((await produtosService.obterPorId(id)).variantes[0]!.tamanhos[0]!.quantidade);
      const movimentos = await connection.collection("movimentos_caixa").countDocuments({ caixaId: new Types.ObjectId(caixaId) });
      const saidasEstoque = await connection.collection("movimentacoes_estoque").countDocuments({ tipo: "saida", vendaId: vendas[0] ? String(vendas[0]._id) : "-" });
      return {
        vendas: vendas.length,
        venda: vendas[0] ? { valorPago: vendas[0]["valorPago"], valorPendente: vendas[0]["valorPendente"], pagamentos: (vendas[0]["pagamentos"] as unknown[]).length, parcelas: (vendas[0]["parcelas"] as unknown[]).length } : null,
        estoques,
        movimentos,
        saidasEstoque,
      };
    }

    async function fecharCaixa(caixaId: string) {
      const { resumo } = await caixasService.obterDetalhe(caixaId);
      await caixasService.fechar(caixaId, { valorInformado: resumo.dinheiroEsperado });
    }

    async function esperarConflito(promessa: Promise<unknown>): Promise<ApiException> {
      let erro: unknown = null;
      try {
        await promessa;
      } catch (capturado) {
        erro = capturado;
      }
      expect(erro).toBeInstanceOf(ApiException);
      const api = erro as ApiException;
      expect(api.getStatus()).toBe(409);
      expect(api.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
      return api;
    }

    it("mesma chave e MESMO payload devolve a venda original, sem nova venda, pagamento, movimento de caixa ou baixa de estoque", async () => {
      const c = await montarCenario();
      const primeira = await service.criar(c.base, null);
      const antes = await retrato(c.chave, [c.produtoA.produtoId, c.produtoB.produtoId], c.caixa.id);
      expect(antes.estoques).toEqual([8, 9]);
      expect(antes.saidasEstoque).toBe(2);

      const segunda = await service.criar(structuredClone(c.base), null);
      expect(segunda.id).toBe(primeira.id);
      expect(segunda.codigo).toBe(primeira.codigo);
      expect(await retrato(c.chave, [c.produtoA.produtoId, c.produtoB.produtoId], c.caixa.id)).toEqual(antes);
      await fecharCaixa(c.caixa.id);
    });

    it("equivalências semânticas continuam sendo a MESMA operação: ordem das propriedades, desconto numérico, parcelas ausentes na forma de parcela única", async () => {
      const c = await montarCenario();
      const primeira = await service.criar(c.base, null);
      const equivalente: DadosCriarVenda = {
        idempotencyKey: c.chave,
        pagamentos: [
          { valor: 100, forma: "DINHEIRO", parcelas: 1 },
          { parcelas: 2, adquirenteId: c.adquirente.id, valor: 70.0, forma: "CARTAO_DE_CREDITO" },
          { parcelas: 2, valor: 50, forma: "FIADO" },
        ],
        descontoVenda: 20,
        itens: [
          { quantidade: 2, tamanhoId: c.produtoA.tamanhoId, varianteId: c.produtoA.varianteId, produtoId: c.produtoA.produtoId, desconto: { valor: 10, tipo: "valor" } },
          { quantidade: 1, tamanhoId: c.produtoB.tamanhoId, varianteId: c.produtoB.varianteId, produtoId: c.produtoB.produtoId, desconto: { tipo: "valor", valor: 0 } },
        ],
        caixaId: c.caixa.id,
        vendedorId: c.vendedor.id,
        clienteId: c.cliente.id,
      };
      const segunda = await service.criar(equivalente, null);
      expect(segunda.id).toBe(primeira.id);
      expect(await connection.collection("vendas").countDocuments({ idempotencyKey: c.chave })).toBe(1);
      await fecharCaixa(c.caixa.id);
    });

    const variacoes: Array<[string, (c: Awaited<ReturnType<typeof montarCenario>>) => DadosCriarVenda]> = [
      ["forma de pagamento diferente (DINHEIRO → PIX)", (c) => ({ ...c.base, pagamentos: [{ forma: "PIX", valor: 100 }, c.base.pagamentos[1]!, c.base.pagamentos[2]!] })],
      ["valor de pagamento diferente (mesma soma)", (c) => ({ ...c.base, pagamentos: [{ forma: "DINHEIRO", valor: 90 }, { ...c.base.pagamentos[1]!, valor: 80 }, c.base.pagamentos[2]!] })],
      ["adquirente diferente", (c) => ({ ...c.base, pagamentos: [c.base.pagamentos[0]!, { ...c.base.pagamentos[1]!, adquirenteId: c.outraAdquirente.id }, c.base.pagamentos[2]!] })],
      ["parcelas do cartão diferentes (2x → 3x)", (c) => ({ ...c.base, pagamentos: [c.base.pagamentos[0]!, { ...c.base.pagamentos[1]!, parcelas: 3 }, c.base.pagamentos[2]!] })],
      ["parcelas do FIADO diferentes (2x → 1x)", (c) => ({ ...c.base, pagamentos: [c.base.pagamentos[0]!, c.base.pagamentos[1]!, { ...c.base.pagamentos[2]!, parcelas: 1 }] })],
      ["ordem das linhas de pagamento diferente (muda a forma principal)", (c) => ({ ...c.base, pagamentos: [c.base.pagamentos[1]!, c.base.pagamentos[0]!, c.base.pagamentos[2]!] })],
      ["linha de pagamento a mais", (c) => ({ ...c.base, pagamentos: [{ forma: "DINHEIRO", valor: 60 }, { forma: "PIX", valor: 40 }, c.base.pagamentos[1]!, c.base.pagamentos[2]!] })],
      ["cliente diferente", (c) => ({ ...c.base, clienteId: c.outroCliente.id })],
      ["sem cliente", (c) => ({ ...c.base, clienteId: null })],
      ["desconto da venda diferente", (c) => ({ ...c.base, descontoVenda: { tipo: "valor", valor: 30 } })],
      ["desconto da venda em percentual", (c) => ({ ...c.base, descontoVenda: { tipo: "percentual", valor: 20 } })],
      ["desconto do item diferente", (c) => ({ ...c.base, itens: [{ ...c.base.itens[0]!, desconto: { tipo: "valor", valor: 5 } }, c.base.itens[1]!] })],
      ["quantidade de item diferente", (c) => ({ ...c.base, itens: [{ ...c.base.itens[0]!, quantidade: 1 }, c.base.itens[1]!] })],
      ["item a menos", (c) => ({ ...c.base, itens: [c.base.itens[0]!] })],
      ["outro produto", (c) => ({ ...c.base, itens: [c.base.itens[1]!, c.base.itens[0]!] })],
      ["observação diferente", (c) => ({ ...c.base, observacao: "outra observação" })],
    ];
    for (const [descricao, variar] of variacoes) {
      it(`mesma chave com ${descricao}: 409 IDEMPOTENCY_KEY_CONFLICT, sem nenhum efeito colateral`, async () => {
        const c = await montarCenario();
        await service.criar(c.base, null);
        const antes = await retrato(c.chave, [c.produtoA.produtoId, c.produtoB.produtoId], c.caixa.id);
        const erro = await esperarConflito(service.criar(variar(c), null));
        expect(erro.message).toContain("Nada foi registrado agora");
        expect(await retrato(c.chave, [c.produtoA.produtoId, c.produtoB.produtoId], c.caixa.id)).toEqual(antes);
        await fecharCaixa(c.caixa.id);
      });
    }

    it("o 409 descreve a venda EFETIVAMENTE gravada (forma, valores, linhas) para a mesma vendedora — e nada para outra", async () => {
      const c = await montarCenario();
      const original = await service.criar(c.base, null);
      const erro = await esperarConflito(service.criar({ ...c.base, pagamentos: [{ forma: "PIX", valor: 100 }, c.base.pagamentos[1]!, c.base.pagamentos[2]!] }, null));
      const registrada = erro.detalhes?.["vendaRegistrada"] as Record<string, unknown>;
      expect(registrada["codigo"]).toBe(original.codigo);
      expect(registrada["formaPagamento"]).toBe("DINHEIRO");
      expect(registrada["valorFinal"]).toBe(220);
      expect(registrada["valorPago"]).toBe(170);
      expect(registrada["valorPendente"]).toBe(50);
      expect(registrada["parcelasFiado"]).toBe(2);
      expect(registrada["pagamentos"]).toEqual([
        { forma: "DINHEIRO", valor: 100, adquirenteId: null, parcelas: 1 },
        { forma: "CARTAO_DE_CREDITO", valor: 70, adquirenteId: c.adquirente.id, parcelas: 2 },
      ]);
      expect(erro.message).toContain(original.codigo);

      const outraVendedora = await criarVendedor();
      const deOutra = await esperarConflito(service.criar({ ...c.base, vendedorId: outraVendedora.id }, null));
      expect(deOutra.detalhes).toBeUndefined();
      expect(deOutra.message).not.toContain(original.codigo);
      await fecharCaixa(c.caixa.id);
    });

    it("concorrência: repetições SIMULTÂNEAS da mesma operação resultam em UMA venda e uma única baixa de estoque", async () => {
      const c = await montarCenario();
      const resultados = await Promise.all([1, 2, 3, 4].map(() => service.criar(structuredClone(c.base), null)));
      expect(new Set(resultados.map((venda) => venda.id)).size).toBe(1);
      const depois = await retrato(c.chave, [c.produtoA.produtoId, c.produtoB.produtoId], c.caixa.id);
      expect(depois.vendas).toBe(1);
      expect(depois.estoques).toEqual([8, 9]);
      expect(depois.saidasEstoque).toBe(2);
      expect(depois.movimentos).toBe(2); // DINHEIRO e CRÉDITO — o FIADO nunca entra no caixa
      await fecharCaixa(c.caixa.id);
    });

    it("concorrência: a mesma chave com dados DIFERENTES em andamento é recusada (409) — uma venda, só a da operação que chegou primeiro", async () => {
      const c = await montarCenario();
      const diferente: DadosCriarVenda = { ...c.base, pagamentos: [{ forma: "PIX", valor: 100 }, c.base.pagamentos[1]!, c.base.pagamentos[2]!] };
      const [primeira, segunda] = await Promise.allSettled([service.criar(c.base, null), service.criar(diferente, null)]);
      expect(primeira.status).toBe("fulfilled");
      expect(segunda.status).toBe("rejected");
      const motivo = (segunda as PromiseRejectedResult).reason as ApiException;
      expect(motivo.getStatus()).toBe(409);
      expect(motivo.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
      const depois = await retrato(c.chave, [c.produtoA.produtoId, c.produtoB.produtoId], c.caixa.id);
      expect(depois.vendas).toBe(1);
      expect(depois.estoques).toEqual([8, 9]);
      const gravada = await connection.collection("vendas").findOne({ idempotencyKey: c.chave });
      expect(gravada?.["formaPagamento"]).toBe("DINHEIRO");
      await fecharCaixa(c.caixa.id);
    });

    it("a impressão digital fica gravada na venda (sobrevive a reinício) e nunca sai na resposta da API", async () => {
      const c = await montarCenario();
      const venda = await service.criar(c.base, null);
      const bruto = await connection.collection("vendas").findOne({ idempotencyKey: c.chave });
      expect(String(bruto?.["idempotencyFingerprint"])).toMatch(/^v1:[0-9a-f]{64}$/);
      expect(Object.keys(venda.toJSON())).not.toContain("idempotencyFingerprint");
      await fecharCaixa(c.caixa.id);
    });

    it("venda gravada SEM impressão digital (anterior à correção): repetir a chave é 409 — nunca um 201 sem prova de que é a mesma operação", async () => {
      const c = await montarCenario();
      await service.criar(c.base, null);
      await connection.collection("vendas").updateOne({ idempotencyKey: c.chave }, { $set: { idempotencyFingerprint: null } });
      const antes = await retrato(c.chave, [c.produtoA.produtoId, c.produtoB.produtoId], c.caixa.id);
      await esperarConflito(service.criar(structuredClone(c.base), null));
      expect(await retrato(c.chave, [c.produtoA.produtoId, c.produtoB.produtoId], c.caixa.id)).toEqual(antes);
      await fecharCaixa(c.caixa.id);
    });
  });

    it("F. receberPagamento: mesma chave com valor DIFERENTE é rejeitado por conflito", async () => {
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 400 }, { forma: "FIADO", valor: 600 }],
        },
        null,
      );
      const chave = `recebimento-chave-conflitante-${Date.now()}`;

      const primeiro = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 200, idempotencyKey: chave });
      expect(primeiro.valorPago).toBe(600);

      await expect(
        service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300, idempotencyKey: chave }),
      ).rejects.toThrow(ApiException);

      const final = await service.obterPorId(venda.id);
      expect(final.valorPago).toBe(600); // nunca 900 (o segundo valor nunca foi aplicado)
      await fecharConferindoSaldo(caixa.id, 1600);
    });

    it("G. baixarParcela: mesma chave usada para uma PARCELA DIFERENTE é rejeitada por conflito", async () => {
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          clienteId: cliente.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "FIADO", valor: 1000, parcelas: 2 }],
        },
        null,
      );
      const parcela1Id = String(venda.parcelas[0]!._id);
      const parcela2Id = String(venda.parcelas[1]!._id);
      const chave = `parcela-chave-conflitante-${Date.now()}`;

      const primeira = await service.baixarParcela(venda.id, parcela1Id, { formaPagamento: "DINHEIRO", idempotencyKey: chave });
      expect(primeira.parcelas.filter((parcela) => parcela.pagoEm).length).toBe(1);

      await expect(service.baixarParcela(venda.id, parcela2Id, { formaPagamento: "DINHEIRO", idempotencyKey: chave })).rejects.toThrow(ApiException);

      const final = await service.obterPorId(venda.id);
      expect(final.parcelas.filter((parcela) => parcela.pagoEm).length).toBe(1); // a parcela 2 nunca foi baixada
      expect(final.parcelas[1]?.pagoEm).toBeNull();
      await fecharConferindoSaldo(caixa.id, 1500);
    });

    it("H. cancelar: mesma chave com tipo/itens DIFERENTES é rejeitada por conflito", async () => {
      const produtoA = await criarProdutoComEstoque(100, 5);
      const produtoB = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          clienteId: cliente.id,
          itens: [
            { produtoId: produtoA.produtoId, varianteId: produtoA.varianteId, tamanhoId: produtoA.tamanhoId, quantidade: 1 },
            { produtoId: produtoB.produtoId, varianteId: produtoB.varianteId, tamanhoId: produtoB.tamanhoId, quantidade: 1 },
          ],
          // Paga só metade (100 de 200) para que, mesmo após devolver o item A
          // (também 100), ainda reste saldo pendente do item B — mantendo a
          // venda em "em_pagamento" em vez de "concluida" pelo cancelamento
          // parcial coincidentemente zerar o pendente.
          pagamentos: [{ forma: "DINHEIRO", valor: 50 }, { forma: "FIADO", valor: 150 }],
        },
        null,
      );
      const itemA = venda.itens.find((i) => i.produtoId === produtoA.produtoId)!;
      const chave = `cancelamento-chave-conflitante-${Date.now()}`;

      const primeira = await service.cancelar(
        venda.id,
        { tipo: "parcial", motivo: "Só o item A", itens: [{ itemId: String(itemA._id), quantidade: 1 }], idempotencyKey: chave },
        null,
      );
      expect(primeira.status).toBe("em_pagamento"); // ainda restou o item B, com saldo pendente

      // Reusa a MESMA chave, mas agora pedindo um cancelamento INTEGRAL — operação diferente.
      await expect(
        service.cancelar(venda.id, { tipo: "integral", motivo: "Tentativa diferente", idempotencyKey: chave }, null),
      ).rejects.toThrow(ApiException);

      const final = await service.obterPorId(venda.id);
      expect(final.status).toBe("em_pagamento"); // não foi cancelada integralmente por engano
      // Caixa: 1000 inicial + 50 de entrada (pagamento parcial) - 50 de saída
      // (devolução do item A, limitada ao valorPago já recebido) = 1000. A
      // tentativa rejeitada de cancelamento integral nunca chega a mexer no caixa.
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("M./N. índice global do MovimentoCaixa: mesma chave em caixas diferentes nunca cria dois documentos", async () => {
      const caixaId1 = new Types.ObjectId().toString();
      const caixaId2 = new Types.ObjectId().toString();
      const chave = `indice-global-${Date.now()}`;
      const base = {
        dataHora: new Date(),
        tipo: "venda" as const,
        origem: "venda" as const,
        descricao: "Teste índice global",
        referencia: null,
        vendaId: null,
        vendaCodigo: null,
        formaPagamento: "DINHEIRO",
        valor: 100,
        sentido: "entrada" as const,
        responsavelId: null,
        responsavelNome: "Backoffice",
        observacao: "",
        motivo: null,
      };

      // Acesso direto ao repository via o módulo de caixas já carregado pelo VendasModule.
      const movimentosRepository = moduleRef.get(MovimentosCaixaRepository);
      const primeiro = await movimentosRepository.criar({ ...base, caixaId: caixaId1, idempotencyKey: chave });
      expect(primeiro.duplicado).toBe(false);

      // MESMA chave, CAIXA DIFERENTE — o índice global deve impedir um segundo documento.
      const segundo = await movimentosRepository.criar({ ...base, caixaId: caixaId2, idempotencyKey: chave });
      expect(segundo.duplicado).toBe(true);
      expect(String(segundo.movimento._id)).toBe(String(primeiro.movimento._id));
      expect(String(segundo.movimento.caixaId)).toBe(caixaId1); // continua no caixa ORIGINAL, nunca migra para caixaId2

      const total = await connection.collection("movimentos_caixa").countDocuments({ idempotencyKey: chave });
      expect(total).toBe(1);
    });
  });

  describe("estoque: reivindicação atômica de restauração (Etapa 10.14)", () => {
    it("O. duas requisições concorrentes reivindicando o MESMO item: só uma restaura o estoque", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
        },
        null,
      );
      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste reivindicação" }, null);
      const eventoId = String(cancelada.cancelamentos[0]!._id);
      const itemId = cancelada.cancelamentos[0]!.itens[0]!.itemId;

      // Reabre a reivindicação manualmente (simula um cenário onde duas
      // chamadas de reconciliação concorrentes disputam o MESMO item ainda
      // não restaurado) e dispara duas reivindicações concorrentes de verdade.
      await connection
        .collection("vendas")
        .updateOne({ _id: new Types.ObjectId(venda.id) }, { $set: { "cancelamentos.$[].itens.$[].restaurado": false, "cancelamentos.$[].itens.$[].restaurando": false } });

      const vendasRepository = moduleRef.get(VendasRepository);
      const resultados = await Promise.all([
        vendasRepository.reivindicarRestauracaoDeItem(venda.id, eventoId, itemId),
        vendasRepository.reivindicarRestauracaoDeItem(venda.id, eventoId, itemId),
      ]);
      expect(resultados.filter(Boolean)).toHaveLength(1); // só uma reivindicação vence
      // Caixa: 1000 inicial + 200 de entrada - 200 de saída (cancelamento integral) = 1000.
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("reivindicações de itens DIFERENTES nunca conflitam entre si", async () => {
      const produtoA = await criarProdutoComEstoque(100, 5);
      const produtoB = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            { produtoId: produtoA.produtoId, varianteId: produtoA.varianteId, tamanhoId: produtoA.tamanhoId, quantidade: 1 },
            { produtoId: produtoB.produtoId, varianteId: produtoB.varianteId, tamanhoId: produtoB.tamanhoId, quantidade: 1 },
          ],
          pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
        },
        null,
      );
      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste itens diferentes" }, null);
      const eventoId = String(cancelada.cancelamentos[0]!._id);
      const [itemId1, itemId2] = cancelada.cancelamentos[0]!.itens.map((i) => i.itemId);

      await connection
        .collection("vendas")
        .updateOne({ _id: new Types.ObjectId(venda.id) }, { $set: { "cancelamentos.$[].itens.$[].restaurado": false, "cancelamentos.$[].itens.$[].restaurando": false } });

      const vendasRepository = moduleRef.get(VendasRepository);
      const [resultado1, resultado2] = await Promise.all([
        vendasRepository.reivindicarRestauracaoDeItem(venda.id, eventoId, itemId1!),
        vendasRepository.reivindicarRestauracaoDeItem(venda.id, eventoId, itemId2!),
      ]);
      expect(resultado1).toBe(true);
      expect(resultado2).toBe(true); // itens diferentes — ambas reivindicações vencem
      // Caixa: 1000 inicial + 200 de entrada - 200 de saída (cancelamento integral) = 1000.
      await fecharConferindoSaldo(caixa.id, 1000);
    });
  });

  describe("Etapa 10.22 — histórico de múltiplos eventos de cancelamento + restauração de estoque confirmada", () => {
    it("TESTE 1: uma devolução parcial cria exatamente 1 evento, com o item correto e restaurado=true ao final", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
        },
        null,
      );
      const itemId = String(venda.itens[0]!._id);

      const devolvida = await service.cancelar(venda.id, { tipo: "parcial", motivo: "Teste 1", itens: [{ itemId, quantidade: 1 }] }, null);

      expect(devolvida.cancelamentos).toHaveLength(1);
      expect(devolvida.cancelamentos[0]?.itens).toHaveLength(1);
      expect(devolvida.cancelamentos[0]?.itens[0]?.itemId).toBe(itemId);
      expect(devolvida.cancelamentos[0]?.itens[0]?.quantidade).toBe(1);

      // `restaurarEstoquePendente` persiste `restaurado:true` via `updateOne`
      // direto (não via `.save()`) — o objeto `devolvida` devolvido por
      // `cancelar()` é o snapshot de ANTES dessa restauração; a confirmação
      // final precisa ser lida de volta do banco.
      const confirmada = await service.obterPorId(venda.id);
      expect(confirmada.cancelamentos[0]?.itens[0]?.restaurado).toBe(true);

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(4); // 5 - 2 (venda) + 1 (devolução) = 4
      // Caixa: 1000 inicial + 200 de entrada - 100 de saída (devolução de 1 de 2 unidades a 100 cada) = 1100.
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("TESTE 2/3: três devoluções parciais sucessivas do mesmo item acumulam 3 eventos — nenhum sobrescreve o anterior", async () => {
      const produto = await criarProdutoComEstoque(100, 6);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 3 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 300 }],
        },
        null,
      );
      const itemId = String(venda.itens[0]!._id);

      const d1 = await service.cancelar(venda.id, { tipo: "parcial", motivo: "Devolução 1", itens: [{ itemId, quantidade: 1 }] }, null);
      expect(d1.cancelamentos).toHaveLength(1);

      const d2 = await service.cancelar(venda.id, { tipo: "parcial", motivo: "Devolução 2", itens: [{ itemId, quantidade: 1 }] }, null);
      expect(d2.cancelamentos).toHaveLength(2);
      expect(d2.cancelamentos[0]?.motivo).toBe("Devolução 1"); // primeiro evento PRESERVADO, nunca sobrescrito

      const d3 = await service.cancelar(venda.id, { tipo: "parcial", motivo: "Devolução 3", itens: [{ itemId, quantidade: 1 }] }, null);
      expect(d3.cancelamentos).toHaveLength(3);
      expect(d3.cancelamentos.map((e) => e.motivo)).toEqual(["Devolução 1", "Devolução 2", "Devolução 3"]);
      expect(d3.status).toBe("cancelada"); // as 3 unidades da venda foram todas devolvidas

      // Confirmação final lida do banco (ver TESTE 1 sobre por que o objeto
      // devolvido por `cancelar()` pode estar defasado quanto a `restaurado`).
      const confirmada = await service.obterPorId(venda.id);
      expect(confirmada.cancelamentos.every((e) => e.itens[0]?.restaurado)).toBe(true); // todos os 3 eventos confirmados restaurados

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(6); // 6 - 3 (venda) + 3 (3 devoluções de 1 unidade cada) = 6
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("TESTE 4: replay da mesma idempotencyKey não cria um segundo evento nem duplica a restauração", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
        },
        null,
      );
      const itemId = String(venda.itens[0]!._id);
      const chave = `teste4-replay-${Date.now()}`;

      const primeira = await service.cancelar(venda.id, { tipo: "parcial", motivo: "Teste 4", itens: [{ itemId, quantidade: 1 }], idempotencyKey: chave }, null);
      expect(primeira.cancelamentos).toHaveLength(1);

      const replay = await service.cancelar(venda.id, { tipo: "parcial", motivo: "Teste 4", itens: [{ itemId, quantidade: 1 }], idempotencyKey: chave }, null);
      expect(replay.cancelamentos).toHaveLength(1); // nenhum segundo evento
      expect(replay.valorDevolvido).toBe(primeira.valorDevolvido); // nenhum segundo estorno

      const atualizado = await produtosService.obterPorId(produto.produtoId);
      const tamanho = atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
      expect(tamanho.quantidade).toBe(4); // nenhuma segunda baixa/restauração: 5-2+1=4, nunca 5
      // Caixa: 1000 inicial + 200 de entrada - 100 de saída (devolução de 1 de 2 unidades a 100 cada, uma única vez) = 1100.
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("TESTE 5: duas devoluções parciais concorrentes de itens DIFERENTES são ambas preservadas, nenhum evento perdido", async () => {
      const produtoA = await criarProdutoComEstoque(100, 5);
      const produtoB = await criarProdutoComEstoque(150, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [
            { produtoId: produtoA.produtoId, varianteId: produtoA.varianteId, tamanhoId: produtoA.tamanhoId, quantidade: 1 },
            { produtoId: produtoB.produtoId, varianteId: produtoB.varianteId, tamanhoId: produtoB.tamanhoId, quantidade: 1 },
          ],
          pagamentos: [{ forma: "DINHEIRO", valor: 250 }],
        },
        null,
      );
      const itemA = venda.itens.find((i) => i.produtoId === produtoA.produtoId)!;
      const itemB = venda.itens.find((i) => i.produtoId === produtoB.produtoId)!;

      const resultados = await Promise.allSettled([
        service.cancelar(venda.id, { tipo: "parcial", motivo: "Devolução item A", itens: [{ itemId: String(itemA._id), quantidade: 1 }] }, null),
        service.cancelar(venda.id, { tipo: "parcial", motivo: "Devolução item B", itens: [{ itemId: String(itemB._id), quantidade: 1 }] }, null),
      ]);
      // Nenhuma das duas é rejeitada: são itens diferentes, não conflitam —
      // apenas colidem na escrita otimista do documento, resolvida pelo retry
      // de `salvarComRetentativa` (nunca perde um evento por causa da corrida).
      expect(resultados.every((r) => r.status === "fulfilled")).toBe(true);

      const final = await service.obterPorId(venda.id);
      expect(final.cancelamentos).toHaveLength(2);
      const motivos = final.cancelamentos.map((e) => e.motivo).sort();
      expect(motivos).toEqual(["Devolução item A", "Devolução item B"]);

      const produtoAAtual = await produtosService.obterPorId(produtoA.produtoId);
      const tamanhoA = produtoAAtual.variantes[0]!.tamanhos.find((t) => String(t._id) === produtoA.tamanhoId)!;
      expect(tamanhoA.quantidade).toBe(5); // restaurado
      const produtoBAtual = await produtosService.obterPorId(produtoB.produtoId);
      const tamanhoB = produtoBAtual.variantes[0]!.tamanhos.find((t) => String(t._id) === produtoB.tamanhoId)!;
      expect(tamanhoB.quantidade).toBe(5); // restaurado
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("TESTE 7/8: falha genuína na restauração física NUNCA marca restaurado=true e permanece retryable; retry posterior completa a restauração", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
        },
        null,
      );
      const chave = `teste7-falha-restauracao-${Date.now()}`;

      await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste 7", idempotencyKey: chave }, null);
      const antesDaFalha = await produtosService.obterPorId(produto.produtoId);
      expect(antesDaFalha.variantes[0]!.tamanhos[0]!.quantidade).toBe(5); // já restaurado normalmente pelo fluxo síncrono

      // Simula uma falha GENUÍNA de restauração (não "produto excluído"): reabre
      // a reivindicação (como se nunca tivesse sido confirmada) e força o
      // produto a um estado que faz `ajustarQuantidadeTamanho` rejeitar
      // (`resultado < 0`) — sem usar mocks, só estado real do MongoDB.
      // Fase 60.4.3.4.18.3 — inclui `estadoRestauracao: "pendente"` (estado gravado pelo código atual numa linha não
      // confirmada); sem ele, a linha seria histórico indeterminado e nenhum caminho a devolveria.
      await connection
        .collection("vendas")
        .updateOne(
          { _id: new Types.ObjectId(venda.id) },
          {
            $set: {
              "cancelamentos.$[].itens.$[].restaurado": false,
              "cancelamentos.$[].itens.$[].restaurando": false,
              "cancelamentos.$[].itens.$[].estadoRestauracao": "pendente",
            },
          },
        );
      await connection.collection("produtos").updateOne({ _id: new Types.ObjectId(produto.produtoId) }, { $set: { "variantes.0.tamanhos.0.quantidade": -100 } });

      // Retry (mesma idempotencyKey) tenta reconciliar — a restauração falha
      // genuinamente; o item deve permanecer restaurado=false (nunca marcado
      // sem confirmação real de sucesso).
      const retryComFalha = await service.cancelar(venda.id, { tipo: "integral", motivo: "Retry com falha", idempotencyKey: chave }, null);
      expect(retryComFalha.status).toBe("cancelada"); // a venda em si não é afetada pela falha de restauração
      const docApósFalha = await connection.collection("vendas").findOne({ _id: new Types.ObjectId(venda.id) });
      const eventoApósFalha = (docApósFalha!["cancelamentos"] as { itens: { itemId: string; restaurado: boolean; restaurando: boolean }[] }[])[0]!;
      expect(eventoApósFalha.itens[0]!.restaurado).toBe(false); // NUNCA marcado sem sucesso confirmado
      expect(eventoApósFalha.itens[0]!.restaurando).toBe(false); // reivindicação liberada — retryable

      // Corrige o estado do produto (simula que o problema real foi resolvido)
      // e tenta de novo (TESTE 8): a restauração agora deve completar sozinha,
      // dentro do próprio fluxo de `cancelar()` (nada de reivindicação manual).
      await connection.collection("produtos").updateOne({ _id: new Types.ObjectId(produto.produtoId) }, { $set: { "variantes.0.tamanhos.0.quantidade": 0 } });

      const retryComSucesso = await service.cancelar(venda.id, { tipo: "integral", motivo: "Retry com sucesso", idempotencyKey: chave }, null);
      expect(retryComSucesso.status).toBe("cancelada");
      const docFinal = await connection.collection("vendas").findOne({ _id: new Types.ObjectId(venda.id) });
      const eventoFinal = (docFinal!["cancelamentos"] as { itens: { restaurado: boolean }[] }[])[0]!;
      expect(eventoFinal.itens[0]!.restaurado).toBe(true);
      const produtoFinal = await produtosService.obterPorId(produto.produtoId);
      expect(produtoFinal.variantes[0]!.tamanhos[0]!.quantidade).toBe(2); // 0 + 2 restaurado, nunca duplicado
      await fecharConferindoSaldo(caixa.id, 1000);
    });
  });

  describe("auditoria de pagamentos, parcelas e idempotência (Etapa 10.15)", () => {
    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    it("receberPagamento: retry recupera um movimento de caixa ausente (crash simulado) sem duplicar o pagamento", async () => {
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 400 }, { forma: "FIADO", valor: 600 }],
        },
        null,
      );
      const chave = `crash-recebimento-${Date.now()}`;

      const primeira = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300, idempotencyKey: chave });
      expect(primeira.valorPago).toBe(700);
      const antesDoCrash = await movimentosDaVenda(venda.id);
      expect(antesDoCrash.filter((m) => m["idempotencyKey"] === `${venda.id}:recebimento:${chave}`)).toHaveLength(1);

      // Simula "processo morreu ENTRE salvar a venda e lançar o movimento de
      // caixa": apaga só o movimento do RECEBIMENTO, preservando o pagamento
      // já persistido na venda e o movimento original da criação. Etapa 18.2
      // — os dois são `tipo: "venda"` agora, então isola pelo idempotencyKey
      // (identifica exatamente o movimento do recebimento, nunca o original).
      await connection.collection("movimentos_caixa").deleteMany({ vendaId: venda.id, idempotencyKey: `${venda.id}:recebimento:${chave}` });
      const semMovimento = await movimentosDaVenda(venda.id);
      expect(semMovimento.filter((m) => m["idempotencyKey"] === `${venda.id}:recebimento:${chave}`)).toHaveLength(0);

      // Retry com a MESMA chave e o MESMO valor: reconhecido como replay do
      // pagamento (nunca reaplica), mas RECRIA o movimento que faltava.
      const retry = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300, idempotencyKey: chave });
      expect(retry.valorPago).toBe(700); // nunca 1000 (nunca reaplicado)
      expect(retry.pagamentos.filter((p) => p.idempotencyKey === chave)).toHaveLength(1); // 1 pagamento, nunca 2

      const depoisDoRetry = await movimentosDaVenda(venda.id);
      expect(depoisDoRetry.filter((m) => m["idempotencyKey"] === `${venda.id}:recebimento:${chave}`)).toHaveLength(1); // recriado, nunca duplicado
      await fecharConferindoSaldo(caixa.id, 1700);
    });

    it("baixarParcela: retry recupera um movimento de caixa ausente (crash simulado) sem duplicar o pagamento", async () => {
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200 }],
        },
        null,
      );
      const parcelaId = String(venda.parcelas[0]!._id);
      const chave = `crash-parcela-${Date.now()}`;

      const primeira = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO", idempotencyKey: chave });
      expect(primeira.status).toBe("concluida");
      expect(primeira.parcelas[0]?.pagoEm).not.toBeNull();

      // Etapa 18.2 — isola pelo idempotencyKey (ver justificativa no teste de `receberPagamento` acima).
      await connection.collection("movimentos_caixa").deleteMany({ vendaId: venda.id, idempotencyKey: `${venda.id}:parcela:${chave}` });
      const semMovimento = await movimentosDaVenda(venda.id);
      expect(semMovimento.filter((m) => m["idempotencyKey"] === `${venda.id}:parcela:${chave}`)).toHaveLength(0);

      const retry = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO", idempotencyKey: chave });
      expect(retry.valorPago).toBe(300); // nunca 400 (nunca rebaixada)
      expect(retry.parcelas.filter((parcela) => parcela.pagoEm).length).toBe(1);

      const depoisDoRetry = await movimentosDaVenda(venda.id);
      expect(depoisDoRetry.filter((m) => m["idempotencyKey"] === `${venda.id}:parcela:${chave}`)).toHaveLength(1);
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("baixarParcela: mesma chave reaproveitada para uma parcela DIFERENTE já paga por outro meio é rejeitada por conflito, nunca confunde as duas baixas", async () => {
      // 3 parcelas de valores não-uniformes (100 dividido em 3 não fecha
      // exato) — necessário para que a checagem por VALOR (proxy usado por
      // não existir vínculo explícito parcela↔pagamento em `PagamentoVenda`)
      // consiga distinguir uma parcela da outra neste teste.
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "FIADO", valor: 100, parcelas: 3 }],
        },
        null,
      );
      const [parcela1, , parcela3] = venda.parcelas;
      expect(parcela1!.valor).not.toBe(parcela3!.valor); // confirma o arredondamento desigual usado pelo teste

      const chave1 = `parcela-1-${Date.now()}`;
      await service.baixarParcela(venda.id, String(parcela1!._id), { formaPagamento: "DINHEIRO", idempotencyKey: chave1 });

      const chave3 = `parcela-3-${Date.now()}`;
      await service.baixarParcela(venda.id, String(parcela3!._id), { formaPagamento: "DINHEIRO", idempotencyKey: chave3 });

      // Reaproveita a chave da parcela 1 (valor diferente) pedindo a baixa da
      // parcela 3 — que JÁ está paga (por `chave3`, não por `chave1`). Nunca
      // pode devolver silenciosamente "sucesso" como se `chave1` tivesse sido
      // a responsável por baixar a parcela 3.
      await expect(
        service.baixarParcela(venda.id, String(parcela3!._id), { formaPagamento: "DINHEIRO", idempotencyKey: chave1 }),
      ).rejects.toThrow(ApiException);

      const final = await service.obterPorId(venda.id);
      expect(final.parcelas.filter((parcela) => parcela.pagoEm).length).toBe(2); // só 1 e 3, nada adicional
      expect(final.valorPago).toBe(final.parcelas.filter((p) => p.pagoEm).reduce((total, p) => total + p.valor, 0));

      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos.filter((m) => m["idempotencyKey"] === `${venda.id}:parcela:${chave1}`)).toHaveLength(1); // continua só o da parcela 1
      expect(movimentos.filter((m) => m["idempotencyKey"] === `${venda.id}:parcela:${chave3}`)).toHaveLength(1); // continua só o da parcela 3
      await fecharConferindoSaldo(caixa.id, 1000 + final.valorPago);
    });
  });

  describe("concorrência entre cancelamento e pagamento/recebimento (Etapa 10.19)", () => {
    it("cancelar × receberPagamento concorrentes: invariantes financeiros seguros em qualquer ordem de corrida", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "FIADO", valor: 500 }],
        },
        null,
      );
      expect(venda.valorPendente).toBe(500);

      const resultados = await Promise.allSettled([
        service.cancelar(venda.id, { tipo: "integral", motivo: "Concorrente com recebimento" }, null),
        service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300 }),
      ]);

      // O cancelamento nunca é bloqueado por um recebimento concorrente — só
      // outro cancelamento poderia impedi-lo, e não há nenhum aqui.
      expect(resultados[0]!.status).toBe("fulfilled");

      const final = await service.obterPorId(venda.id);
      expect(final.status).toBe("cancelada");
      expect(final.valorPago).toBeLessThanOrEqual(final.valorFinal); // nunca ultrapassa, em nenhuma ordem de corrida
      expect(final.valorPendente).toBe(0); // cancelamento sempre zera

      // Se o recebimento venceu a corrida ANTES do cancelamento consolidar,
      // o caixa reflete só o que foi de fato recebido (nunca o valor cheio do
      // item, regra da Etapa 10.9); se o recebimento foi rejeitado (viu a
      // venda já cancelada no retry), valorPago permanece 0.
      expect([0, 300]).toContain(final.valorPago);
      // `garantirMovimentoDeCancelamento` só lança movimento quando há algo a
      // devolver (`valorParaCaixa > 0`) — se o recebimento foi rejeitado
      // (valorPago=0), não há devolução nenhuma a registrar.
      const movimentoCancelamento = await connection.collection("movimentos_caixa").find({ vendaId: venda.id, tipo: "cancelamento" }).toArray();
      expect(movimentoCancelamento).toHaveLength(final.valorPago > 0 ? 1 : 0);
      if (final.valorPago > 0) expect(movimentoCancelamento[0]!["valor"]).toBe(final.valorPago); // devolução nunca excede o que foi recebido
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("cancelar × baixarParcela concorrentes: invariantes financeiros seguros em qualquer ordem de corrida", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "FIADO", valor: 500 }],
        },
        null,
      );
      const parcelaId = String(venda.parcelas[0]!._id);

      const resultados = await Promise.allSettled([
        service.cancelar(venda.id, { tipo: "integral", motivo: "Concorrente com baixa de parcela" }, null),
        service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO" }),
      ]);

      expect(resultados[0]!.status).toBe("fulfilled"); // cancelamento nunca é bloqueado pela baixa concorrente

      const final = await service.obterPorId(venda.id);
      expect(final.status).toBe("cancelada");
      expect(final.valorPago).toBeLessThanOrEqual(final.valorFinal);
      expect(final.valorPendente).toBe(0);
      expect([0, 500]).toContain(final.valorPago); // ou a parcela baixou antes do cancelamento, ou foi rejeitada (venda já cancelada)

      const movimentoCancelamento = await connection.collection("movimentos_caixa").find({ vendaId: venda.id, tipo: "cancelamento" }).toArray();
      expect(movimentoCancelamento).toHaveLength(final.valorPago > 0 ? 1 : 0);
      if (final.valorPago > 0) expect(movimentoCancelamento[0]!["valor"]).toBe(final.valorPago);
      await fecharConferindoSaldo(caixa.id, 1000);
    });
  });

  describe("retry CONCORRENTE (Promise.all) da mesma operação com a mesma chave (Etapa 10.20)", () => {
    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    it("receberPagamento: duas chamadas concorrentes com a MESMA chave e o MESMO valor nunca duplicam o pagamento", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "FIADO", valor: 500 }],
        },
        null,
      );
      const chave = `recebimento-concorrente-${Date.now()}`;

      const resultados = await Promise.allSettled([
        service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300, idempotencyKey: chave }),
        service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300, idempotencyKey: chave }),
      ]);
      // Mesma chave + mesmo valor = mesma operação: nenhuma das duas é rejeitada.
      expect(resultados.every((r) => r.status === "fulfilled")).toBe(true);

      const final = await service.obterPorId(venda.id);
      expect(final.valorPago).toBe(300); // nunca 600
      expect(final.valorPendente).toBe(200);
      expect(final.pagamentos.filter((p) => p.idempotencyKey === chave)).toHaveLength(1);

      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos.filter((m) => m["idempotencyKey"] === `${venda.id}:recebimento:${chave}`)).toHaveLength(1);
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("baixarParcela: duas chamadas concorrentes com a MESMA chave nunca duplicam a baixa", async () => {
      const produto = await criarProdutoComEstoque(500, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "FIADO", valor: 500 }],
        },
        null,
      );
      const parcelaId = String(venda.parcelas[0]!._id);
      const chave = `parcela-concorrente-${Date.now()}`;

      const resultados = await Promise.allSettled([
        service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO", idempotencyKey: chave }),
        service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO", idempotencyKey: chave }),
      ]);
      expect(resultados.every((r) => r.status === "fulfilled")).toBe(true);

      const final = await service.obterPorId(venda.id);
      expect(final.valorPago).toBe(500); // nunca 1000
      expect(final.valorPendente).toBe(0);
      expect(final.parcelas.filter((parcela) => parcela.pagoEm).length).toBe(1);
      expect(final.pagamentos.filter((p) => p.idempotencyKey === chave)).toHaveLength(1);

      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos.filter((m) => m["idempotencyKey"] === `${venda.id}:parcela:${chave}`)).toHaveLength(1);
      await fecharConferindoSaldo(caixa.id, 1500);
    });
  });

  describe("cenários cross-flow sequenciais: recebimento/baixa seguidos de cancelamento (Etapa 10.21)", () => {
    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    it("cenário E: receberPagamento (operação separada) seguido de cancelar — devolução capada ao que foi de fato recebido", async () => {
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "FIADO", valor: 1000 }],
        },
        null,
      );

      const aposRecebimento = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 400 });
      expect(aposRecebimento.valorPago).toBe(400);

      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste cross-flow E" }, null);
      expect(cancelada.status).toBe("cancelada");
      expect(cancelada.valorPago).toBe(400); // cancelar nunca mexe em valorPago
      expect(cancelada.valorPendente).toBe(0);
      expect(cancelada.valorDevolvido).toBe(1000); // valor econômico do item inteiro

      // Duas movimentações distintas e corretas: entrada do recebimento (400)
      // e saída do cancelamento CAPADA ao que foi de fato recebido (400,
      // nunca 1000) — mesma regra já aprovada na Etapa 10.9 para vendas
      // pagas na criação, agora confirmada quando o pagamento veio de uma
      // chamada SEPARADA de receberPagamento.
      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos.filter((m) => m["tipo"] === "venda")).toHaveLength(1);
      expect(movimentos.find((m) => m["tipo"] === "venda")?.["valor"]).toBe(400);
      expect(movimentos.filter((m) => m["tipo"] === "cancelamento")).toHaveLength(1);
      expect(movimentos.find((m) => m["tipo"] === "cancelamento")?.["valor"]).toBe(400);

      const produtoAtualizado = await produtosService.obterPorId(produto.produtoId);
      expect(produtoAtualizado.variantes[0]!.tamanhos[0]!.quantidade).toBe(5); // estoque restaurado integralmente
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("cenário F: baixarParcela (operação separada) seguido de cancelar — histórico da parcela preservado, devolução integral", async () => {
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: [{ forma: "FIADO", valor: 1000 }],
        },
        null,
      );
      const parcelaId = String(venda.parcelas[0]!._id);

      const aposBaixa = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "DINHEIRO" });
      expect(aposBaixa.status).toBe("concluida");
      expect(aposBaixa.valorPago).toBe(1000);

      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste cross-flow F" }, null);
      expect(cancelada.status).toBe("cancelada"); // transita de CONCLUIDA para cancelada normalmente
      expect(cancelada.valorPago).toBe(1000);
      expect(cancelada.valorDevolvido).toBe(1000);

      // O cancelamento nunca reescreve `parcelas[]` (separação de
      // responsabilidades já aprovada — mesmo princípio da Etapa 10.11 para
      // receberPagamento): o registro histórico de que a parcela foi paga
      // continua íntegro mesmo após a venda ser cancelada.
      expect(cancelada.parcelas[0]?.pagoEm).not.toBeNull();
      expect(cancelada.parcelas.filter((parcela) => parcela.pagoEm).length).toBe(1);

      const movimentos = await movimentosDaVenda(venda.id);
      expect(movimentos.filter((m) => m["tipo"] === "venda")).toHaveLength(1);
      expect(movimentos.find((m) => m["tipo"] === "venda")?.["valor"]).toBe(1000);
      expect(movimentos.filter((m) => m["tipo"] === "cancelamento")).toHaveLength(1);
      expect(movimentos.find((m) => m["tipo"] === "cancelamento")?.["valor"]).toBe(1000); // devolução integral, venda estava totalmente paga

      const produtoAtualizado = await produtosService.obterPorId(produto.produtoId);
      expect(produtoAtualizado.variantes[0]!.tamanhos[0]!.quantidade).toBe(5);
      await fecharConferindoSaldo(caixa.id, 1000);
    });
  });

  describe("formas de pagamento fechadas (Fase 5.1)", () => {
    const item = (produto: { produtoId: string; varianteId: string; tamanhoId: string }, quantidade = 1) => ({
      produtoId: produto.produtoId,
      varianteId: produto.varianteId,
      tamanhoId: produto.tamanhoId,
      quantidade,
    });

    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    async function estoqueDe(produto: { produtoId: string; tamanhoId: string }) {
      const atualizado = await produtosService.obterPorId(produto.produtoId);
      return atualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!.quantidade;
    }

    /** Detalhe de validação de uma `ApiException` (mensagens dos campos), para conferir o motivo exato da recusa. */
    async function motivoDaRecusa(promessa: Promise<unknown>): Promise<string> {
      const erro = await promessa.then(
        () => null,
        (e: unknown) => e,
      );
      expect(erro).toBeInstanceOf(ApiException);
      return JSON.stringify((erro as ApiException).getResponse());
    }

    it("aceita os cinco códigos numa mesma venda: cada linha recebida guarda o código e a modalidade derivada; FIADO vira o saldo e as parcelas", async () => {
      const adquirente = await criarAdquirente({
        tabelaTarifas: [
          { modalidade: "debito", parcelas: 1, percentual: 1.5 },
          { modalidade: "credito", parcelas: 2, percentual: 4 },
        ],
      });
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();

      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [item(produto)],
          pagamentos: [
            { forma: "DINHEIRO", valor: 50 },
            { forma: "PIX", valor: 50 },
            { forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, valor: 50 },
            { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 2, valor: 50 },
            { forma: "FIADO", parcelas: 2, valor: 100 },
          ],
        },
        null,
      );

      expect(venda.pagamentos.map((p) => [p.forma, p.modalidade])).toEqual([
        ["DINHEIRO", "dinheiro"],
        ["PIX", "pix"],
        ["CARTAO_DE_DEBITO", "debito"],
        ["CARTAO_DE_CREDITO", "credito"],
      ]);
      expect(venda.pagamentos[2]?.tarifaAplicada?.modalidade).toBe("debito");
      expect(venda.pagamentos[3]?.tarifaAplicada?.parcelas).toBe(2);
      expect(venda.valorPago).toBe(200);
      expect(venda.valorPendente).toBe(100);
      expect(venda.status).toBe("em_pagamento");
      expect(venda.formaPagamento).toBe("DINHEIRO");
      expect(venda.parcelas.map((p) => p.valor)).toEqual([50, 50]);
      // Só as linhas RECEBIDAS movimentam o caixa — nunca a linha FIADO.
      const formasNoCaixa = (await movimentosDaVenda(venda.id)).map((m) => m["formaPagamento"]).sort();
      expect(formasNoCaixa).toEqual(["CARTAO_DE_CREDITO", "CARTAO_DE_DEBITO", "DINHEIRO", "PIX"]);
      await fecharConferindoSaldo(caixa.id, 1200);
    });

    it("recusa qualquer valor fora dos cinco códigos (texto livre, grafia antiga, sinônimo, espaços), sem baixar estoque nem gravar venda", async () => {
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      for (const forma of ["Dinheiro", "dinheiro", "Pix", "Boleto", "CARTAO_DEBITO", "CARTAO_CREDITO", "  DINHEIRO  ", ""]) {
        const motivo = await motivoDaRecusa(
          service.criar({ vendedorId: vendedor.id, caixaId: caixa.id, itens: [item(produto)], pagamentos: [{ forma, valor: 100 }] }, null),
        );
        expect(motivo).toContain("Forma de pagamento inválida");
      }
      expect(await estoqueDe(produto)).toBe(10);
      expect(await connection.collection("vendas").countDocuments({ caixaId: caixa.id })).toBe(0);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("DINHEIRO e PIX: sempre em 1 parcela; dinheiro nunca tem adquirente (Item 4: o PIX pode tê-la)", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1 }] });
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const base = { vendedorId: vendedor.id, caixaId: caixa.id, itens: [item(produto)] };

      expect(await motivoDaRecusa(service.criar({ ...base, pagamentos: [{ forma: "DINHEIRO", adquirenteId: adquirente.id, valor: 100 }] }, null))).toContain(
        "Adquirente não deve ser informado",
      );
      for (const forma of ["DINHEIRO", "PIX"]) {
        expect(await motivoDaRecusa(service.criar({ ...base, pagamentos: [{ forma, parcelas: 2, valor: 100 }] }, null))).toContain("deve ser em 1 parcela");
      }
      const venda = await service.criar({ ...base, pagamentos: [{ forma: "PIX", valor: 100 }] }, null);
      expect(venda.pagamentos[0]?.adquirenteId).toBeNull();
      expect(venda.pagamentos[0]?.tarifaAplicada).toMatchObject({ adquirenteId: null, adquirenteNome: null, modalidade: "pix", origemConfiguracao: "SEM_ADQUIRENTE", tipoTarifa: "ISENTO", valorTarifa: 0, acrescimo: 0 });
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("CARTAO_DE_DEBITO: exige adquirente ativa com tarifa de débito e exatamente 1 parcela", async () => {
      const soCredito = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3 }] });
      const comDebito = await criarAdquirente({ tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.2 }] });
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const base = { vendedorId: vendedor.id, caixaId: caixa.id, itens: [item(produto)] };

      expect(await motivoDaRecusa(service.criar({ ...base, pagamentos: [{ forma: "CARTAO_DE_DEBITO", valor: 100 }] }, null))).toContain(
        "Adquirente é obrigatório para pagamento no débito",
      );
      expect(
        await motivoDaRecusa(service.criar({ ...base, pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: soCredito.id, valor: 100 }] }, null)),
      ).toContain("Pagamento no débito não está configurado para esta adquirente");
      expect(
        await motivoDaRecusa(
          service.criar({ ...base, pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: comDebito.id, parcelas: 2, valor: 100 }] }, null),
        ),
      ).toContain("Pagamento no débito deve ser em 1 parcela");

      const venda = await service.criar({ ...base, pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: comDebito.id, valor: 100 }] }, null);
      expect(venda.pagamentos[0]?.parcelas).toBe(1);
      expect(venda.pagamentos[0]?.tarifaAplicada?.valorTarifa).toBe(1.2);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("CARTAO_DE_CREDITO: aceita só as parcelas configuradas na adquirente (o limite é a tabela da adquirente)", async () => {
      const adquirente = await criarAdquirente({
        tabelaTarifas: [
          { modalidade: "credito", parcelas: 1, percentual: 3 },
          { modalidade: "credito", parcelas: 3, percentual: 5 },
        ],
      });
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const base = { vendedorId: vendedor.id, caixaId: caixa.id, itens: [item(produto)] };

      expect(
        await motivoDaRecusa(service.criar({ ...base, pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 4, valor: 100 }] }, null)),
      ).toContain("Crédito em 4x não está configurado para esta adquirente");
      expect(await motivoDaRecusa(service.criar({ ...base, pagamentos: [{ forma: "CARTAO_DE_CREDITO", parcelas: 1, valor: 100 }] }, null))).toContain(
        "Adquirente é obrigatório para pagamento no crédito",
      );
      const venda = await service.criar(
        { ...base, pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3, valor: 100 }] },
        null,
      );
      expect(venda.pagamentos[0]?.parcelas).toBe(3);
      expect(venda.pagamentos[0]?.tarifaAplicada?.percentual).toBe(5);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("FIADO: exige cliente, no máximo uma linha, sem adquirente, de 1 a 12 parcelas (12 aceito, 13 recusado)", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3 }] });
      const produto = await criarProdutoComEstoque(120, 10);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const base = { vendedorId: vendedor.id, caixaId: caixa.id, itens: [item(produto)] };

      expect(await motivoDaRecusa(service.criar({ ...base, pagamentos: [{ forma: "FIADO", valor: 120 }] }, null))).toContain(
        "Cliente é obrigatório para vendas com saldo pendente",
      );
      expect(
        await motivoDaRecusa(
          service.criar(
            {
              ...base,
              clienteId: cliente.id,
              pagamentos: [
                { forma: "FIADO", valor: 60 },
                { forma: "FIADO", valor: 60 },
              ],
            },
            null,
          ),
        ),
      ).toContain("no máximo uma linha FIADO");
      expect(
        await motivoDaRecusa(service.criar({ ...base, clienteId: cliente.id, pagamentos: [{ forma: "FIADO", adquirenteId: adquirente.id, valor: 120 }] }, null)),
      ).toContain("Adquirente não deve ser informada para FIADO");
      expect(
        await motivoDaRecusa(service.criar({ ...base, clienteId: cliente.id, pagamentos: [{ forma: "FIADO", parcelas: 13, valor: 120 }] }, null)),
      ).toContain("FIADO deve ter de 1 a 12 parcelas");
      expect(await estoqueDe(produto)).toBe(10);

      const venda = await service.criar({ ...base, clienteId: cliente.id, pagamentos: [{ forma: "FIADO", parcelas: 12, valor: 120 }] }, null);
      expect(venda.parcelas).toHaveLength(12);
      expect(venda.parcelas.every((p) => p.valor === 10)).toBe(true);
      expect(venda.valorPago).toBe(0);
      expect(venda.valorPendente).toBe(120);
      expect(venda.pagamentos).toHaveLength(0);
      expect(venda.formaPagamento).toBe("FIADO");
      expect(await movimentosDaVenda(venda.id)).toHaveLength(0); // fiado nunca movimenta o caixa
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("a soma das linhas, incluindo FIADO, precisa ser exatamente o valor final (nem a menos, nem a mais)", async () => {
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const base = { clienteId: cliente.id, vendedorId: vendedor.id, caixaId: caixa.id, itens: [item(produto)] };

      for (const pagamentos of [
        [{ forma: "DINHEIRO", valor: 60 }],
        [{ forma: "DINHEIRO", valor: 120 }],
        [
          { forma: "DINHEIRO", valor: 60 },
          { forma: "FIADO", valor: 30 },
        ],
        [],
      ]) {
        expect(await motivoDaRecusa(service.criar({ ...base, pagamentos }, null))).toContain("deve ser igual ao valor final da venda (100.00)");
      }
      expect(await estoqueDe(produto)).toBe(10);
      const venda = await service.criar(
        {
          ...base,
          pagamentos: [
            { forma: "DINHEIRO", valor: 60 },
            { forma: "FIADO", valor: 40 },
          ],
        },
        null,
      );
      expect(venda.valorPago).toBe(60);
      expect(venda.valorPendente).toBe(40);
      await fecharConferindoSaldo(caixa.id, 1060);
    });

    it("troco: só DINHEIRO aceita troco (lista publicada); o valor da linha nunca passa do valor final", async () => {
      const regras = listarFormasPagamento();
      expect(regras.filter((r) => r.troco).map((r) => r.codigo)).toEqual(["DINHEIRO"]);
      expect(regras.filter((r) => r.gaveta).map((r) => r.codigo)).toEqual(["DINHEIRO"]);
      expect(regras.map((r) => r.codigo)).toEqual(["DINHEIRO", "PIX", "CARTAO_DE_DEBITO", "CARTAO_DE_CREDITO", "FIADO"]);
      expect(regras.find((r) => r.codigo === "FIADO")?.parcelasMax).toBe(12);
      expect(regras.find((r) => r.codigo === "CARTAO_DE_CREDITO")?.parcelasMax).toBeNull();

      // O troco é calculado no PDV: a linha DINHEIRO chega com o valor da venda, nunca com o valor entregue pela cliente.
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      expect(
        await motivoDaRecusa(service.criar({ vendedorId: vendedor.id, caixaId: caixa.id, itens: [item(produto)], pagamentos: [{ forma: "DINHEIRO", valor: 150 }] }, null)),
      ).toContain("deve ser igual ao valor final");
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("FIADO é recusado no recebimento posterior e na baixa de parcela; as formas recebidas gravam o código e entram no caixa", async () => {
      const produto = await criarProdutoComEstoque(200, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        { clienteId: cliente.id, vendedorId: vendedor.id, caixaId: caixa.id, itens: [item(produto)], pagamentos: [{ forma: "FIADO", parcelas: 2, valor: 200 }] },
        null,
      );
      const parcelaId = String(venda.parcelas[0]!._id);

      expect(await motivoDaRecusa(service.receberPagamento(venda.id, { forma: "FIADO", valor: 50, idempotencyKey: `fiado-rec-${venda.id}` }))).toContain(
        "FIADO só é aceito na criação da venda",
      );
      expect(await motivoDaRecusa(service.receberPagamento(venda.id, { forma: "Dinheiro", valor: 50, idempotencyKey: `txt-rec-${venda.id}` }))).toContain(
        "Forma de pagamento inválida",
      );
      expect(
        await motivoDaRecusa(service.baixarParcela(venda.id, parcelaId, { formaPagamento: "FIADO" as never, idempotencyKey: `fiado-bx-${venda.id}` })),
      ).toContain("FIADO só é aceito na criação da venda");
      expect(
        await motivoDaRecusa(service.baixarParcela(venda.id, parcelaId, { idempotencyKey: `sem-forma-${venda.id}` } as never)),
      ).toContain("Forma de pagamento inválida");

      const recebida = await service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 50, idempotencyKey: `rec-${venda.id}` });
      expect(recebida.pagamentos.at(-1)?.forma).toBe("DINHEIRO");
      expect(recebida.pagamentos.at(-1)?.modalidade).toBe("dinheiro");
      const baixada = await service.baixarParcela(venda.id, parcelaId, { formaPagamento: "PIX", idempotencyKey: `bx-${venda.id}` });
      expect(baixada.parcelas[0]?.formaPagamento).toBe("PIX");
      // Correção D2 — os 50 recebidos abateram a parcela 1 (100): a baixa cobra só o saldo dela (50).
      expect(baixada.pagamentos.at(-1)?.valor).toBe(50);
      const formasNoCaixa = (await movimentosDaVenda(venda.id)).map((m) => m["formaPagamento"]).sort();
      expect(formasNoCaixa).toEqual(["DINHEIRO", "PIX"]);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("cancelamento de venda inteiramente fiada, depois de um recebimento: o estorno sai na forma recebida, nunca em FIADO", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        { clienteId: cliente.id, vendedorId: vendedor.id, caixaId: caixa.id, itens: [item(produto)], pagamentos: [{ forma: "FIADO", valor: 100 }] },
        null,
      );
      await service.receberPagamento(venda.id, { forma: "PIX", valor: 40, idempotencyKey: `rec-cancel-${venda.id}` });
      await service.cancelar(venda.id, { tipo: "integral", motivo: "Desistência" }, null);

      const estorno = (await movimentosDaVenda(venda.id)).find((m) => m["tipo"] === "cancelamento");
      expect(estorno?.["formaPagamento"]).toBe("PIX");
      expect(estorno?.["valor"]).toBe(40);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("Fase 8.6 — sem camada de textos antigos: a resposta traz a forma GRAVADA, sem conversão nem marca de 'antiga'", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [item(produto)],
          pagamentos: [
            { forma: "DINHEIRO", valor: 50 },
            { forma: "PIX", valor: 30 },
            { forma: "FIADO", valor: 20 },
          ],
        },
        null,
      );
      const json = (await service.obterPorId(venda.id)).toJSON() as unknown as Record<string, unknown> & {
        formaPagamento: string;
        pagamentos: Record<string, unknown>[];
        parcelas: Record<string, unknown>[];
      };
      expect(json.formaPagamento).toBe("DINHEIRO");
      expect(json).not.toHaveProperty("formaPagamentoAntiga");
      expect(json).not.toHaveProperty("totalParcelas");
      expect(json).not.toHaveProperty("parcelasPagas");
      expect(json.pagamentos.map((p) => p["forma"])).toEqual(["DINHEIRO", "PIX"]);
      for (const p of json.pagamentos) expect(p).not.toHaveProperty("formaAntiga");
      for (const p of json.parcelas) expect(p).not.toHaveProperty("formaPagamentoAntiga");
      // Um valor fora dos códigos gravado direto no banco é exibido como está — nunca "corrigido" para um código.
      await connection.collection("vendas").updateOne({ _id: new Types.ObjectId(venda.id) }, { $set: { "pagamentos.1.forma": "Dinheiro" } });
      const relida = (await service.obterPorId(venda.id)).toJSON() as unknown as { pagamentos: { forma: string }[] };
      expect(relida.pagamentos.map((p) => p.forma)).toEqual(["DINHEIRO", "Dinheiro"]);
      await fecharConferindoSaldo(caixa.id, 1080);
    });

    it("Fase 8.6 (C-04) — filtro e busca por forma olham TODAS as linhas da venda (e o FIADO pelas parcelas); opções fixas pelos cinco códigos", async () => {
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const criar = (pagamentos: { forma: string; valor: number; parcelas?: number }[], clienteId?: string) =>
        service.criar({ vendedorId: vendedor.id, caixaId: caixa.id, ...(clienteId ? { clienteId } : {}), itens: [item(produto)], pagamentos } as never, null);
      const soDinheiro = await criar([{ forma: "DINHEIRO", valor: 100 }]);
      const dinheiroEPix = await criar([{ forma: "DINHEIRO", valor: 60 }, { forma: "PIX", valor: 40 }]);
      const pixEFiado = await criar([{ forma: "PIX", valor: 50 }, { forma: "FIADO", valor: 50, parcelas: 2 }], cliente.id);
      const soFiado = await criar([{ forma: "FIADO", valor: 100, parcelas: 1 }], cliente.id);

      const ids = async (filtro: Record<string, unknown>) =>
        (await service.listar(queryPadrao({ ...filtro, limit: 100 }))).data.map((v) => v.id);
      // PIX como 2ª linha também é encontrado (antes só a 1ª linha contava).
      const porPix = await ids({ pagamento: ["PIX"] });
      expect(porPix).toEqual(expect.arrayContaining([dinheiroEPix.id, pixEFiado.id]));
      expect(porPix).not.toContain(soDinheiro.id);
      // FIADO como 2ª "linha" (saldo parcelado) e venda 100% FIADO.
      const porFiado = await ids({ pagamento: ["FIADO"] });
      expect(porFiado).toEqual(expect.arrayContaining([pixEFiado.id, soFiado.id]));
      expect(porFiado).not.toContain(dinheiroEPix.id);
      // Duas formas selecionadas (OU): cada venda aparece uma única vez.
      const ambas = await ids({ pagamento: ["DINHEIRO", "PIX"] });
      expect(new Set(ambas).size).toBe(ambas.length);
      expect(ambas.filter((id) => id === dinheiroEPix.id)).toHaveLength(1);
      // Parcelada = FIADO com 2+ parcelas.
      const parceladas = await ids({ financeiro: ["parcelada"] });
      expect(parceladas).toContain(pixEFiado.id);
      expect(parceladas).not.toContain(soFiado.id);
      // Busca por rótulo ou código.
      expect(await ids({ busca: "pix" })).toEqual(expect.arrayContaining([dinheiroEPix.id, pixEFiado.id]));
      expect(await ids({ busca: "fiado" })).toEqual(expect.arrayContaining([pixEFiado.id, soFiado.id]));
      expect(await ids({ busca: "cartão" })).not.toContain(dinheiroEPix.id);
      // Opções do filtro: os cinco códigos, sempre, com a contagem de vendas que TÊM a forma.
      const { facets } = await service.listar(queryPadrao({ limit: 1 }));
      const opcoes = facets["pagamento"] ?? [];
      expect(opcoes.map((o) => o.valor)).toEqual(["DINHEIRO", "PIX", "CARTAO_DE_DEBITO", "CARTAO_DE_CREDITO", "FIADO"]);
      expect(opcoes.find((o) => o.valor === "PIX")?.count).toBeGreaterThanOrEqual(2);
      expect(opcoes.find((o) => o.valor === "FIADO")?.count).toBeGreaterThanOrEqual(2);
      await fecharConferindoSaldo(caixa.id, 1250); // 1000 de abertura + 250 recebidos (o FIADO não entra no caixa)
    });
  });

  describe("conflito de versão no salvarComRetentativa (Fase 56.3.2)", () => {
    const MENSAGEM_CONFLITO = "Não foi possível salvar as alterações: a venda foi modificada por outra operação simultânea. Tente novamente.";
    // `VendasRepository` é provido por Vendas, Caixas, Clientes e Vendedores, e no grafo de
    // módulos com `forwardRef` a instância que o `VendasService` recebe não é a devolvida por
    // `moduleRef.get`/`select` — por isso os espiões ficam no `prototype` (cobrem qualquer
    // instância; o original é sempre chamado com o `this` de quem recebeu a chamada).
    const repositorio = VendasRepository.prototype;

    /** Venda de 1000 com 500 pagos na criação → `valorPendente` 500. */
    async function vendaComSaldoPendente() {
      const produto = await criarProdutoComEstoque(1000, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      try {
        const venda = await service.criar(
          {
            clienteId: cliente.id,
            vendedorId: vendedor.id,
            caixaId: caixa.id,
            itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
            pagamentos: [{ forma: "DINHEIRO", valor: 500 }, { forma: "FIADO", valor: 500 }],
          },
          null,
        );
        return { venda, caixa };
      } catch (erro) {
        await fecharCaixaDoTeste(caixa.id);
        throw erro;
      }
    }

    /** Sempre fecha o caixa do teste (com justificativa), para nunca deixar um caixa aberto para os próximos testes. */
    async function fecharCaixaDoTeste(caixaId: string) {
      await caixasService.fechar(caixaId, { valorInformado: 0, observacao: "Fechamento do teste de conflito de versão (Fase 56.3.2)" });
    }

    async function movimentosDaVenda(vendaId: string) {
      return connection.collection("movimentos_caixa").find({ vendaId }).toArray();
    }

    it("A. 1 conflito e depois sucesso: exatamente 2 tentativas, recebimento aplicado sobre o saldo já atualizado", async () => {
      const { venda, caixa } = await vendaComSaldoPendente();
      try {
        const { resultado, tentativas } = await executarComConflitosDeVersao(
          repositorio,
          1,
          () => service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 100 }),
          () => service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 50 }),
        );
        expect(resultado.ok).toBe(true);
        expect(tentativas).toBe(2);
        const final = await service.obterPorId(venda.id);
        expect(final.valorPago).toBe(650); // 500 + 50 (concorrente) + 100 (A)
        expect(final.valorPendente).toBe(350);
        expect(final.pagamentos.map((pagamento) => pagamento.valor)).toEqual([500, 50, 100]);
        expect(await movimentosDaVenda(venda.id)).toHaveLength(3);
      } finally {
        await fecharCaixaDoTeste(caixa.id);
      }
    });

    it("B. 3 conflitos: 409 CONFLICT com a mensagem do domínio, 3 tentativas, nenhum pagamento nem movimento de A gravado", async () => {
      const { venda, caixa } = await vendaComSaldoPendente();
      try {
        const { resultado, tentativas } = await executarComConflitosDeVersao(
          repositorio,
          3,
          () => service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 100 }),
          () => service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 50 }),
        );
        expect(resultado.ok).toBe(false);
        const erro = erroDe(resultado);
        expect(erro).not.toBeInstanceOf(MongooseErrors.VersionError);
        expect(erro).toBeInstanceOf(ApiException);
        expect(erro).toMatchObject({ code: "CONFLICT", message: MENSAGEM_CONFLITO, errors: [] });
        expect(erro instanceof ApiException ? erro.getStatus() : null).toBe(409);
        expect(tentativas).toBe(3);
        const final = await service.obterPorId(venda.id);
        expect(final.valorPago).toBe(650); // 500 + 3 × 50 — o recebimento de 100 nunca entrou
        expect(final.valorPendente).toBe(350);
        expect(final.pagamentos.map((pagamento) => pagamento.valor)).toEqual([500, 50, 50, 50]);
        expect(await movimentosDaVenda(venda.id)).toHaveLength(4); // criação + 3 concorrentes
      } finally {
        await fecharCaixaDoTeste(caixa.id);
      }
    });

    it("C. erro de validação do schema no save() não vira 409 nem é retentado", async () => {
      const { venda, caixa } = await vendaComSaldoPendente();
      try {
        const { resultado, tentativas } = await executarComConflitosDeVersao(
          repositorio,
          0,
          // `vendedorNome` é `required` no schema → `ValidationError` no save().
          () => moduleRef.get(VendasRepository).salvarComRetentativa(venda.id, (documento) => { documento.vendedorNome = ""; }),
          async () => undefined,
        );
        expect(resultado.ok).toBe(false);
        expect(erroDe(resultado)).toBeInstanceOf(MongooseErrors.ValidationError);
        expect(erroDe(resultado)).not.toBeInstanceOf(ApiException);
        expect(tentativas).toBe(1);
        expect((await service.obterPorId(venda.id)).vendedorNome).toBe(venda.vendedorNome);
      } finally {
        await fecharCaixaDoTeste(caixa.id);
      }
    });

    it("D. após o conflito a regra de saldo é reavaliada sobre o documento novo: rejeição de negócio (400), não 409", async () => {
      const { venda, caixa } = await vendaComSaldoPendente(); // pendente 500
      try {
        const { resultado, tentativas } = await executarComConflitosDeVersao(
          repositorio,
          1,
          () => service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300 }),
          () => service.receberPagamento(venda.id, { forma: "DINHEIRO", valor: 300 }), // pendente cai para 200
        );
        expect(resultado.ok).toBe(false);
        const erro = erroDe(resultado);
        expect(erro).toBeInstanceOf(ApiException);
        expect(erro).toMatchObject({
          code: "VALIDATION_ERROR",
          errors: [{ field: "valor", message: "Recebimento maior que o saldo pendente (200.00)." }],
        });
        expect(erro instanceof ApiException ? erro.getStatus() : null).toBe(400);
        expect(tentativas).toBe(2); // a 2ª tentativa releu a venda e parou na regra
        const final = await service.obterPorId(venda.id);
        expect(final.valorPago).toBe(800);
        expect(final.valorPendente).toBe(200);
        expect(await movimentosDaVenda(venda.id)).toHaveLength(2);
      } finally {
        await fecharCaixaDoTeste(caixa.id);
      }
    });
  });

  // Fase 22.4 — (A) idempotência do reenvio de devolução parcial pela assinatura da SOLICITAÇÃO; (B) itemId repetido.
  describe("Fase 22.4 — reenvio de devolução parcial e itens repetidos", () => {
    const CONFLITO = "Esta idempotencyKey já foi usada para um cancelamento diferente. Gere uma nova chave para esta operação.";
    let sequencia = 0;
    const chave = (prefixo: string) => `f224-${prefixo}-${Date.now()}-${(sequencia += 1)}`;

    /** Fotografia de tudo que um cancelamento pode alterar: venda, estoque, ledger e caixa. */
    async function fotografia(vendaId: string, produtos: { produtoId: string; tamanhoId: string }[]) {
      const venda = await service.obterPorId(vendaId);
      const saldos: number[] = [];
      for (const p of produtos) {
        const produto = await produtosService.obterPorId(p.produtoId);
        saldos.push(produto.variantes[0]!.tamanhos.find((t) => String(t._id) === p.tamanhoId)!.quantidade);
      }
      return {
        status: venda.status,
        valorDevolvido: venda.valorDevolvido,
        quantidadeDevolvida: venda.itens.map((item) => item.quantidadeDevolvida),
        eventos: venda.cancelamentos.length,
        linhas: venda.cancelamentos.reduce((total, evento) => total + evento.itens.length, 0),
        pendentes: venda.cancelamentos.reduce((total, evento) => total + evento.itens.filter((linha) => linha.restaurado !== true).length, 0),
        saldos,
        ledger: await connection.collection("movimentacoes_estoque").countDocuments({ vendaId, origem: "cancelamento" }),
        movimentosCaixa: await connection.collection("movimentos_caixa").countDocuments({ vendaId }),
      };
    }

    async function erroDe(promessa: Promise<unknown>): Promise<ApiException | null> {
      try {
        await promessa;
        return null;
      } catch (erro) {
        if (erro instanceof ApiException) return erro;
        throw erro;
      }
    }

    async function fecharCaixa(caixaId: string) {
      await caixasService.fechar(caixaId, { valorInformado: 0, observacao: "Fechamento do teste da Fase 22.4" });
    }

    /** Venda de N unidades de um produto, paga integralmente. */
    async function vendaDe(quantidade: number, caixaId: string) {
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade }],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 * quantidade }],
        },
        null,
      );
      return { venda, produto, itemId: String(venda.itens[0]!._id) };
    }

    /** Venda com dois itens (A: 2 unidades, B: 1 unidade). */
    async function vendaComDoisItens(caixaId: string) {
      const a = await criarProdutoComEstoque(100, 10);
      const b = await criarProdutoComEstoque(50, 10);
      const vendedor = await criarVendedor();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId,
          itens: [
            { produtoId: a.produtoId, varianteId: a.varianteId, tamanhoId: a.tamanhoId, quantidade: 2 },
            { produtoId: b.produtoId, varianteId: b.varianteId, tamanhoId: b.tamanhoId, quantidade: 1 },
          ],
          pagamentos: [{ forma: "DINHEIRO", valor: 250 }],
        },
        null,
      );
      return { venda, a, b, itemA: String(venda.itens[0]!._id), itemB: String(venda.itens[1]!._id) };
    }

    describe("(A) assinatura da solicitação", () => {
      it("R1. quantidade LIMITADA ao restante: aplica 2 de 5; o reenvio idêntico é replay — nada muda", async () => {
        const caixa = await abrirCaixa();
        try {
          const { venda, produto, itemId } = await vendaDe(3, caixa.id);
          await service.cancelar(venda.id, { tipo: "parcial", motivo: "primeira", itens: [{ itemId, quantidade: 1 }] }, null);
          const corpo = { tipo: "parcial" as const, motivo: "pede 5, restam 2", itens: [{ itemId, quantidade: 5 }], idempotencyKey: chave("r1") };

          const primeira = await service.cancelar(venda.id, corpo, null);
          expect(primeira.cancelamentos.at(-1)!.itens.map((linha) => linha.quantidade)).toEqual([2]); // limite inalterado
          const depoisDaPrimeira = await fotografia(venda.id, [produto]);
          expect(depoisDaPrimeira).toMatchObject({ quantidadeDevolvida: [3], eventos: 2, linhas: 2, pendentes: 0, saldos: [10], ledger: 2 });

          const replay = await service.cancelar(venda.id, corpo, null); // antes da Fase 22.4: 409 indevido
          expect(replay.id).toBe(venda.id);
          expect(await fotografia(venda.id, [produto])).toEqual(depoisDaPrimeira);
        } finally {
          await fecharCaixa(caixa.id);
        }
      });

      it("R2. item SEM restante ignorado (regra atual): o reenvio idêntico é replay — nada muda", async () => {
        const caixa = await abrirCaixa();
        try {
          const { venda, a, b, itemA, itemB } = await vendaComDoisItens(caixa.id);
          await service.cancelar(venda.id, { tipo: "parcial", motivo: "B inteiro", itens: [{ itemId: itemB, quantidade: 1 }] }, null);
          const corpo = {
            tipo: "parcial" as const,
            motivo: "A1 + B já devolvido",
            itens: [{ itemId: itemA, quantidade: 1 }, { itemId: itemB, quantidade: 1 }],
            idempotencyKey: chave("r2"),
          };

          const primeira = await service.cancelar(venda.id, corpo, null);
          expect(primeira.cancelamentos.at(-1)!.itens.map((linha) => linha.itemId)).toEqual([itemA]); // B ignorado, como antes
          const depoisDaPrimeira = await fotografia(venda.id, [a, b]);
          expect(depoisDaPrimeira).toMatchObject({ quantidadeDevolvida: [1, 1], eventos: 2, linhas: 2, ledger: 2 });

          await service.cancelar(venda.id, corpo, null); // antes da Fase 22.4: 409 indevido
          expect(await fotografia(venda.id, [a, b])).toEqual(depoisDaPrimeira);
        } finally {
          await fecharCaixa(caixa.id);
        }
      });

      it("R3. a mesma chave com conteúdo DIFERENTE continua 409 — inclusive quando aplicaria a mesma quantidade — sem efeito colateral", async () => {
        const caixa = await abrirCaixa();
        try {
          const { venda, a, b, itemA, itemB } = await vendaComDoisItens(caixa.id);
          const k = chave("r3");
          // A tem 2: pedir 5 aplica 2 (limitado).
          await service.cancelar(venda.id, { tipo: "parcial", motivo: "original", itens: [{ itemId: itemA, quantidade: 5 }], idempotencyKey: k }, null);
          const antes = await fotografia(venda.id, [a, b]);

          const variantes = [
            { tipo: "parcial" as const, motivo: "original", itens: [{ itemId: itemA, quantidade: 6 }] }, // também aplicaria 2
            { tipo: "parcial" as const, motivo: "original", itens: [{ itemId: itemA, quantidade: 2 }] }, // = quantidade aplicada
            { tipo: "parcial" as const, motivo: "original", itens: [{ itemId: itemB, quantidade: 1 }] }, // outro item
            { tipo: "parcial" as const, motivo: "original", itens: [{ itemId: itemA, quantidade: 5 }, { itemId: itemB, quantidade: 1 }] },
            { tipo: "integral" as const, motivo: "original" },
          ];
          for (const corpo of variantes) {
            const erro = await erroDe(service.cancelar(venda.id, { ...corpo, idempotencyKey: k }, null));
            expect(erro?.getStatus()).toBe(409);
            expect(erro?.message).toBe(CONFLITO);
          }
          expect(await fotografia(venda.id, [a, b])).toEqual(antes);
        } finally {
          await fecharCaixa(caixa.id);
        }
      });

      it("persistência: o evento guarda a assinatura determinística da solicitação (quantidade PEDIDA), que NÃO aparece na resposta", async () => {
        const caixa = await abrirCaixa();
        try {
          const { venda, itemA, itemB } = await vendaComDoisItens(caixa.id);
          // ordem invertida no pedido: a assinatura ordena por itemId
          const resposta = await service.cancelar(
            venda.id,
            { tipo: "parcial", motivo: "x", itens: [{ itemId: itemB, quantidade: 9 }, { itemId: itemA, quantidade: 1 }], idempotencyKey: chave("fmt") },
            null,
          );
          const bruto = await connection.collection("vendas").findOne({ _id: new Types.ObjectId(venda.id) });
          const evento = (bruto?.["cancelamentos"] as { assinaturaSolicitacao?: string }[]).at(-1)!;
          const [primeiro, segundo] = [itemA, itemB].sort();
          expect(evento.assinaturaSolicitacao).toBe(
            JSON.stringify({ tipo: "parcial", itens: [{ itemId: primeiro, quantidade: primeiro === itemA ? 1 : 9 }, { itemId: segundo, quantidade: segundo === itemA ? 1 : 9 }] }),
          );
          const serializado = JSON.parse(JSON.stringify(resposta)) as { cancelamentos: Record<string, unknown>[] };
          expect("assinaturaSolicitacao" in serializado.cancelamentos.at(-1)!).toBe(false);
        } finally {
          await fecharCaixa(caixa.id);
        }
      });

      it("eventos LEGADOS (sem assinatura) seguem a comparação legada: replay exato aceito, diferente é 409, e o caso limitado continua 409 como antes", async () => {
        const caixa = await abrirCaixa();
        try {
          const { venda, a, b, itemA, itemB } = await vendaComDoisItens(caixa.id);
          const kExato = chave("leg-exato");
          const kLimitado = chave("leg-limitado");
          await service.cancelar(venda.id, { tipo: "parcial", motivo: "exato", itens: [{ itemId: itemB, quantidade: 1 }], idempotencyKey: kExato }, null);
          await service.cancelar(venda.id, { tipo: "parcial", motivo: "limitado", itens: [{ itemId: itemA, quantidade: 5 }], idempotencyKey: kLimitado }, null);
          // Simula eventos gravados antes da Fase 22.4: remove a assinatura direto no banco.
          await connection.collection("vendas").updateOne(
            { _id: new Types.ObjectId(venda.id) },
            { $unset: { "cancelamentos.$[].assinaturaSolicitacao": "" } },
          );
          const antes = await fotografia(venda.id, [a, b]);

          await service.cancelar(venda.id, { tipo: "parcial", motivo: "exato", itens: [{ itemId: itemB, quantidade: 1 }], idempotencyKey: kExato }, null);
          expect((await erroDe(service.cancelar(venda.id, { tipo: "parcial", motivo: "exato", itens: [{ itemId: itemB, quantidade: 2 }], idempotencyKey: kExato }, null)))?.getStatus()).toBe(409);
          // Limitação conhecida e preservada: sem a assinatura, o reenvio de um pedido limitado não é reconhecível.
          expect((await erroDe(service.cancelar(venda.id, { tipo: "parcial", motivo: "limitado", itens: [{ itemId: itemA, quantidade: 5 }], idempotencyKey: kLimitado }, null)))?.getStatus()).toBe(409);
          expect(await fotografia(venda.id, [a, b])).toEqual(antes);
        } finally {
          await fecharCaixa(caixa.id);
        }
      });

      it("D. concorrência: duas requisições SIMULTÂNEAS com a mesma chave e o mesmo corpo (limitado) — uma única devolução, restauração e entrada no ledger", async () => {
        const caixa = await abrirCaixa();
        try {
          const { venda, produto, itemId } = await vendaDe(3, caixa.id);
          await service.cancelar(venda.id, { tipo: "parcial", motivo: "primeira", itens: [{ itemId, quantidade: 1 }] }, null);
          const corpo = { tipo: "parcial" as const, motivo: "simultâneo", itens: [{ itemId, quantidade: 5 }], idempotencyKey: chave("conc") };

          const resultados = await Promise.allSettled([service.cancelar(venda.id, corpo, null), service.cancelar(venda.id, corpo, null)]);
          expect(resultados.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
          const final = await fotografia(venda.id, [produto]);
          expect(final).toMatchObject({ quantidadeDevolvida: [3], eventos: 2, linhas: 2, pendentes: 0, saldos: [10], ledger: 2 });
          const venda2 = await service.obterPorId(venda.id);
          expect(venda2.cancelamentos.filter((evento) => evento.idempotencyKey === corpo.idempotencyKey)).toHaveLength(1);
        } finally {
          await fecharCaixa(caixa.id);
        }
      });
    });

    describe("(B) itemId repetido no pedido parcial", () => {
      it("[A:2, A:2] numa venda de 2: 400 ANTES de qualquer escrita — nada muda (venda, estoque, ledger, caixa, linhas)", async () => {
        const caixa = await abrirCaixa();
        try {
          const { venda, produto, itemId } = await vendaDe(2, caixa.id);
          const antes = await fotografia(venda.id, [produto]);
          expect(antes).toMatchObject({ quantidadeDevolvida: [0], eventos: 0, linhas: 0, saldos: [8], ledger: 0 });

          const erro = await erroDe(
            service.cancelar(venda.id, { tipo: "parcial", motivo: "repetido", itens: [{ itemId, quantidade: 2 }, { itemId, quantidade: 2 }], idempotencyKey: chave("dup") }, null),
          );
          expect(erro?.getStatus()).toBe(400);
          expect(erro).toMatchObject({ code: "VALIDATION_ERROR", errors: [{ field: "itens" }] });
          expect(await fotografia(venda.id, [produto])).toEqual(antes);
          // Nenhuma linha para o worker recuperar.
          expect((await service.listarPendenciasDeRestauracao(100)).itens.some((linha) => linha.vendaId === venda.id)).toBe(false);
        } finally {
          await fecharCaixa(caixa.id);
        }
      });

      it("duplicidade em qualquer posição de pedidos com vários itens é recusada; sem efeito colateral", async () => {
        const caixa = await abrirCaixa();
        try {
          const { venda, a, b, itemA, itemB } = await vendaComDoisItens(caixa.id);
          const antes = await fotografia(venda.id, [a, b]);
          const pedidos = [
            [itemA, itemB, itemA],
            [itemB, itemA, itemA],
            [itemA, itemA, itemB],
            [itemB, itemB],
          ];
          for (const ids of pedidos) {
            const erro = await erroDe(service.cancelar(venda.id, { tipo: "parcial", motivo: "dup", itens: ids.map((itemId) => ({ itemId, quantidade: 1 })) }, null));
            expect(erro?.getStatus()).toBe(400);
          }
          expect(await fotografia(venda.id, [a, b])).toEqual(antes);
        } finally {
          await fecharCaixa(caixa.id);
        }
      });

      it("pedido válido com itens DISTINTOS continua funcionando normalmente", async () => {
        const caixa = await abrirCaixa();
        try {
          const { venda, a, b, itemA, itemB } = await vendaComDoisItens(caixa.id);
          const devolvida = await service.cancelar(
            venda.id,
            { tipo: "parcial", motivo: "válido", itens: [{ itemId: itemA, quantidade: 1 }, { itemId: itemB, quantidade: 1 }] },
            null,
          );
          expect(devolvida.cancelamentos).toHaveLength(1);
          expect(await fotografia(venda.id, [a, b])).toMatchObject({ quantidadeDevolvida: [1, 1], linhas: 2, pendentes: 0, saldos: [9, 10], ledger: 2 });
        } finally {
          await fecharCaixa(caixa.id);
        }
      });
    });
  });
  describe("Fase 22.6.2 — efeitos posteriores ao cancelamento: registros excluídos, falhas parciais e replay", () => {
    let sequencia = 0;
    const chave = (prefixo: string) => `f2262-${prefixo}-${Date.now()}-${(sequencia += 1)}`;
    const oid = (id: string) => new Types.ObjectId(id);

    async function capturar(promessa: Promise<unknown>): Promise<unknown> {
      try {
        await promessa;
        return null;
      } catch (erro) {
        return erro;
      }
    }

    async function fecharCaixa(caixaId: string) {
      await caixasService.fechar(caixaId, { valorInformado: 0, observacao: "Fechamento do teste da Fase 22.6.2" });
    }

    /** Fecha o caixa aberto, se houver — os testes de falha de caixa trocam o caixa no meio. */
    async function fecharCaixaAtual() {
      const atual = await caixasService.obterAtual();
      if (atual) await fecharCaixa(atual.id);
    }

    /**
     * Vendedor e cliente com DUAS vendas pagas de 100 cada (agregados 2 / 200). Duas vendas, e não uma, para que uma
     * reversão em dobro apareça (o `Math.max(0, …)` esconderia a segunda reversão de quem só tem uma venda).
     */
    async function cenario(caixaId: string) {
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const dados = {
        clienteId: cliente.id,
        vendedorId: vendedor.id,
        caixaId,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
      };
      const primeira = await service.criar(dados, null);
      const venda = await service.criar(dados, null);
      return { produto, vendedor, cliente, primeira, venda };
    }

    async function estado(vendaId: string, vendedorId: string, clienteId: string, produto: { produtoId: string; tamanhoId: string }) {
      const vendedor = await connection.collection("vendedores").findOne({ _id: oid(vendedorId) });
      const cliente = await connection.collection("clientes").findOne({ _id: oid(clienteId) });
      const venda = await connection.collection("vendas").findOne({ _id: oid(vendaId) });
      const produtoAtual = await produtosService.obterPorId(produto.produtoId);
      return {
        status: venda?.["status"],
        eventos: (venda?.["cancelamentos"] as unknown[] | undefined)?.length ?? 0,
        pendencias: ((venda?.["efeitosPendentesCancelamento"] as { efeito: string }[] | undefined) ?? []).map((p) => p.efeito),
        saldo: produtoAtual.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!.quantidade,
        movimentosCaixa: await connection.collection("movimentos_caixa").countDocuments({ vendaId, tipo: "cancelamento" }),
        vendedor: {
          vendas: vendedor?.["vendas"],
          totalVendido: vendedor?.["totalVendido"],
          ultimaVenda: (vendedor?.["ultimaVenda"] as Date | null | undefined)?.toISOString() ?? null,
          excluido: vendedor ? vendedor["excluidoEm"] != null : null,
        },
        cliente: {
          compras: cliente?.["compras"],
          totalComprado: cliente?.["totalComprado"],
          ultimaCompra: (cliente?.["ultimaCompra"] as Date | null | undefined)?.toISOString() ?? null,
          excluido: cliente ? cliente["excluidoEm"] != null : null,
        },
      };
    }

    describe("8.1 vendedor e cliente excluídos logicamente", () => {
      const casos = [
        { nome: "vendedor excluído", vendedor: true, cliente: false },
        { nome: "cliente excluído", vendedor: false, cliente: true },
        { nome: "vendedor E cliente excluídos", vendedor: true, cliente: true },
      ];
      for (const caso of casos) {
        it(`${caso.nome}: cancelamento integral conclui, reverte os agregados uma vez e não reativa; replay não reverte de novo`, async () => {
          const caixa = await abrirCaixa();
          try {
            const { produto, vendedor, cliente, primeira, venda } = await cenario(caixa.id);
            const inicial = await estado(venda.id, vendedor.id, cliente.id, produto);
            expect(inicial.vendedor).toMatchObject({ vendas: 2, totalVendido: 200, excluido: false });
            expect(inicial.cliente).toMatchObject({ compras: 2, totalComprado: 200, excluido: false });
            if (caso.vendedor) await vendedoresService.excluir(vendedor.id);
            if (caso.cliente) await clientesService.excluir(cliente.id);

            const corpo = { tipo: "integral" as const, motivo: `22.6.2 ${caso.nome}`, idempotencyKey: chave("excluido") };
            const cancelada = await service.cancelar(venda.id, corpo, null); // antes da Fase 22.6.2: 404 depois da gravação
            expect(cancelada.status).toBe("cancelada");

            const depois = await estado(venda.id, vendedor.id, cliente.id, produto);
            expect(depois).toMatchObject({ status: "cancelada", eventos: 1, pendencias: [], saldo: 9, movimentosCaixa: 1 });
            expect(depois.vendedor).toEqual({ vendas: 1, totalVendido: 100, ultimaVenda: primeira.dataVenda.toISOString(), excluido: caso.vendedor });
            expect(depois.cliente).toEqual({ compras: 1, totalComprado: 100, ultimaCompra: primeira.dataVenda.toISOString(), excluido: caso.cliente });
            // Excluído continua fora das consultas cadastrais (não foi reativado).
            if (caso.vendedor) expect(await capturar(vendedoresService.obterPorId(vendedor.id))).toBeInstanceOf(ApiException);
            if (caso.cliente) expect(await capturar(clientesService.obterPorId(cliente.id))).toBeInstanceOf(ApiException);

            const replay = await service.cancelar(venda.id, corpo, null);
            expect(replay.status).toBe("cancelada");
            expect(await estado(venda.id, vendedor.id, cliente.id, produto)).toEqual(depois); // nada revertido em dobro
          } finally {
            await fecharCaixaAtual();
          }
        });
      }

      it("devolução parcial com vendedor e cliente excluídos (venda segue ativa): conclui sem tocar agregados", async () => {
        const caixa = await abrirCaixa();
        try {
          const produto = await criarProdutoComEstoque(100, 10);
          const vendedor = await criarVendedor();
          const cliente = await criarCliente();
          const venda = await service.criar(
            {
              clienteId: cliente.id,
              vendedorId: vendedor.id,
              caixaId: caixa.id,
              itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
              pagamentos: [{ forma: "DINHEIRO", valor: 200 }],
            },
            null,
          );
          await vendedoresService.excluir(vendedor.id);
          await clientesService.excluir(cliente.id);
          const itemId = String(venda.itens[0]!._id);
          const corpo = { tipo: "parcial" as const, motivo: "parcial com excluídos", itens: [{ itemId, quantidade: 1 }], idempotencyKey: chave("parcial") };
          await service.cancelar(venda.id, corpo, null);
          const depois = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(depois).toMatchObject({ eventos: 1, pendencias: [], saldo: 9, movimentosCaixa: 1 });
          expect(depois.vendedor).toMatchObject({ vendas: 1, totalVendido: 200, excluido: true });
          expect(depois.cliente).toMatchObject({ compras: 1, totalComprado: 200, excluido: true });
          await service.cancelar(venda.id, corpo, null);
          expect(await estado(venda.id, vendedor.id, cliente.id, produto)).toEqual(depois);
        } finally {
          await fecharCaixaAtual();
        }
      });

      it("vendedor FISICAMENTE inexistente: nada é recriado nem inventado; o cliente é revertido e a operação conclui", async () => {
        const caixa = await abrirCaixa();
        try {
          const { produto, vendedor, cliente, primeira, venda } = await cenario(caixa.id);
          await connection.collection("vendedores").deleteOne({ _id: oid(vendedor.id) });
          const corpo = { tipo: "integral" as const, motivo: "vendedor removido do banco", idempotencyKey: chave("fisico") };
          await service.cancelar(venda.id, corpo, null);
          const depois = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(depois).toMatchObject({ status: "cancelada", pendencias: [], saldo: 9, movimentosCaixa: 1 });
          expect(depois.vendedor).toEqual({ vendas: undefined, totalVendido: undefined, ultimaVenda: null, excluido: null }); // não recriado
          expect(await connection.collection("vendedores").countDocuments({ _id: oid(vendedor.id) })).toBe(0);
          expect(depois.cliente).toEqual({ compras: 1, totalComprado: 100, ultimaCompra: primeira.dataVenda.toISOString(), excluido: false });
          await service.cancelar(venda.id, corpo, null);
          expect(await estado(venda.id, vendedor.id, cliente.id, produto)).toEqual(depois);
        } finally {
          await fecharCaixaAtual();
        }
      });
    });

    describe("8.2 falhas posteriores à gravação do evento", () => {
      it("conflito persistente nos AGREGADOS (tentativas esgotadas): 409, pendência gravada; replay reverte uma única vez", async () => {
        const caixa = await abrirCaixa();
        try {
          const { produto, vendedor, cliente, primeira, venda } = await cenario(caixa.id);
          const corpo = { tipo: "integral" as const, motivo: "agregados em conflito", idempotencyKey: chave("agregados") };
          let chamadas = 0;
          const espiao = spyOn(VendedoresRepository.prototype, "encontrarPorIdIncluindoExcluidos").mockImplementation(async () => {
            chamadas += 1;
            throw new MongooseErrors.VersionError({ _doc: { _id: vendedor.id } } as never, 0, []);
          });
          let erro: unknown;
          try {
            erro = await capturar(service.cancelar(venda.id, corpo, null));
          } finally {
            espiao.mockRestore();
          }
          expect(erro).toBeInstanceOf(ApiException);
          expect((erro as ApiException).getStatus()).toBe(409);
          expect(chamadas).toBe(MAXIMO_TENTATIVAS_TRANSACAO);

          const parcial = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(parcial).toMatchObject({ status: "cancelada", pendencias: ["agregados"], saldo: 9, movimentosCaixa: 1 });
          expect(parcial.vendedor).toMatchObject({ vendas: 2, totalVendido: 200 }); // nada aplicado pela transação abortada
          expect(parcial.cliente).toMatchObject({ compras: 2, totalComprado: 200 });

          await service.cancelar(venda.id, corpo, null);
          const final = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(final).toMatchObject({ pendencias: [], movimentosCaixa: 1, saldo: 9 });
          expect(final.vendedor).toMatchObject({ vendas: 1, totalVendido: 100, ultimaVenda: primeira.dataVenda.toISOString() });
          expect(final.cliente).toMatchObject({ compras: 1, totalComprado: 100 });
          await service.cancelar(venda.id, corpo, null);
          expect(await estado(venda.id, vendedor.id, cliente.id, produto)).toEqual(final);
        } finally {
          await fecharCaixaAtual();
        }
      });

      it("CAIXA fechado entre a gravação e o lançamento: 400, pendência de caixa; sem caixa o replay segue pendente; com caixa conclui", async () => {
        const caixa = await abrirCaixa();
        try {
          const { produto, vendedor, cliente, venda } = await cenario(caixa.id);
          const corpo = { tipo: "integral" as const, motivo: "caixa fecha no meio", idempotencyKey: chave("caixa") };
          const original = CaixasService.prototype.registrarMovimentoDeVenda;
          const espiao = spyOn(CaixasService.prototype, "registrarMovimentoDeVenda").mockImplementation(async function (
            this: CaixasService,
            ...args: Parameters<CaixasService["registrarMovimentoDeVenda"]>
          ) {
            espiao.mockRestore();
            await this.fechar(args[0].caixaId, { valorInformado: 0, observacao: "fechado no meio do cancelamento" });
            return original.apply(this, args); // o caixa real recusa: está fechado
          });
          let erro: unknown;
          try {
            erro = await capturar(service.cancelar(venda.id, corpo, null));
          } finally {
            espiao.mockRestore();
          }
          expect(erro).toBeInstanceOf(ApiException);
          expect((erro as ApiException).getStatus()).toBe(400);

          const parcial = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(parcial).toMatchObject({ status: "cancelada", pendencias: ["caixa"], saldo: 9, movimentosCaixa: 0 });
          expect(parcial.vendedor).toMatchObject({ vendas: 1, totalVendido: 100 });

          // Sem caixa aberto: o replay não finge sucesso — 400 e a pendência continua.
          const semCaixa = await capturar(service.cancelar(venda.id, corpo, null));
          expect((semCaixa as ApiException).getStatus()).toBe(400);
          expect((await estado(venda.id, vendedor.id, cliente.id, produto)).pendencias).toEqual(["caixa"]);

          const novoCaixa = await abrirCaixa();
          await service.cancelar(venda.id, corpo, null);
          const final = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(final).toEqual({ ...parcial, pendencias: [], movimentosCaixa: 1 });
          expect(await connection.collection("movimentos_caixa").countDocuments({ vendaId: venda.id, tipo: "cancelamento", caixaId: oid(novoCaixa.id) })).toBe(1);
          await service.cancelar(venda.id, corpo, null);
          expect(await estado(venda.id, vendedor.id, cliente.id, produto)).toEqual(final);
        } finally {
          await fecharCaixaAtual();
        }
      });

      it("Fase 8.6 (C-08): pendência de caixa listada para o operador e concluída SEM a chave original; nada em dobro", async () => {
        const caixa = await abrirCaixa();
        try {
          const { produto, vendedor, cliente, venda } = await cenario(caixa.id);
          const corpo = { tipo: "integral" as const, motivo: "operação descartada no Backoffice", idempotencyKey: chave("c08") };
          const original = CaixasService.prototype.registrarMovimentoDeVenda;
          const espiao = spyOn(CaixasService.prototype, "registrarMovimentoDeVenda").mockImplementation(async function (
            this: CaixasService,
            ...args: Parameters<CaixasService["registrarMovimentoDeVenda"]>
          ) {
            espiao.mockRestore();
            await this.fechar(args[0].caixaId, { valorInformado: 0, observacao: "fechado no meio do cancelamento" });
            return original.apply(this, args);
          });
          try {
            await capturar(service.cancelar(venda.id, corpo, null));
          } finally {
            espiao.mockRestore();
          }
          const parcial = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(parcial.pendencias).toEqual(["caixa"]);

          const lista = await service.listarEfeitosPendentes(50);
          const daVenda = lista.itens.filter((item) => item.vendaId === venda.id);
          expect(daVenda).toEqual([
            expect.objectContaining({ vendaCodigo: venda.codigo, efeito: "caixa", eventoTipo: "integral", vendaStatus: "cancelada" }),
          ]);
          expect(lista.totalVendas).toBeGreaterThanOrEqual(1);

          // Sem caixa aberto: a conclusão não finge sucesso — o erro original e a pendência continuam.
          const semCaixa = await capturar(service.concluirEfeitosPendentes(venda.id));
          expect((semCaixa as ApiException).getStatus()).toBe(400);
          expect((await estado(venda.id, vendedor.id, cliente.id, produto)).pendencias).toEqual(["caixa"]);

          // Com caixa aberto: conclui uma única vez, sem a chave da operação original.
          const novoCaixa = await abrirCaixa();
          await service.concluirEfeitosPendentes(venda.id);
          const final = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(final).toEqual({ ...parcial, pendencias: [], movimentosCaixa: 1 });
          await service.concluirEfeitosPendentes(venda.id); // repetir não duplica
          expect(await estado(venda.id, vendedor.id, cliente.id, produto)).toEqual(final);
          expect(await connection.collection("movimentos_caixa").countDocuments({ vendaId: venda.id, tipo: "cancelamento", caixaId: oid(novoCaixa.id) })).toBe(1);
          expect((await service.listarEfeitosPendentes(50)).itens.some((item) => item.vendaId === venda.id)).toBe(false);
        } finally {
          await fecharCaixaAtual();
        }
      });

      it("SEM idempotencyKey e caixa fechado no meio: o lançamento é tentado no máximo uma vez (sem deduplicação possível) e o erro é propagado", async () => {
        const caixa = await abrirCaixa();
        try {
          const { produto, vendedor, cliente, venda } = await cenario(caixa.id);
          const original = CaixasService.prototype.registrarMovimentoDeVenda;
          const espiao = spyOn(CaixasService.prototype, "registrarMovimentoDeVenda").mockImplementation(async function (
            this: CaixasService,
            ...args: Parameters<CaixasService["registrarMovimentoDeVenda"]>
          ) {
            espiao.mockRestore();
            await this.fechar(args[0].caixaId, { valorInformado: 0, observacao: "fechado no meio do cancelamento" });
            return original.apply(this, args);
          });
          let erro: unknown;
          try {
            erro = await capturar(service.cancelar(venda.id, { tipo: "integral", motivo: "sem chave" }, null));
          } finally {
            espiao.mockRestore();
          }
          expect((erro as ApiException).getStatus()).toBe(400);
          const depois = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(depois).toMatchObject({ status: "cancelada", pendencias: [], movimentosCaixa: 0, saldo: 9 });
          expect(depois.vendedor).toMatchObject({ vendas: 1, totalVendido: 100 });
        } finally {
          await fecharCaixaAtual();
        }
      });

      it("estoque com referência ausente fica PENDENTE e explícito na resposta; os demais efeitos concluem", async () => {
        const caixa = await abrirCaixa();
        try {
          const { produto, vendedor, cliente, venda } = await cenario(caixa.id);
          await zerarEstoqueERemoverVariante(produto);
          const corpo = { tipo: "integral" as const, motivo: "produto excluído", idempotencyKey: chave("estoque") };
          const resposta = await service.cancelar(venda.id, corpo, null);
          const resumo = (resposta.toJSON() as { restauracaoEstoque?: { requerIntervencao?: number; concluidos?: number } }).restauracaoEstoque;
          expect(resumo).toMatchObject({ requerIntervencao: 1, concluidos: 0 });
          const linha = resposta.cancelamentos[0]!.itens[0]!;
          expect(linha.restaurado).not.toBe(true);
          expect(linha.estadoRestauracao).toBe("requer_intervencao");
          const vendaBruta = await connection.collection("vendas").findOne({ _id: oid(venda.id) });
          expect(vendaBruta?.["efeitosPendentesCancelamento"]).toEqual([]);
          expect(await connection.collection("movimentos_caixa").countDocuments({ vendaId: venda.id, tipo: "cancelamento" })).toBe(1);
          expect((await connection.collection("vendedores").findOne({ _id: oid(vendedor.id) }))?.["vendas"]).toBe(1);
          expect((await connection.collection("clientes").findOne({ _id: oid(cliente.id) }))?.["compras"]).toBe(1);
        } finally {
          await fecharCaixaAtual();
        }
      });

      it("evento ANTERIOR à fase (sem pendências gravadas): replay não reaplica agregados", async () => {
        const caixa = await abrirCaixa();
        try {
          const { produto, vendedor, cliente, venda } = await cenario(caixa.id);
          const corpo = { tipo: "integral" as const, motivo: "legado", idempotencyKey: chave("legado") };
          await service.cancelar(venda.id, corpo, null);
          // Documento como gravado antes da Fase 22.6.2: o campo não existe.
          await connection.collection("vendas").updateOne({ _id: oid(venda.id) }, { $unset: { efeitosPendentesCancelamento: "" } });
          const antes = await estado(venda.id, vendedor.id, cliente.id, produto);
          await service.cancelar(venda.id, corpo, null);
          expect(await estado(venda.id, vendedor.id, cliente.id, produto)).toEqual(antes);
        } finally {
          await fecharCaixaAtual();
        }
      });
    });

    describe("8.3 concorrência", () => {
      it("duas requisições simultâneas com a MESMA chave (vendedor e cliente excluídos): um evento, uma reversão, um caixa", async () => {
        const caixa = await abrirCaixa();
        try {
          const { produto, vendedor, cliente, venda } = await cenario(caixa.id);
          await vendedoresService.excluir(vendedor.id);
          await clientesService.excluir(cliente.id);
          const corpo = { tipo: "integral" as const, motivo: "simultâneo", idempotencyKey: chave("mesma") };
          const resultados = await Promise.allSettled([service.cancelar(venda.id, corpo, null), service.cancelar(venda.id, corpo, null)]);
          expect(resultados.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
          const depois = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(depois).toMatchObject({ status: "cancelada", eventos: 1, pendencias: [], saldo: 9, movimentosCaixa: 1 });
          expect(depois.vendedor).toMatchObject({ vendas: 1, totalVendido: 100, excluido: true });
          expect(depois.cliente).toMatchObject({ compras: 1, totalComprado: 100, excluido: true });
        } finally {
          await fecharCaixaAtual();
        }
      });

      it("mesma chave com payload DIFERENTE em simultâneo: uma operação aplicada, a outra recusada; efeitos uma vez", async () => {
        const caixa = await abrirCaixa();
        try {
          const { produto, vendedor, cliente, venda } = await cenario(caixa.id);
          const itemId = String(venda.itens[0]!._id);
          const mesmaChave = chave("divergente");
          const resultados = await Promise.allSettled([
            service.cancelar(venda.id, { tipo: "integral", motivo: "A", idempotencyKey: mesmaChave }, null),
            service.cancelar(venda.id, { tipo: "parcial", motivo: "B", itens: [{ itemId, quantidade: 1 }], idempotencyKey: mesmaChave }, null),
          ]);
          expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
          const recusa = resultados.find((r) => r.status === "rejected") as PromiseRejectedResult;
          expect((recusa.reason as ApiException).getStatus()).toBe(409);
          const depois = await estado(venda.id, vendedor.id, cliente.id, produto);
          // A venda tem 1 unidade: integral ou parcial(1) levam ao mesmo fim — cancelada, uma única vez.
          expect(depois).toMatchObject({ status: "cancelada", eventos: 1, pendencias: [], saldo: 9, movimentosCaixa: 1 });
          expect(depois.vendedor).toMatchObject({ vendas: 1, totalVendido: 100 });
        } finally {
          await fecharCaixaAtual();
        }
      });

      it("duas requisições simultâneas com chaves DIFERENTES: só uma aplica; agregados revertidos uma vez", async () => {
        const caixa = await abrirCaixa();
        try {
          const { produto, vendedor, cliente, venda } = await cenario(caixa.id);
          await vendedoresService.excluir(vendedor.id);
          const resultados = await Promise.allSettled([
            service.cancelar(venda.id, { tipo: "integral", motivo: "A", idempotencyKey: chave("a") }, null),
            service.cancelar(venda.id, { tipo: "integral", motivo: "B", idempotencyKey: chave("b") }, null),
          ]);
          expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
          const depois = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(depois).toMatchObject({ status: "cancelada", eventos: 1, pendencias: [], saldo: 9, movimentosCaixa: 1 });
          expect(depois.vendedor).toMatchObject({ vendas: 1, totalVendido: 100, excluido: true });
          expect(depois.cliente).toMatchObject({ compras: 1, totalComprado: 100 });
        } finally {
          await fecharCaixaAtual();
        }
      });

      it("dois replays SIMULTÂNEOS depois de uma falha parcial (agregados pendentes): cada efeito uma única vez", async () => {
        const caixa = await abrirCaixa();
        try {
          const { produto, vendedor, cliente, venda } = await cenario(caixa.id);
          await vendedoresService.excluir(vendedor.id);
          const corpo = { tipo: "integral" as const, motivo: "falha dupla", idempotencyKey: chave("replay-concorrente") };
          const espiaoAgregados = spyOn(VendedoresRepository.prototype, "encontrarPorIdIncluindoExcluidos").mockImplementation(async () => {
            throw new Error("falha injetada nos agregados");
          });
          try {
            expect(await capturar(service.cancelar(venda.id, corpo, null))).toBeInstanceOf(Error);
          } finally {
            espiaoAgregados.mockRestore();
          }
          const parcial = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(parcial).toMatchObject({ pendencias: ["agregados"], movimentosCaixa: 1, saldo: 9 });
          expect(parcial.vendedor).toMatchObject({ vendas: 2, totalVendido: 200 });

          const resultados = await Promise.allSettled([service.cancelar(venda.id, corpo, null), service.cancelar(venda.id, corpo, null)]);
          expect(resultados.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
          const final = await estado(venda.id, vendedor.id, cliente.id, produto);
          expect(final).toMatchObject({ pendencias: [], movimentosCaixa: 1, saldo: 9 });
          expect(final.vendedor).toMatchObject({ vendas: 1, totalVendido: 100, excluido: true });
          expect(final.cliente).toMatchObject({ compras: 1, totalComprado: 100 });
        } finally {
          await fecharCaixaAtual();
        }
      });
    });
  });
  describe("Fase 22.6.3 — indicador `efeitosPosteriores` por operação (contrato de conclusão)", () => {
    let sequencia = 0;
    const chave = (prefixo: string) => `f2263-${prefixo}-${Date.now()}-${(sequencia += 1)}`;
    const oid = (id: string) => new Types.ObjectId(id);
    type EventoJson = { id: string; idempotencyKey: string | null; efeitosPosteriores?: string; itens: { estadoRestauracao?: string }[] };
    type VendaJson = { cancelamentos: EventoJson[]; restauracaoEstoque?: { requerIntervencao: number; concluidos: number } };

    /** A venda exatamente como sai na resposta HTTP (`toJSON` do documento). */
    const json = (venda: unknown): VendaJson => JSON.parse(JSON.stringify(venda)) as VendaJson;
    const eventoDe = (venda: VendaJson, idempotencyKey: string) => venda.cancelamentos.find((evento) => evento.idempotencyKey === idempotencyKey);
    const lida = async (vendaId: string) => json(await service.obterPorId(vendaId));

    async function capturar(promessa: Promise<unknown>): Promise<unknown> {
      try {
        await promessa;
        return null;
      } catch (erro) {
        return erro;
      }
    }

    async function fecharCaixaAtual() {
      const atual = await caixasService.obterAtual();
      if (atual) await caixasService.fechar(atual.id, { valorInformado: 0, observacao: "Fechamento do teste da Fase 22.6.3" });
    }

    /** Vendedor/cliente com DUAS vendas de 100 (a segunda com 2 unidades de 50), para uma reversão em dobro aparecer. */
    async function cenario(caixaId: string) {
      const produto = await criarProdutoComEstoque(50, 10);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const dados = {
        clienteId: cliente.id,
        vendedorId: vendedor.id,
        caixaId,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
      };
      await service.criar(dados, null);
      const venda = await service.criar(dados, null);
      return { produto, vendedor, cliente, venda, itemId: String(venda.itens[0]!._id) };
    }

    async function contagens(vendaId: string, vendedorId: string) {
      const vendedor = await connection.collection("vendedores").findOne({ _id: oid(vendedorId) });
      const venda = await connection.collection("vendas").findOne({ _id: oid(vendaId) });
      return {
        eventos: (venda?.["cancelamentos"] as unknown[]).length,
        movimentosCaixa: await connection.collection("movimentos_caixa").countDocuments({ vendaId, tipo: "cancelamento" }),
        vendedor: { vendas: vendedor?.["vendas"], totalVendido: vendedor?.["totalVendido"] },
      };
    }

    /** Fecha o caixa de verdade no instante do lançamento (depois da gravação do evento) — uma vez. */
    function fecharCaixaNoLancamento() {
      const original = CaixasService.prototype.registrarMovimentoDeVenda;
      const espiao = spyOn(CaixasService.prototype, "registrarMovimentoDeVenda").mockImplementation(async function (
        this: CaixasService,
        ...args: Parameters<CaixasService["registrarMovimentoDeVenda"]>
      ) {
        espiao.mockRestore();
        await this.fechar(args[0].caixaId, { valorInformado: 0, observacao: "fechado no meio do cancelamento" });
        return original.apply(this, args);
      });
      return espiao;
    }

    it("1/11/12. todos os efeitos concluídos: POST e leitura dizem `concluidos`; nada interno vaza", async () => {
      const caixa = await abrirCaixa();
      try {
        const { venda } = await cenario(caixa.id);
        const k = chave("ok");
        const resposta = await service.cancelar(venda.id, { tipo: "integral", motivo: "tudo certo", idempotencyKey: k }, null);
        expect(eventoDe(json(resposta), k)?.efeitosPosteriores).toBe("concluidos");
        expect(eventoDe(await lida(venda.id), k)?.efeitosPosteriores).toBe("concluidos");
        const texto = JSON.stringify(resposta);
        for (const interno of ["efeitosPendentesCancelamento", "efeitosRastreados", "assinaturaSolicitacao", "registradoEm"]) expect(texto).not.toContain(interno);
      } finally {
        await fecharCaixaAtual();
      }
    });

    it("2–7. devolução PARCIAL com caixa fechado após a gravação: 400 + `pendentes`; replay sem caixa segue pendente; com caixa conclui sem duplicar", async () => {
      const caixa = await abrirCaixa();
      try {
        const { venda, vendedor, itemId } = await cenario(caixa.id);
        const corpo = { tipo: "parcial" as const, motivo: "caixa fecha no meio", itens: [{ itemId, quantidade: 1 }], idempotencyKey: chave("caixa") };
        const espiao = fecharCaixaNoLancamento();
        let erro: unknown;
        try {
          erro = await capturar(service.cancelar(venda.id, corpo, null));
        } finally {
          espiao.mockRestore();
        }
        expect((erro as ApiException).getStatus()).toBe(400);
        const depoisDoErro = await lida(venda.id);
        expect(depoisDoErro.cancelamentos).toHaveLength(1);
        expect(eventoDe(depoisDoErro, corpo.idempotencyKey)?.efeitosPosteriores).toBe("pendentes");
        expect(await contagens(venda.id, vendedor.id)).toEqual({ eventos: 1, movimentosCaixa: 0, vendedor: { vendas: 2, totalVendido: 200 } });

        const semCaixa = await capturar(service.cancelar(venda.id, corpo, null));
        expect((semCaixa as ApiException).getStatus()).toBe(400);
        expect(eventoDe(await lida(venda.id), corpo.idempotencyKey)?.efeitosPosteriores).toBe("pendentes");

        await abrirCaixa();
        const replay = await service.cancelar(venda.id, corpo, null);
        expect(eventoDe(json(replay), corpo.idempotencyKey)?.efeitosPosteriores).toBe("concluidos");
        expect(eventoDe(await lida(venda.id), corpo.idempotencyKey)?.efeitosPosteriores).toBe("concluidos");
        const final = await contagens(venda.id, vendedor.id);
        // Parcial que mantém a venda ativa: agregados intocados; um evento, um movimento.
        expect(final).toEqual({ eventos: 1, movimentosCaixa: 1, vendedor: { vendas: 2, totalVendido: 200 } });
        await service.cancelar(venda.id, corpo, null);
        expect(await contagens(venda.id, vendedor.id)).toEqual(final);
      } finally {
        await fecharCaixaAtual();
      }
    });

    it("evidência de pendência vence a falta do marcador: evento sem `efeitosRastreados` mas com pendência é `pendentes`", async () => {
      const caixa = await abrirCaixa();
      try {
        const { venda } = await cenario(caixa.id);
        const corpo = { tipo: "integral" as const, motivo: "pendência sem marcador", idempotencyKey: chave("evidencia") };
        const espiao = fecharCaixaNoLancamento();
        try {
          await capturar(service.cancelar(venda.id, corpo, null));
        } finally {
          espiao.mockRestore();
        }
        await connection.collection("vendas").updateOne({ _id: oid(venda.id) }, { $unset: { "cancelamentos.0.efeitosRastreados": "" } });
        expect(eventoDe(await lida(venda.id), corpo.idempotencyKey)?.efeitosPosteriores).toBe("pendentes");
      } finally {
        await fecharCaixaAtual();
      }
    });

    it("6/8. duas requisições simultâneas com a mesma chave (integral): ambas `concluidos`; agregados e caixa uma vez", async () => {
      const caixa = await abrirCaixa();
      try {
        const { venda, vendedor } = await cenario(caixa.id);
        const corpo = { tipo: "integral" as const, motivo: "simultâneo", idempotencyKey: chave("simultaneo") };
        const [a, b] = await Promise.all([service.cancelar(venda.id, corpo, null), service.cancelar(venda.id, corpo, null)]);
        expect(eventoDe(json(a), corpo.idempotencyKey)?.efeitosPosteriores).toBe("concluidos");
        expect(eventoDe(json(b), corpo.idempotencyKey)?.efeitosPosteriores).toBe("concluidos");
        expect(await contagens(venda.id, vendedor.id)).toEqual({ eventos: 1, movimentosCaixa: 1, vendedor: { vendas: 1, totalVendido: 100 } });
      } finally {
        await fecharCaixaAtual();
      }
    });

    it("9/10. evento ANTIGO (sem marcador, sem pendências e sem assinatura): `nao_rastreados`, nunca `pendentes`; replay compatível sem duplicar", async () => {
      const caixa = await abrirCaixa();
      try {
        const { venda, vendedor } = await cenario(caixa.id);
        const corpo = { tipo: "integral" as const, motivo: "legado", idempotencyKey: chave("legado") };
        await service.cancelar(venda.id, corpo, null);
        await connection.collection("vendas").updateOne(
          { _id: oid(venda.id) },
          { $unset: { "cancelamentos.0.efeitosRastreados": "", "cancelamentos.0.assinaturaSolicitacao": "", efeitosPendentesCancelamento: "" } },
        );
        const antes = await contagens(venda.id, vendedor.id);
        expect(eventoDe(await lida(venda.id), corpo.idempotencyKey)?.efeitosPosteriores).toBe("nao_rastreados");
        const replay = await service.cancelar(venda.id, corpo, null); // comparação legada (sem assinatura) reconhece o replay
        expect(eventoDe(json(replay), corpo.idempotencyKey)?.efeitosPosteriores).toBe("nao_rastreados");
        expect(await contagens(venda.id, vendedor.id)).toEqual(antes);
      } finally {
        await fecharCaixaAtual();
      }
    });

    it("evento SEM idempotencyKey: `nao_rastreados` (não há operação identificável para afirmar conclusão)", async () => {
      const caixa = await abrirCaixa();
      try {
        const { venda } = await cenario(caixa.id);
        const resposta = json(await service.cancelar(venda.id, { tipo: "integral", motivo: "sem chave" }, null));
        expect(resposta.cancelamentos[0]?.efeitosPosteriores).toBe("nao_rastreados");
      } finally {
        await fecharCaixaAtual();
      }
    });

    it("13. estoque independente: linha `requer_intervencao` não muda `efeitosPosteriores` (concluidos) nem vice-versa", async () => {
      const caixa = await abrirCaixa();
      try {
        const { venda, produto } = await cenario(caixa.id);
        await zerarEstoqueERemoverVariante(produto);
        const k = chave("estoque");
        const resposta = json(await service.cancelar(venda.id, { tipo: "integral", motivo: "produto excluído", idempotencyKey: k }, null));
        const evento = eventoDe(resposta, k)!;
        expect(evento.efeitosPosteriores).toBe("concluidos");
        expect(evento.itens[0]?.estadoRestauracao).toBe("requer_intervencao");
        expect(resposta.restauracaoEstoque).toMatchObject({ requerIntervencao: 1, concluidos: 0 });
      } finally {
        await fecharCaixaAtual();
      }
    });

    it("projeção sem `efeitosPendentesCancelamento` não recebe indicador (nunca um `concluidos` sem base)", async () => {
      const caixa = await abrirCaixa();
      try {
        const { venda } = await cenario(caixa.id);
        const k = chave("projecao");
        await service.cancelar(venda.id, { tipo: "integral", motivo: "projeção", idempotencyKey: k }, null);
        const modelo = connection.model("Venda");
        const parcial = await modelo.findById(venda.id).select("codigo cancelamentos").exec();
        const evento = eventoDe(json(parcial), k)!;
        expect(evento).toBeDefined();
        expect(evento.efeitosPosteriores).toBeUndefined();
      } finally {
        await fecharCaixaAtual();
      }
    });
  });

  describe("Correção D2 (Fase 5.4, D08/BO23) — recebimentos distribuídos entre as parcelas do FIADO", () => {
    // Um teste que falhe no meio nunca deixa o caixa aberto para os seguintes.
    afterEach(async () => {
      const aberto = await caixasService.obterAtual();
      if (aberto) await caixasService.fechar(aberto.id, { valorInformado: aberto.resumo.dinheiroEsperado });
    });

    const cent = (v: number) => Math.round(v * 100);
    const saldo = (p: { valor: number; valorRecebido?: number | null; pagoEm: Date | null }) =>
      p.pagoEm ? 0 : (cent(p.valor) - cent(p.valorRecebido ?? 0)) / 100;

    /** Venda R$ `total` com `linhas` (FIADO incluído) e cliente; caixa aberto. */
    async function venda(total: number, linhas: DadosCriarVenda["pagamentos"]) {
      const produto = await criarProdutoComEstoque(total, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const criada = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
          pagamentos: linhas,
        },
        null,
      );
      return { venda: criada, caixa, parcelaIds: criada.parcelas.map((p) => String(p._id)) };
    }
    const fiado300em3 = () => venda(300, [{ forma: "FIADO", valor: 300, parcelas: 3 }]);

    /** Invariantes da Correção D2, conferidas no documento GRAVADO. */
    async function conferirInvariantes(vendaId: string) {
      const v = await service.obterPorId(vendaId);
      const pago = v.pagamentos.reduce((t, p) => t + cent(p.valor), 0);
      expect(cent(v.valorPago)).toBe(pago);
      // Venda cancelada: o cancelamento zera o pendente por regra própria (anterior à D2) — fora desta invariante.
      if (v.status !== "cancelada") expect(cent(v.valorPendente)).toBe(cent(v.valorFinal) - cent(v.valorPago));
      expect(v.pagamentos.some((p) => p.forma === "FIADO")).toBe(false);
      if (v.parcelas.length && v.status !== "cancelada") {
        expect(v.parcelas.reduce((t, p) => t + cent(saldo(p)), 0)).toBe(cent(v.valorPendente));
      }
      for (const p of v.parcelas) {
        expect(cent(p.valorRecebido ?? 0)).toBe(p.recebimentos.reduce((t, r) => t + cent(r.valor), 0));
        expect(cent(p.valorRecebido ?? 0)).toBeLessThanOrEqual(cent(p.valor));
        if (p.pagoEm) expect(cent(p.valorRecebido ?? 0)).toBe(cent(p.valor));
      }
      const movimentos = await connection.collection("movimentos_caixa").find({ vendaId }).toArray();
      expect(movimentos.some((m) => m["formaPagamento"] === "FIADO")).toBe(false);
      return v;
    }
    const resumo = (v: VendaDocumentoTeste) => v.parcelas.map((p) => ({ n: p.numero, recebido: p.valorRecebido, saldo: saldo(p), quitada: !!p.pagoEm }));
    type VendaDocumentoTeste = Awaited<ReturnType<typeof service.obterPorId>>;

    it("1. recebimento INTEGRAL de uma venda FIADO: todas as parcelas quitadas, cada uma com a trilha do recebimento", async () => {
      const { venda: v } = await fiado300em3();
      const r = await service.receberPagamento(v.id, { forma: "PIX", valor: 300, idempotencyKey: `d2-1-${v.id}` });
      expect(r.status).toBe("concluida");
      expect(resumo(r)).toEqual([
        { n: 1, recebido: 100, saldo: 0, quitada: true },
        { n: 2, recebido: 100, saldo: 0, quitada: true },
        { n: 3, recebido: 100, saldo: 0, quitada: true },
      ]);
      const pagamentoId = String(r.pagamentos.at(-1)!._id);
      for (const p of r.parcelas) {
        expect(p.recebimentos.map((x) => ({ pagamentoId: x.pagamentoId, valor: x.valor, forma: x.forma, origem: x.origem }))).toEqual([
          { pagamentoId, valor: 100, forma: "PIX", origem: "recebimento" },
        ]);
        expect(p.formaPagamento).toBe("PIX");
      }
      expect(r.parcelas.filter((parcela) => parcela.pagoEm).length).toBe(3);
      await conferirInvariantes(v.id);
    });

    it("2. BO23/D2: recebimento de 150 em 3 × 100 quita a 1ª e abate 50 da 2ª; a baixa da 2ª aceita só os 50; a 3ª segue com 100", async () => {
      const { venda: v, parcelaIds } = await fiado300em3();
      const r = await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 150, idempotencyKey: `d2-2-${v.id}` });
      expect(r.valorPendente).toBe(150);
      expect(resumo(r)).toEqual([
        { n: 1, recebido: 100, saldo: 0, quitada: true },
        { n: 2, recebido: 50, saldo: 50, quitada: false },
        { n: 3, recebido: 0, saldo: 100, quitada: false },
      ]);
      // API: a parcela 2 sai como "parcial", com saldo 50.
      const json = r.toJSON() as unknown as { parcelas: Array<{ valor: number; valorRecebido: number; saldo: number; situacao: string }> };
      expect(json.parcelas.map((p) => [p.valor, p.valorRecebido, p.saldo, p.situacao])).toEqual([
        [100, 100, 0, "quitada"],
        [100, 50, 50, "parcial"],
        [100, 0, 100, "aberta"],
      ]);

      // 7. Baixa acima do saldo individual é recusada, sem efeito.
      expect(await motivo(service.baixarParcela(v.id, parcelaIds[1]!, { formaPagamento: "PIX", valor: 100, idempotencyKey: `d2-2b-${v.id}` }))).toContain(
        "é maior que o saldo da parcela 2/3 (50.00)",
      );
      // 6. Baixa da parcela parcialmente paga: cobra exatamente o saldo (50).
      const b = await service.baixarParcela(v.id, parcelaIds[1]!, { formaPagamento: "PIX", valor: 50, idempotencyKey: `d2-2c-${v.id}` });
      expect(b.pagamentos.at(-1)?.valor).toBe(50);
      expect(b.valorPendente).toBe(100);
      expect(resumo(b)).toEqual([
        { n: 1, recebido: 100, saldo: 0, quitada: true },
        { n: 2, recebido: 100, saldo: 0, quitada: true },
        { n: 3, recebido: 0, saldo: 100, quitada: false },
      ]);
      expect(b.parcelas[1]!.recebimentos.map((x) => [x.valor, x.origem, x.forma])).toEqual([
        [50, "recebimento", "DINHEIRO"],
        [50, "baixa", "PIX"],
      ]);
      expect(b.parcelas[1]!.formaPagamento).toBe("PIX"); // a forma que QUITOU
      await conferirInvariantes(v.id);
    });

    it("3. recebimento menor que o saldo da 1ª parcela: abate só a 1ª", async () => {
      const { venda: v } = await fiado300em3();
      const r = await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 30, idempotencyKey: `d2-3-${v.id}` });
      expect(resumo(r)).toEqual([
        { n: 1, recebido: 30, saldo: 70, quitada: false },
        { n: 2, recebido: 0, saldo: 100, quitada: false },
        { n: 3, recebido: 0, saldo: 100, quitada: false },
      ]);
      await conferirInvariantes(v.id);
    });

    it("4. recebimento que quita duas parcelas e parte da terceira", async () => {
      const { venda: v } = await fiado300em3();
      const r = await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 250, idempotencyKey: `d2-4-${v.id}` });
      expect(resumo(r)).toEqual([
        { n: 1, recebido: 100, saldo: 0, quitada: true },
        { n: 2, recebido: 100, saldo: 0, quitada: true },
        { n: 3, recebido: 50, saldo: 50, quitada: false },
      ]);
      expect(r.historico.at(-1)?.descricao).toContain("aplicado em parcela 1/3 (100.00, quitada), parcela 2/3 (100.00, quitada), parcela 3/3 (50.00)");
      await conferirInvariantes(v.id);
    });

    it("5. recebimentos parciais sucessivos continuam de onde o anterior parou", async () => {
      const { venda: v } = await fiado300em3();
      await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 30, idempotencyKey: `d2-5a-${v.id}` });
      await service.receberPagamento(v.id, { forma: "PIX", valor: 30, idempotencyKey: `d2-5b-${v.id}` });
      const r = await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 60, idempotencyKey: `d2-5c-${v.id}` });
      expect(resumo(r)).toEqual([
        { n: 1, recebido: 100, saldo: 0, quitada: true },
        { n: 2, recebido: 20, saldo: 80, quitada: false },
        { n: 3, recebido: 0, saldo: 100, quitada: false },
      ]);
      expect(r.parcelas[0]!.recebimentos.map((x) => x.valor)).toEqual([30, 30, 40]);
      expect(r.parcelas[0]!.formaPagamento).toBe("DINHEIRO");
      await conferirInvariantes(v.id);
    });

    it("8. recebimento acima do saldo da venda é recusado sem efeito nenhum", async () => {
      const { venda: v } = await fiado300em3();
      await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 250, idempotencyKey: `d2-8a-${v.id}` });
      const antes = await service.obterPorId(v.id);
      expect(await motivo(service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 60, idempotencyKey: `d2-8b-${v.id}` }))).toContain(
        "Recebimento maior que o saldo pendente (50.00)",
      );
      const depois = await conferirInvariantes(v.id);
      expect(resumo(depois)).toEqual(resumo(antes));
      expect(depois.pagamentos).toHaveLength(antes.pagamentos.length);
    });

    it("9. parcela quitada não aceita nova baixa", async () => {
      const { venda: v, parcelaIds } = await fiado300em3();
      await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 100, idempotencyKey: `d2-9a-${v.id}` });
      expect(await motivo(service.baixarParcela(v.id, parcelaIds[0]!, { formaPagamento: "PIX", idempotencyKey: `d2-9b-${v.id}` }))).toContain(
        "Esta parcela já está quitada.",
      );
      await conferirInvariantes(v.id);
    });

    it("10. venda sem FIADO: nenhuma parcela, nada a distribuir (e nada a receber)", async () => {
      const { venda: v } = await venda(100, [{ forma: "DINHEIRO", valor: 100 }]);
      expect(v.parcelas).toHaveLength(0);
      expect(await motivo(service.receberPagamento(v.id, { forma: "PIX", valor: 10, idempotencyKey: `d2-10-${v.id}` }))).toContain("já está quitada");
      await conferirInvariantes(v.id);
    });

    it("11. venda com FIADO e pagamentos em outras formas na criação: só o recebimento posterior é distribuído nas parcelas", async () => {
      const { venda: v } = await venda(300, [
        { forma: "DINHEIRO", valor: 100 },
        { forma: "PIX", valor: 50 },
        { forma: "FIADO", valor: 150, parcelas: 3 },
      ]);
      expect(v.parcelas.map((p) => p.valor)).toEqual([50, 50, 50]);
      const r = await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 75, idempotencyKey: `d2-11-${v.id}` });
      expect(resumo(r)).toEqual([
        { n: 1, recebido: 50, saldo: 0, quitada: true },
        { n: 2, recebido: 25, saldo: 25, quitada: false },
        { n: 3, recebido: 0, saldo: 50, quitada: false },
      ]);
      expect(r.valorPago).toBe(225);
      expect(r.valorPendente).toBe(75);
      await conferirInvariantes(v.id);
    });

    it("12. retry idêntico do recebimento (mesma chave e valor) não distribui de novo nem duplica pagamento/movimento", async () => {
      const { venda: v } = await fiado300em3();
      const chave = `d2-12-${v.id}`;
      const r1 = await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 150, idempotencyKey: chave });
      const r2 = await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 150, idempotencyKey: chave });
      expect(resumo(r2)).toEqual(resumo(r1));
      expect(r2.pagamentos).toHaveLength(1);
      expect(r2.parcelas.flatMap((p) => p.recebimentos)).toHaveLength(2);
      expect(await connection.collection("movimentos_caixa").countDocuments({ vendaId: v.id })).toBe(1);
      await conferirInvariantes(v.id);
    });

    it("12b. retry idêntico da BAIXA de parcela parcialmente paga: reconhecido pela trilha da parcela, uma só baixa", async () => {
      const { venda: v, parcelaIds } = await fiado300em3();
      await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 150, idempotencyKey: `d2-12b-r-${v.id}` });
      const chave = `d2-12b-${v.id}`;
      const b1 = await service.baixarParcela(v.id, parcelaIds[1]!, { formaPagamento: "PIX", idempotencyKey: chave });
      const b2 = await service.baixarParcela(v.id, parcelaIds[1]!, { formaPagamento: "PIX", idempotencyKey: chave });
      expect(b2.pagamentos).toHaveLength(b1.pagamentos.length);
      expect(b2.valorPendente).toBe(100);
      // A mesma chave numa OUTRA parcela é conflito, nunca replay.
      const erro = await motivoCompleto(service.baixarParcela(v.id, parcelaIds[2]!, { formaPagamento: "PIX", idempotencyKey: chave }));
      expect(erro?.getStatus()).toBe(409);
      expect(await connection.collection("movimentos_caixa").countDocuments({ vendaId: v.id })).toBe(2);
      await conferirInvariantes(v.id);
    });

    it("13. operações CONCORRENTES (recebimentos e baixa) nunca deixam saldo negativo, pagamento além do total ou parcelas divergentes", async () => {
      const { venda: v, parcelaIds } = await fiado300em3();
      const resultados = await Promise.allSettled([
        service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 150, idempotencyKey: `d2-13a-${v.id}` }),
        service.receberPagamento(v.id, { forma: "PIX", valor: 200, idempotencyKey: `d2-13b-${v.id}` }),
        service.baixarParcela(v.id, parcelaIds[0]!, { formaPagamento: "PIX", idempotencyKey: `d2-13c-${v.id}` }),
        service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 150, idempotencyKey: `d2-13a-${v.id}` }),
      ]);
      const final = await conferirInvariantes(v.id);
      expect(final.valorPago).toBeLessThanOrEqual(final.valorFinal);
      expect(final.valorPendente).toBeGreaterThanOrEqual(0);
      // A mesma chave nunca é aplicada duas vezes; se alguma das chamadas com ela teve sucesso, está gravada exatamente uma vez
      // (sob disputa, todas podem perder a corrida de versão e receber 409 — sem gravar nada).
      const comChaveA = final.pagamentos.filter((p) => p.idempotencyKey === `d2-13a-${v.id}`).length;
      const sucessoA = resultados[0]!.status === "fulfilled" || resultados[3]!.status === "fulfilled";
      expect(comChaveA).toBe(sucessoA ? 1 : 0);
      for (const r of resultados) {
        if (r.status === "rejected") expect((r.reason as ApiException).getStatus()).toBeOneOf([400, 409]);
      }
      const somaMov = (await connection.collection("movimentos_caixa").find({ vendaId: v.id }).toArray()).reduce((t, m) => t + cent(m["valor"] as number), 0);
      expect(somaMov).toBe(cent(final.valorPago));
    });

    it("14. falha na gravação: nada é atualizado (pagamento, saldo da venda, parcelas e caixa)", async () => {
      const { venda: v } = await fiado300em3();
      const antes = await service.obterPorId(v.id);
      const modelo = connection.model("Venda");
      const espiao = spyOn(modelo.prototype, "save").mockImplementationOnce(async () => {
        throw new Error("falha simulada do MongoDB");
      });
      try {
        await expect(service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 150, idempotencyKey: `d2-14-${v.id}` })).rejects.toThrow("falha simulada do MongoDB");
      } finally {
        espiao.mockRestore();
      }
      const depois = await conferirInvariantes(v.id);
      expect(resumo(depois)).toEqual(resumo(antes));
      expect(depois.pagamentos).toHaveLength(0);
      expect(depois.valorPendente).toBe(300);
      expect(await connection.collection("movimentos_caixa").countDocuments({ vendaId: v.id })).toBe(0);
      // E o retry da mesma operação, depois da falha, aplica uma única vez.
      const r = await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 150, idempotencyKey: `d2-14-${v.id}` });
      expect(r.valorPendente).toBe(150);
      await conferirInvariantes(v.id);
    });

    it("ordem de aplicação: vencimento mais antigo primeiro; empate pelo número da parcela", async () => {
      const { venda: v } = await fiado300em3();
      // Parcela 3 vence ANTES da 2; parcelas 1 e 3 vencem no mesmo dia.
      const base = new Date(v.parcelas[0]!.vencimento);
      await connection.collection("vendas").updateOne(
        { _id: new Types.ObjectId(v.id) },
        { $set: { "parcelas.1.vencimento": new Date(base.getTime() + 60 * 86_400_000), "parcelas.2.vencimento": base } },
      );
      const r = await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 150, idempotencyKey: `d2-ordem-${v.id}` });
      expect(resumo(r)).toEqual([
        { n: 1, recebido: 100, saldo: 0, quitada: true },
        { n: 2, recebido: 0, saldo: 100, quitada: false },
        { n: 3, recebido: 50, saldo: 50, quitada: false },
      ]);
      await conferirInvariantes(v.id);
    });

    it("15. invariante em sequência mista: recebimentos, baixas e centavos quebrados (100 em 3 → 33,33 / 33,33 / 33,34)", async () => {
      const { venda: v, parcelaIds } = await venda(100, [{ forma: "FIADO", valor: 100, parcelas: 3 }]);
      expect(v.parcelas.map((p) => p.valor)).toEqual([33.33, 33.33, 33.34]);
      await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 0.01, idempotencyKey: `d2-15a-${v.id}` });
      await conferirInvariantes(v.id);
      await service.receberPagamento(v.id, { forma: "PIX", valor: 40, idempotencyKey: `d2-15b-${v.id}` });
      await conferirInvariantes(v.id);
      await service.baixarParcela(v.id, parcelaIds[1]!, { formaPagamento: "DINHEIRO", idempotencyKey: `d2-15c-${v.id}` });
      await conferirInvariantes(v.id);
      const fim = await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 33.34, idempotencyKey: `d2-15d-${v.id}` });
      expect(fim.status).toBe("concluida");
      expect(fim.parcelas.every((p) => p.pagoEm)).toBe(true);
      await conferirInvariantes(v.id);
    });

    it("cancelamento de venda fiada com recebimento: parcelas abertas saem como 'cancelada' na API, nunca como saldo a receber", async () => {
      const { venda: v } = await fiado300em3();
      await service.receberPagamento(v.id, { forma: "DINHEIRO", valor: 150, idempotencyKey: `d2-canc-${v.id}` });
      const cancelada = await service.cancelar(v.id, { tipo: "integral", motivo: "Teste D2" }, null);
      const json = cancelada.toJSON() as unknown as { parcelas: Array<{ situacao: string }> };
      expect(json.parcelas.map((p) => p.situacao)).toEqual(["quitada", "cancelada", "cancelada"]);
      await conferirInvariantes(v.id);
    });

    async function motivoCompleto(p: Promise<unknown>): Promise<ApiException | null> {
      try {
        await p;
        return null;
      } catch (e) {
        return e as ApiException;
      }
    }
    async function motivo(p: Promise<unknown>): Promise<string> {
      const e = await motivoCompleto(p);
      if (!e) return "(sem erro)";
      return [e.message, ...((e as ApiException).errors ?? []).map((x) => x.message)].join(" | ");
    }
  });

  describe("Item 4 — tarifas por bandeira, PIX e repasse ao cliente (crédito acima de 3x)", () => {
    const linha = (produto: { produtoId: string; varianteId: string; tamanhoId: string }, quantidade = 1) => ({
      produtoId: produto.produtoId,
      varianteId: produto.varianteId,
      tamanhoId: produto.tamanhoId,
      quantidade,
    });
    async function erroDaPromessa(p: Promise<unknown>): Promise<ApiException> {
      const e = await p.then(() => null, (erro: unknown) => erro);
      expect(e).toBeInstanceOf(ApiException);
      return e as ApiException;
    }

    it("bandeira: tarifa específica tem prioridade sobre a padrão; bandeira sem específica usa a padrão; sem padrão nem específica → recusa", async () => {
      const adquirente = await criarAdquirente({
        tabelaTarifas: [
          { modalidade: "credito", parcelas: 2, percentual: 4 },
          { modalidade: "credito", bandeira: "ELO", parcelas: 2, percentual: 4.5 },
          { modalidade: "debito", bandeira: "AMERICAN_EXPRESS", parcelas: 1, percentual: 3 },
        ],
      });
      const produto = await criarProdutoComEstoque(200, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const vender = (pagamento: Record<string, unknown>) =>
        service.criar({ vendedorId: vendedor.id, caixaId: caixa.id, itens: [linha(produto)], pagamentos: [{ forma: "CARTAO_DE_CREDITO", valor: 200, ...pagamento } as never] }, null);

      const elo = await vender({ adquirenteId: adquirente.id, parcelas: 2, bandeira: "ELO" });
      expect(elo.pagamentos[0]?.tarifaAplicada).toMatchObject({ bandeira: "ELO", origemConfiguracao: "ESPECIFICA", percentual: 4.5, valorTarifa: 9, responsavel: "LOJA" });
      const visa = await vender({ adquirenteId: adquirente.id, parcelas: 2, bandeira: "VISA" });
      expect(visa.pagamentos[0]?.tarifaAplicada).toMatchObject({ bandeira: "VISA", origemConfiguracao: "PADRAO", percentual: 4, valorTarifa: 8 });
      const semBandeira = await vender({ adquirenteId: adquirente.id, parcelas: 2 });
      expect(semBandeira.pagamentos[0]?.tarifaAplicada).toMatchObject({ bandeira: null, origemConfiguracao: "PADRAO" });

      const debitoVisa = await erroDaPromessa(
        service.criar(
          { vendedorId: vendedor.id, caixaId: caixa.id, itens: [linha(produto)], pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, bandeira: "VISA", valor: 200 }] },
          null,
        ),
      );
      expect(debitoVisa.errors[0]?.message).toBe("Pagamento no débito não está configurado para esta adquirente.");
      const amex = await service.criar(
        { vendedorId: vendedor.id, caixaId: caixa.id, itens: [linha(produto)], pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: adquirente.id, bandeira: "AMERICAN_EXPRESS", valor: 200 }] },
        null,
      );
      expect(amex.pagamentos[0]?.tarifaAplicada).toMatchObject({ modalidade: "debito", bandeira: "AMERICAN_EXPRESS", valorTarifa: 6 });
      await fecharConferindoSaldo(caixa.id, 1800);
    });

    it("PIX com adquirente: isento, percentual e fixo (uma vez, sem multiplicar), tudo registrado no snapshot; PIX sem adquirente continua sem tarifa", async () => {
      const isenta = await criarAdquirente();
      const percentual = await criarAdquirente({ pix: { tipo: "PERCENTUAL", percentual: 0.99 } });
      const fixa = await criarAdquirente({ pix: { tipo: "FIXO", valorFixo: 0.5 } });
      const produto = await criarProdutoComEstoque(150, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venderPix = (adquirenteId?: string) =>
        service.criar(
          { vendedorId: vendedor.id, caixaId: caixa.id, itens: [linha(produto)], pagamentos: [{ forma: "PIX", valor: 150, ...(adquirenteId ? { adquirenteId } : {}) }] },
          null,
        );

      expect((await venderPix(isenta.id)).pagamentos[0]?.tarifaAplicada).toMatchObject({ tipoTarifa: "ISENTO", valorTarifa: 0, valorLiquido: 150 });
      expect((await venderPix(percentual.id)).pagamentos[0]?.tarifaAplicada).toMatchObject({ tipoTarifa: "PERCENTUAL", percentual: 0.99, valorTarifa: 1.49, valorLiquido: 148.51 });
      expect((await venderPix(fixa.id)).pagamentos[0]?.tarifaAplicada).toMatchObject({ tipoTarifa: "FIXO", valorFixo: 0.5, percentual: null, valorTarifa: 0.5, valorLiquido: 149.5 });
      const semAdquirente = await venderPix();
      expect(semAdquirente.pagamentos[0]?.adquirenteId).toBeNull();
      expect(semAdquirente.pagamentos[0]?.tarifaAplicada).toMatchObject({ adquirenteId: null, adquirenteNome: null, modalidade: "pix", origemConfiguracao: "SEM_ADQUIRENTE", tipoTarifa: "ISENTO", valorTarifa: 0, acrescimo: 0 });
      expect(semAdquirente.pagamentos[0]?.tarifaAplicada).toMatchObject({ valorBruto: 150, valorLiquido: 150 });
      await fecharConferindoSaldo(caixa.id, 1600);
    });

    it("descontos comerciais + crédito 6x: o repasse incide sobre o valor DEPOIS dos descontos (item % e venda %); descontos intactos; nada duplicado", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 6, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(250, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      // 250 × 1 com 20% no item = 200; 10% no total = 180 → valor da linha de crédito = 180.
      const dados = {
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [{ ...linha(produto), desconto: { tipo: "percentual" as const, valor: 20 } }],
        descontoVenda: { tipo: "percentual" as const, valor: 10 },
      };
      const semConfirmar = await erroDaPromessa(service.criar({ ...dados, pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 6, valor: 180 }] }, null));
      expect(semConfirmar.code).toBe("ACRESCIMO_NAO_CONFIRMADO");
      // gross-up de 5% sobre 180,00 = 189,47 (189,47 − round(9,4735) = 180,00; 189,46 − round(9,473) = 179,99).
      expect(semConfirmar.detalhes).toMatchObject({ valorOriginal: 180, acrescimo: 9.47, valorCobrado: 189.47 });

      const venda = await service.criar(
        { ...dados, pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 6, valor: 180, valorCobradoConfirmado: 189.47 }] },
        null,
      );
      expect(venda.itens[0]).toMatchObject({ descontoItem: 50, subtotal: 200 });
      expect(venda.descontoVenda).toBe(20);
      expect(venda.valorFinal).toBe(180);
      expect(venda.valorPago).toBe(180); // a venda continua valendo 180: o acréscimo não vira receita da venda nem é somado duas vezes
      expect(venda.pagamentos[0]).toMatchObject({ valor: 180 });
      expect(venda.pagamentos[0]?.tarifaAplicada).toMatchObject({ valorOriginal: 180, acrescimo: 9.47, valorCobrado: 189.47, valorTarifa: 9.47, valorLiquido: 180, responsavel: "CLIENTE" });
      await fecharConferindoSaldo(caixa.id, 1180);
    });

    it("pagamento combinado (dinheiro + crédito 3x + crédito 6x): cada linha com a sua regra; só a linha acima de 3x tem acréscimo", async () => {
      const adquirente = await criarAdquirente({
        tabelaTarifas: [
          { modalidade: "credito", parcelas: 3, percentual: 3 },
          { modalidade: "credito", parcelas: 6, percentual: 5 },
        ],
      });
      const produto = await criarProdutoComEstoque(300, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [linha(produto)],
          pagamentos: [
            { forma: "DINHEIRO", valor: 100 },
            { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3, valor: 100, bandeira: "VISA" },
            { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 6, valor: 100, bandeira: "VISA", valorCobradoConfirmado: 105.26 },
          ],
        },
        null,
      );
      expect(venda.valorPago).toBe(300);
      expect(venda.pagamentos.map((p) => p.tarifaAplicada?.acrescimo ?? null)).toEqual([null, 0, 5.26]);
      expect(venda.pagamentos.map((p) => p.tarifaAplicada?.responsavel ?? null)).toEqual([null, "LOJA", "CLIENTE"]);
      await fecharConferindoSaldo(caixa.id, 1300);
    });

    it("recebimento posterior e baixa de parcela no crédito 6x também exigem a confirmação do acréscimo e gravam o snapshot", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 6, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(300, 5);
      const vendedor = await criarVendedor();
      const cliente = await criarCliente();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        {
          clienteId: cliente.id,
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [linha(produto)],
          pagamentos: [{ forma: "DINHEIRO", valor: 100 }, { forma: "FIADO", valor: 200, parcelas: 2 }],
        },
        null,
      );

      const recebimento = { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 6, valor: 50, idempotencyKey: `rec-${sufixo()}` };
      expect((await erroDaPromessa(service.receberPagamento(venda.id, recebimento))).code).toBe("ACRESCIMO_NAO_CONFIRMADO");
      const recebida = await service.receberPagamento(venda.id, { ...recebimento, valorCobradoConfirmado: 52.63 });
      const ultimo = recebida.pagamentos[recebida.pagamentos.length - 1]!;
      expect(ultimo).toMatchObject({ valor: 50 });
      expect(ultimo.tarifaAplicada).toMatchObject({ valorOriginal: 50, acrescimo: 2.63, valorCobrado: 52.63, valorLiquido: 50, responsavel: "CLIENTE" });
      expect(recebida.valorPendente).toBe(150);

      const parcela = recebida.parcelas.find((p) => saldoDaParcela(p) > 0)!;
      const baixaBase = { formaPagamento: "CARTAO_DE_CREDITO" as const, adquirenteId: adquirente.id, parcelas: 6, idempotencyKey: `bx-${sufixo()}` };
      const saldo = saldoDaParcela(parcela);
      expect((await erroDaPromessa(service.baixarParcela(venda.id, String(parcela._id), baixaBase))).code).toBe("ACRESCIMO_NAO_CONFIRMADO");
      const previa = await service.previaPagamento({ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 6, valor: saldo });
      const baixada = await service.baixarParcela(venda.id, String(parcela._id), { ...baixaBase, valorCobradoConfirmado: previa.valorCobrado });
      const baixa = baixada.pagamentos[baixada.pagamentos.length - 1]!;
      expect(baixa.valor).toBe(saldo);
      expect(baixa.tarifaAplicada).toMatchObject({ valorOriginal: saldo, valorCobrado: previa.valorCobrado, responsavel: "CLIENTE" });
      expect(previa.tarifa?.valorLiquido).toBe(saldo);
      await caixasService.fechar(caixa.id, { valorInformado: 1100 });
    });

    it("prévia = confirmação: mesmos valores; a tabela muda depois → snapshot antigo intacto (com a versão), nova venda usa a versão nova", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 6, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const base = { vendedorId: vendedor.id, caixaId: caixa.id, itens: [linha(produto)] };

      const previa = await service.previaPagamento({ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 6, valor: 100 });
      expect(previa).toMatchObject({ valorOriginal: 100, acrescimo: 5.26, valorCobrado: 105.26, responsavel: "CLIENTE" });
      const primeira = await service.criar(
        { ...base, pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 6, valor: 100, valorCobradoConfirmado: previa.valorCobrado }] },
        null,
      );
      expect(JSON.parse(JSON.stringify(primeira.pagamentos[0]?.tarifaAplicada))).toEqual(previa.tarifa);
      expect(primeira.pagamentos[0]?.tarifaAplicada?.versaoTabela).toBe(1);

      await adquirentesService.atualizar(adquirente.id, { tabelaTarifas: [{ modalidade: "credito", parcelas: 6, percentual: 6 }] });
      const recarregada = await service.obterPorId(primeira.id);
      expect(recarregada.pagamentos[0]?.tarifaAplicada).toMatchObject({ percentual: 5, valorCobrado: 105.26, versaoTabela: 1 });

      const obsoleta = await erroDaPromessa(
        service.criar({ ...base, pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 6, valor: 100, valorCobradoConfirmado: 105.26 }] }, null),
      );
      expect(obsoleta.detalhes).toMatchObject({ valorCobrado: 106.38 });
      const segunda = await service.criar(
        { ...base, pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 6, valor: 100, valorCobradoConfirmado: 106.38 }] },
        null,
      );
      expect(segunda.pagamentos[0]?.tarifaAplicada).toMatchObject({ percentual: 6, versaoTabela: 2 });
      await fecharConferindoSaldo(caixa.id, 1200);
    });

    it("confirmação sem acréscimo diferente do valor da linha é recusada (crédito até 3x e PIX)", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 3, percentual: 3 }] });
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const base = { vendedorId: vendedor.id, caixaId: caixa.id, itens: [linha(produto)] };
      for (const pagamento of [
        { forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3, valor: 100, valorCobradoConfirmado: 103 },
        { forma: "PIX", valor: 100, valorCobradoConfirmado: 101 },
      ]) {
        expect((await erroDaPromessa(service.criar({ ...base, pagamentos: [pagamento] }, null))).errors[0]?.message).toContain("não tem acréscimo");
      }
      const ok = await service.criar({ ...base, pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 3, valor: 100, valorCobradoConfirmado: 100 }] }, null);
      expect(ok.pagamentos[0]?.tarifaAplicada?.acrescimo).toBe(0);
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("idempotência: replay com bandeira e total confirmado devolve a MESMA venda (sem recálculo); mesma chave com outra bandeira → 409", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 6, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(100, 10);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const idempotencyKey = `item4-${sufixo()}`;
      const dados = {
        vendedorId: vendedor.id,
        caixaId: caixa.id,
        itens: [linha(produto)],
        pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: adquirente.id, parcelas: 6, valor: 100, bandeira: "VISA", valorCobradoConfirmado: 105.26 }],
        idempotencyKey,
      };
      const primeira = await service.criar(dados, null);
      // A tabela muda depois: o replay da MESMA operação devolve a venda gravada, sem recalcular nem recusar.
      await adquirentesService.atualizar(adquirente.id, { tabelaTarifas: [{ modalidade: "credito", parcelas: 6, percentual: 9 }] });
      const replay = await service.criar(dados, null);
      expect(replay.id).toBe(primeira.id);
      expect(replay.pagamentos[0]?.tarifaAplicada).toMatchObject({ percentual: 5, valorCobrado: 105.26 });

      const outraBandeira = await erroDaPromessa(service.criar({ ...dados, pagamentos: [{ ...dados.pagamentos[0]!, bandeira: "ELO" }] }, null));
      expect(outraBandeira.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
      expect(await connection.collection("vendas").countDocuments({ idempotencyKey })).toBe(1);
      await fecharConferindoSaldo(caixa.id, 1100);
    });
  });

  describe("Item 4 — cancelamento e devolução: acréscimo devolvido, tarifa não recuperada e rateio por forma", () => {
    const linha = (produto: { produtoId: string; varianteId: string; tamanhoId: string }, quantidade = 1) => ({
      produtoId: produto.produtoId,
      varianteId: produto.varianteId,
      tamanhoId: produto.tamanhoId,
      quantidade,
    });
    const movimentosDeCancelamento = async (vendaId: string) =>
      (await connection.collection("movimentos_caixa").find({ vendaId, tipo: "cancelamento" }).toArray()).map((m) => ({
        forma: m["formaPagamento"] as string,
        valor: m["valor"] as number,
        chave: m["idempotencyKey"] as string | null,
      }));
    /** Total com acréscimo da prévia OFICIAL (o mesmo cálculo da confirmação). */
    const totalDaPrevia = async (adquirenteId: string, valor: number, parcelas: number) =>
      (await service.previaPagamento({ forma: "CARTAO_DE_CREDITO", valor, adquirenteId, parcelas, bandeira: "VISA" })).valorCobrado;

    it("cancelamento integral (6x): devolve o original e TODO o acréscimo; tarifa vira não recuperada; snapshot intacto; caixa na forma do pagamento; repetição não duplica", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 6, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const total = await totalDaPrevia(adquirente.id, 100, 6);
      expect(total).toBe(105.26);
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [linha(produto)],
          pagamentos: [{ forma: "CARTAO_DE_CREDITO", valor: 100, adquirenteId: adquirente.id, parcelas: 6, bandeira: "VISA", valorCobradoConfirmado: total }],
        },
        null,
      );
      const snapshotAntes = JSON.parse(JSON.stringify(venda.pagamentos[0]!.tarifaAplicada));
      const pagamentoId = String(venda.pagamentos[0]!._id);

      const chave = randomUUID();
      const cancelada = await service.cancelar(venda.id, { tipo: "integral", motivo: "Desistência", idempotencyKey: chave }, null);
      expect(cancelada.status).toBe("cancelada");
      const evento = cancelada.cancelamentos[0]!;
      expect(JSON.parse(JSON.stringify(evento.estornos))).toEqual([
        {
          pagamentoId,
          forma: "CARTAO_DE_CREDITO",
          adquirenteId: adquirente.id,
          adquirenteNome: adquirente.nome,
          modalidade: "credito",
          bandeira: "VISA",
          valorOriginalDevolvido: 100,
          acrescimoDevolvido: 5.26,
          valorDevolvidoCliente: 105.26,
          tarifaNaoRecuperada: 5.26,
          tarifaRecuperada: 0,
        },
      ]);
      expect(cancelada.historico.at(-1)?.descricao).toContain("acréscimo do parcelamento devolvido: R$ 5,26");
      // O pagamento original e o snapshot da tarifa NÃO mudam.
      expect(JSON.parse(JSON.stringify(cancelada.pagamentos[0]!.tarifaAplicada))).toEqual(snapshotAntes);
      expect(cancelada.pagamentos[0]!.valor).toBe(100);
      expect(await movimentosDeCancelamento(venda.id)).toEqual([
        { forma: "CARTAO_DE_CREDITO", valor: 100, chave: `${venda.id}:cancelamento:${chave}:${pagamentoId}` },
      ]);

      // Repetição com a mesma chave: replay — nenhum estorno nem movimento a mais.
      const replay = await service.cancelar(venda.id, { tipo: "integral", motivo: "Desistência", idempotencyKey: chave }, null);
      expect(replay.cancelamentos).toHaveLength(1);
      expect(replay.cancelamentos[0]!.estornos).toHaveLength(1);
      expect(await movimentosDeCancelamento(venda.id)).toHaveLength(1);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("duas formas (dinheiro + crédito 6x): devolução parcial rateada por saldo, acréscimo proporcional; o integral depois fecha exatamente o restante", async () => {
      const adquirente = await criarAdquirente({ tabelaTarifas: [{ modalidade: "credito", parcelas: 6, percentual: 5 }] });
      const produto = await criarProdutoComEstoque(50, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const total = await totalDaPrevia(adquirente.id, 60, 6);
      expect(total).toBe(63.16);
      const venda = await service.criar(
        {
          vendedorId: vendedor.id,
          caixaId: caixa.id,
          itens: [linha(produto, 2)],
          pagamentos: [
            { forma: "DINHEIRO", valor: 40 },
            { forma: "CARTAO_DE_CREDITO", valor: 60, adquirenteId: adquirente.id, parcelas: 6, bandeira: "VISA", valorCobradoConfirmado: total },
          ],
        },
        null,
      );
      const itemId = String(venda.itens[0]!._id);

      // Devolve 1 de 2 peças (R$ 50): 40/100 no dinheiro (20) e 60/100 no cartão (30); acréscimo 3,16 × 30/60 = 1,58.
      const parcial = await service.cancelar(venda.id, { tipo: "parcial", motivo: "Troca", itens: [{ itemId, quantidade: 1 }], idempotencyKey: randomUUID() }, null);
      expect(parcial.status).not.toBe("cancelada");
      const primeira = parcial.cancelamentos[0]!.estornos.map((e) => [e.forma, e.valorOriginalDevolvido, e.acrescimoDevolvido, e.valorDevolvidoCliente, e.tarifaNaoRecuperada]);
      expect(primeira).toEqual([
        ["DINHEIRO", 20, 0, 20, 0],
        ["CARTAO_DE_CREDITO", 30, 1.58, 31.58, 1.58],
      ]);

      const integral = await service.cancelar(venda.id, { tipo: "integral", motivo: "Desistiu do resto", idempotencyKey: randomUUID() }, null);
      expect(integral.status).toBe("cancelada");
      const segunda = integral.cancelamentos[1]!.estornos.map((e) => [e.forma, e.valorOriginalDevolvido, e.acrescimoDevolvido, e.tarifaNaoRecuperada]);
      expect(segunda).toEqual([
        ["DINHEIRO", 20, 0, 0],
        ["CARTAO_DE_CREDITO", 30, 1.58, 1.58],
      ]);
      // Acumulado: nunca mais do que foi recebido nem do que foi cobrado de acréscimo.
      const todos = integral.cancelamentos.flatMap((e) => e.estornos);
      const soma = (f: (e: (typeof todos)[number]) => number) => Math.round(todos.reduce((s, e) => s + f(e) * 100, 0)) / 100;
      expect(soma((e) => e.valorOriginalDevolvido)).toBe(100);
      expect(soma((e) => e.acrescimoDevolvido)).toBe(3.16);
      expect(soma((e) => e.tarifaNaoRecuperada)).toBe(integral.pagamentos[1]!.tarifaAplicada!.valorTarifa);
      // Caixa: um movimento por pagamento estornado, na forma dele (nunca tudo na forma principal).
      const movimentos = await movimentosDeCancelamento(venda.id);
      expect(movimentos.map((m) => [m.forma, m.valor]).sort()).toEqual([
        ["CARTAO_DE_CREDITO", 30],
        ["CARTAO_DE_CREDITO", 30],
        ["DINHEIRO", 20],
        ["DINHEIRO", 20],
      ]);
      await fecharConferindoSaldo(caixa.id, 1000);
    });

    it("rateio inseguro (pagamentos não conferem com o valor pago): recusa explícita, nada é gravado", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar({ vendedorId: vendedor.id, caixaId: caixa.id, itens: [linha(produto)], pagamentos: [{ forma: "DINHEIRO", valor: 100 }] }, null);
      await connection.collection("vendas").updateOne({ _id: new Types.ObjectId(venda.id) }, { $set: { valorPago: 90 } });
      const erro = await service.cancelar(venda.id, { tipo: "integral", motivo: "Teste" }, null).then(
        () => null,
        (e: unknown) => e,
      );
      expect(erro).toBeInstanceOf(ApiException);
      expect((erro as ApiException).message).toContain("Não é possível ratear a devolução entre as formas de pagamento");
      const relida = await service.obterPorId(venda.id);
      expect(relida.cancelamentos).toHaveLength(0);
      expect(relida.status).not.toBe("cancelada");
      expect(await movimentosDeCancelamento(venda.id)).toEqual([]);
      await connection.collection("vendas").updateOne({ _id: new Types.ObjectId(venda.id) }, { $set: { valorPago: 100 } });
      await fecharConferindoSaldo(caixa.id, 1100);
    });

    it("observação da venda: gravada sem espaços nas pontas, devolvida no detalhe, sem afetar pagamento nem tarifa", async () => {
      const produto = await criarProdutoComEstoque(100, 5);
      const vendedor = await criarVendedor();
      const caixa = await abrirCaixa();
      const venda = await service.criar(
        { vendedorId: vendedor.id, caixaId: caixa.id, itens: [linha(produto)], pagamentos: [{ forma: "PIX", valor: 100 }], observacao: "  PIX recebido em conta CNPJ Nubank.  " },
        null,
      );
      expect(venda.observacao).toBe("PIX recebido em conta CNPJ Nubank.");
      const relida = await service.obterPorId(venda.id);
      expect(relida.observacao).toBe("PIX recebido em conta CNPJ Nubank.");
      expect(relida.pagamentos[0]!.tarifaAplicada).toMatchObject({ origemConfiguracao: "SEM_ADQUIRENTE", valorTarifa: 0 });
      expect(relida.valorFinal).toBe(100);
      await fecharConferindoSaldo(caixa.id, 1100);
    });
  });
});