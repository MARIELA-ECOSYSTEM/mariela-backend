import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken, getModelToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { Error as MongooseErrors, Types, type Connection, type Model } from "mongoose";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { garantirItemConfiguracao } from "../../test-utils/configuracoes-teste.util.js";
import { liberarTudo, novoPonto, type PontoDeParada } from "../../test-utils/barreira.util.js";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { MAXIMO_TENTATIVAS_TRANSACAO, MENSAGEM_CONFLITO_TRANSACAO } from "../../database/transacao.util.js";
import { MovimentacaoEstoque, type MovimentacaoEstoqueDocument } from "../estoque/schemas/movimentacao-estoque.schema.js";
import { CampanhasService } from "../campanhas/campanhas.service.js";
import { ColecoesService } from "../colecoes/colecoes.service.js";
import { ConfiguracoesService } from "../configuracoes/configuracoes.service.js";
import { FornecedoresService } from "../fornecedores/fornecedores.service.js";
import type { CriarProdutoDto } from "./dto/criar-produto.dto.js";
import { ProdutosModule } from "./produtos.module.js";
import { ProdutosRepository } from "./produtos.repository.js";
import { ProdutosService } from "./produtos.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";
import type { Configuracao } from "../configuracoes/schemas/configuracao.schema.js";

// `ProdutosController` usa `@UseGuards(JwtAuthGuard)`, que injeta `JwtService`
// — só disponível globalmente via `AppModule` de verdade. Este teste foca no
// service (não no HTTP/guard), então basta um `JwtModule` local mínimo para o
// grafo de DI compilar; nenhum token é de fato emitido/validado aqui.
const JWT_MODULO_DE_TESTE = JwtModule.register({
  global: true,
  secret: "segredo-de-teste",
  signOptions: { expiresIn: "15m" },
});

function payloadProduto(sufixo: string, extra: Partial<CriarProdutoDto> = {}): CriarProdutoDto {
  return {
    nome: `Vestido Teste ${sufixo}`,
    categoria: "Vestidos",
    
    precoVenda: 100,
    ehNovidade: false,
    ...extra,
  };
}

