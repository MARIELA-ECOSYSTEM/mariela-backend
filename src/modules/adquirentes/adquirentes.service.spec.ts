import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken, getModelToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import { Error as MongooseErrors, Types, type Connection, type Model } from "mongoose";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import { erroDe, executarComConflitosDeVersao } from "../../test-utils/conflito-versao.util.js";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { AdquirentesModule } from "./adquirentes.module.js";
import { AdquirentesRepository } from "./adquirentes.repository.js";
import { AdquirentesService } from "./adquirentes.service.js";
import { Adquirente } from "./schemas/adquirente.schema.js";
import type { CriarAdquirenteDto } from "./dto/criar-adquirente.dto.js";
import type { ListarAdquirentesQueryDto } from "./dto/listar-adquirentes-query.dto.js";

// `AdquirentesController` usa `@UseGuards(JwtAuthGuard)`, que injeta
// `JwtService` — só disponível globalmente via `AppModule` de verdade. Este
// teste foca no service, então basta um `JwtModule` local mínimo (mesmo
// padrão de `colecoes.service.spec.ts`).
const JWT_MODULO_DE_TESTE = JwtModule.register({
  global: true,
  secret: "segredo-de-teste",
  signOptions: { expiresIn: "15m" },
});

function payloadAdquirente(sufixo: string, extra: Partial<CriarAdquirenteDto> = {}): CriarAdquirenteDto {
  return {
    nome: `Adquirente Teste ${sufixo}`,
    ...extra,
  };
}

function queryPadrao(extra: Partial<ListarAdquirentesQueryDto> = {}): ListarAdquirentesQueryDto {
  return { page: 1, limit: 20, ...extra };
}

