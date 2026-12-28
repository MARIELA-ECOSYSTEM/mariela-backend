import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { getConnectionToken } from "@nestjs/mongoose";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { Types, type Connection } from "mongoose";
import { AppModule } from "../../app.module.js";
import { HttpExceptionFilter } from "../../common/filters/http-exception.filter.js";
import { ResponseInterceptor } from "../../common/interceptors/response.interceptor.js";
import { validationExceptionFactory } from "../../common/pipes/validation-exception-factory.js";
import { MONGODB_URI_TESTE } from "../../test-utils/mongo-teste.util.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { AuthService } from "../auth/auth.service.js";
import { CaixasService } from "../caixas/caixas.service.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import type { Configuracao } from "../configuracoes/schemas/configuracao.schema.js";
import { PdvAuthService } from "../pdv-auth/pdv-auth.service.js";
import { ProdutosService } from "../produtos/produtos.service.js";
import { VendedoresService } from "../vendedores/vendedores.service.js";
import type { AdquirentePdv } from "./pdv-pagamentos.types.js";
import { BANDEIRAS } from "../adquirentes/adquirentes.constants.js";

/**
 * Fase 59 — `GET /pdv/pagamentos/formas` e `GET /pdv/pagamentos/adquirentes`,
 * contra a aplicação HTTP DE VERDADE (mesmos guards, filtro de exceções e
 * interceptor) e o banco de teste isolado `mariela_test`.
 */