describe("ProdutosService (integração — MongoDB real)", () => {
  let moduleRef: TestingModule;
  let service: ProdutosService;
  let produtosRepository: ProdutosRepository;
  let fornecedoresService: FornecedoresService;
  let colecoesService: ColecoesService;
  let campanhasService: CampanhasService;
  let configuracoesService: ConfiguracoesService;
  let connection: Connection;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, ProdutosModule],
    }).compile();
    service = moduleRef.get(ProdutosService);
    produtosRepository = moduleRef.get(ProdutosRepository);
    fornecedoresService = moduleRef.get(FornecedoresService);
    colecoesService = moduleRef.get(ColecoesService);
    campanhasService = moduleRef.get(CampanhasService);
    configuracoesService = moduleRef.get(ConfiguracoesService);
    connection = moduleRef.get(getConnectionToken());
    // Fase 54.2 — pré-requisito para `adicionarVariante`/`atualizarVariante`/
    // `adicionarTamanho`: todos os valores usados neste arquivo precisam
    // existir em `configuracoes.cores`/`tamanhos` ("!!!"/"###" não — falham
    // antes, na validação de formato).
    for (const cor of ["Branco", "Preto", "Verde", "Azul", "Vermelho", "Amarelo", "Azul Marinho", "Rosé"]) {
      await garantirItemConfiguracao(configuracoesService, "cores", cor);
    }
    for (const tamanho of ["M", "P", "U", "G"]) {
      await garantirItemConfiguracao(configuracoesService, "tamanhos", tamanho);
    }
    // Fase 55.1 — mesmo pré-requisito, agora para `criar`/`atualizar` (categoria).
    for (const categoria of ["Vestidos", "Calças"]) {
      await garantirItemConfiguracao(configuracoesService, "categorias", categoria);
    }
  });

  afterAll(async () => {
    await connection.collection("produtos").deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({});
    await connection.collection("fornecedores").deleteMany({});
    await connection.collection("colecoes").deleteMany({});
    await connection.collection("campanhas").deleteMany({});
    await connection.collection<Configuracao>("configuracoes").deleteMany({});
    await moduleRef.close();
  });

  describe("criação e código", () => {
    it("cria um produto sem estoque nem variantes, com código sequencial gerado pelo backend", async () => {
      const produto = await service.criar(payloadProduto("A"));
      expect(produto.codProduto).toMatch(/^PROD-\d{4}$/);
      expect(produto.quantidadeTotal).toBe(0);
      expect(produto.variantes).toHaveLength(0);
      expect(produto.ehPromocao).toBe(false);
      expect(produto.estoqueZeradoEm).toBeNull();
    });

    it("gera códigos distintos e sequenciais para produtos sucessivos", async () => {
      const primeiro = await service.criar(payloadProduto("B1"));
      const segundo = await service.criar(payloadProduto("B2"));
      const seqPrimeiro = Number(primeiro.codProduto.split("-")[1]);
      const seqSegundo = Number(segundo.codProduto.split("-")[1]);
      expect(seqSegundo).toBe(seqPrimeiro + 1);
    });

  });

  describe("busca e listagem", () => {
    it("busca um produto pelo id", async () => {
      const criado = await service.criar(payloadProduto("D"));
      const encontrado = await service.obterPorId(criado.id);
      expect(encontrado.codProduto).toBe(criado.codProduto);
    });

    it("lança NOT_FOUND para um id inexistente", async () => {
      await expect(service.obterPorId("65f1a2b3c4d5e6f7a8b9c0d1")).rejects.toThrow(ApiException);
    });

    it("lista produtos com paginação e meta", async () => {
      const nomeUnico = `Listagem ${Date.now()}`;
      await service.criar(payloadProduto("E", { nome: nomeUnico }));
      const resultado = await service.listar({
        busca: nomeUnico,
        ordenarPor: "nome",
        ordem: "asc",
        page: 1,
        limit: 20,
        categorias: [],
        colecoes: [],
        campanhas: [],
        fornecedores: [],
        estoque: [],
        promocao: [],
        novidade: [],
      });
      expect(resultado.data).toHaveLength(1);
      expect(resultado.meta.total).toBe(1);
      expect(resultado.meta.page).toBe(1);
    });

    it("Etapa 20.01A — paginado=false devolve TODOS os produtos que casam o filtro, sem truncar pelo limit", async () => {
      const marcador = `SemPaginacao ${Date.now()}`;
      const quantidade = 22;
      for (let indice = 0; indice < quantidade; indice += 1) {
        await service.criar(payloadProduto(`H${indice}`, { nome: `${marcador} ${indice}` }));
      }

      const resultado = await service.listar(
        {
          busca: marcador,
          ordenarPor: "nome",
          ordem: "asc",
          page: 1,
          limit: 20,
          categorias: [],
          colecoes: [],
          campanhas: [],
          fornecedores: [],
          estoque: [],
          promocao: [],
          novidade: [],
        },
        false,
      );

      expect(resultado.data).toHaveLength(quantidade);
      expect(resultado.meta.total).toBe(quantidade);
      expect(resultado.meta.limit).toBe(quantidade);
      expect(resultado.meta.totalPages).toBe(1);
    });

    it("Etapa 20.01A — paginado=true (default) continua truncando pelo limit informado", async () => {
      const marcador = `ComPaginacao ${Date.now()}`;
      for (let indice = 0; indice < 3; indice += 1) {
        await service.criar(payloadProduto(`I${indice}`, { nome: `${marcador} ${indice}` }));
      }

      const resultado = await service.listar({
        busca: marcador,
        ordenarPor: "nome",
        ordem: "asc",
        page: 1,
        limit: 2,
        categorias: [],
        colecoes: [],
        campanhas: [],
        fornecedores: [],
        estoque: [],
        promocao: [],
        novidade: [],
      });

      expect(resultado.data).toHaveLength(2);
      expect(resultado.meta.total).toBe(3);
      expect(resultado.meta.totalPages).toBe(2);
    });

    it("Fase 29B.2 — página além do total: data vazio, meta consistente, sem erro", async () => {
      const marcador = `AlemDoLimite ${Date.now()}`;
      for (let indice = 0; indice < 3; indice += 1) {
        await service.criar(payloadProduto(`J${indice}`, { nome: `${marcador} ${indice}` }));
      }

      const resultado = await service.listar({
        busca: marcador,
        ordenarPor: "nome",
        ordem: "asc",
        page: 999,
        limit: 20,
        categorias: [],
        colecoes: [],
        campanhas: [],
        fornecedores: [],
        estoque: [],
        promocao: [],
        novidade: [],
      });

      expect(resultado.data).toEqual([]);
      expect(resultado.meta.total).toBe(3);
      expect(resultado.meta.page).toBe(999);
      expect(resultado.meta.limit).toBe(20);
      expect(resultado.meta.totalPages).toBe(1);
    });
  });

  describe("atualização e validação", () => {
    it("atualiza os dados cadastrais", async () => {
      const criado = await service.criar(payloadProduto("F", { precoVenda: 100 }));
      const atualizado = await service.atualizar(criado.id, payloadProduto("F", { precoVenda: 120 }));
      expect(atualizado.precoVenda).toBe(120);
    });

    it("rejeita reduzir o preço de venda abaixo do preço promocional ativo", async () => {
      const criado = await service.criar(payloadProduto("G", { precoVenda: 100 }));
      await service.definirPromocao(criado.id, { ehPromocao: true, precoPromocional: 80 });
      await expect(
        service.atualizar(criado.id, payloadProduto("G", { precoVenda: 70 })),
      ).rejects.toThrow(ApiException);
    });
  });

  describe("Item 2 — publicação no Instagram (link opcional + status manual)", () => {
    const LINK = "https://www.instagram.com/p/ItemDois01/";
    const LINK_NOVO = "https://www.instagram.com/p/ItemDois02/";

    it("criação sem os campos: sem link e NAO_PUBLICADO (persistido no documento)", async () => {
      const produto = await service.criar(payloadProduto("IG1"));
      expect(produto.instagramUrl).toBeNull();
      expect(produto.instagramStatus).toBe("NAO_PUBLICADO");
      const bruto = await connection.collection("produtos").findOne({ _id: produto._id });
      expect(bruto?.["instagramUrl"]).toBeNull();
      expect(bruto?.["instagramStatus"]).toBe("NAO_PUBLICADO");
    });

    it("criação com link (aparado) e com status PUBLICADO; link vazio/só espaços vira null", async () => {
      const comLink = await service.criar(payloadProduto("IG2", { instagramUrl: `  ${LINK}  `, instagramStatus: "PUBLICADO" }));
      expect(comLink.instagramUrl).toBe(LINK);
      expect(comLink.instagramStatus).toBe("PUBLICADO");

      const publicadoSemLink = await service.criar(payloadProduto("IG3", { instagramStatus: "PUBLICADO", instagramUrl: "   " }));
      expect(publicadoSemLink.instagramUrl).toBeNull();
      expect(publicadoSemLink.instagramStatus).toBe("PUBLICADO");
    });

    it("atualização: altera o link, remove com null e com \"\", e alterna o status nos dois sentidos", async () => {
      const produto = await service.criar(payloadProduto("IG4", { instagramUrl: LINK }));

      const alterado = await service.atualizar(produto.id, payloadProduto("IG4", { instagramUrl: LINK_NOVO, instagramStatus: "PUBLICADO" }));
      expect(alterado.instagramUrl).toBe(LINK_NOVO);
      expect(alterado.instagramStatus).toBe("PUBLICADO");

      const semLinkNull = await service.atualizar(produto.id, payloadProduto("IG4", { instagramUrl: null }));
      expect(semLinkNull.instagramUrl).toBeNull();
      expect(semLinkNull.instagramStatus).toBe("PUBLICADO");

      await service.atualizar(produto.id, payloadProduto("IG4", { instagramUrl: LINK }));
      const semLinkVazio = await service.atualizar(produto.id, payloadProduto("IG4", { instagramUrl: "", instagramStatus: "NAO_PUBLICADO" }));
      expect(semLinkVazio.instagramUrl).toBeNull();
      expect(semLinkVazio.instagramStatus).toBe("NAO_PUBLICADO");
    });

    it("atualização SEM os campos mantém o link e o status gravados (cliente antigo não apaga nem despublica)", async () => {
      const produto = await service.criar(payloadProduto("IG5", { instagramUrl: LINK, instagramStatus: "PUBLICADO" }));
      const atualizado = await service.atualizar(produto.id, payloadProduto("IG5", { precoVenda: 130 }));
      expect(atualizado.precoVenda).toBe(130);
      expect(atualizado.instagramUrl).toBe(LINK);
      expect(atualizado.instagramStatus).toBe("PUBLICADO");
    });

    it("produto antigo SEM os campos no banco: lido como sem link e NAO_PUBLICADO, sem migração; o PUT continua funcionando", async () => {
      const produto = await service.criar(payloadProduto("IG6"));
      await connection.collection("produtos").updateOne({ _id: produto._id }, { $unset: { instagramUrl: "", instagramStatus: "" } });
      const bruto = await connection.collection("produtos").findOne({ _id: produto._id });
      expect(bruto && "instagramStatus" in bruto).toBe(false);

      const lido = await service.obterPorId(produto.id);
      expect(lido.instagramUrl).toBeNull();
      expect(lido.instagramStatus).toBe("NAO_PUBLICADO");
      expect(lido.toJSON()).toMatchObject({ instagramUrl: null, instagramStatus: "NAO_PUBLICADO" });

      const listado = await service.listar({
        busca: produto.codProduto, ordenarPor: "nome", ordem: "asc", page: 1, limit: 20,
        categorias: [], colecoes: [], campanhas: [], fornecedores: [], estoque: [], promocao: [], novidade: [],
      });
      expect(listado.data).toHaveLength(1);
      expect(listado.data[0]!.toJSON()).toMatchObject({ instagramUrl: null, instagramStatus: "NAO_PUBLICADO" });

      const atualizado = await service.atualizar(produto.id, payloadProduto("IG6", { precoVenda: 110 }));
      expect(atualizado.precoVenda).toBe(110);
      expect(atualizado.instagramStatus).toBe("NAO_PUBLICADO");
    });

    it("status fora dos dois valores é barrado também pelo schema (defesa além do DTO)", async () => {
      const produto = await service.criar(payloadProduto("IG7"));
      await expect(
        service.atualizar(produto.id, payloadProduto("IG7", { instagramStatus: "AGENDADO" as unknown as "PUBLICADO" })),
      ).rejects.toThrow();
      const lido = await service.obterPorId(produto.id);
      expect(lido.instagramStatus).toBe("NAO_PUBLICADO");
    });

    it("idempotência da criação: pedido sem os campos tem a MESMA assinatura de antes; com link diferente → 409", async () => {
      const chave = crypto.randomUUID();
      const original = await service.criar(payloadProduto("IG8", { idempotencyKey: chave }));
      const bruto = await connection.collection("produtos").findOne({ _id: original._id });
      expect(String(bruto?.["idempotencyAssinatura"])).not.toContain("instagram");

      const replay = await service.criar(payloadProduto("IG8", { idempotencyKey: chave, instagramStatus: "NAO_PUBLICADO", instagramUrl: "" }));
      expect(replay.id).toBe(original.id);
      await expect(service.criar(payloadProduto("IG8", { idempotencyKey: chave, instagramUrl: LINK }))).rejects.toThrow(ApiException);
    });
  });

  describe("variantes", () => {
    it("adiciona uma variante e deriva o código a partir do código do produto", async () => {
      const produto = await service.criar(payloadProduto("I"));
      const variante = await service.adicionarVariante(produto.id, { cor: "Azul Marinho" });
      expect(variante.codVariante).toBe(`${produto.codProduto}-AZUL-MARINHO`);
      expect(variante.quantidadeVariante).toBe(0);
    });

    it("impede duas variantes com a mesma cor (mesmo case)", async () => {
      const produto = await service.criar(payloadProduto("J"));
      await service.adicionarVariante(produto.id, { cor: "Preto" });
      await expect(service.adicionarVariante(produto.id, { cor: "Preto" })).rejects.toThrow(ApiException);
    });

    it("impede cor duplicada ignorando maiúsculas/minúsculas e acentos", async () => {
      const produto = await service.criar(payloadProduto("K"));
      await service.adicionarVariante(produto.id, { cor: "Rosé" });
      await expect(service.adicionarVariante(produto.id, { cor: "  ROSE " })).rejects.toThrow(ApiException);
    });

    it("permite a mesma cor em produtos DIFERENTES", async () => {
      const produtoA = await service.criar(payloadProduto("L1"));
      const produtoB = await service.criar(payloadProduto("L2"));
      await service.adicionarVariante(produtoA.id, { cor: "Verde" });
      const variante = await service.adicionarVariante(produtoB.id, { cor: "Verde" });
      expect(variante.cor).toBe("Verde");
    });

    /**
     * Etapa 10.23 — correção 6.5: uma cor sem NENHUM caractere alfanumérico
     * (ex.: "!!!") gera `codVariante` vazio de segmento → cai para o
     * `codProduto` puro (`formatarCodigoVariante`). Uma SEGUNDA cor nessas
     * condições no MESMO produto (cores diferentes o bastante para passar na
     * checagem de `corNormalizada`, mas ambas sem alfanumérico) geraria dois
     * `codVariante` idênticos. Rejeitado aqui como erro de domínio (400)
     * ANTES de qualquer escrita — nunca dependendo de um duplicate-key do
     * Mongo (que, verificado empiricamente contra o MongoDB real abaixo,
     * nem sequer acontece: um índice único multikey não protege contra
     * duplicatas DENTRO do mesmo documento, só entre documentos diferentes).
     */
    it("rejeita cor sem nenhum caractere alfanumérico com erro de validação (400)", async () => {
      const produto = await service.criar(payloadProduto("SEM-ALFANUM"));
      await expect(service.adicionarVariante(produto.id, { cor: "!!!" })).rejects.toThrow(ApiException);
      try {
        await service.adicionarVariante(produto.id, { cor: "###" });
        throw new Error("Deveria ter lançado ApiException.");
      } catch (erro) {
        expect(erro).toBeInstanceOf(ApiException);
        expect((erro as ApiException).getStatus()).toBe(400);
      }
      const atualizado = await service.obterPorId(produto.id);
      expect(atualizado.variantes).toHaveLength(0); // nenhuma variante inválida foi persistida
    });

    /**
     * Prova, contra o MongoDB real (não um teste artificial da
     * implementação), a causa raiz CORRIGIDA que motivou a validação acima:
     * contornando a validação de serviço (chamando o repository diretamente,
     * como o código fazia ANTES desta correção), duas cores sem alfanumérico
     * geram `codVariante` idênticos e o MongoDB os aceita SEM ERRO — o índice
     * único em `variantes.codVariante` não impede duplicatas dentro do MESMO
     * documento. Ou seja: sem a validação de entrada, o resultado não seria
     * um 500 (a premissa original da auditoria), e sim uma inconsistência de
     * dados SILENCIOSA — o que torna a validação de entrada a ÚNICA defesa
     * real, não uma camada redundante sobre uma proteção do banco.
     */
    it("sem a validação de entrada, o MongoDB aceitaria dois codVariante idênticos silenciosamente (prova da causa raiz real)", async () => {
      const produto = await service.criar(payloadProduto("SEM-VALIDACAO"));
      const primeira = await produtosRepository.adicionarVarianteAtomico(produto.id, {
        cor: "!!!",
        corNormalizada: "!!!",
        codVariante: produto.codProduto,
        quantidadeVariante: 0,
        midiaPrincipalId: null,
        tamanhos: [],
      });
      expect(primeira).not.toBeNull();

      const segunda = await produtosRepository.adicionarVarianteAtomico(produto.id, {
        cor: "###",
        corNormalizada: "###", // diferente de "!!!" — passa pela checagem de corNormalizada
        codVariante: produto.codProduto, // MESMO codVariante da primeira
        quantidadeVariante: 0,
        midiaPrincipalId: null,
        tamanhos: [],
      });
      expect(segunda).not.toBeNull(); // nenhum erro — confirma que o índice sozinho NÃO bastava
      expect(segunda!.variantes.filter((v) => v.codVariante === produto.codProduto)).toHaveLength(2); // dois SKUs idênticos, silenciosamente
    });
  });

  describe("tamanhos e estoque derivado", () => {
    it("normaliza o tamanho ao adicionar", async () => {
      const produto = await service.criar(payloadProduto("M"));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
      const varianteComTamanho = await service.adicionarTamanho(produto.id, String(variante._id), {
        tamanho: " m ",
        quantidade: 5,
      }, null);
      expect(varianteComTamanho.tamanhos[0]?.tamanho).toBe("M");
    });

    it("impede tamanho duplicado na mesma variante", async () => {
      const produto = await service.criar(payloadProduto("N"));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
      await service.adicionarTamanho(produto.id, String(variante._id), { tamanho: "P", quantidade: 3 }, null);
      await expect(
        service.adicionarTamanho(produto.id, String(variante._id), { tamanho: "p", quantidade: 1 }, null),
      ).rejects.toThrow(ApiException);
    });

    it("impede o tamanho único (U) de coexistir com outros tamanhos", async () => {
      const produto = await service.criar(payloadProduto("O"));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
      await service.adicionarTamanho(produto.id, String(variante._id), { tamanho: "P", quantidade: 3 }, null);
      await expect(service.adicionarTamanho(produto.id, String(variante._id), { tamanho: "U", quantidade: 1 }, null)).rejects.toThrow(
        ApiException,
      );
    });

    it("calcula quantidadeVariante (soma dos tamanhos) e quantidadeTotal (soma das variantes)", async () => {
      const produto = await service.criar(payloadProduto("P"));
      const preta = await service.adicionarVariante(produto.id, { cor: "Preto" });
      await service.adicionarTamanho(produto.id, String(preta._id), { tamanho: "P", quantidade: 4 }, null);
      await service.adicionarTamanho(produto.id, String(preta._id), { tamanho: "M", quantidade: 6 }, null);
      const branca = await service.adicionarVariante(produto.id, { cor: "Branco" });
      await service.adicionarTamanho(produto.id, String(branca._id), { tamanho: "M", quantidade: 3 }, null);

      const final = await service.obterPorId(produto.id);
      const varPreta = final.variantes.find((v) => v.cor === "Preto")!;
      expect(varPreta.quantidadeVariante).toBe(10);
      expect(final.quantidadeTotal).toBe(13);
    });

    it("marca estoqueZeradoEm somente quando um produto que JÁ TEVE estoque volta a zero", async () => {
      const produto = await service.criar(payloadProduto("Q"));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
      // ainda sem estoque: recém-criado, nunca teve → não deve marcar.
      expect((await service.obterPorId(produto.id)).estoqueZeradoEm).toBeNull();

      const comEstoque = await service.adicionarTamanho(produto.id, String(variante._id), { tamanho: "U", quantidade: 5 }, null);
      expect((await service.obterPorId(produto.id)).estoqueZeradoEm).toBeNull();

      await service.ajustarQuantidadeTamanho(produto.id, String(variante._id), {
        tamanhoId: String(comEstoque.tamanhos[0]!._id),
        delta: -5,
        exigirExistente: true,
      });
      const zerado = await service.obterPorId(produto.id);
      expect(zerado.quantidadeTotal).toBe(0);
      expect(zerado.estoqueZeradoEm).not.toBeNull();
    });

    it("nunca permite estoque negativo", async () => {
      const produto = await service.criar(payloadProduto("R"));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
      const comTamanho = await service.adicionarTamanho(produto.id, String(variante._id), { tamanho: "M", quantidade: 2 }, null);
      const tamanhoId = String(comTamanho.tamanhos[0]!._id);

      await expect(
        service.ajustarQuantidadeTamanho(produto.id, String(variante._id), { tamanhoId, delta: -3, exigirExistente: true }),
      ).rejects.toThrow(ApiException);
    });

    describe("Fase 8.6 (A-03) — vários tamanhos numa operação atômica", () => {
      const movimentacoes = (produtoId: string) =>
        connection.collection("movimentacoes_estoque").find({ produtoId: new Types.ObjectId(produtoId) }).toArray();

      it("cria todos os tamanhos do lote com saldo inicial, numa gravação, com uma entrada no ledger por saldo positivo", async () => {
        const produto = await service.criar(payloadProduto("Lote1"));
        const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
        const resultado = await service.adicionarTamanhos(
          produto.id,
          String(variante._id),
          { tamanhos: [{ tamanho: " p ", quantidade: 2 }, { tamanho: "M", quantidade: 0 }, { tamanho: "g", quantidade: 5 }] },
          null,
        );
        expect(resultado.tamanhos.map((t) => [t.tamanho, t.quantidade])).toEqual([["P", 2], ["M", 0], ["G", 5]]);
        const relido = await service.obterPorId(produto.id);
        expect(relido.quantidadeTotal).toBe(7);
        const ledger = await movimentacoes(produto.id);
        expect(ledger.map((m) => [m["tipo"], m["quantidade"], m["origem"]]).sort()).toEqual([
          ["entrada", 2, "abertura"],
          ["entrada", 5, "abertura"],
        ]);
      });

      it("um item recusado (duplicado na variante) desfaz o lote inteiro: nenhum tamanho, saldo ou ledger", async () => {
        const produto = await service.criar(payloadProduto("Lote2"));
        const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
        await service.adicionarTamanho(produto.id, String(variante._id), { tamanho: "M", quantidade: 1 }, null);
        const erro = await service
          .adicionarTamanhos(produto.id, String(variante._id), { tamanhos: [{ tamanho: "P", quantidade: 4 }, { tamanho: "m", quantidade: 2 }] }, null)
          .catch((e: unknown) => e);
        expect(erro).toBeInstanceOf(ApiException);
        expect((erro as ApiException).errors[0]?.field).toBe("tamanhos.1.tamanho");
        const relido = await service.obterPorId(produto.id);
        expect(relido.variantes[0]!.tamanhos.map((t) => t.tamanho)).toEqual(["M"]);
        expect(relido.quantidadeTotal).toBe(1);
        expect(await movimentacoes(produto.id)).toHaveLength(1); // só a do tamanho M criado antes
      });

      it("recusa repetição dentro do lote, tamanho não cadastrado e a regra do tamanho único — sem efeito colateral", async () => {
        const produto = await service.criar(payloadProduto("Lote3"));
        const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
        const id = String(variante._id);
        const campo = async (tamanhos: { tamanho: string; quantidade: number }[]) => {
          const e = await service.adicionarTamanhos(produto.id, id, { tamanhos }, null).catch((x: unknown) => x);
          expect(e).toBeInstanceOf(ApiException);
          return (e as ApiException).errors[0]?.field;
        };
        expect(await campo([{ tamanho: "P", quantidade: 1 }, { tamanho: " p", quantidade: 1 }])).toBe("tamanhos.1.tamanho");
        expect(await campo([{ tamanho: "P", quantidade: 1 }, { tamanho: "XGG", quantidade: 1 }])).toBe("tamanhos.1.tamanho");
        expect(await campo([{ tamanho: "P", quantidade: 1 }, { tamanho: "U", quantidade: 1 }])).toBe("tamanhos.1.tamanho");
        const relido = await service.obterPorId(produto.id);
        expect(relido.variantes[0]!.tamanhos).toHaveLength(0);
        expect(await movimentacoes(produto.id)).toHaveLength(0);
      });

      it("repetir o MESMO lote (ex.: reenvio após timeout) nunca duplica: é recusado inteiro", async () => {
        const produto = await service.criar(payloadProduto("Lote4"));
        const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
        const lote = { tamanhos: [{ tamanho: "P", quantidade: 1 }, { tamanho: "M", quantidade: 1 }] };
        await service.adicionarTamanhos(produto.id, String(variante._id), lote, null);
        await expect(service.adicionarTamanhos(produto.id, String(variante._id), lote, null)).rejects.toThrow(ApiException);
        const relido = await service.obterPorId(produto.id);
        expect(relido.variantes[0]!.tamanhos).toHaveLength(2);
        expect(relido.quantidadeTotal).toBe(2);
        expect(await movimentacoes(produto.id)).toHaveLength(2);
      });

      it("concorrência: dois lotes simultâneos com um tamanho em comum — no máximo um aplica, sem tamanho duplicado", async () => {
        const produto = await service.criar(payloadProduto("Lote5"));
        const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
        const id = String(variante._id);
        const resultados = await Promise.allSettled([
          service.adicionarTamanhos(produto.id, id, { tamanhos: [{ tamanho: "P", quantidade: 1 }, { tamanho: "M", quantidade: 1 }] }, null),
          service.adicionarTamanhos(produto.id, id, { tamanhos: [{ tamanho: "M", quantidade: 2 }, { tamanho: "G", quantidade: 2 }] }, null),
        ]);
        expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const relido = await service.obterPorId(produto.id);
        const nomes = relido.variantes[0]!.tamanhos.map((t) => t.tamanho);
        expect(new Set(nomes).size).toBe(nomes.length);
        expect(nomes.filter((n) => n === "M")).toHaveLength(1);
        const ledger = await movimentacoes(produto.id);
        expect(ledger.reduce((t, m) => t + (m["quantidade"] as number), 0)).toBe(relido.quantidadeTotal);
      });
    });
  });

  describe("promoção", () => {
    it("ativa a promoção com o preço promocional", async () => {
      const produto = await service.criar(payloadProduto("S", { precoVenda: 100 }));
      const comPromocao = await service.definirPromocao(produto.id, { ehPromocao: true, precoPromocional: 80 });
      expect(comPromocao.precoPromocional).toBe(80);
    });

    it("rejeita preço promocional maior ou igual ao preço de venda", async () => {
      const produto = await service.criar(payloadProduto("T", { precoVenda: 100 }));
      await expect(
        service.definirPromocao(produto.id, { ehPromocao: true, precoPromocional: 100 }),
      ).rejects.toThrow(ApiException);
    });


    // Etapa 10.23 — correção 6.11.2: antes, desativar a promoção mantinha
    // `precoPromocional` com o valor antigo ("fantasma") no documento — sem
    // impacto funcional (precoEfetivo sempre checa `ehPromocao` primeiro, e
    // reativar exige um novo valor no DTO), mas um dado enganoso para quem
    // inspecionasse o documento diretamente.
    it("desativar a promoção zera precoPromocional (nunca mantém o valor antigo)", async () => {
      const produto = await service.criar(payloadProduto("V-PROMO", { precoVenda: 100 }));
      await service.definirPromocao(produto.id, { ehPromocao: true, precoPromocional: 80 });
      const desativada = await service.definirPromocao(produto.id, { ehPromocao: false });
      expect(desativada.ehPromocao).toBe(false);
      expect(desativada.precoPromocional).toBeNull();
    });
  });

  /**
   * Etapa 18.7 — prova de concorrência REAL (Promise.all/allSettled contra o
   * MongoDB de teste), não apenas descrição das estratégias já documentadas
   * no código (`SequenciasRepository.proximoValor` para o código sequencial,
   * `adicionarVarianteAtomico`/`$push` atômico para cor, `salvarComRetentativa`
   * com retry em `VersionError` para as demais mutações do documento).
   */
  describe("concorrência (Etapa 18.7)", () => {
    it("L/M. 15 criações concorrentes: todas succeed, todos os codProduto são distintos (nenhuma colisão)", async () => {
      const resultados = await Promise.allSettled(
        Array.from({ length: 15 }, (_, indice) => service.criar(payloadProduto(`CONC-${indice}`))),
      );
      expect(resultados.every((r) => r.status === "fulfilled")).toBe(true);

      const codigos = resultados
        .filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof service.criar>>> => r.status === "fulfilled")
        .map((r) => r.value.codProduto);
      expect(new Set(codigos).size).toBe(15); // nenhum código repetido sob concorrência real
    });

    it("variantes com cores DIFERENTES adicionadas concorrentemente ao MESMO produto: todas persistem, quantidadeTotal nunca perde escrita", async () => {
      const produto = await service.criar(payloadProduto("CONC-VAR"));
      const cores = ["Preto", "Branco", "Azul", "Verde", "Vermelho", "Amarelo"];

      const resultados = await Promise.allSettled(cores.map((cor) => service.adicionarVariante(produto.id, { cor })));
      expect(resultados.every((r) => r.status === "fulfilled")).toBe(true);

      const final = await service.obterPorId(produto.id);
      expect(final.variantes).toHaveLength(cores.length); // nenhuma variante perdida por escrita concorrente
      expect(new Set(final.variantes.map((v) => v.corNormalizada)).size).toBe(cores.length);
    });

    it("variantes com a MESMA cor adicionadas concorrentemente ao mesmo produto: só UMA vence, as demais são rejeitadas (nunca duplicam)", async () => {
      const produto = await service.criar(payloadProduto("CONC-VAR-DUP"));

      const resultados = await Promise.allSettled(
        Array.from({ length: 5 }, () => service.adicionarVariante(produto.id, { cor: "Preto" })),
      );
      const sucesso = resultados.filter((r) => r.status === "fulfilled");
      const falha = resultados.filter((r) => r.status === "rejected");
      expect(sucesso).toHaveLength(1);
      expect(falha).toHaveLength(4);

      const final = await service.obterPorId(produto.id);
      expect(final.variantes.filter((v) => v.corNormalizada === "preto")).toHaveLength(1);
    });

    it("dois tamanhos DIFERENTES adicionados concorrentemente à MESMA variante: ambos persistem via retry de salvarComRetentativa (nenhum lost update)", async () => {
      const produto = await service.criar(payloadProduto("CONC-TAM"));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });

      const resultados = await Promise.allSettled([
        service.adicionarTamanho(produto.id, String(variante._id), { tamanho: "P", quantidade: 5 }, null),
        service.adicionarTamanho(produto.id, String(variante._id), { tamanho: "M", quantidade: 7 }, null),
      ]);
      expect(resultados.every((r) => r.status === "fulfilled")).toBe(true); // sem VersionError vazando ao chamador

      const final = await service.obterPorId(produto.id);
      const varFinal = final.variantes.find((v) => String(v._id) === String(variante._id))!;
      expect(varFinal.tamanhos).toHaveLength(2); // os dois tamanhos sobreviveram, nenhum sobrescrito
      expect(varFinal.quantidadeVariante).toBe(12); // 5 + 7 — derivado corretamente após o retry
      expect(final.quantidadeTotal).toBe(12);
    });

    it("duas atualizações concorrentes do MESMO produto: ambas succeed via retry otimista, documento final consistente", async () => {
      const produto = await service.criar(payloadProduto("CONC-UPD", { precoVenda: 100 }));
      const dtoBase = { nome: produto.nome, categoria: produto.categoria, ehNovidade: false };

      const resultados = await Promise.allSettled([
        service.atualizar(produto.id, { ...dtoBase, precoVenda: 120 }),
        service.atualizar(produto.id, { ...dtoBase, precoVenda: 150 }),
      ]);
      expect(resultados.every((r) => r.status === "fulfilled")).toBe(true); // retry absorve o VersionError, nunca propaga 409 ao chamador

      const final = await service.obterPorId(produto.id);
      expect([120, 150]).toContain(final.precoVenda); // uma das duas escritas venceu por último — nunca um valor corrompido/misturado
    });
  });

  /**
   * Etapa 10.23 — correção 6.10: antes, `criar()`/`atualizar()` aceitavam
   * QUALQUER string em `fornecedorId`/`colecaoId`/`campanhaId`, mesmo
   * apontando para um registro inexistente ou já soft-deleted — apesar da
   * regra espelhada já estabelecida ("não é possível excluir Fornecedor/
   * Coleção/Campanha com produtos vinculados") tornar essa garantia
   * ilusória sem o check no sentido inverso. Real contra MongoDB (cria e
   * exclui os registros de verdade), nunca um teste artificial da própria
   * implementação.
   */
  describe("integridade referencial de fornecedor/coleção/campanha (Etapa 10.23)", () => {
    it("cria produto normalmente quando fornecedor/coleção/campanha existem e estão ativos", async () => {
      const fornecedor = await fornecedoresService.criar({ nome: `Fornecedor Ref ${Date.now()}` });
      const colecao = await colecoesService.criar(
        { nome: `Coleção Ref ${Date.now()}`, inicio: "2026-01-01", fim: "2026-03-01" },
      );
      const campanha = await campanhasService.criar(
        { nome: `Campanha Ref ${Date.now()}`, inicio: "2026-01-01", fim: "2026-03-01" },
      );

      const produto = await service.criar(
        payloadProduto("REF-OK", { fornecedorId: fornecedor.id, colecaoId: colecao.id, campanhaId: campanha.id }),
      );
      expect(produto.fornecedorId).toBe(fornecedor.id);
      expect(produto.colecaoId).toBe(colecao.id);
      expect(produto.campanhaId).toBe(campanha.id);
    });

    it("rejeita criação com fornecedorId inexistente", async () => {
      await expect(
        service.criar(payloadProduto("REF-FORN-INEXISTENTE", { fornecedorId: "65f1a2b3c4d5e6f7a8b9c0d1" })),
      ).rejects.toThrow(ApiException);
    });

    it("rejeita criação com colecaoId inexistente", async () => {
      await expect(
        service.criar(payloadProduto("REF-COL-INEXISTENTE", { colecaoId: "65f1a2b3c4d5e6f7a8b9c0d1" })),
      ).rejects.toThrow(ApiException);
    });

    it("rejeita criação com campanhaId inexistente", async () => {
      await expect(
        service.criar(payloadProduto("REF-CAMP-INEXISTENTE", { campanhaId: "65f1a2b3c4d5e6f7a8b9c0d1" })),
      ).rejects.toThrow(ApiException);
    });

    it("rejeita criação apontando para fornecedor JÁ soft-deleted", async () => {
      const fornecedor = await fornecedoresService.criar({ nome: `Fornecedor Excluído ${Date.now()}` });
      await fornecedoresService.excluir(fornecedor.id);

      await expect(
        service.criar(payloadProduto("REF-FORN-EXCLUIDO", { fornecedorId: fornecedor.id })),
      ).rejects.toThrow(ApiException);
    });

    it("rejeita atualização apontando para coleção JÁ soft-deleted (regra vale também na edição, não só na criação)", async () => {
      const colecao = await colecoesService.criar(
        { nome: `Coleção Excluída ${Date.now()}`, inicio: "2026-01-01", fim: "2026-03-01" },
      );
      const produto = await service.criar(payloadProduto("REF-COL-ATUALIZAR"));
      await colecoesService.excluir(colecao.id);

      await expect(
        service.atualizar(
          produto.id,
          { nome: produto.nome, categoria: produto.categoria, precoVenda: 100, ehNovidade: false, colecaoId: colecao.id },
        ),
      ).rejects.toThrow(ApiException);

      const inalterado = await service.obterPorId(produto.id);
      expect(inalterado.colecaoId).toBeNull(); // a atualização rejeitada não deixou nenhum efeito parcial
    });

    it("permite referenciar uma campanha INATIVA (ativo=false), mas não excluída — ativo≠excluído", async () => {
      const campanha = await campanhasService.criar(
        { nome: `Campanha Inativa ${Date.now()}`, inicio: "2026-01-01", fim: "2026-03-01", ativo: false },
      );
      const produto = await service.criar(payloadProduto("REF-CAMP-INATIVA", { campanhaId: campanha.id }));
      expect(produto.campanhaId).toBe(campanha.id);
    });

    it("continua aceitando produto SEM nenhuma referência (todas opcionais, comportamento inalterado)", async () => {
      const produto = await service.criar(payloadProduto("REF-NENHUMA"));
      expect(produto.fornecedorId).toBeNull();
      expect(produto.colecaoId).toBeNull();
      expect(produto.campanhaId).toBeNull();
    });
  });

  describe("validação de cor/tamanho contra configuracoes (Fase 54.2)", () => {
    it("cria variante com cor existente nas configurações", async () => {
      const produto = await service.criar(payloadProduto("V54-1"));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
      expect(variante.cor).toBe("Preto");
    });

    it("rejeita criar variante com cor inexistente nas configurações, com a mensagem de negócio exata", async () => {
      const produto = await service.criar(payloadProduto("V54-2"));
      const corInexistente = `CorNuncaCadastrada-${Date.now()}`;
      await expect(service.adicionarVariante(produto.id, { cor: corInexistente })).rejects.toThrow(
        "Esta cor não está cadastrada nas configurações da loja. Cadastre a cor antes de utilizá-la em um produto.",
      );
    });

    it("reconhece variações de maiúsculas/minúsculas da mesma cor cadastrada", async () => {
      const produto = await service.criar(payloadProduto("V54-3"));
      // "preto" (minúsculas) deve ser aceito porque "Preto" já está cadastrado.
      const variante = await service.adicionarVariante(produto.id, { cor: "preto" });
      expect(variante.cor).toBe("preto"); // apresentação original preservada, não reescrita para "Preto"
    });

    it("altera variante para outra cor existente nas configurações", async () => {
      const produto = await service.criar(payloadProduto("V54-4"));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
      const atualizada = await service.atualizarVariante(produto.id, String(variante._id), { cor: "Verde" });
      expect(atualizada.cor).toBe("Verde");
    });

    it("rejeita alterar variante para cor inexistente nas configurações, sem modificar a variante", async () => {
      const produto = await service.criar(payloadProduto("V54-5"));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
      const corInexistente = `CorNuncaCadastrada-${Date.now()}`;

      await expect(
        service.atualizarVariante(produto.id, String(variante._id), { cor: corInexistente }),
      ).rejects.toThrow("Esta cor não está cadastrada nas configurações da loja. Cadastre a cor antes de utilizá-la em um produto.");

      const produtoFinal = await service.obterPorId(produto.id);
      const varianteFinal = produtoFinal.variantes.find((item) => String(item._id) === String(variante._id))!;
      expect(varianteFinal.cor).toBe("Preto"); // nada foi alterado
    });

    it("alterar uma variante SEM mudar sua cor nunca valida contra configuracoes (evita erro por dado histórico)", async () => {
      const produto = await service.criar(payloadProduto("V54-6"));
      const corHistorica = `CorHistoricaNuncaMaisCadastrada-${Date.now()}`;
      await configuracoesService.adicionarItem("cores", corHistorica);
      const variante = await service.adicionarVariante(produto.id, { cor: corHistorica });
      // Simula dado histórico: a cor deixou de existir em `configuracoes.cores`
      // por algum outro meio que não `removerItem` (a proteção de exclusão da
      // Fase 54.0 bloquearia a remoção normal enquanto a variante existir —
      // não é isso que este teste quer exercitar). Manipulação direta do
      // Mongo só para o SETUP do teste, nunca como fluxo de produção.
      await connection.collection<Configuracao>("configuracoes").updateOne({}, { $pull: { cores: corHistorica, coresNormalizadas: corHistorica.toLowerCase() } });

      // Reenviar a MESMA cor (o DTO exige o campo) não deve falhar mesmo com a cor já fora das configurações.
      // Fase 7 — a variante não tem mais foto/vídeo (as imagens vêm da galeria); o reenvio da cor é o que importa aqui.
      const atualizada = await service.atualizarVariante(produto.id, String(variante._id), { cor: corHistorica });
      expect(atualizada.cor).toBe(corHistorica);
    });

    it("cria tamanho com valor existente nas configurações", async () => {
      const produto = await service.criar(payloadProduto("V54-7"));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
      const atualizada = await service.adicionarTamanho(produto.id, String(variante._id), { tamanho: "M", quantidade: 1 }, null);
      expect(atualizada.tamanhos.some((t) => t.tamanho === "M")).toBe(true);
    });

    it("rejeita adicionar tamanho inexistente nas configurações, com a mensagem de negócio exata, sem modificar a variante", async () => {
      const produto = await service.criar(payloadProduto("V54-8"));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
      const tamanhoInexistente = `XGG-${Date.now()}`;

      await expect(
        service.adicionarTamanho(produto.id, String(variante._id), { tamanho: tamanhoInexistente, quantidade: 1 }, null),
      ).rejects.toThrow("Este tamanho não está cadastrado nas configurações da loja. Cadastre o tamanho antes de utilizá-lo em um produto.");

      const produtoFinal = await service.obterPorId(produto.id);
      const varianteFinal = produtoFinal.variantes.find((item) => String(item._id) === String(variante._id))!;
      expect(varianteFinal.tamanhos).toHaveLength(0);
    });

    it("reconhece variações de caixa e espaços do mesmo tamanho cadastrado ('p' e ' p ' reconhecidos como 'P')", async () => {
      const produto1 = await service.criar(payloadProduto("V54-9A"));
      const variante1 = await service.adicionarVariante(produto1.id, { cor: "Preto" });
      const atualizada1 = await service.adicionarTamanho(produto1.id, String(variante1._id), { tamanho: "p", quantidade: 1 }, null);
      expect(atualizada1.tamanhos.some((t) => t.tamanho === "P")).toBe(true); // normalizarTamanho já uppercase

      const produto2 = await service.criar(payloadProduto("V54-9B"));
      const variante2 = await service.adicionarVariante(produto2.id, { cor: "Preto" });
      const atualizada2 = await service.adicionarTamanho(produto2.id, String(variante2._id), { tamanho: "  p  ", quantidade: 1 }, null);
      expect(atualizada2.tamanhos.some((t) => t.tamanho === "P")).toBe(true);
    });

    it("editar a descrição do produto não exige revalidar cor/tamanho de nenhuma variante existente", async () => {
      const produto = await service.criar(payloadProduto("V54-10"));
      await service.adicionarVariante(produto.id, { cor: "Preto" });

      const atualizado = await service.atualizar(
        produto.id,
        { nome: produto.nome, descricao: "Nova descrição, sem relação com cor/tamanho", categoria: produto.categoria, precoVenda: 100, ehNovidade: false },
      );
      expect(atualizado.descricao).toBe("Nova descrição, sem relação com cor/tamanho");
    });

    it("uma falha de validação de cor/tamanho nunca cria efeito parcial no produto", async () => {
      const produto = await service.criar(payloadProduto("V54-11"));
      const antes = await service.obterPorId(produto.id);
      expect(antes.variantes).toHaveLength(0);

      await expect(service.adicionarVariante(produto.id, { cor: `Inexistente-${Date.now()}` })).rejects.toThrow(ApiException);

      const depois = await service.obterPorId(produto.id);
      expect(depois.variantes).toHaveLength(0); // nenhuma variante parcial foi criada
      expect(depois.quantidadeTotal).toBe(0);
    });
  });

  describe("validação de categoria contra configuracoes (Fase 55.1)", () => {
    it("cria produto com categoria existente nas configurações", async () => {
      const produto = await service.criar(payloadProduto("CAT-1"));
      expect(produto.categoria).toBe("Vestidos");
    });

    it("rejeita criar produto com categoria inexistente nas configurações, com a mensagem de negócio exata", async () => {
      const categoriaInexistente = `CategoriaNuncaCadastrada-${Date.now()}`;
      await expect(service.criar(payloadProduto("CAT-2", { categoria: categoriaInexistente }))).rejects.toThrow(
        "Esta categoria não está cadastrada nas configurações da loja. Cadastre a categoria antes de utilizá-la em um produto.",
      );
    });

    it("rejeita categoria com variação de escrita que NÃO corresponde a nenhuma categoria cadastrada (não é só normalização)", async () => {
      // "Vestido" (singular) é uma PALAVRA DIFERENTE de "Vestidos" (plural) depois
      // de normalizada — não deve ser aceita só porque é parecida/compartilha prefixo.
      await expect(service.criar(payloadProduto("CAT-3", { categoria: "Vestido" }))).rejects.toThrow(
        "Esta categoria não está cadastrada nas configurações da loja. Cadastre a categoria antes de utilizá-la em um produto.",
      );
    });

    it("reconhece variações de maiúsculas/minúsculas/acentos/espaços da mesma categoria cadastrada", async () => {
      const produto = await service.criar(payloadProduto("CAT-4", { categoria: "  VESTIDOS  " }));
      expect(produto.categoria).toBe("VESTIDOS"); // apresentação original preservada (só trim), não reescrita para "Vestidos"
    });

    it("altera produto para outra categoria existente nas configurações", async () => {
      const produto = await service.criar(payloadProduto("CAT-5"));
      const atualizado = await service.atualizar(
        produto.id,
        { nome: produto.nome, descricao: "", categoria: "Calças", precoVenda: 100, ehNovidade: false },
      );
      expect(atualizado.categoria).toBe("Calças");
    });

    it("rejeita alterar produto para categoria inexistente nas configurações, sem modificar o produto", async () => {
      const produto = await service.criar(payloadProduto("CAT-6"));
      const categoriaInexistente = `CategoriaNuncaCadastrada-${Date.now()}`;

      await expect(
        service.atualizar(
          produto.id,
          { nome: produto.nome, descricao: "", categoria: categoriaInexistente, precoVenda: 100, ehNovidade: false },
        ),
      ).rejects.toThrow("Esta categoria não está cadastrada nas configurações da loja. Cadastre a categoria antes de utilizá-la em um produto.");

      const produtoFinal = await service.obterPorId(produto.id);
      expect(produtoFinal.categoria).toBe("Vestidos"); // nada foi alterado
    });

    it("alterar um produto SEM mudar sua categoria nunca valida contra configuracoes (evita erro por dado histórico)", async () => {
      const categoriaHistorica = `CategoriaHistoricaNuncaMaisCadastrada-${Date.now()}`;
      await configuracoesService.adicionarItem("categorias", categoriaHistorica);
      const produto = await service.criar(payloadProduto("CAT-7", { categoria: categoriaHistorica }));
      // Simula dado histórico: a categoria deixou de existir em
      // `configuracoes.categorias` por algum outro meio que não `removerItem`
      // (a proteção de exclusão da Fase 55.1 bloquearia a remoção normal
      // enquanto o produto existir — não é isso que este teste quer
      // exercitar). Manipulação direta do Mongo só para o SETUP do teste.
      await connection
        .collection<Configuracao>("configuracoes")
        .updateOne({}, { $pull: { categorias: categoriaHistorica, categoriasNormalizadas: categoriaHistorica.toLowerCase() } });

      // Editar só a descrição, reenviando a MESMA categoria (o DTO exige o
      // campo) não deve falhar mesmo com a categoria já fora das configurações.
      const atualizado = await service.atualizar(
        produto.id,
        { nome: produto.nome, descricao: "Nova descrição, sem relação com categoria", categoria: categoriaHistorica, precoVenda: 100, ehNovidade: false },
      );
      expect(atualizado.categoria).toBe(categoriaHistorica);
      expect(atualizado.descricao).toBe("Nova descrição, sem relação com categoria");
    });

    it("comparação normalizada identifica mudança efetiva: reenviar a mesma categoria com grafia diferente não revalida", async () => {
      const categoriaHistorica = `HistoricaGrafiaDiferente-${Date.now()}`;
      await configuracoesService.adicionarItem("categorias", categoriaHistorica);
      const produto = await service.criar(payloadProduto("CAT-8", { categoria: categoriaHistorica }));
      await connection
        .collection<Configuracao>("configuracoes")
        .updateOne({}, { $pull: { categorias: categoriaHistorica, categoriasNormalizadas: categoriaHistorica.toLowerCase() } });

      // Mesma categoria, só com espaços/caixa diferentes — normaliza para o
      // MESMO valor já salvo, então não é uma mudança efetiva: não revalida.
      const atualizado = await service.atualizar(
        produto.id,
        { nome: produto.nome, descricao: "", categoria: `  ${categoriaHistorica.toUpperCase()}  `, precoVenda: 100, ehNovidade: false },
      );
      expect(atualizado.categoria).toBe(categoriaHistorica.toUpperCase());
    });

    it("uma falha de validação de categoria nunca cria efeito parcial (produto não é criado)", async () => {
      const categoriaInexistente = `CategoriaInexistente-${Date.now()}`;
      await expect(service.criar(payloadProduto("CAT-9", { categoria: categoriaInexistente }))).rejects.toThrow(ApiException);

      const total = await connection.collection("produtos").countDocuments({ nome: /^Vestido Teste CAT-9$/ });
      expect(total).toBe(0);
    });

    it("preserva o contrato de resposta existente de criar/atualizar produto (campo 'categoria' continua string simples)", async () => {
      const produto = await service.criar(payloadProduto("CAT-10"));
      expect(typeof produto.categoria).toBe("string");
      expect((produto as unknown as { categoriaNormalizada?: unknown }).categoriaNormalizada).toBeUndefined();

      const atualizado = await service.atualizar(
        produto.id,
        { nome: produto.nome, descricao: "", categoria: "Calças", precoVenda: 100, ehNovidade: false },
      );
      expect(typeof atualizado.categoria).toBe("string");
      expect((atualizado as unknown as { categoriaNormalizada?: unknown }).categoriaNormalizada).toBeUndefined();
    });
  });

  /**
   * Fase 56.3 — integridade da variante (mesmo documento de produto).
   *
   * `adicionarTamanho`/`atualizarVariante`/`ajustarQuantidadeTamanho` usam
   * `ProdutosRepository.salvarComRetentativa`: lê o produto → aplica `mutar`
   * (onde ficam as regras de tamanho duplicado e do tamanho único `U`) → `save()`
   * com controle otimista (`optimisticConcurrency`, `__v`). Se outra operação
   * salvou no meio, `save()` rejeita com `VersionError` e tudo é refeito sobre
   * o documento NOVO — as regras são reavaliadas com o estado real. Até 3
   * tentativas.
   *
   * Barreira determinística: um spy em `encontrarPorIdOuFalhar` (chamado por
   * `salvarComRetentativa` na mesma instância) pausa a operação A logo DEPOIS
   * da leitura e ANTES do `save()`; a operação B roda inteira nesse intervalo.
   * A contagem de leituras prova que A foi refeita (VersionError exercitado).
   */
  describe("integridade da variante sob concorrência determinística (Fase 56.3)", () => {
    type Resultado = { ok: true } | { ok: false; erro: unknown };

    async function produtoComVariante(sufixo: string): Promise<{ produtoId: string; varianteId: string }> {
      const produto = await service.criar(payloadProduto(`TAM-${sufixo}`));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
      return { produtoId: produto.id, varianteId: String(variante._id) };
    }

    /** Pausa a N-ésima leitura de produto (índices em `pausas`), depois de ler e antes de devolver o documento. */
    function pausarLeiturasDeProduto(pausas: Map<number, PontoDeParada>) {
      const original = produtosRepository.encontrarPorIdOuFalhar.bind(produtosRepository);
      let leituras = 0;
      const espiao = spyOn(produtosRepository, "encontrarPorIdOuFalhar").mockImplementation(async (id) => {
        leituras += 1;
        const produto = await original(id);
        const ponto = pausas.get(leituras);
        if (ponto) {
          ponto.chegou.liberar();
          await ponto.liberacao.promessa;
        }
        return produto;
      });
      return { espiao, leituras: () => leituras };
    }

    function capturar(operacao: Promise<unknown>): Promise<Resultado> {
      return operacao.then(
        (): Resultado => ({ ok: true }),
        (erro: unknown): Resultado => ({ ok: false, erro }),
      );
    }

    /** A lê e para antes de salvar; B roda inteira; A é liberada (VersionError → releitura → regras reavaliadas). */
    async function corrida(operacaoA: () => Promise<unknown>, operacaoB: () => Promise<unknown>) {
      const pausaA = novoPonto();
      const { espiao, leituras } = pausarLeiturasDeProduto(new Map([[1, pausaA]]));
      try {
        const resultadoA = capturar(operacaoA());
        await pausaA.chegou.promessa; // A já leu (versão antiga) e está parada antes do save()
        await operacaoB(); // B lê, aplica e salva: a versão avança
        pausaA.liberacao.liberar();
        return { a: await resultadoA, leituras: leituras() };
      } finally {
        liberarTudo(pausaA);
        espiao.mockRestore();
      }
    }

    /** Formato persistido (lido direto da coleção, sem hidratar pelo Mongoose). */
    type ProdutoPersistido = {
      _id: Types.ObjectId;
      variantes: { _id: Types.ObjectId; cor: string; quantidadeVariante: number; tamanhos: { tamanho: string; quantidade: number }[] }[];
    };

    async function varianteNoBanco(produtoId: string, varianteId: string) {
      const produto = await connection.collection<ProdutoPersistido>("produtos").findOne({ _id: new Types.ObjectId(produtoId) });
      return (produto?.variantes ?? []).find((variante) => String(variante._id) === varianteId);
    }

    function erroDe(resultado: Resultado): unknown {
      return resultado.ok ? null : resultado.erro;
    }

    describe("regra do tamanho único (U) — persistência", () => {
      it("U em variante vazia é aceito e persistido como 'U' (inclusive a partir de 'u')", async () => {
        const { produtoId, varianteId } = await produtoComVariante("U-VAZIA");
        await service.adicionarTamanho(produtoId, varianteId, { tamanho: "u", quantidade: 2 }, null);
        expect((await varianteNoBanco(produtoId, varianteId))?.tamanhos.map((item) => item.tamanho)).toEqual(["U"]);
      });

      it("com U na variante, outro tamanho é rejeitado e a variante continua só com U no banco", async () => {
        const { produtoId, varianteId } = await produtoComVariante("U-PRIMEIRO");
        await service.adicionarTamanho(produtoId, varianteId, { tamanho: "U", quantidade: 2 }, null);
        await expect(service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 1 }, null)).rejects.toMatchObject({
          errors: [{ field: "tamanho", message: "Esta variante usa tamanho único (U): não é possível adicionar outros tamanhos." }],
        });
        expect((await varianteNoBanco(produtoId, varianteId))?.tamanhos.map((item) => item.tamanho)).toEqual(["U"]);
      });

      it("com outro tamanho na variante, U é rejeitado e a variante continua só com ele no banco", async () => {
        const { produtoId, varianteId } = await produtoComVariante("P-PRIMEIRO");
        await service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 2 }, null);
        await expect(service.adicionarTamanho(produtoId, varianteId, { tamanho: "U", quantidade: 1 }, null)).rejects.toMatchObject({
          errors: [{ field: "tamanho", message: "Esta variante já possui tamanhos: o tamanho único (U) não pode coexistir com outros." }],
        });
        expect((await varianteNoBanco(produtoId, varianteId))?.tamanhos.map((item) => item.tamanho)).toEqual(["P"]);
      });

      it("entrada de estoque criando um tamanho novo numa variante com U também respeita a regra", async () => {
        const { produtoId, varianteId } = await produtoComVariante("U-ESTOQUE");
        await service.adicionarTamanho(produtoId, varianteId, { tamanho: "U", quantidade: 1 }, null);
        await expect(
          service.ajustarQuantidadeTamanho(produtoId, varianteId, { tamanho: "M", delta: 3, exigirExistente: false, exigirTamanhoCadastrado: true }),
        ).rejects.toMatchObject({ errors: [{ field: "tamanho", message: "Esta variante usa tamanho único (U): não é possível adicionar outros tamanhos." }] });
        expect((await varianteNoBanco(produtoId, varianteId))?.tamanhos.map((item) => item.tamanho)).toEqual(["U"]);
      });
    });

    describe("garantias (controle otimista, entrelaçamento determinístico)", () => {
      it("tamanhos DISTINTOS na mesma variante: A é refeita após o VersionError e os dois persistem", async () => {
        const { produtoId, varianteId } = await produtoComVariante("CONC-DIST");
        const { a, leituras } = await corrida(
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 5 }, null),
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 7 }, null),
        );
        expect(a.ok).toBe(true);
        expect(leituras).toBe(3); // A leu, B leu, A releu após o VersionError
        const variante = await varianteNoBanco(produtoId, varianteId);
        expect(variante?.tamanhos.map((item) => item.tamanho).sort()).toEqual(["M", "P"]);
        expect(variante?.quantidadeVariante).toBe(12);
      });

      it("MESMO tamanho (grafias equivalentes) na mesma variante: A, refeita sobre o documento novo, é rejeitada — nunca duplica", async () => {
        const { produtoId, varianteId } = await produtoComVariante("CONC-IGUAL");
        const { a, leituras } = await corrida(
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 5 }, null),
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: " p ", quantidade: 7 }, null),
        );
        expect(a.ok).toBe(false);
        expect(erroDe(a)).toBeInstanceOf(ApiException);
        expect(erroDe(a)).toMatchObject({ errors: [{ field: "tamanho", message: "Este tamanho já está cadastrado nesta variante." }] });
        expect(leituras).toBe(3);
        const variante = await varianteNoBanco(produtoId, varianteId);
        expect(variante?.tamanhos.map(({ tamanho, quantidade }) => ({ tamanho, quantidade }))).toEqual([{ tamanho: "P", quantidade: 7 }]);
      });

      it("U × tamanho convencional: A (U) é refeita, vê o P gravado por B e é rejeitada pela regra do tamanho único", async () => {
        const { produtoId, varianteId } = await produtoComVariante("CONC-U-P");
        const { a, leituras } = await corrida(
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "U", quantidade: 1 }, null),
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 2 }, null),
        );
        expect(a.ok).toBe(false);
        expect(erroDe(a)).toBeInstanceOf(ApiException);
        expect(erroDe(a)).toMatchObject({
          errors: [{ field: "tamanho", message: "Esta variante já possui tamanhos: o tamanho único (U) não pode coexistir com outros." }],
        });
        expect(leituras).toBe(3);
        expect((await varianteNoBanco(produtoId, varianteId))?.tamanhos.map((item) => item.tamanho)).toEqual(["P"]);
      });

      it("tamanho convencional × U: A (P) é refeita, vê o U gravado por B e é rejeitada pela regra do tamanho único", async () => {
        const { produtoId, varianteId } = await produtoComVariante("CONC-P-U");
        const { a, leituras } = await corrida(
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 2 }, null),
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "U", quantidade: 1 }, null),
        );
        expect(a.ok).toBe(false);
        expect(erroDe(a)).toBeInstanceOf(ApiException);
        expect(erroDe(a)).toMatchObject({ errors: [{ field: "tamanho", message: "Esta variante usa tamanho único (U): não é possível adicionar outros tamanhos." }] });
        expect(leituras).toBe(3);
        expect((await varianteNoBanco(produtoId, varianteId))?.tamanhos.map((item) => item.tamanho)).toEqual(["U"]);
      });

      it("grafias equivalentes de U ('u' × ' U '): só uma persiste, a outra é rejeitada como duplicada", async () => {
        const { produtoId, varianteId } = await produtoComVariante("CONC-U-U");
        const { a, leituras } = await corrida(
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "u", quantidade: 1 }, null),
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: " U ", quantidade: 3 }, null),
        );
        expect(a.ok).toBe(false);
        expect(erroDe(a)).toBeInstanceOf(ApiException);
        expect(erroDe(a)).toMatchObject({ errors: [{ field: "tamanho", message: "Este tamanho já está cadastrado nesta variante." }] });
        expect(leituras).toBe(3);
        expect((await varianteNoBanco(produtoId, varianteId))?.tamanhos.map(({ tamanho, quantidade }) => ({ tamanho, quantidade }))).toEqual([
          { tamanho: "U", quantidade: 3 },
        ]);
      });

      it("atualizar a variante (cor) × adicionar tamanho: nenhuma das duas escritas se perde", async () => {
        const { produtoId, varianteId } = await produtoComVariante("CONC-FOTO");
        const { a, leituras } = await corrida(
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 4 }, null),
          () => service.atualizarVariante(produtoId, varianteId, { cor: "Verde" }),
        );
        expect(a.ok).toBe(true);
        expect(leituras).toBe(4); // A leu; B leu (validação) e leu de novo (salvarComRetentativa); A releu
        const variante = await varianteNoBanco(produtoId, varianteId);
        expect(variante?.cor).toBe("Verde");
        expect(variante?.tamanhos.map((item) => item.tamanho)).toEqual(["M"]);
      });
    });

    /**
     * Fase 56.3.1 — esgotamento das 3 tentativas de `salvarComRetentativa`.
     * Antes (Fase 56.3), a 3ª `VersionError` era relançada crua e o filtro
     * global a devolvia como HTTP 500. Agora termina com
     * `ApiException.conflict` (HTTP 409, `code: "CONFLICT"`). O limite de 3
     * tentativas e a reavaliação das regras a cada tentativa não mudaram.
     *
     * `forcarConflitos(n)` pausa cada tentativa de A logo depois da leitura e,
     * nesse intervalo, faz uma escrita concorrente REAL (`ajustarQuantidadeTamanho`
     * no tamanho M, exatamente 1 leitura) — então as `n` primeiras tentativas
     * de A perdem a corrida de versão. Tentativas de A = leituras − n.
     */
    describe("esgotamento de retentativas (Fase 56.3.1)", () => {
      const MENSAGEM_CONFLITO = "Não foi possível salvar as alterações: o produto foi modificado por outra operação simultânea. Tente novamente.";

      /** Variante com o tamanho M (quantidade 1), usado pelas escritas concorrentes. */
      async function varianteComTamanhoM(sufixo: string) {
        const { produtoId, varianteId } = await produtoComVariante(sufixo);
        const variante = await service.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 1 }, null);
        return { produtoId, varianteId, tamanhoMId: String(variante.tamanhos[0]!._id) };
      }

      async function forcarConflitos(
        conflitos: number,
        operacaoA: () => Promise<unknown>,
        escritaConcorrente: (indice: number) => Promise<unknown>,
      ): Promise<{ a: Resultado; tentativasDeA: number }> {
        const pausas = Array.from({ length: conflitos }, () => novoPonto());
        // A tentativa k de A é a leitura 2k−1 (entre duas tentativas de A há exatamente 1 leitura concorrente).
        const { espiao, leituras } = pausarLeiturasDeProduto(new Map(pausas.map((pausa, indice) => [2 * indice + 1, pausa])));
        try {
          const resultadoA = capturar(operacaoA());
          for (const [indice, pausa] of pausas.entries()) {
            await pausa.chegou.promessa; // A leu e está parada antes do save()
            await escritaConcorrente(indice); // a versão avança: o save() de A vai falhar
            pausa.liberacao.liberar();
          }
          const a = await resultadoA;
          return { a, tentativasDeA: leituras() - conflitos };
        } finally {
          liberarTudo(...pausas);
          espiao.mockRestore();
        }
      }

      async function tamanhosPersistidos(produtoId: string, varianteId: string) {
        return (await varianteNoBanco(produtoId, varianteId))?.tamanhos.map(({ tamanho, quantidade }) => ({ tamanho, quantidade })).sort((x, y) => x.tamanho.localeCompare(y.tamanho));
      }

      it("A. 1ª tentativa conflita, 2ª funciona: sucesso em exatamente 2 tentativas, estado correto", async () => {
        const { produtoId, varianteId, tamanhoMId } = await varianteComTamanhoM("ESG-A");
        const { a, tentativasDeA } = await forcarConflitos(
          1,
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 5 }, null),
          () => service.ajustarQuantidadeTamanho(produtoId, varianteId, { tamanhoId: tamanhoMId, delta: 1, exigirExistente: true }),
        );
        expect(a.ok).toBe(true);
        expect(tentativasDeA).toBe(2);
        expect(await tamanhosPersistidos(produtoId, varianteId)).toEqual([
          { tamanho: "M", quantidade: 2 },
          { tamanho: "P", quantidade: 5 },
        ]);
      });

      it("B. 1ª e 2ª tentativas conflitam, 3ª funciona: sucesso em exatamente 3 tentativas, estado correto", async () => {
        const { produtoId, varianteId, tamanhoMId } = await varianteComTamanhoM("ESG-B");
        const { a, tentativasDeA } = await forcarConflitos(
          2,
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 5 }, null),
          () => service.ajustarQuantidadeTamanho(produtoId, varianteId, { tamanhoId: tamanhoMId, delta: 1, exigirExistente: true }),
        );
        expect(a.ok).toBe(true);
        expect(tentativasDeA).toBe(3);
        expect(await tamanhosPersistidos(produtoId, varianteId)).toEqual([
          { tamanho: "M", quantidade: 3 },
          { tamanho: "P", quantidade: 5 },
        ]);
      });

      // Fase 22.3 — o limite de 3 tentativas de `salvarComRetentativa` continua sendo o contrato do cadastro SEM saldo
      // inicial (caminho inalterado, sem transação): `quantidade: 0`. Com saldo inicial o cadastro roda numa transação
      // (tamanho + ledger) e o conflito é tratado por `executarEmTransacao` — ver o teste "C-transação" logo abaixo.
      it("C. as 3 tentativas conflitam: termina com o conflito do contrato (409 CONFLICT), nunca o VersionError cru — sem gravação parcial", async () => {
        const { produtoId, varianteId, tamanhoMId } = await varianteComTamanhoM("ESG-C");
        const { a, tentativasDeA } = await forcarConflitos(
          3,
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 0 }, null),
          () => service.ajustarQuantidadeTamanho(produtoId, varianteId, { tamanhoId: tamanhoMId, delta: 1, exigirExistente: true }),
        );
        expect(a.ok).toBe(false);
        const erro = erroDe(a);
        expect(erro).not.toBeInstanceOf(MongooseErrors.VersionError);
        expect(erro).toBeInstanceOf(ApiException);
        // Exatamente o que o HttpExceptionFilter serializa para uma ApiException.
        expect(erro).toMatchObject({ code: "CONFLICT", message: MENSAGEM_CONFLITO, errors: [] });
        expect(erro instanceof ApiException ? erro.getStatus() : null).toBe(409);
        expect(tentativasDeA).toBe(3); // limite inalterado
        // Só as 3 escritas concorrentes entraram; o P de A nunca foi gravado.
        expect(await tamanhosPersistidos(produtoId, varianteId)).toEqual([{ tamanho: "M", quantidade: 4 }]);
      });

      it("C-transação (Fase 22.3). com saldo inicial, conflitos esgotados terminam em 409 CONFLICT (limite da transação), sem VersionError cru, sem tamanho e sem linha no ledger", async () => {
        const { produtoId, varianteId, tamanhoMId } = await varianteComTamanhoM("ESG-CT");
        const ledgerAntes = await connection.collection("movimentacoes_estoque").countDocuments({ produtoId: new Types.ObjectId(produtoId) });
        const { a, tentativasDeA } = await forcarConflitos(
          MAXIMO_TENTATIVAS_TRANSACAO,
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 5 }, null),
          () => service.ajustarQuantidadeTamanho(produtoId, varianteId, { tamanhoId: tamanhoMId, delta: 1, exigirExistente: true }),
        );
        expect(a.ok).toBe(false);
        const erro = erroDe(a);
        expect(erro).not.toBeInstanceOf(MongooseErrors.VersionError);
        expect(erro).toBeInstanceOf(ApiException);
        expect(erro).toMatchObject({ code: "CONFLICT", message: MENSAGEM_CONFLITO_TRANSACAO, errors: [] });
        expect(erro instanceof ApiException ? erro.getStatus() : null).toBe(409);
        expect(tentativasDeA).toBe(MAXIMO_TENTATIVAS_TRANSACAO);
        // Só as escritas concorrentes entraram (M: 1 + 8); o P de A e a entrada "cadastro" nunca foram gravados.
        expect(await tamanhosPersistidos(produtoId, varianteId)).toEqual([{ tamanho: "M", quantidade: 1 + MAXIMO_TENTATIVAS_TRANSACAO }]);
        expect(await connection.collection("movimentacoes_estoque").countDocuments({ produtoId: new Types.ObjectId(produtoId) })).toBe(ledgerAntes);
      });

      it("D. erro que não é VersionError (validação do schema no save) não é convertido em 409 nem retentado", async () => {
        const { produtoId, varianteId } = await varianteComTamanhoM("ESG-D");
        const { espiao, leituras } = pausarLeiturasDeProduto(new Map());
        try {
          // `quantidade` negativa viola o `min: 0` do schema de tamanho → `ValidationError` no save().
          const a = await capturar(service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: -1 }, null));
          expect(a.ok).toBe(false);
          expect(erroDe(a)).toBeInstanceOf(MongooseErrors.ValidationError); // propagado como antes
          expect(erroDe(a)).not.toBeInstanceOf(ApiException);
          expect(leituras()).toBe(1); // sem retentativa
        } finally {
          espiao.mockRestore();
        }
        expect(await tamanhosPersistidos(produtoId, varianteId)).toEqual([{ tamanho: "M", quantidade: 1 }]);
      });

      it("E. após o conflito a regra do U é reavaliada sobre o documento novo: rejeição de negócio (400), não 409", async () => {
        const { produtoId, varianteId } = await produtoComVariante("ESG-E");
        const { a, tentativasDeA } = await forcarConflitos(
          1,
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 2 }, null),
          () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "U", quantidade: 1 }, null),
        );
        expect(a.ok).toBe(false);
        const erro = erroDe(a);
        expect(erro).toBeInstanceOf(ApiException);
        expect(erro).toMatchObject({
          code: "VALIDATION_ERROR",
          errors: [{ field: "tamanho", message: "Esta variante usa tamanho único (U): não é possível adicionar outros tamanhos." }],
        });
        expect(erro instanceof ApiException ? erro.getStatus() : null).toBe(400);
        expect(tentativasDeA).toBe(2); // a 2ª tentativa releu, viu o U e parou na regra
        expect(await tamanhosPersistidos(produtoId, varianteId)).toEqual([{ tamanho: "U", quantidade: 1 }]);
      });
    });
  });

  // Fase 22.3 — histórico consistente no cadastro de tamanho com saldo inicial e bloqueio de remoção com saldo.
  describe("Fase 22.3 — ledger no cadastro de tamanho e remoção bloqueada com saldo", () => {
    // Autossuficiente: "G" não está no `beforeAll` do arquivo (M, P, U) — sem isto o bloco dependeria de outro spec.
    beforeAll(async () => {
      await garantirItemConfiguracao(configuracoesService, "tamanhos", "G");
    });

    function modelDoLedger(): Model<MovimentacaoEstoqueDocument> {
      return moduleRef.get<Model<MovimentacaoEstoqueDocument>>(getModelToken(MovimentacaoEstoque.name));
    }

    async function ledgerDoProduto(produtoId: string) {
      return connection.collection("movimentacoes_estoque").find({ produtoId: new Types.ObjectId(produtoId) }).toArray();
    }

    async function produtoComVarianteVazia(sufixo: string) {
      const produto = await service.criar(payloadProduto(`F223-${sufixo}`));
      const variante = await service.adicionarVariante(produto.id, { cor: "Preto" });
      return { produtoId: produto.id, varianteId: String(variante._id) };
    }

    async function tamanhosNoBanco(produtoId: string, varianteId: string) {
      const produto = await service.obterPorId(produtoId);
      const variante = produto.variantes.find((item) => String(item._id) === varianteId);
      return {
        total: produto.quantidadeTotal,
        tamanhos: (variante?.tamanhos ?? []).map((item) => ({ id: String(item._id), tamanho: item.tamanho, quantidade: item.quantidade })),
      };
    }

    async function erroDaOperacao(promessa: Promise<unknown>): Promise<unknown> {
      try {
        await promessa;
      } catch (erro) {
        return erro;
      }
      return null;
    }

    describe("cadastro de tamanho", () => {
      it("(1) saldo inicial ZERO: tamanho criado e NENHUMA movimentação no ledger", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("C1");
        await service.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 0 }, "usuario-22.3");
        expect((await tamanhosNoBanco(produtoId, varianteId)).tamanhos.map((t) => [t.tamanho, t.quantidade])).toEqual([["M", 0]]);
        expect(await ledgerDoProduto(produtoId)).toHaveLength(0);
      });

      it("(2)(3)(4) saldo inicial positivo: EXATAMENTE uma entrada, origem 'cadastro', saldoResultante correto", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("C2");
        const variante = await service.adicionarTamanho(produtoId, varianteId, { tamanho: " g ", quantidade: 7 }, "usuario-22.3");
        const tamanho = variante.tamanhos[0]!;
        expect(tamanho.quantidade).toBe(7);
        expect(variante.quantidadeVariante).toBe(7);

        const ledger = await ledgerDoProduto(produtoId);
        expect(ledger).toHaveLength(1);
        expect(ledger[0]).toMatchObject({
          varianteId,
          tamanhoId: String(tamanho._id),
          tipo: "entrada",
          quantidade: 7,
          saldoResultante: 7,
          origem: "abertura",
          motivo: "Saldo inicial do tamanho G",
          usuarioId: "usuario-22.3",
          vendaId: null,
        });
        expect("idempotencyKey" in ledger[0]!).toBe(false);
        expect((await service.obterPorId(produtoId)).quantidadeTotal).toBe(7);
      });

      it("(5) falha na gravação do ledger DESFAZ o tamanho e o saldo (rollback da transação)", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("C5");
        await service.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 3 }, null);
        const antes = await tamanhosNoBanco(produtoId, varianteId);

        const espiao = spyOn(modelDoLedger(), "create").mockImplementationOnce((async () => {
          throw new Error("falha injetada no ledger do cadastro");
        }) as never);
        try {
          const erro = await erroDaOperacao(service.adicionarTamanho(produtoId, varianteId, { tamanho: "G", quantidade: 4 }, null));
          expect(String(erro)).toContain("falha injetada no ledger do cadastro");
          expect(espiao).toHaveBeenCalledTimes(1);
        } finally {
          espiao.mockRestore();
        }
        expect(await tamanhosNoBanco(produtoId, varianteId)).toEqual(antes); // o G não ficou, o total não mudou
        expect(await ledgerDoProduto(produtoId)).toHaveLength(1); // só o cadastro do M
      });

      it("(6) falha na criação do tamanho não deixa registro no ledger (o ledger nem é chamado)", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("C6");
        await service.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 2 }, null);
        const espiaoLedger = spyOn(modelDoLedger(), "create");
        const espiaoSalvar = spyOn(produtosRepository, "salvarComRetentativa").mockImplementationOnce((async () => {
          throw new Error("falha injetada ao gravar o tamanho");
        }) as never);
        try {
          const erro = await erroDaOperacao(service.adicionarTamanho(produtoId, varianteId, { tamanho: "G", quantidade: 5 }, null));
          expect(String(erro)).toContain("falha injetada ao gravar o tamanho");
          expect(espiaoLedger).toHaveBeenCalledTimes(0);
        } finally {
          espiaoSalvar.mockRestore();
          espiaoLedger.mockRestore();
        }
        expect((await tamanhosNoBanco(produtoId, varianteId)).tamanhos.map((t) => t.tamanho)).toEqual(["M"]);
        expect(await ledgerDoProduto(produtoId)).toHaveLength(1);
      });

      it("(6b) regra de negócio recusada (tamanho duplicado) não deixa registro no ledger", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("C6B");
        await service.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 2 }, null);
        const erro = await erroDaOperacao(service.adicionarTamanho(produtoId, varianteId, { tamanho: "m", quantidade: 9 }, null));
        expect(erro).toBeInstanceOf(ApiException);
        expect((erro as ApiException).getStatus()).toBe(400);
        expect((await tamanhosNoBanco(produtoId, varianteId)).tamanhos.map((t) => [t.tamanho, t.quantidade])).toEqual([["M", 2]]);
        expect(await ledgerDoProduto(produtoId)).toHaveLength(1);
      });

      it("(7) repetições não duplicam: o reenvio do mesmo cadastro é recusado (já cadastrado) e cadastros simultâneos do MESMO tamanho gravam uma única entrada", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("C7");
        await service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 3 }, null);
        const reenvio = await erroDaOperacao(service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 3 }, null));
        expect((reenvio as ApiException).getStatus()).toBe(400);
        expect(await ledgerDoProduto(produtoId)).toHaveLength(1);

        const resultados = await Promise.allSettled(
          Array.from({ length: 4 }, () => service.adicionarTamanho(produtoId, varianteId, { tamanho: "G", quantidade: 6 }, null)),
        );
        expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        for (const r of resultados) {
          if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ApiException); // regra (400) ou conflito esgotado (409)
        }
        const ledgerG = (await ledgerDoProduto(produtoId)).filter((linha) => linha["quantidade"] === 6);
        expect(ledgerG).toHaveLength(1);
        const estado = await tamanhosNoBanco(produtoId, varianteId);
        expect(estado.tamanhos.map((t) => [t.tamanho, t.quantidade])).toEqual([["P", 3], ["G", 6]]);
        expect(estado.total).toBe(9);
      });

      it("cadastros simultâneos de tamanhos DIFERENTES: cada um grava exatamente a sua entrada", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("C7D");
        const resultados = await Promise.allSettled([
          service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 1 }, null),
          service.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 2 }, null),
          service.adicionarTamanho(produtoId, varianteId, { tamanho: "G", quantidade: 4 }, null),
        ]);
        const aplicados = resultados.filter((r) => r.status === "fulfilled").length;
        const ledger = await ledgerDoProduto(produtoId);
        const estado = await tamanhosNoBanco(produtoId, varianteId);
        // Cada cadastro confirmado tem exatamente uma entrada; nenhum recusado deixa entrada; total = soma do ledger.
        expect(ledger).toHaveLength(aplicados);
        expect(estado.tamanhos).toHaveLength(aplicados);
        expect(estado.total).toBe(ledger.reduce((soma, linha) => soma + Number(linha["quantidade"]), 0));
        for (const t of estado.tamanhos) expect(ledger.filter((linha) => linha["tamanhoId"] === t.id)).toHaveLength(1);
      });
    });

    describe("remoção de tamanho", () => {
      it("(1)(3)(4) com saldo: 422 orientando a saída de estoque; nada muda e nenhuma movimentação (sem baixa automática)", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("RT1");
        const variante = await service.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 4 }, null);
        const tamanhoId = String(variante.tamanhos[0]!._id);
        const antes = await tamanhosNoBanco(produtoId, varianteId);
        const ledgerAntes = await ledgerDoProduto(produtoId);

        const erro = await erroDaOperacao(service.removerTamanho(produtoId, varianteId, tamanhoId));
        expect(erro).toBeInstanceOf(ApiException);
        expect((erro as ApiException).getStatus()).toBe(422);
        expect(erro).toMatchObject({ code: "VALIDATION_ERROR", errors: [{ field: "tamanhoId" }] });
        expect((erro as ApiException).message).toContain("Registre uma saída de estoque");

        expect(await tamanhosNoBanco(produtoId, varianteId)).toEqual(antes);
        expect(await ledgerDoProduto(produtoId)).toEqual(ledgerAntes);
      });

      it("(2) com saldo zero: a remoção continua permitida (e não gera movimentação)", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("RT2");
        const variante = await service.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 0 }, null);
        await service.removerTamanho(produtoId, varianteId, String(variante.tamanhos[0]!._id));
        expect((await tamanhosNoBanco(produtoId, varianteId)).tamanhos).toHaveLength(0);
        expect(await ledgerDoProduto(produtoId)).toHaveLength(0);
      });

      it("saldo zerado por uma saída explícita: depois a remoção é permitida", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("RT3");
        const variante = await service.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 2 }, null);
        const tamanhoId = String(variante.tamanhos[0]!._id);
        await service.ajustarQuantidadeTamanho(produtoId, varianteId, { tamanhoId, delta: -2, exigirExistente: true });
        await service.removerTamanho(produtoId, varianteId, tamanhoId);
        expect((await tamanhosNoBanco(produtoId, varianteId)).tamanhos).toHaveLength(0);
      });
    });

    describe("remoção de variante", () => {
      it("(1)(3) um tamanho com saldo: 422 orientando a zerar o estoque; nenhum tamanho ou saldo muda", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("RV1");
        await service.adicionarTamanho(produtoId, varianteId, { tamanho: "P", quantidade: 0 }, null);
        await service.adicionarTamanho(produtoId, varianteId, { tamanho: "M", quantidade: 0 }, null);
        await service.adicionarTamanho(produtoId, varianteId, { tamanho: "G", quantidade: 2 }, null);
        const antes = await tamanhosNoBanco(produtoId, varianteId);
        const ledgerAntes = await ledgerDoProduto(produtoId);

        const erro = await erroDaOperacao(service.removerVariante(produtoId, varianteId));
        expect(erro).toBeInstanceOf(ApiException);
        expect((erro as ApiException).getStatus()).toBe(422);
        expect(erro).toMatchObject({ code: "VALIDATION_ERROR", errors: [{ field: "varianteId" }] });
        expect((erro as ApiException).message).toContain("Zere o estoque de todos os tamanhos");

        expect(await tamanhosNoBanco(produtoId, varianteId)).toEqual(antes);
        expect((await service.obterPorId(produtoId)).variantes.some((v) => String(v._id) === varianteId)).toBe(true);
        expect(await ledgerDoProduto(produtoId)).toEqual(ledgerAntes);
      });

      it("(2) vários tamanhos, todos com saldo zero: a remoção continua permitida", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("RV2");
        for (const tamanho of ["P", "M", "G"]) await service.adicionarTamanho(produtoId, varianteId, { tamanho, quantidade: 0 }, null);
        await service.removerVariante(produtoId, varianteId);
        const produto = await service.obterPorId(produtoId);
        expect(produto.variantes.some((v) => String(v._id) === varianteId)).toBe(false);
        expect(produto.quantidadeTotal).toBe(0);
      });

      it("variante sem nenhum tamanho continua removível", async () => {
        const { produtoId, varianteId } = await produtoComVarianteVazia("RV3");
        await service.removerVariante(produtoId, varianteId);
        expect((await service.obterPorId(produtoId)).variantes).toHaveLength(0);
      });
    });
  });
});