describe("AdquirentesService (integração — MongoDB real)", () => {
  let moduleRef: TestingModule;
  let service: AdquirentesService;
  let connection: Connection;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [mongooseModuloDeTeste(), JWT_MODULO_DE_TESTE, AdquirentesModule],
    }).compile();
    service = moduleRef.get(AdquirentesService);
    connection = moduleRef.get(getConnectionToken());
  });

  afterAll(async () => {
    await connection.collection("adquirentes").deleteMany({});
    await moduleRef.close();
  });

  describe("criação", () => {
    it("cria uma adquirente válida", async () => {
      const criada = await service.criar(payloadAdquirente("Criação Básica"));
      expect(criada.id).toBeTruthy();
      expect(criada.nome).toBe("Adquirente Teste Criação Básica");
      expect(criada.ativo).toBe(true);
      expect(criada.observacao).toBeNull();
      expect(criada.tabelaTarifas).toEqual([]);
      expect(criada.excluidoEm).toBeNull();
    });

    it("aplica trim no nome", async () => {
      const criada = await service.criar(payloadAdquirente("Trim", { nome: "  Adquirente Trim  " }));
      expect(criada.nome).toBe("Adquirente Trim");
    });

    it("rejeita nome duplicado (exato)", async () => {
      await service.criar(payloadAdquirente("Duplicada"));
      await expect(service.criar(payloadAdquirente("Duplicada"))).rejects.toBeInstanceOf(ApiException);
    });

    it("rejeita nome duplicado ignorando maiúsculas/minúsculas", async () => {
      await service.criar(payloadAdquirente("CaseInsensitive", { nome: "Cielo Teste XYZ" }));
      await expect(service.criar(payloadAdquirente("x", { nome: "cielo teste xyz" }))).rejects.toBeInstanceOf(ApiException);
      await expect(service.criar(payloadAdquirente("x", { nome: "CIELO TESTE XYZ" }))).rejects.toBeInstanceOf(ApiException);
    });

    it("Etapa 18.19 — 15 criações concorrentes com o MESMO nome: só uma vence, as demais recebem 409 (nunca um erro cru do Mongo)", async () => {
      const nome = "Adquirente Corrida Concorrente";
      const resultados = await Promise.allSettled(
        Array.from({ length: 15 }, (_, i) => service.criar(payloadAdquirente(`corrida-${i}`, { nome }))),
      );
      const sucesso = resultados.filter((r) => r.status === "fulfilled");
      const falhas = resultados.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(sucesso).toHaveLength(1);
      expect(falhas).toHaveLength(14);
      for (const f of falhas) {
        expect(f.reason).toBeInstanceOf(ApiException);
      }
    });

    it("Etapa 18.19 — duas atualizações concorrentes de adquirentes DIFERENTES para o MESMO nome novo: só uma vence, a outra recebe 409", async () => {
      const a = await service.criar(payloadAdquirente("renomear-a"));
      const b = await service.criar(payloadAdquirente("renomear-b"));
      const nomeNovo = "Adquirente Nome Novo Disputado";

      const resultados = await Promise.allSettled([
        service.atualizar(a.id, { nome: nomeNovo }),
        service.atualizar(b.id, { nome: nomeNovo }),
      ]);
      const sucesso = resultados.filter((r) => r.status === "fulfilled");
      const falhas = resultados.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(sucesso).toHaveLength(1);
      expect(falhas).toHaveLength(1);
      expect(falhas[0]?.reason).toBeInstanceOf(ApiException);
    });

    it("permite cadastrar sem tabela de tarifas e configurar depois", async () => {
      const criada = await service.criar(payloadAdquirente("Sem Tarifa"));
      expect(criada.tabelaTarifas).toEqual([]);
      const atualizada = await service.atualizar(
        criada.id,
        { tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.5 }] },
      );
      expect(atualizada.tabelaTarifas).toHaveLength(1);
    });
  });

  describe("tarifas", () => {
    it("permite débito 1x", async () => {
      const criada = await service.criar(
        payloadAdquirente("Debito1x", { tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.99 }] }),
      );
      expect(criada.tabelaTarifas[0]).toMatchObject({ modalidade: "debito", parcelas: 1, percentual: 1.99 });
    });

    it("rejeita débito com 2x", async () => {
      await expect(
        service.criar(
          payloadAdquirente("Debito2x", { tabelaTarifas: [{ modalidade: "debito", parcelas: 2, percentual: 1.99 }] }),
        ),
      ).rejects.toBeInstanceOf(ApiException);
    });

    it("permite crédito de 1x", async () => {
      const criada = await service.criar(
        payloadAdquirente("Credito1x", { tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.49 }] }),
      );
      expect(criada.tabelaTarifas).toHaveLength(1);
    });

    it("Item 4 — crédito vai até 12x: 12x aceito, 13x recusado (service, além do DTO)", async () => {
      const criada = await service.criar(
        payloadAdquirente("Credito12x", { tabelaTarifas: [{ modalidade: "credito", parcelas: 12, percentual: 12 }] }),
      );
      expect(criada.tabelaTarifas).toHaveLength(1);
      await expect(
        service.criar(payloadAdquirente("Credito13x", { tabelaTarifas: [{ modalidade: "credito", parcelas: 13, percentual: 12 }] })),
      ).rejects.toBeInstanceOf(ApiException);
    });

    it("aceita diferentes tarifas para diferentes parcelas", async () => {
      const criada = await service.criar(
        payloadAdquirente("VariasParcelas", {
          tabelaTarifas: [
            { modalidade: "debito", parcelas: 1, percentual: 1.99 },
            { modalidade: "credito", parcelas: 1, percentual: 3.49 },
            { modalidade: "credito", parcelas: 2, percentual: 4.49 },
            { modalidade: "credito", parcelas: 6, percentual: 5.99 },
          ],
        }),
      );
      expect(criada.tabelaTarifas).toHaveLength(4);
    });

    it("rejeita duplicidade de modalidade + parcelas", async () => {
      await expect(
        service.criar(
          payloadAdquirente("DuplicidadeTarifa", {
            tabelaTarifas: [
              { modalidade: "credito", parcelas: 6, percentual: 5 },
              { modalidade: "credito", parcelas: 6, percentual: 6 },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(ApiException);
    });
  });

  describe("Item 4 — bandeiras, tarifa padrão, PIX e versão da tabela", () => {
    it("tarifa padrão + específicas das cinco bandeiras na mesma modalidade/parcelas; padrão e bandeira repetidas são recusadas", async () => {
      const bandeiras = ["VISA", "MASTERCARD", "ELO", "HIPERCARD", "AMERICAN_EXPRESS"] as const;
      const criada = await service.criar(
        payloadAdquirente("Bandeiras", {
          tabelaTarifas: [
            { modalidade: "credito", parcelas: 2, percentual: 4 },
            ...bandeiras.map((bandeira, i) => ({ modalidade: "credito" as const, bandeira, parcelas: 2, percentual: 4.1 + i / 10 })),
          ],
        }),
      );
      expect(criada.tabelaTarifas).toHaveLength(6);
      expect(criada.tabelaTarifas.find((t) => t.bandeira === null)).toMatchObject({ percentual: 4 });
      expect(criada.tabelaTarifas.find((t) => t.bandeira === "ELO")).toMatchObject({ percentual: 4.3 });

      for (const repetida of [
        [{ modalidade: "debito" as const, parcelas: 1, percentual: 1 }, { modalidade: "debito" as const, bandeira: null, parcelas: 1, percentual: 2 }],
        [{ modalidade: "debito" as const, bandeira: "VISA" as const, parcelas: 1, percentual: 1 }, { modalidade: "debito" as const, bandeira: "VISA" as const, parcelas: 1, percentual: 2 }],
      ]) {
        await expect(service.criar(payloadAdquirente(`Rep${Math.random()}`, { tabelaTarifas: repetida }))).rejects.toBeInstanceOf(ApiException);
      }
    });

    it("PIX: padrão ISENTO; PERCENTUAL e FIXO exclusivos; resíduo do outro tipo é recusado", async () => {
      const isenta = await service.criar(payloadAdquirente("PixPadrao"));
      expect(isenta.pix).toEqual({ tipo: "ISENTO", percentual: null, valorFixo: null });

      const percentual = await service.criar(payloadAdquirente("PixPercentual", { pix: { tipo: "PERCENTUAL", percentual: 0.99 } }));
      expect(percentual.pix).toEqual({ tipo: "PERCENTUAL", percentual: 0.99, valorFixo: null });
      const fixo = await service.criar(payloadAdquirente("PixFixo", { pix: { tipo: "FIXO", valorFixo: 0.5 } }));
      expect(fixo.pix).toEqual({ tipo: "FIXO", percentual: null, valorFixo: 0.5 });

      for (const pix of [
        { tipo: "ISENTO" as const, percentual: 0 },
        { tipo: "ISENTO" as const, valorFixo: 1 },
        { tipo: "PERCENTUAL" as const, percentual: 1, valorFixo: 0.5 },
        { tipo: "PERCENTUAL" as const },
        { tipo: "FIXO" as const, valorFixo: 0.5, percentual: 1 },
        { tipo: "FIXO" as const },
      ]) {
        await expect(service.criar(payloadAdquirente(`PixInvalido${Math.random()}`, { pix }))).rejects.toBeInstanceOf(ApiException);
      }
    });

    it("versão: nasce 1; salvar a mesma configuração NÃO gera versão; mudar tarifa ou PIX incrementa e registra a data", async () => {
      const tabela = [{ modalidade: "credito" as const, parcelas: 1, percentual: 3 }];
      const criada = await service.criar(payloadAdquirente("Versao", { tabelaTarifas: tabela }));
      expect(criada.versaoTabela).toBe(1);
      expect(criada.tabelaAtualizadaEm).toBeInstanceOf(Date);

      const mesma = await service.atualizar(criada.id, { tabelaTarifas: tabela, pix: { tipo: "ISENTO" }, observacao: "só a observação" });
      expect(mesma.versaoTabela).toBe(1);

      const novaTarifa = await service.atualizar(criada.id, { tabelaTarifas: [{ modalidade: "credito", parcelas: 1, percentual: 3.5 }] });
      expect(novaTarifa.versaoTabela).toBe(2);
      expect(new Date(novaTarifa.tabelaAtualizadaEm!).getTime()).toBeGreaterThanOrEqual(new Date(criada.tabelaAtualizadaEm!).getTime());

      const novoPix = await service.atualizar(criada.id, { pix: { tipo: "FIXO", valorFixo: 0.5 } });
      expect(novoPix.versaoTabela).toBe(3);
      expect(novoPix.tabelaTarifas).toEqual([expect.objectContaining({ percentual: 3.5 })]);
    });

    it("documento anterior ao Item 4 (sem bandeira, PIX e versão): lido como padrão, ISENTO e versão 1", async () => {
      const criada = await service.criar(payloadAdquirente("Antiga", { tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1.5 }] }));
      await connection
        .collection("adquirentes")
        .updateOne({ _id: new Types.ObjectId(criada.id) }, { $unset: { pix: "", versaoTabela: "", tabelaAtualizadaEm: "", "tabelaTarifas.$[].bandeira": "" } });
      const lida = await service.obterPorId(criada.id);
      expect(lida.tabelaTarifas[0]).toMatchObject({ modalidade: "debito", bandeira: null, percentual: 1.5 });
      expect(lida.pix).toEqual({ tipo: "ISENTO", percentual: null, valorFixo: null });
      expect(lida.versaoTabela).toBe(1);
      expect(lida.tabelaAtualizadaEm).toBeNull();
    });
  });

  describe("Item 4 — limites definitivos também no schema", () => {
    it("o documento recusa crédito acima de 12x e percentual acima de 100% (mesmo fora do DTO)", () => {
      const modelo = moduleRef.get<Model<Adquirente>>(getModelToken(Adquirente.name));
      const doc = (tarifa: Record<string, unknown>) => new modelo({ nome: "Schema", tabelaTarifas: [tarifa] });
      const erroEm = (tarifa: Record<string, unknown>, campo: string) => doc(tarifa).validateSync()?.errors?.[`tabelaTarifas.0.${campo}`];
      expect(erroEm({ modalidade: "credito", parcelas: 12, percentual: 100 }, "parcelas")).toBeUndefined();
      expect(erroEm({ modalidade: "credito", parcelas: 12, percentual: 100 }, "percentual")).toBeUndefined();
      expect(erroEm({ modalidade: "credito", parcelas: 13, percentual: 5 }, "parcelas")).toBeDefined();
      expect(erroEm({ modalidade: "credito", parcelas: 3, percentual: 100.01 }, "percentual")).toBeDefined();
    });
  });

  describe("atualização", () => {
    it("atualiza nome", async () => {
      const criada = await service.criar(payloadAdquirente("AtualizarNome"));
      const atualizada = await service.atualizar(criada.id, { nome: "Nome Atualizado XYZ" });
      expect(atualizada.nome).toBe("Nome Atualizado XYZ");
    });

    it("atualiza observação", async () => {
      const criada = await service.criar(payloadAdquirente("AtualizarObs"));
      const atualizada = await service.atualizar(criada.id, { observacao: "Recebimento D+1" });
      expect(atualizada.observacao).toBe("Recebimento D+1");
    });

    it("atualiza ativo", async () => {
      const criada = await service.criar(payloadAdquirente("AtualizarAtivo"));
      const atualizada = await service.atualizar(criada.id, { ativo: false });
      expect(atualizada.ativo).toBe(false);
    });

    it("substitui a tabela de tarifas inteira", async () => {
      const criada = await service.criar(
        payloadAdquirente("SubstituirTarifas", {
          tabelaTarifas: [{ modalidade: "debito", parcelas: 1, percentual: 1 }],
        }),
      );
      const atualizada = await service.atualizar(
        criada.id,
        { tabelaTarifas: [{ modalidade: "credito", parcelas: 3, percentual: 4.99 }] },
      );
      expect(atualizada.tabelaTarifas).toHaveLength(1);
      expect(atualizada.tabelaTarifas[0]).toMatchObject({ modalidade: "credito", parcelas: 3, percentual: 4.99 });
    });

    it("revalida a tabela inteira durante a atualização (rejeita débito 2x mesmo em PATCH)", async () => {
      const criada = await service.criar(payloadAdquirente("RevalidarPatch"));
      await expect(
        service.atualizar(criada.id, { tabelaTarifas: [{ modalidade: "debito", parcelas: 3, percentual: 1 }] }),
      ).rejects.toBeInstanceOf(ApiException);
    });

    it("não altera nome ao atualizar só outro campo (PATCH genuinamente parcial)", async () => {
      const criada = await service.criar(payloadAdquirente("PatchParcial"));
      const atualizada = await service.atualizar(criada.id, { ativo: false });
      expect(atualizada.nome).toBe(criada.nome);
    });
  });

  describe("soft delete", () => {
    it("exclui sem apagar fisicamente (documento continua existindo no Mongo)", async () => {
      const criada = await service.criar(payloadAdquirente("SoftDelete"));
      await service.excluir(criada.id);
      const bruto = await connection.collection("adquirentes").findOne({ _id: new (await import("mongoose")).Types.ObjectId(criada.id) });
      expect(bruto).not.toBeNull();
      expect(bruto?.["excluidoEm"]).not.toBeNull();
    });

    it("adquirente excluída não aparece na listagem normal", async () => {
      const criada = await service.criar(payloadAdquirente("SoftDeleteListagem"));
      await service.excluir(criada.id);
      const resultado = await service.listar(queryPadrao({ busca: criada.nome }));
      expect(resultado.data).toHaveLength(0);
    });

    it("adquirente excluída não pode ser utilizada futuramente (obterPorId lança 404)", async () => {
      const criada = await service.criar(payloadAdquirente("SoftDeleteUso"));
      await service.excluir(criada.id);
      await expect(service.obterPorId(criada.id)).rejects.toBeInstanceOf(ApiException);
    });

    it("não permite excluir uma adquirente já excluída (segunda exclusão falha)", async () => {
      const criada = await service.criar(payloadAdquirente("SoftDeleteDuplicado"));
      await service.excluir(criada.id);
      await expect(service.excluir(criada.id)).rejects.toBeInstanceOf(ApiException);
    });

    it("libera o nome para reuso após exclusão", async () => {
      const criada = await service.criar(payloadAdquirente("ReusoNome", { nome: "Adquirente Reusável XYZ" }));
      await service.excluir(criada.id);
      const recriada = await service.criar(payloadAdquirente("ReusoNome2", { nome: "Adquirente Reusável XYZ" }));
      expect(recriada.id).not.toBe(criada.id);
    });
  });

  describe("listagem", () => {
    it("pagina os resultados", async () => {
      for (let indice = 0; indice < 3; indice += 1) {
        await service.criar(payloadAdquirente(`Paginacao${indice}`, { nome: `Adquirente Paginação ${indice} XYZ` }));
      }
      const pagina1 = await service.listar(queryPadrao({ busca: "Adquirente Paginação", limit: 2, page: 1 }));
      expect(pagina1.data).toHaveLength(2);
      expect(pagina1.meta.total).toBe(3);
      const pagina2 = await service.listar(queryPadrao({ busca: "Adquirente Paginação", limit: 2, page: 2 }));
      expect(pagina2.data).toHaveLength(1);
    });
  });

  /**
   * Fase 56.3.2 — esgotamento das tentativas de
   * `AdquirentesRepository.salvarComRetentativa` (mesmo comportamento da Fase
   * 56.3.1 em Produtos). Conflitos de versão reais: durante cada pausa, um
   * `atualizar` concorrente grava outra observação e avança o `__v`.
   */
  describe("conflito de versão no salvarComRetentativa (Fase 56.3.2)", () => {
    const MENSAGEM_CONFLITO = "Não foi possível salvar as alterações: a adquirente foi modificada por outra operação simultânea. Tente novamente.";
    let repositorio: AdquirentesRepository;

    beforeAll(() => {
      repositorio = moduleRef.get(AdquirentesRepository);
    });

    function atualizarComConflitos(id: string, conflitos: number) {
      return executarComConflitosDeVersao(
        repositorio,
        conflitos,
        () => service.atualizar(id, { observacao: "Operação A" }),
        (indice) => service.atualizar(id, { observacao: `Concorrente ${indice + 1}` }),
      );
    }

    async function removerFixture(id: string) {
      await connection.collection("adquirentes").deleteOne({ _id: new Types.ObjectId(id) });
    }

    it("A. 1 conflito e depois sucesso: exatamente 2 tentativas, alteração persistida", async () => {
      const { id } = await service.criar(payloadAdquirente("Conflito A"));
      try {
        const { resultado, tentativas } = await atualizarComConflitos(id, 1);
        expect(resultado.ok).toBe(true);
        expect(tentativas).toBe(2);
        expect((await service.obterPorId(id)).observacao).toBe("Operação A");
      } finally {
        await removerFixture(id);
      }
    });

    it("B. 3 conflitos: 409 CONFLICT com a mensagem do domínio, 3 tentativas, nada da operação gravado", async () => {
      const { id } = await service.criar(payloadAdquirente("Conflito B"));
      try {
        const { resultado, tentativas } = await atualizarComConflitos(id, 3);
        expect(resultado.ok).toBe(false);
        const erro = erroDe(resultado);
        expect(erro).not.toBeInstanceOf(MongooseErrors.VersionError);
        expect(erro).toBeInstanceOf(ApiException);
        expect(erro).toMatchObject({ code: "CONFLICT", message: MENSAGEM_CONFLITO, errors: [] });
        expect(erro instanceof ApiException ? erro.getStatus() : null).toBe(409);
        expect(tentativas).toBe(3);
        expect((await service.obterPorId(id)).observacao).toBe("Concorrente 3"); // só as escritas concorrentes
      } finally {
        await removerFixture(id);
      }
    });

    it("C. erro de validação do schema no save() não vira 409 nem é retentado", async () => {
      const { id } = await service.criar(payloadAdquirente("Conflito C"));
      try {
        const { resultado, tentativas } = await executarComConflitosDeVersao(
          repositorio,
          0,
          // `nome` acima do `maxlength: 120` do schema → `ValidationError` no save().
          () => repositorio.salvarComRetentativa(id, (documento) => { documento.nome = "X".repeat(121); }),
          async () => undefined,
        );
        expect(resultado.ok).toBe(false);
        expect(erroDe(resultado)).toBeInstanceOf(MongooseErrors.ValidationError);
        expect(erroDe(resultado)).not.toBeInstanceOf(ApiException);
        expect(tentativas).toBe(1);
        expect((await service.obterPorId(id)).nome).toBe("Adquirente Teste Conflito C");
      } finally {
        await removerFixture(id);
      }
    });
  });
});