describe("HTTP — PDV Pagamentos (integração — servidor real)", () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let connection: Connection;
  let adminAccessToken: string;
  let contador = 0;
  const vendedoresCriados: string[] = [];
  const adquirentesCriadas: string[] = [];
  const produtosCriados: string[] = [];
  const vendasCriadas: string[] = [];
  const caixasCriados: string[] = [];

  function jsonHeaders(token?: string): Record<string, string> {
    return { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  }

  function sufixo(): string {
    contador += 1;
    return `${Date.now()}-${contador}`;
  }

  beforeAll(async () => {
    process.env["MONGODB_URI"] = MONGODB_URI_TESTE;
    app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, exceptionFactory: validationExceptionFactory }));
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new ResponseInterceptor());
    app.setGlobalPrefix("api/v1", { exclude: ["health", "docs"] });
    await app.init();
    await app.listen(0);
    const endereco = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${endereco.port}`;
    connection = app.get(getConnectionToken());
    expect(connection.name).toBe("mariela_test");

    const authService = app.get(AuthService);
    const email = `teste.http.pdv-pagamentos.${Date.now()}@mariela.dev`;
    await authService.criarAdminSeed({ nome: "HTTP PDV Pagamentos", email, senha: "senha-forte-123" });
    adminAccessToken = (await authService.login({ usuario: email, senha: "senha-forte-123" }, { ip: null, userAgent: null })).accessToken;

    const configuracoesService = app.get(ConfiguracoesService);
    await garantirItemConfiguracao(configuracoesService, "cores", "Azul");
    await garantirItemConfiguracao(configuracoesService, "tamanhos", "M");
    await garantirItemConfiguracao(configuracoesService, "categorias", "Vestidos");
  });

  afterAll(async () => {
    const ids = (lista: string[]) => lista.map((id) => new Types.ObjectId(id));
    await connection.collection("vendas").deleteMany({ _id: { $in: ids(vendasCriadas) } });
    await connection.collection("movimentos_caixa").deleteMany({ caixaId: { $in: ids(caixasCriados) } });
    await connection.collection("caixas").deleteMany({ _id: { $in: ids(caixasCriados) } });
    await connection.collection("produtos").deleteMany({ _id: { $in: ids(produtosCriados) } });
    await connection.collection("adquirentes").deleteMany({ _id: { $in: ids(adquirentesCriadas) } });
    await connection.collection("vendedores").deleteMany({ _id: { $in: ids(vendedoresCriados) } });
    await connection.collection("vendedor_refresh_tokens").deleteMany({ vendedorId: { $in: ids(vendedoresCriados) } });
    await connection.collection("usuarios").deleteMany({ email: /^teste\.http\.pdv-pagamentos\./ });
    await app.close();
  });

  /** Login via `PdvAuthService` (mesmo racional de `pdv-vendas.http.e2e.spec.ts`: não consumir o rate limit do login HTTP). */
  async function criarELogarVendedor(ativo = true): Promise<string> {
    const vendedoresService = app.get(VendedoresService);
    const vendedor = await vendedoresService.criar(
      { nome: `Vendedora HTTP PDV Pagamentos ${sufixo()}`, telefone: `1189${String(contador).padStart(6, "0")}`, ativo: true, senha: "senha123" },
    );
    vendedoresCriados.push(vendedor.id);
    const login = await app.get(PdvAuthService).login({ codigo: vendedor.codigo, senha: "senha123" }, { ip: null, userAgent: null });
    if (!ativo) await vendedoresService.alterarStatus(vendedor.id, { ativo: false });
    return login.accessToken;
  }

  async function criarAdquirente(
    nome: string,
    tabelaTarifas: { modalidade: "debito" | "credito"; parcelas: number; percentual: number }[],
    extra: { ativo?: boolean; observacao?: string } = {},
  ): Promise<string> {
    const resposta = await fetch(`${baseUrl}/api/v1/adquirentes`, {
      method: "POST",
      headers: jsonHeaders(adminAccessToken),
      body: JSON.stringify({ nome, tabelaTarifas, ...extra }),
    });
    expect(resposta.status).toBe(201);
    const id = ((await resposta.json()) as { data: { id: string } }).data.id;
    adquirentesCriadas.push(id);
    return id;
  }

  async function get(caminho: string, token?: string) {
    const resposta = await fetch(`${baseUrl}/api/v1${caminho}`, { headers: jsonHeaders(token) });
    const texto = await resposta.text();
    return { status: resposta.status, texto, corpo: JSON.parse(texto) as Record<string, unknown> };
  }

  async function adquirentesDoPdv(token: string): Promise<AdquirentePdv[]> {
    const { status, corpo } = await get("/pdv/pagamentos/adquirentes", token);
    expect(status).toBe(200);
    return corpo["data"] as AdquirentePdv[];
  }

  describe("autenticação e autorização", () => {
    for (const caminho of ["/pdv/pagamentos/formas", "/pdv/pagamentos/adquirentes"]) {
      it(`${caminho} sem token: 401 no envelope de erro padronizado`, async () => {
        const { status, corpo } = await get(caminho);
        expect(status).toBe(401);
        expect(corpo).toMatchObject({ statusCode: 401, code: "UNAUTHORIZED", message: "Token de acesso não informado." });
        expect(corpo["data"]).toBeUndefined();
      });

      it(`${caminho} com token do ADMIN, de vendedor inativo ou inválido: 401 (o namespace /pdv só aceita vendedor ativo)`, async () => {
        const inativo = await criarELogarVendedor(false);
        for (const token of [adminAccessToken, inativo, "token.invalido.qualquer"]) {
          const { status, corpo } = await get(caminho, token);
          expect(status).toBe(401);
          expect(corpo).toMatchObject({ statusCode: 401, code: "UNAUTHORIZED" });
        }
      });
    }

    it("os endpoints administrativos continuam só do ADMIN: o vendedor recebe 401 em leitura E escrita; o ADMIN mantém o acesso", async () => {
      const vendedor = await criarELogarVendedor();
      for (const caminho of ["/configuracoes", "/adquirentes"]) {
        expect((await get(caminho, vendedor)).status).toBe(401);
        expect((await get(caminho, adminAccessToken)).status).toBe(200);
      }
      const escritaConfig = await fetch(`${baseUrl}/api/v1/configuracoes/formasPagamento`, {
        method: "POST",
        headers: jsonHeaders(vendedor),
        body: JSON.stringify({ valor: `Forma Indevida ${sufixo()}` }),
      });
      expect(escritaConfig.status).toBe(401);
      const escritaAdquirente = await fetch(`${baseUrl}/api/v1/adquirentes`, {
        method: "POST",
        headers: jsonHeaders(vendedor),
        body: JSON.stringify({ nome: `Adquirente Indevida ${sufixo()}` }),
      });
      expect(escritaAdquirente.status).toBe(401);
    });
  });

  describe("GET /pdv/pagamentos/formas", () => {
    it("Fase 5.1 — 200 { data }: a lista FIXA dos cinco códigos, na ordem oficial, com rótulo e regras; independe das Configurações", async () => {
      const vendedor = await criarELogarVendedor();
      const { status, corpo } = await get("/pdv/pagamentos/formas", vendedor);
      expect(status).toBe(200);
      expect(Object.keys(corpo)).toEqual(["data"]);
      // Item 4 — `aceitaAdquirente` (PIX também identifica a adquirente) e `usaBandeira` (cartões).
      expect(corpo["data"]).toEqual([
        { codigo: "DINHEIRO", rotulo: "Dinheiro", exigeAdquirente: false, aceitaAdquirente: false, usaBandeira: false, parcelasMax: 1, troco: true, gaveta: true },
        { codigo: "PIX", rotulo: "PIX", exigeAdquirente: false, aceitaAdquirente: true, usaBandeira: false, parcelasMax: 1, troco: false, gaveta: false },
        {
          codigo: "CARTAO_DE_DEBITO",
          rotulo: "Cartão de débito",
          exigeAdquirente: true,
          aceitaAdquirente: true,
          usaBandeira: true,
          parcelasMax: 1,
          troco: false,
          gaveta: false,
        },
        {
          codigo: "CARTAO_DE_CREDITO",
          rotulo: "Cartão de crédito",
          exigeAdquirente: true,
          aceitaAdquirente: true,
          usaBandeira: true,
          parcelasMax: null,
          troco: false,
          gaveta: false,
        },
        { codigo: "FIADO", rotulo: "Fiado", exigeAdquirente: false, aceitaAdquirente: false, usaBandeira: false, parcelasMax: 12, troco: false, gaveta: false },
      ]);
      // A antiga lista editável das Configurações não influencia mais a resposta.
      const colecao = connection.collection<Configuracao & { formasPagamento?: string[] }>("configuracoes");
      const anterior = (await colecao.findOne({ _id: "global" }))?.formasPagamento;
      try {
        await colecao.updateOne({ _id: "global" }, { $set: { formasPagamento: ["Vale-presente"] } }, { upsert: true });
        expect((await get("/pdv/pagamentos/formas", vendedor)).corpo["data"]).toEqual(corpo["data"]);
      } finally {
        await colecao.updateOne({ _id: "global" }, { $set: { formasPagamento: anterior ?? [] } });
      }
    });
  });

  describe("GET /pdv/pagamentos/adquirentes", () => {
    it("Item 4 — todas as ativas não excluídas (PIX em todas); bandeiras por combinação; NENHUM percentual; ordem por nome; sem campos administrativos", async () => {
      const todas = [...BANDEIRAS];
      const base = `Adq PDV ${sufixo()}`;
      const completa = await criarAdquirente(
        `${base} B Completa`,
        [
          { modalidade: "credito", parcelas: 6, percentual: 4.5 },
          { modalidade: "debito", parcelas: 1, percentual: 1.2 },
          { modalidade: "credito", parcelas: 1, percentual: 2.9 },
        ],
        { observacao: "Anotação interna do Backoffice — não deve aparecer no PDV" },
      );
      // Só tarifas ESPECÍFICAS: só essas bandeiras aparecem.
      const soCredito = await criarAdquirente(`${base} A SoCredito`, [
        { modalidade: "credito", parcelas: 3, percentual: 3.3, bandeira: "ELO" } as never,
        { modalidade: "credito", parcelas: 3, percentual: 3.1, bandeira: "VISA" } as never,
      ]);
      const inativa = await criarAdquirente(`${base} C Inativa`, [{ modalidade: "debito", parcelas: 1, percentual: 1 }], { ativo: false });
      const semTarifa = await criarAdquirente(`${base} D SemTarifa`, []);
      const excluida = await criarAdquirente(`${base} E Excluida`, [{ modalidade: "debito", parcelas: 1, percentual: 1 }]);
      expect((await fetch(`${baseUrl}/api/v1/adquirentes/${excluida}`, { method: "DELETE", headers: jsonHeaders(adminAccessToken) })).status).toBe(200);

      const vendedor = await criarELogarVendedor();
      const { texto, corpo } = await get("/pdv/pagamentos/adquirentes", vendedor);
      expect(Object.keys(corpo)).toEqual(["data"]);
      const doTeste = (corpo["data"] as AdquirentePdv[]).filter((adquirente) => adquirente.nome.startsWith(base));

      // ordem por nome; inativa e excluída fora; sem tarifa de cartão continua (recebe PIX)
      expect(doTeste.map((adquirente) => adquirente.id)).toEqual([soCredito, completa, semTarifa]);
      expect(doTeste).toEqual([
        {
          id: soCredito,
          nome: `${base} A SoCredito`,
          modalidades: { debito: null, credito: { opcoes: [{ parcelas: 3, bandeiras: ["VISA", "ELO"] }] }, pix: { disponivel: true } },
        },
        {
          id: completa,
          nome: `${base} B Completa`,
          modalidades: {
            debito: { bandeiras: todas },
            credito: {
              opcoes: [
                { parcelas: 1, bandeiras: todas },
                { parcelas: 6, bandeiras: todas },
              ],
            },
            pix: { disponivel: true },
          },
        },
        { id: semTarifa, nome: `${base} D SemTarifa`, modalidades: { debito: null, credito: null, pix: { disponivel: true } } },
      ]);
      for (const ausente of [
        "observacao",
        "Anotação interna",
        "nomeNormalizado",
        "excluidoEm",
        "criadoEm",
        "atualizadoEm",
        "tabelaTarifas",
        "\"ativo\"",
        "percentual",
        "tarifaPercentual",
        "versaoTabela",
        inativa,
        excluida,
      ]) {
        expect(texto).not.toContain(ausente);
      }
    });
  });

  it("as consultas não modificam nenhum documento (configuração e adquirentes idênticos, inclusive atualizadoEm) e não aceitam escrita", async () => {
    const adquirente = await criarAdquirente(`Adq Leitura ${sufixo()}`, [{ modalidade: "debito", parcelas: 1, percentual: 1.1 }]);
    const vendedor = await criarELogarVendedor();
    const configuracaoAntes = await connection.collection<Configuracao>("configuracoes").findOne({ _id: "global" });
    const adquirenteAntes = await connection.collection("adquirentes").findOne({ _id: new Types.ObjectId(adquirente) });

    for (let vez = 0; vez < 2; vez += 1) {
      expect((await get("/pdv/pagamentos/formas", vendedor)).status).toBe(200);
      expect((await get("/pdv/pagamentos/adquirentes", vendedor)).status).toBe(200);
    }

    expect(await connection.collection<Configuracao>("configuracoes").findOne({ _id: "global" })).toEqual(configuracaoAntes);
    expect(await connection.collection("adquirentes").findOne({ _id: new Types.ObjectId(adquirente) })).toEqual(adquirenteAntes);

    for (const metodo of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const caminho of ["/pdv/pagamentos/formas", "/pdv/pagamentos/adquirentes"]) {
        const resposta = await fetch(`${baseUrl}/api/v1${caminho}`, { method: metodo, headers: jsonHeaders(vendedor), body: "{}" });
        expect(resposta.status).toBe(404);
      }
    }
  });

  it("integridade: uma venda montada SÓ com o que as consultas devolvem (forma + adquirente + bandeira + parcelas) é aceita, com a tarifa configurada", async () => {
    const caixasService = app.get(CaixasService);
    const atual = await caixasService.obterAtual();
    // Fase 22.8.9.12 — o fechamento confere o dinheiro físico (`dinheiroEsperado`), não o saldo de todas as formas.
    if (atual) await caixasService.fechar(atual.id, { valorInformado: atual.resumo.dinheiroEsperado });

    const nome = `Adq Venda ${sufixo()}`;
    await criarAdquirente(nome, [{ modalidade: "credito", parcelas: 3, percentual: 3.7 }]);
    const vendedor = await criarELogarVendedor();
    const formas = (await get("/pdv/pagamentos/formas", vendedor)).corpo["data"] as { codigo: string; exigeAdquirente: boolean }[];
    const adquirente = (await adquirentesDoPdv(vendedor)).find((item) => item.nome === nome);
    const opcao = adquirente?.modalidades.credito?.opcoes[0];
    expect(opcao).toEqual({ parcelas: 3, bandeiras: ["VISA", "MASTERCARD", "ELO", "HIPERCARD", "AMERICAN_EXPRESS"] });
    const forma = formas.find((item) => item.codigo === "CARTAO_DE_CREDITO")?.codigo;
    expect(forma).toBe("CARTAO_DE_CREDITO");

    const abertura = await fetch(`${baseUrl}/api/v1/pdv/caixa/abertura`, { method: "POST", headers: jsonHeaders(vendedor), body: JSON.stringify({ valorInicial: 0 }) });
    const caixaId = ((await abertura.json()) as { data: { id: string } }).data.id;
    caixasCriados.push(caixaId);
    const produtosService = app.get(ProdutosService);
    const produto = await produtosService.criar({ nome: `Produto HTTP PDV Pagamentos ${sufixo()}`, categoria: "Vestidos", precoVenda: 300, ehNovidade: false });
    produtosCriados.push(produto.id);
    const variante = await produtosService.adicionarVariante(produto.id, { cor: "Azul" });
    const { tamanhoId } = await produtosService.ajustarQuantidadeTamanho(produto.id, String(variante._id), { tamanho: "M", delta: 2, exigirExistente: false });

    const venda = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
      method: "POST",
      headers: jsonHeaders(vendedor),
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        itens: [{ produtoId: produto.id, varianteId: String(variante._id), tamanhoId, quantidade: 1 }],
        pagamentos: [{ forma, adquirenteId: adquirente?.id, bandeira: opcao?.bandeiras[2], parcelas: opcao?.parcelas, valor: 300 }],
      }),
    });
    expect(venda.status).toBe(201);
    const corpo = (await venda.json()) as {
      data: { id: string; pagamentos: { forma: string; tarifaAplicada: Record<string, unknown> | null }[] };
    };
    vendasCriadas.push(corpo.data.id);
    expect(corpo.data.pagamentos[0]?.forma).toBe("CARTAO_DE_CREDITO");
    // Item 4 — a resposta do PDV traz a bandeira e a cobrança, nunca o percentual nem a origem da configuração…
    expect(corpo.data.pagamentos[0]?.tarifaAplicada).toMatchObject({ bandeira: "ELO", acrescimo: 0, valorCobrado: 300, responsavel: "LOJA" });
    expect(corpo.data.pagamentos[0]?.tarifaAplicada).not.toHaveProperty("percentual");
    expect(corpo.data.pagamentos[0]?.tarifaAplicada).not.toHaveProperty("origemConfiguracao");
    // …que ficam no snapshot gravado.
    const gravada = await connection.collection("vendas").findOne({ _id: new Types.ObjectId(corpo.data.id) });
    expect(gravada?.pagamentos?.[0]?.tarifaAplicada).toMatchObject({ percentual: 3.7, bandeira: "ELO", origemConfiguracao: "PADRAO" });

    // Fase 22.8.9.12 — venda no crédito não põe dinheiro na gaveta: abertura 0 → dinheiro esperado 0.
    await caixasService.fechar(caixaId, { valorInformado: 0 });
  });

  describe("Item 4 — POST /pdv/pagamentos/previa e confirmação do acréscimo na venda", () => {
    async function previa(token: string, corpo: Record<string, unknown>) {
      const resposta = await fetch(`${baseUrl}/api/v1/pdv/pagamentos/previa`, { method: "POST", headers: jsonHeaders(token), body: JSON.stringify(corpo) });
      const texto = await resposta.text();
      return { status: resposta.status, texto, corpo: JSON.parse(texto) as { data?: Record<string, unknown>; errors?: { field: string; message: string }[] } };
    }

    it("crédito 6x (gross-up) × 3x (loja absorve) × PIX fixo × sem configuração/bandeira inválida — sem expor percentual nem tarifa", async () => {
      const id = await criarAdquirente(`Adq Previa ${sufixo()}`, [
        { modalidade: "credito", parcelas: 3, percentual: 3 },
        { modalidade: "credito", parcelas: 6, percentual: 5 },
      ]);
      await fetch(`${baseUrl}/api/v1/adquirentes/${id}`, { method: "PATCH", headers: jsonHeaders(adminAccessToken), body: JSON.stringify({ pix: { tipo: "FIXO", valorFixo: 0.5 } }) });
      const vendedor = await criarELogarVendedor();

      const seis = await previa(vendedor, { forma: "CARTAO_DE_CREDITO", valor: 100, adquirenteId: id, parcelas: 6, bandeira: "VISA" });
      expect(seis.status).toBe(200);
      expect(seis.corpo.data).toEqual({
        forma: "CARTAO_DE_CREDITO",
        adquirenteId: id,
        bandeira: "VISA",
        parcelas: 6,
        valorOriginal: 100,
        acrescimo: 5.26,
        valorCobrado: 105.26,
        repasseAoCliente: true,
        responsavel: "CLIENTE",
        origemConfiguracao: "PADRAO",
      });
      const tres = await previa(vendedor, { forma: "CARTAO_DE_CREDITO", valor: 100, adquirenteId: id, parcelas: 3, bandeira: "ELO" });
      expect(tres.corpo.data).toMatchObject({ acrescimo: 0, valorCobrado: 100, repasseAoCliente: false, responsavel: "LOJA" });
      const pix = await previa(vendedor, { forma: "PIX", valor: 80, adquirenteId: id });
      expect(pix.corpo.data).toMatchObject({ forma: "PIX", acrescimo: 0, valorCobrado: 80, responsavel: "LOJA", origemConfiguracao: "PIX" });
      for (const { texto } of [seis, tres, pix]) {
        for (const proibido of ["percentual", "valorTarifa", "valorLiquido", "valorFixo", "0.5", "versaoTabela"]) expect(texto).not.toContain(proibido);
      }

      expect((await previa(vendedor, { forma: "CARTAO_DE_CREDITO", valor: 100, adquirenteId: id, parcelas: 5 })).corpo.errors?.[0]?.message).toContain(
        "Crédito em 5x não está configurado",
      );
      expect((await previa(vendedor, { forma: "CARTAO_DE_CREDITO", valor: 100, adquirenteId: id, parcelas: 6, bandeira: "DINERS" })).status).toBe(400);
      expect((await previa(vendedor, { forma: "CARTAO_DE_CREDITO", valor: 100, adquirenteId: id, parcelas: 13 })).status).toBe(400);
      expect((await previa(adminAccessToken, { forma: "PIX", valor: 10 })).status).toBe(401);
    });

    it("venda 6x: sem confirmação ou com total antigo → 409 ACRESCIMO_NAO_CONFIRMADO (nada gravado); com o total da prévia → 201 com o snapshot completo", async () => {
      const caixasService = app.get(CaixasService);
      const atual = await caixasService.obterAtual();
      if (atual) await caixasService.fechar(atual.id, { valorInformado: atual.resumo.dinheiroEsperado });
      const id = await criarAdquirente(`Adq Repasse ${sufixo()}`, [{ modalidade: "credito", parcelas: 6, percentual: 5 }]);
      const vendedor = await criarELogarVendedor();
      const abertura = await fetch(`${baseUrl}/api/v1/pdv/caixa/abertura`, { method: "POST", headers: jsonHeaders(vendedor), body: JSON.stringify({ valorInicial: 0 }) });
      const caixaId = ((await abertura.json()) as { data: { id: string } }).data.id;
      caixasCriados.push(caixaId);
      const produtosService = app.get(ProdutosService);
      const produto = await produtosService.criar({ nome: `Produto Repasse ${sufixo()}`, categoria: "Vestidos", precoVenda: 100, ehNovidade: false });
      produtosCriados.push(produto.id);
      const variante = await produtosService.adicionarVariante(produto.id, { cor: "Azul" });
      const { tamanhoId } = await produtosService.ajustarQuantidadeTamanho(produto.id, String(variante._id), { tamanho: "M", delta: 3, exigirExistente: false });
      const itens = [{ produtoId: produto.id, varianteId: String(variante._id), tamanhoId, quantidade: 1 }];
      const vender = async (pagamento: Record<string, unknown>) => {
        const resposta = await fetch(`${baseUrl}/api/v1/pdv/vendas`, {
          method: "POST",
          headers: jsonHeaders(vendedor),
          body: JSON.stringify({ idempotencyKey: randomUUID(), itens, pagamentos: [{ forma: "CARTAO_DE_CREDITO", adquirenteId: id, parcelas: 6, valor: 100, ...pagamento }] }),
        });
        return { status: resposta.status, corpo: (await resposta.json()) as { code?: string; detalhes?: Record<string, unknown>; data?: { id: string; pagamentos: Record<string, unknown>[] } } };
      };
      const vendasAntes = await connection.collection("vendas").countDocuments();

      const semConfirmar = await vender({});
      expect(semConfirmar.status).toBe(409);
      expect(semConfirmar.corpo.code).toBe("ACRESCIMO_NAO_CONFIRMADO");
      expect(semConfirmar.corpo.detalhes).toMatchObject({ valorOriginal: 100, acrescimo: 5.26, valorCobrado: 105.26, valorCobradoConfirmado: null });
      expect((await vender({ valorCobradoConfirmado: 105 })).status).toBe(409);

      // A tabela muda entre a prévia e a confirmação: o total antigo deixa de valer; o novo vem nos `detalhes`.
      const total = ((await previa(vendedor, { forma: "CARTAO_DE_CREDITO", valor: 100, adquirenteId: id, parcelas: 6 })).corpo.data as { valorCobrado: number }).valorCobrado;
      await fetch(`${baseUrl}/api/v1/adquirentes/${id}`, {
        method: "PATCH",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ tabelaTarifas: [{ modalidade: "credito", parcelas: 6, percentual: 6 }] }),
      });
      const desatualizada = await vender({ valorCobradoConfirmado: total });
      expect(desatualizada.status).toBe(409);
      expect(desatualizada.corpo.detalhes).toMatchObject({ valorCobrado: 106.38 });
      expect(await connection.collection("vendas").countDocuments()).toBe(vendasAntes);

      const ok = await vender({ valorCobradoConfirmado: 106.38 });
      expect(ok.status).toBe(201);
      vendasCriadas.push(ok.corpo.data!.id);
      expect(ok.corpo.data!.pagamentos[0]).toMatchObject({ valor: 100, parcelas: 6 });
      // Item 4 — a resposta do PDV traz só o que a venda mostra à cliente (sem percentual, tarifa, líquido nem versão)…
      expect(ok.corpo.data!.pagamentos[0]!["tarifaAplicada"]).toEqual({
        modalidade: "credito",
        adquirenteId: id,
        adquirenteNome: expect.any(String),
        bandeira: null,
        parcelas: 6,
        valorOriginal: 100,
        acrescimo: 6.38,
        valorCobrado: 106.38,
        responsavel: "CLIENTE",
      });
      // …e o snapshot COMPLETO e imutável fica gravado.
      const gravada = await connection.collection("vendas").findOne({ _id: new Types.ObjectId(ok.corpo.data!.id) });
      expect(gravada?.pagamentos?.[0]?.tarifaAplicada).toMatchObject({
        modalidade: "credito",
        bandeira: null,
        origemConfiguracao: "PADRAO",
        tipoTarifa: "PERCENTUAL",
        percentual: 6,
        valorOriginal: 100,
        acrescimo: 6.38,
        valorCobrado: 106.38,
        valorBruto: 106.38,
        valorTarifa: 6.38,
        valorLiquido: 100,
        responsavel: "CLIENTE",
        versaoTabela: 2,
      });

      // Backoffice: a prévia do ADMIN traz o cálculo COMPLETO (percentual, tarifa, líquido); o PDV não tem acesso a ela.
      const previaAdmin = await fetch(`${baseUrl}/api/v1/vendas/pagamentos/previa`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ forma: "CARTAO_DE_CREDITO", valor: 100, adquirenteId: id, parcelas: 6 }),
      });
      expect(previaAdmin.status).toBe(200);
      expect(((await previaAdmin.json()) as { data: Record<string, unknown> }).data).toMatchObject({
        valorOriginal: 100,
        acrescimo: 6.38,
        valorCobrado: 106.38,
        responsavel: "CLIENTE",
        tarifa: { percentual: 6, valorTarifa: 6.38, valorLiquido: 100, versaoTabela: 2 },
      });
      const previaPeloPdv = await fetch(`${baseUrl}/api/v1/vendas/pagamentos/previa`, {
        method: "POST",
        headers: jsonHeaders(vendedor),
        body: JSON.stringify({ forma: "PIX", valor: 10 }),
      });
      expect(previaPeloPdv.status).toBe(401);

      // Relatório de tarifas (ADMIN): o pagamento aparece com acréscimo e tarifa repassada ao cliente.
      const hoje = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
      const relatorio = await fetch(`${baseUrl}/api/v1/relatorios/tarifas?de=${hoje}&ate=${hoje}`, { headers: jsonHeaders(adminAccessToken) });
      expect(relatorio.status).toBe(200);
      const dados = ((await relatorio.json()) as { data: { resumo: Record<string, number>; porAdquirente: { chave: string; tarifasRepassadas: number; acrescimos: number }[] } }).data;
      const daAdquirente = dados.porAdquirente.find((linha) => linha.chave === id);
      expect(daAdquirente).toMatchObject({ acrescimos: 6.38, tarifasRepassadas: 6.38 });
      expect(dados.resumo["tarifasRepassadas"]).toBeGreaterThanOrEqual(6.38);
      expect((await fetch(`${baseUrl}/api/v1/relatorios/tarifas`, { headers: jsonHeaders(vendedor) })).status).toBe(401);

      // Item 4 — cancelamento integral pelo Backoffice: acréscimo devolvido e tarifa não recuperada; a venda cancelada
      // CONTINUA no relatório (a tarifa original não some).
      const cancelamento = await fetch(`${baseUrl}/api/v1/vendas/${ok.corpo.data!.id}/cancelamento`, {
        method: "POST",
        headers: jsonHeaders(adminAccessToken),
        body: JSON.stringify({ tipo: "integral", motivo: "Desistência", idempotencyKey: randomUUID() }),
      });
      expect(cancelamento.status).toBe(201);
      const cancelada = ((await cancelamento.json()) as { data: { status: string; cancelamentos: { estornos: Record<string, unknown>[] }[] } }).data;
      expect(cancelada.status).toBe("cancelada");
      expect(cancelada.cancelamentos[0]?.estornos[0]).toMatchObject({ forma: "CARTAO_DE_CREDITO", valorOriginalDevolvido: 100, acrescimoDevolvido: 6.38, tarifaNaoRecuperada: 6.38, tarifaRecuperada: 0 });
      const depois = await fetch(`${baseUrl}/api/v1/relatorios/tarifas?de=${hoje}&ate=${hoje}`, { headers: jsonHeaders(adminAccessToken) });
      const linhaDepois = ((await depois.json()) as { data: { porAdquirente: Record<string, unknown>[] } }).data.porAdquirente.find((linha) => linha["chave"] === id);
      expect(linhaDepois).toMatchObject({ tarifas: 6.38, acrescimos: 6.38, valorOriginalDevolvido: 100, acrescimosDevolvidos: 6.38, acrescimosRetidos: 0, tarifasNaoRecuperadas: 6.38 });

      await caixasService.fechar(caixaId, { valorInformado: 0 });
    });
  });
});
