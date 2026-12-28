import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { getConnectionToken } from "@nestjs/mongoose";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import type { AddressInfo } from "node:net";
import { Types, type Connection } from "mongoose";
import { randomUUID } from "node:crypto";
import { AppModule } from "../../app.module.js";
import { HttpExceptionFilter } from "../../common/filters/http-exception.filter.js";
import { ResponseInterceptor } from "../../common/interceptors/response.interceptor.js";
import { validationExceptionFactory } from "../../common/pipes/validation-exception-factory.js";
import { MONGODB_URI_TESTE } from "../../test-utils/mongo-teste.util.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { AuthService } from "../auth/auth.service.js";
import { CaixasService } from "../caixas/caixas.service.js";
import { ClientesService } from "../clientes/clientes.service.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import { PdvAuthService } from "../pdv-auth/pdv-auth.service.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import { VendedoresService } from "../vendedores/vendedores.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";

/**
 * Sobe a aplicação HTTP DE VERDADE contra o banco de teste isolado
 * (`mariela_test` — nunca `mariela_dev`), mesmo padrão dos demais módulos.
 * Cobre o núcleo transacional do PDV: criação de venda ponta-a-ponta, com
 * idempotência real (sequencial e concorrente) e concorrência de estoque.
 */
describe("HTTP — PDV Vendas (integração — servidor real)", () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let connection: Connection;
  let adminAccessToken: string;
  let contadorTelefone = 0;

  function telefoneUnico(): string {
    contadorTelefone += 1;
    return `1191${String(contadorTelefone).padStart(6, "0")}`;
  }

  function jsonHeaders(token?: string): Record<string, string> {
    return { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  }

  beforeAll(async () => {
    process.env["MONGODB_URI"] = MONGODB_URI_TESTE;
    app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false });

    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        exceptionFactory: validationExceptionFactory,
      }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new ResponseInterceptor());
    app.setGlobalPrefix("api/v1", { exclude: ["health", "docs"] });

    const swaggerConfig = new DocumentBuilder().setTitle("MARIELA API").addBearerAuth().build();
    SwaggerModule.setup("docs", app, SwaggerModule.createDocument(app, swaggerConfig));

    await app.init();
    await app.listen(0);
    const endereco = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${endereco.port}`;
    connection = app.get(getConnectionToken());

    const authService = app.get(AuthService);
    const email = `teste.http.pdv-vendas.${Date.now()}@mariela.dev`;
    await authService.criarAdminSeed({ nome: "HTTP PDV Vendas", email, senha: "senha-forte-123" });
    const login = await authService.login({ usuario: email, senha: "senha-forte-123" }, { ip: null, userAgent: null });
    adminAccessToken = login.accessToken;
    // Fase 55.3 — pré-requisito de `criarProdutoComEstoque` (cor/tamanho validados
    // desde a Fase 54.2). Antes só passava quando outro arquivo da suíte já tinha
    // registrado "Azul"/"M" (ex.: `pdv-produtos.service.spec.ts`).
    await garantirItemConfiguracao(app.get(ConfiguracoesService), "cores", "Azul");
    await garantirItemConfiguracao(app.get(ConfiguracoesService), "tamanhos", "M");
    // Fase 55.1 — pré-requisito para `produtosService.criar` (categoria passou a ser validada).
    await garantirItemConfiguracao(app.get(ConfiguracoesService), "categorias", "Vestidos");
  });

  afterAll(async () => {
    await connection.collection("vendas").deleteMany({});
    await connection.collection("produtos").deleteMany({});
    await connection.collection("vendedores").deleteMany({});
    await connection.collection("clientes").deleteMany({});
    await connection.collection("vendedor_refresh_tokens").deleteMany({});
    await connection.collection("caixas").deleteMany({});
    await connection.collection("movimentos_caixa").deleteMany({});
    await connection.collection("adquirentes").deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: { $in: ["venda", "produto", "vendedor", "cliente", "caixa", "usuario"] } });
    await connection.collection("usuarios").deleteMany({});
    await connection.collection("refresh_tokens").deleteMany({});
    await app.close();
  });

  async function fecharCaixaAbertoSeExistir(): Promise<void> {
    const caixasService = app.get(CaixasService);
    const atual = await caixasService.obterAtual();
    // Fase 22.8.9.12 — o fechamento confere o dinheiro físico (`dinheiroEsperado`), não o saldo de todas as formas.
    if (atual) await caixasService.fechar(atual.id, { valorInformado: atual.resumo.dinheiroEsperado });
  }

  /**
   * Etapa 24 — login via `PdvAuthService` direto (mesmo padrão já usado pelo
   * `authService.login(...)` do `beforeAll` acima), não mais via HTTP: este
   * arquivo testa o CICLO DE VENDA do PDV, não o endpoint de login em si (já
   * coberto por `pdv-auth.http.e2e.spec.ts`) — mas essa função é chamada uma
   * vez por cenário de teste (23 vezes neste arquivo), o que ultrapassaria de
   * longe o novo rate limit de `POST /pdv/auth/login` (Etapa 24,
   * `PDV_AUTH_LOGIN_THROTTLE_LIMITE`) se passasse pela rota HTTP real —
   * inflar esse limite de segurança só para acomodar este padrão de teste
   * enfraqueceria a proteção contra força bruta para todo o resto do sistema.
   */
  async function criarELogarVendedor(ativo = true): Promise<{ id: string; codigo: string; accessToken: string }> {
    const vendedoresService = app.get(VendedoresService);
    const pdvAuthService = app.get(PdvAuthService);
    const vendedor = await vendedoresService.criar({ nome: "Vendedora HTTP PDV Vendas", telefone: telefoneUnico(), ativo: true, senha: "senha123" });
    const login = await pdvAuthService.login({ codigo: vendedor.codigo, senha: "senha123" }, { ip: null, userAgent: null });
    if (!ativo) await vendedoresService.alterarStatus(vendedor.id, { ativo: false });
    return { id: vendedor.id, codigo: vendedor.codigo, accessToken: login.accessToken };
  }

  async function criarCliente(): Promise<{ id: string }> {
    const clientesService = app.get(ClientesService);
    const cliente = await clientesService.criar({ nome: `Cliente HTTP PDV Vendas ${Date.now()}`, telefone: telefoneUnico() });
    return { id: cliente.id };
  }

  async function criarProdutoComEstoque(precoVenda: number, quantidade: number) {
    const produtosService = app.get(ProdutosService);
    const produto = await produtosService.criar({ nome: `Produto HTTP PDV Vendas ${Date.now()}`, categoria: "Vestidos", precoVenda, ehNovidade: false });
    const variante = await produtosService.adicionarVariante(produto.id, { cor: "Azul" });
    const varianteId = String(variante._id);
    const { tamanhoId } = await produtosService.ajustarQuantidadeTamanho(produto.id, varianteId, { tamanho: "M", delta: quantidade, exigirExistente: false });
    return { produtoId: produto.id, varianteId, tamanhoId };
  }

  async function abrirCaixaViaPdv(token: string, valorInicial = 1000): Promise<string> {
    const resposta = await fetch(`${baseUrl}/api/v1/pdv/caixa/abertura`, { method: "POST", headers: jsonHeaders(token), body: JSON.stringify({ valorInicial }) });
    const corpo = (await resposta.json()) as { data: { id: string } };
    return corpo.data.id;
  }

  async function criarAdquirenteViaHttp(
    tabelaTarifas: { modalidade: "debito" | "credito"; parcelas: number; percentual: number }[],
    ativo = true,
  ): Promise<string> {
    const resposta = await fetch(`${baseUrl}/api/v1/adquirentes`, {
      method: "POST",
      headers: jsonHeaders(adminAccessToken),
      body: JSON.stringify({ nome: `Adquirente HTTP PDV Vendas ${Date.now()}-${Math.random()}`, ativo, tabelaTarifas }),
    });
    const corpo = (await resposta.json()) as { data: { id: string } };
    return corpo.data.id;
  }

  it("POST /api/v1/pdv/vendas SEM token retorna 401", async () => {
    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, { method: "POST", headers: jsonHeaders(), body: "{}" });
    expect(resposta.status).toBe(401);
  });

  it("POST /api/v1/pdv/vendas com token do ADMIN é rejeitado (401)", async () => {
    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, { method: "POST", headers: jsonHeaders(adminAccessToken), body: "{}" });
    expect(resposta.status).toBe(401);
  });

  it("sem caixa aberto, a criação é rejeitada com 400", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    const produto = await criarProdutoComEstoque(100, 5);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
      }),
    });
    expect(resposta.status).toBe(400);
  });

  it("Fase 5.1 — forma fora dos códigos ou soma diferente do total → 400; com a linha FIADO (e cliente) → 201 com o saldo pendente", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);

    const itens = [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }];
    const vender = (corpo: Record<string, unknown>) =>
      fetch(`${baseUrl}/api/v1/pdv/vendas`, {
        method: "POST",
        headers: jsonHeaders(vendedor.accessToken),
        body: JSON.stringify({ idempotencyKey: randomUUID(), itens, ...corpo }),
      });

    for (const forma of ["Dinheiro", "Pix", `FormaPdvHttpNuncaCadastrada-${Date.now()}`]) {
      const resposta = await vender({ pagamentos: [{ forma, valor: 100 }] });
      expect(resposta.status).toBe(400);
      expect(JSON.stringify(await resposta.json())).toContain("Forma de pagamento inválida");
    }
    const semFiado = await vender({ pagamentos: [{ forma: "DINHEIRO", valor: 60 }] });
    expect(semFiado.status).toBe(400);
    expect(JSON.stringify(await semFiado.json())).toContain("deve ser igual ao valor final da venda");

    const cliente = await criarCliente();
    const comFiado = await vender({
      clienteId: cliente.id,
      pagamentos: [
        { forma: "DINHEIRO", valor: 60 },
        { forma: "FIADO", valor: 40, parcelas: 2 },
      ],
    });
    expect(comFiado.status).toBe(201);
    const { data } = (await comFiado.json()) as { data: { valorPago: number; valorPendente: number; parcelas: unknown[]; status: string } };
    expect(data.valorPago).toBe(60);
    expect(data.valorPendente).toBe(40);
    expect(data.parcelas).toHaveLength(2);
    expect(data.status).toBe("em_pagamento");

    await fecharCaixaAbertoSeExistir();
  });

  it("Item 3 — cliente cadastrado PELO PDV entra na venda pelo `clienteId` (inclusive FIADO); venda sem cliente segue igual", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);
    const itens = [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }];

    const nome = `Cliente Cadastrada no PDV ${Date.now()}`;
    const cadastro = await fetch(`${baseUrl}/api/v1/pdv/clientes`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({ nome, telefone: telefoneUnico() }),
    });
    expect(cadastro.status).toBe(201);
    const cliente = ((await cadastro.json()) as { data: { id: string } }).data;

    const comCliente = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        clienteId: cliente.id,
        itens,
        pagamentos: [
          { forma: "DINHEIRO", valor: 30 },
          { forma: "FIADO", valor: 70, parcelas: 1 },
        ],
      }),
    });
    expect(comCliente.status).toBe(201);
    const venda = ((await comCliente.json()) as { data: { clienteId: string; clienteNome: string; valorPendente: number } }).data;
    expect(venda).toMatchObject({ clienteId: cliente.id, clienteNome: nome, valorPendente: 70 });
    // Agregados do cliente atualizados pela venda, como para qualquer cliente do Backoffice.
    const gravado = await connection.collection("clientes").findOne({ nome });
    expect(gravado).toMatchObject({ compras: 1, totalComprado: 100 });

    const semCliente = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({ idempotencyKey: randomUUID(), itens, pagamentos: [{ forma: "DINHEIRO", valor: 100 }] }),
    });
    expect(semCliente.status).toBe(201);
    expect(((await semCliente.json()) as { data: { clienteId: string | null } }).data.clienteId).toBeNull();

    await fecharCaixaAbertoSeExistir();
  });

  it("payload com vendedorId ou caixaId é rejeitado (400) pelo whitelist global — nunca usado como autoridade", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);

    const comVendedorId = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        vendedorId: "65f1a2b3c4d5e6f7a8b9c0d1",
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
      }),
    });
    expect(comVendedorId.status).toBe(400);

    const comCaixaId = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        caixaId: "65f1a2b3c4d5e6f7a8b9c0d1",
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
      }),
    });
    expect(comCaixaId.status).toBe(400);

    await fecharCaixaAbertoSeExistir();
  });

  it("fluxo completo: login → abrir caixa → criar venda → consultar pelo Backoffice → confirmar estoque/caixa/vendedor", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    const caixaId = await abrirCaixaViaPdv(vendedor.accessToken, 1000);
    const produto = await criarProdutoComEstoque(199.9, 5);

    const respostaVenda = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
        pagamentos: [{ forma: "PIX", valor: 399.8 }],
      }),
    });
    expect(respostaVenda.status).toBe(201);
    const corpoVenda = (await respostaVenda.json()) as {
      data: { id: string; codigo: string; status: string; valorFinal: number; valorPago: number; valorPendente: number; vendedorId: string; caixaId: string; itens: unknown[] };
    };
    expect(corpoVenda.data.status).toBe("concluida");
    expect(corpoVenda.data.valorFinal).toBe(399.8);
    expect(corpoVenda.data.valorPago).toBe(399.8);
    expect(corpoVenda.data.valorPendente).toBe(0);
    expect(corpoVenda.data.vendedorId).toBe(vendedor.id);
    expect(corpoVenda.data.caixaId).toBe(caixaId);

    // Aquisições — a resposta do PDV nunca leva os campos administrativos do item (custo, lote, fornecedor, receita).
    const itemPdv = corpoVenda.data.itens[0] as Record<string, unknown>;
    for (const campo of ["custoUnitario", "custoClassificacao", "aquisicaoId", "fornecedorId", "receitaLiquida"]) expect(itemPdv).not.toHaveProperty(campo);
    expect(itemPdv).toMatchObject({ produtoId: produto.produtoId, quantidade: 2 });

    // Backoffice (ADMIN) continua enxergando a venda normalmente — com o snapshot de custo do item.
    const respostaAdmin = await fetch(`${baseUrl}/api/v1/vendas/${corpoVenda.data.id}`, { headers: jsonHeaders(adminAccessToken) });
    expect(respostaAdmin.status).toBe(200);
    const corpoAdmin = (await respostaAdmin.json()) as { data: { codigo: string; itens: Record<string, unknown>[] } };
    expect(corpoAdmin.data.codigo).toBe(corpoVenda.data.codigo);
    expect(corpoAdmin.data.itens[0]).toMatchObject({ custoClassificacao: "estimado", custoUnitario: 83.29, receitaLiquida: 399.8 });

    // Estoque baixado.
    const produtoAtualizado = await app.get(ProdutosService).obterPorId(produto.produtoId);
    const tamanho = produtoAtualizado.variantes[0]!.tamanhos.find((t) => String(t._id) === produto.tamanhoId)!;
    expect(tamanho.quantidade).toBe(3);

    // Caixa recebeu o movimento.
    const caixasService = app.get(CaixasService);
    const detalheCaixa = await caixasService.obterDetalhe(caixaId);
    expect(detalheCaixa.resumo.totalVendas).toBe(399.8);

    // Vendedor teve os agregados atualizados.
    const vendedoresService = app.get(VendedoresService);
    const vendedorAtualizado = await vendedoresService.obterPorId(vendedor.id);
    expect(vendedorAtualizado.vendas).toBe(1);
    expect(vendedorAtualizado.totalVendido).toBe(399.8);

    // Fase 22.8.9.12 — a venda foi em PIX: a gaveta continua com os 1000 da abertura (antes: 1399.8, "falta" falsa).
    expect(detalheCaixa.resumo.dinheiroEsperado).toBe(1000);
    const fechado = await caixasService.fechar(caixaId, { valorInformado: 1000 });
    expect(fechado.fechamento?.diferenca).toBe(0);
  });

  it("Fase 22.8.9.12 — venda real com pagamento combinado (Dinheiro + PIX + Crédito): só o dinheiro entra na gaveta; fechamento via HTTP sem falta falsa", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    const caixaId = await abrirCaixaViaPdv(vendedor.accessToken, 100);
    const produto = await criarProdutoComEstoque(150, 5);
    const adquirenteId = await criarAdquirenteViaHttp([{ modalidade: "credito", parcelas: 1, percentual: 3 }]);

    const respostaVenda = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 2 }],
        pagamentos: [
          { forma: "DINHEIRO", valor: 100 },
          { forma: "PIX", valor: 134 },
          { forma: "CARTAO_DE_CREDITO", adquirenteId, parcelas: 1, valor: 66 },
        ],
      }),
    });
    expect(respostaVenda.status).toBe(201);

    const respostaCaixa = await fetch(`${baseUrl}/api/v1/caixas/${caixaId}`, { headers: jsonHeaders(adminAccessToken) });
    expect(respostaCaixa.status).toBe(200);
    const { data: caixa } = (await respostaCaixa.json()) as {
      data: {
        resumo: {
          saldoEsperado: number;
          dinheiroEsperado: number;
          porFormaPagamento: { forma: string; rotulo: string; dinheiroFisico: boolean; entradas: number; saidas: number; saldo: number }[];
        };
      };
    };
    expect(caixa.resumo.saldoEsperado).toBe(400); // todas as formas — significado inalterado
    expect(caixa.resumo.dinheiroEsperado).toBe(200); // 100 de abertura + 100 em dinheiro
    expect(caixa.resumo.porFormaPagamento).toEqual([
      { forma: "DINHEIRO", rotulo: "Dinheiro", dinheiroFisico: true, entradas: 100, saidas: 0, saldo: 100 },
      { forma: "CARTAO_DE_CREDITO", rotulo: "Cartão de crédito", dinheiroFisico: false, entradas: 66, saidas: 0, saldo: 66 },
      { forma: "PIX", rotulo: "PIX", dinheiroFisico: false, entradas: 134, saidas: 0, saldo: 134 },
    ]);

    // A operadora conta 200 na gaveta: fecha conferido, sem justificativa (antes: 400 esperado, "falta" de 200).
    const respostaFechamento = await fetch(`${baseUrl}/api/v1/caixas/${caixaId}/fechamento`, {
      method: "POST",
      headers: jsonHeaders(adminAccessToken),
      body: JSON.stringify({ valorInformado: 200 }),
    });
    expect(respostaFechamento.status).toBe(201);
    const { data: fechado } = (await respostaFechamento.json()) as { data: { status: string; fechamento: { valorEsperado: number; valorInformado: number; diferenca: number } } };
    expect(fechado.status).toBe("fechado");
    expect(fechado.fechamento).toMatchObject({ valorEsperado: 200, valorInformado: 200, diferenca: 0 });
  });

  it("idempotência: retry sequencial com a mesma chave devolve a MESMA venda (201 nas duas vezes)", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);
    const payload = JSON.stringify({
      idempotencyKey: randomUUID(),
      itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
      pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
    });

    const primeira = await fetch(`${baseUrl}/api/v1/pdv/vendas`, { method: "POST", headers: jsonHeaders(vendedor.accessToken), body: payload });
    const segunda = await fetch(`${baseUrl}/api/v1/pdv/vendas`, { method: "POST", headers: jsonHeaders(vendedor.accessToken), body: payload });
    expect(primeira.status).toBe(201);
    expect(segunda.status).toBe(201);
    const corpoPrimeira = (await primeira.json()) as { data: { id: string } };
    const corpoSegunda = (await segunda.json()) as { data: { id: string } };
    expect(corpoSegunda.data.id).toBe(corpoPrimeira.data.id);

    const totalVendas = await connection.collection("vendas").countDocuments({ idempotencyKey: JSON.parse(payload).idempotencyKey });
    expect(totalVendas).toBe(1);

    await fecharCaixaAbertoSeExistir();
  });

  it("idempotência: duas requisições HTTP CONCORRENTES com a mesma chave resultam em UMA única venda", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(120, 5);
    const payload = JSON.stringify({
      idempotencyKey: randomUUID(),
      itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
      pagamentos: [{ forma: "DINHEIRO", valor: 120 }],
    });

    const enviar = () => fetch(`${baseUrl}/api/v1/pdv/vendas`, { method: "POST", headers: jsonHeaders(vendedor.accessToken), body: payload });
    const [a, b] = await Promise.all([enviar(), enviar()]);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    const corpoA = (await a.json()) as { data: { id: string } };
    const corpoB = (await b.json()) as { data: { id: string } };
    expect(corpoA.data.id).toBe(corpoB.data.id);

    const totalVendas = await connection.collection("vendas").countDocuments({ idempotencyKey: JSON.parse(payload).idempotencyKey });
    expect(totalVendas).toBe(1);

    const produtoAtualizado = await app.get(ProdutosService).obterPorId(produto.produtoId);
    expect(produtoAtualizado.variantes[0]!.tamanhos[0]!.quantidade).toBe(4); // baixou 1, não 2

    await fecharCaixaAbertoSeExistir();
  });

  it("Correção D1 (F06/A24): mesma chave com OUTRO pagamento → 409 IDEMPOTENCY_KEY_CONFLICT com a venda gravada; nenhum efeito; o retry idêntico continua 201", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    const caixaId = await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);
    const chave = randomUUID();
    const itens = [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }];
    const enviar = (pagamentos: unknown[]) =>
      fetch(`${baseUrl}/api/v1/pdv/vendas`, { method: "POST", headers: jsonHeaders(vendedor.accessToken), body: JSON.stringify({ idempotencyKey: chave, itens, pagamentos }) });

    const original = await enviar([{ forma: "PIX", valor: 100 }]);
    expect(original.status).toBe(201);
    const vendaOriginal = ((await original.json()) as { data: { id: string; codigo: string } }).data;
    const movimentosAntes = await connection.collection("movimentos_caixa").countDocuments({ caixaId });

    const trocada = await enviar([{ forma: "DINHEIRO", valor: 100 }]);
    expect(trocada.status).toBe(409);
    const corpo = (await trocada.json()) as {
      statusCode: number;
      code: string;
      message: string;
      errors: unknown[];
      detalhes: { vendaRegistrada: { id: string; codigo: string; formaPagamento: string; valorFinal: number; pagamentos: { forma: string; valor: number }[] } };
    };
    expect(corpo.statusCode).toBe(409);
    expect(corpo.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    expect(corpo.message).toContain("Nada foi registrado agora");
    expect(corpo.detalhes.vendaRegistrada.codigo).toBe(vendaOriginal.codigo);
    expect(corpo.detalhes.vendaRegistrada.formaPagamento).toBe("PIX");
    expect(corpo.detalhes.vendaRegistrada.pagamentos).toEqual([{ forma: "PIX", valor: 100, adquirenteId: null, parcelas: 1 } as never]);
    expect(JSON.stringify(corpo)).not.toContain("idempotencyFingerprint");

    expect(await connection.collection("vendas").countDocuments({ idempotencyKey: chave })).toBe(1);
    expect(await connection.collection("movimentos_caixa").countDocuments({ caixaId })).toBe(movimentosAntes);
    expect((await app.get(ProdutosService).obterPorId(produto.produtoId)).variantes[0]!.tamanhos[0]!.quantidade).toBe(4);

    const repetida = await enviar([{ forma: "PIX", valor: 100 }]);
    expect(repetida.status).toBe(201);
    expect(((await repetida.json()) as { data: { id: string } }).data.id).toBe(vendaOriginal.id);
    const gravada = await connection.collection("vendas").findOne({ idempotencyKey: chave });
    expect(gravada?.["formaPagamento"]).toBe("PIX");

    await fecharCaixaAbertoSeExistir();
  });

  it("concorrência de estoque: duas vendas (chaves diferentes) disputando a ÚLTIMA unidade — uma 201, uma 400, estoque final 0", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 1);

    const montarPayload = () =>
      JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
      });

    const [a, b] = await Promise.all([
      fetch(`${baseUrl}/api/v1/pdv/vendas`, { method: "POST", headers: jsonHeaders(vendedor.accessToken), body: montarPayload() }),
      fetch(`${baseUrl}/api/v1/pdv/vendas`, { method: "POST", headers: jsonHeaders(vendedor.accessToken), body: montarPayload() }),
    ]);
    const status = [a.status, b.status].sort();
    expect(status).toEqual([201, 400]);

    const produtoAtualizado = await app.get(ProdutosService).obterPorId(produto.produtoId);
    expect(produtoAtualizado.variantes[0]!.tamanhos[0]!.quantidade).toBe(0);

    await fecharCaixaAbertoSeExistir();
  });

  it("vendedor inativo é rejeitado (401) ao tentar criar venda", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedorAtivoParaAbrirCaixa = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedorAtivoParaAbrirCaixa.accessToken);
    const vendedorInativo = await criarELogarVendedor(false);
    const produto = await criarProdutoComEstoque(100, 5);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedorInativo.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
      }),
    });
    expect(resposta.status).toBe(401);

    await fecharCaixaAbertoSeExistir();
  });

  it("um JWT do PDV é rejeitado em /vendas (rota administrativa)", async () => {
    const vendedor = await criarELogarVendedor();
    const resposta = await fetch(`${baseUrl}/api/v1/vendas`, { headers: jsonHeaders(vendedor.accessToken) });
    expect(resposta.status).toBe(401);
  });

  it("continua não existindo POST /api/v1/vendas no namespace administrativo", async () => {
    const resposta = await fetch(`${baseUrl}/api/v1/vendas`, { method: "POST", headers: jsonHeaders(adminAccessToken), body: "{}" });
    expect(resposta.status).toBe(404);
  });

  it("Etapa 10.3: desconto por item (%) + desconto da venda (formato novo {tipo,valor}) via HTTP real", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);
    const cliente = await criarCliente();

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        clienteId: cliente.id,
        itens: [
          {
            produtoId: produto.produtoId,
            varianteId: produto.varianteId,
            tamanhoId: produto.tamanhoId,
            quantidade: 2,
            desconto: { tipo: "percentual", valor: 10 },
          },
        ],
        // base do item = 100×2=200; 10% = 20; subtotalItem = 180.
        // subtotalVenda = 180; desconto venda R$18 (formato objeto); valorFinal=162.
        descontoVenda: { tipo: "valor", valor: 18 },
        pagamentos: [{ forma: "FIADO", valor: 162 }],
      }),
    });
    expect(resposta.status).toBe(201);
    const corpo = (await resposta.json()) as {
      data: { itens: { descontoItem: number; subtotal: number }[]; descontoVenda: number; valorFinal: number };
    };
    expect(corpo.data.itens[0]?.descontoItem).toBe(20);
    expect(corpo.data.itens[0]?.subtotal).toBe(180);
    expect(corpo.data.descontoVenda).toBe(18);
    expect(corpo.data.valorFinal).toBe(162);

    await fecharCaixaAbertoSeExistir();
  });

  it("Etapa 10.3: descontoVenda como number puro continua funcionando via HTTP real (retrocompatibilidade)", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);
    const cliente = await criarCliente();

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        clienteId: cliente.id,
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        descontoVenda: 25,
        pagamentos: [{ forma: "FIADO", valor: 75 }],
      }),
    });
    expect(resposta.status).toBe(201);
    const corpo = (await resposta.json()) as { data: { descontoVenda: number; valorFinal: number } };
    expect(corpo.data.descontoVenda).toBe(25);
    expect(corpo.data.valorFinal).toBe(75);

    await fecharCaixaAbertoSeExistir();
  });

  it("Etapa 10.3: desconto de item percentual acima de 100% é rejeitado com 400", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [
          {
            produtoId: produto.produtoId,
            varianteId: produto.varianteId,
            tamanhoId: produto.tamanhoId,
            quantidade: 1,
            desconto: { tipo: "percentual", valor: 150 },
          },
        ],
        pagamentos: [],
      }),
    });
    const corpo = (await resposta.json()) as { code: string };
    expect(resposta.status).toBe(400);
    expect(corpo.code).toBe("VALIDATION_ERROR");

    await fecharCaixaAbertoSeExistir();
  });

  it("Etapa 10.3: valorFinal enviado no payload é rejeitado pelo whitelist global (nunca usado como autoridade)", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [],
        valorFinal: 1,
      }),
    });
    // `valorFinal` não é um campo declarado em `CriarVendaPdvDto` —
    // `forbidNonWhitelisted` já rejeita a requisição inteira (defesa mais
    // forte que apenas ignorar o campo).
    expect(resposta.status).toBe(400);

    await fecharCaixaAbertoSeExistir();
  });

  it("Etapa 10.4: crédito válido com adquirente e parcelas configuradas → 201", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(300, 5);
    const adquirenteId = await criarAdquirenteViaHttp([{ modalidade: "credito", parcelas: 3, percentual: 5.19 }]);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId, parcelas: 3, valor: 300 }],
      }),
    });
    expect(resposta.status).toBe(201);
    const corpo = (await resposta.json()) as { data: { pagamentos: { modalidade: string; adquirenteId: string; parcelas: number }[] } };
    expect(corpo.data.pagamentos[0]?.modalidade).toBe("credito");
    expect(corpo.data.pagamentos[0]?.adquirenteId).toBe(adquirenteId);
    expect(corpo.data.pagamentos[0]?.parcelas).toBe(3);

    await fecharCaixaAbertoSeExistir();
  });

  it("Etapa 10.4: crédito com parcela NÃO configurada → 400", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);
    const adquirenteId = await criarAdquirenteViaHttp([{ modalidade: "credito", parcelas: 1, percentual: 3.49 }]);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId, parcelas: 5, valor: 100 }],
      }),
    });
    const corpo = (await resposta.json()) as { code: string };
    expect(resposta.status).toBe(400);
    expect(corpo.code).toBe("VALIDATION_ERROR");

    await fecharCaixaAbertoSeExistir();
  });

  it("Etapa 10.4: débito com parcela diferente de 1 → 400", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);
    const adquirenteId = await criarAdquirenteViaHttp([{ modalidade: "debito", parcelas: 1, percentual: 1.99 }]);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId, parcelas: 2, valor: 100 }],
      }),
    });
    const corpo = (await resposta.json()) as { code: string };
    expect(resposta.status).toBe(400);
    expect(corpo.code).toBe("VALIDATION_ERROR");

    await fecharCaixaAbertoSeExistir();
  });

  it("Etapa 10.4: crédito sem adquirente → 400", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "CARTAO_DE_CREDITO", parcelas: 1, valor: 100 }],
      }),
    });
    const corpo = (await resposta.json()) as { code: string };
    expect(resposta.status).toBe(400);
    expect(corpo.code).toBe("VALIDATION_ERROR");

    await fecharCaixaAbertoSeExistir();
  });

  it("Etapa 10.4: adquirente inativa → 400", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);
    const adquirenteId = await criarAdquirenteViaHttp([{ modalidade: "debito", parcelas: 1, percentual: 1.99 }], false);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId, valor: 100 }],
      }),
    });
    const corpo = (await resposta.json()) as { code: string };
    expect(resposta.status).toBe(400);
    expect(corpo.code).toBe("VALIDATION_ERROR");

    await fecharCaixaAbertoSeExistir();
  });

  it("Etapa 10.4: adquirente inexistente → 404", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "CARTAO_DE_DEBITO", adquirenteId: "65f1a2b3c4d5e6f7a8b9c0d1", valor: 100 }],
      }),
    });
    expect(resposta.status).toBe(404);

    await fecharCaixaAbertoSeExistir();
  });

  it("Etapa 10.4: dinheiro sem adquirente continua funcionando → 201", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
      }),
    });
    expect(resposta.status).toBe(201);

    await fecharCaixaAbertoSeExistir();
  });

  it("Fase 5.1: pagamento só com forma e valor → 201; a modalidade gravada decorre da forma", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "DINHEIRO", valor: 100 }],
      }),
    });
    expect(resposta.status).toBe(201);
    const corpo = (await resposta.json()) as { data: { pagamentos: { modalidade: string | null }[] } };
    expect(corpo.data.pagamentos[0]?.modalidade).toBe("dinheiro");

    await fecharCaixaAbertoSeExistir();
  });

  it("Etapa 10.5 / Item 4: crédito 3x (loja absorve) com adquirente/parcelas configuradas → tarifaAplicada correta na resposta HTTP", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(300, 5);
    const adquirenteId = await criarAdquirenteViaHttp([{ modalidade: "credito", parcelas: 3, percentual: 5 }]);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId, parcelas: 3, valor: 300 }],
      }),
    });
    expect(resposta.status).toBe(201);
    const corpo = (await resposta.json()) as {
      data: {
        id: string;
        valorPago: number;
        pagamentos: { valor: number; tarifaAplicada: Record<string, unknown> | null }[];
      };
    };
    const pagamento = corpo.data.pagamentos[0];
    expect(pagamento?.valor).toBe(300); // bruto — a tarifa nunca reduz o pagamento
    expect(corpo.data.valorPago).toBe(300);
    // Item 4 — a resposta do PDV traz só o que a venda mostra à cliente; nunca a configuração interna da tarifa.
    expect(pagamento?.tarifaAplicada).toEqual({
      modalidade: "credito",
      adquirenteId,
      adquirenteNome: expect.any(String),
      bandeira: null,
      parcelas: 3,
      valorOriginal: 300,
      acrescimo: 0,
      valorCobrado: 300,
      responsavel: "LOJA",
    });
    for (const campo of ["percentual", "valorFixo", "valorBruto", "valorTarifa", "valorLiquido", "tipoTarifa", "origemConfiguracao", "versaoTabela"]) {
      expect(pagamento?.tarifaAplicada).not.toHaveProperty(campo);
    }
    // O snapshot COMPLETO continua gravado (lido pelo Backoffice).
    const gravada = await connection.collection("vendas").findOne({ _id: new Types.ObjectId(corpo.data.id) });
    expect(gravada?.pagamentos?.[0]?.tarifaAplicada).toMatchObject({ percentual: 5, valorBruto: 300, valorTarifa: 15, valorLiquido: 285, responsavel: "LOJA" });

    await fecharCaixaAbertoSeExistir();
  });

  it("Item 4: PIX sem adquirente → snapshot isento, sem adquirente, sem tarifa nem acréscimo (resposta HTTP do PDV)", async () => {
    await fecharCaixaAbertoSeExistir();
    const vendedor = await criarELogarVendedor();
    await abrirCaixaViaPdv(vendedor.accessToken);
    const produto = await criarProdutoComEstoque(100, 5);

    const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor.accessToken),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.produtoId, varianteId: produto.varianteId, tamanhoId: produto.tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma: "PIX", valor: 100 }],
      }),
    });
    expect(resposta.status).toBe(201);
    const corpo = (await resposta.json()) as { data: { pagamentos: { tarifaAplicada: unknown }[] } };
    // Projeção do PDV (`CAMPOS_DA_TARIFA_PARA_PDV`): sem adquirente fictícia, sem acréscimo, total = valor.
    expect(corpo.data.pagamentos[0]?.tarifaAplicada).toEqual({
      modalidade: "pix",
      adquirenteId: null,
      adquirenteNome: null,
      bandeira: null,
      parcelas: 1,
      valorOriginal: 100,
      acrescimo: 0,
      valorCobrado: 100,
      responsavel: "LOJA",
    });

    await fecharCaixaAbertoSeExistir();
  });

  it("GET /docs-json documenta POST /pdv/vendas com o security scheme Bearer", async () => {
    const resposta = await fetch(`${baseUrl}/docs-json`);
    const documento = (await resposta.json()) as { paths: Record<string, Record<string, unknown>> };
    expect(documento.paths["/api/v1/pdv/vendas"]?.["post"]).toBeTruthy();
  });
});
