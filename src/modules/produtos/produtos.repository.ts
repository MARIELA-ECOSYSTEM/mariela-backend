import { Injectable, type OnModuleInit } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Error as MongooseErrors, isValidObjectId, type ClientSession, type Model, type PipelineStage, type Types } from "mongoose";
import { ApiException } from "../../common/exceptions/api.exception.js";
import type { ApiFacets, FacetOption } from "../../common/types/api-response.interface.js";
import { APTOS_EXCLUSAO, COM_ESTOQUE, EH_NOVIDADE, EM_PROMOCAO, FACETAS_PRODUTO, SEM_ESTOQUE, SEM_NOVIDADE, SEM_PROMOCAO } from "./produtos.constants.js";
import { combinarFiltros, condicaoAptosExclusao, filtroSempreAtivo, type SelecaoFacetas } from "./produtos-filtros.util.js";
import type { DadosCriarProduto, DadosNovaVariante } from "./produtos.types.js";
import { Produto, type ProdutoDocument } from "./schemas/produto.schema.js";

export interface ListarProdutosParams {
  busca?: string;
  ordenarPor: "nome" | "codProduto" | "precoVenda" | "quantidadeTotal" | "criadoEm";
  ordem: "asc" | "desc";
  selecao: SelecaoFacetas;
  page: number;
  limit: number;
  /** Etapa 20.01A — `false` devolve TODOS os itens que casam o filtro, sem `$skip`/`$limit`. Default `true` (comportamento inalterado). */
  paginar?: boolean;
}

export interface ListaProdutosResultado {
  itens: ProdutoDocument[];
  total: number;
  facets: ApiFacets;
}

/** Ordem de rótulos fixos de cada faceta booleana — mantém a saída estável mesmo com contagem zero. */
const ROTULOS_ESTOQUE = [COM_ESTOQUE, SEM_ESTOQUE];
const ROTULOS_PROMOCAO = [EM_PROMOCAO, SEM_PROMOCAO];
const ROTULOS_NOVIDADE = [EH_NOVIDADE, SEM_NOVIDADE];

@Injectable()
export class ProdutosRepository implements OnModuleInit {
  constructor(@InjectModel(Produto.name) private readonly produtoModel: Model<ProdutoDocument>) {}

  /**
   * Fase 8.1 (DT-02) — a idempotência da criação depende do índice único parcial de `idempotencyKey`. Aguarda a
   * criação dos índices do model no boot (o mesmo `init()` que o Mongoose já dispara sozinho — aqui só é ESPERADO),
   * para que nenhuma criação com chave rode antes de o índice existir. Mesmo padrão de `EstoqueService.onModuleInit`.
   */
  async onModuleInit(): Promise<void> {
    await this.produtoModel.init();
  }

  /** Fase 8.1 — `sessao` opcional: a criação com `idempotencyKey` grava dentro da transação de quem chama. */
  async criar(dados: DadosCriarProduto, sessao?: ClientSession): Promise<ProdutoDocument> {
    if (!sessao) return this.produtoModel.create(dados);
    const [produto] = await this.produtoModel.create([dados], { session: sessao });
    return produto!;
  }

  /**
   * Aquisições (spec v3, seção 12.5; ajuste A-2) — recria o cadastro operacional de um produto excluído fisicamente,
   * com o MESMO `_id` (aquisição, vendas e ledger voltam a apontar para ele sem nenhuma atualização em massa). Na
   * transação da devolução.
   */
  async reconstruir(dados: Record<string, unknown>, sessao: ClientSession): Promise<ProdutoDocument> {
    const [produto] = await this.produtoModel.create([dados], { session: sessao });
    return produto!;
  }

  /**
   * Fase 8.1 (DT-02) — produto criado com a `idempotencyKey`, INCLUSIVE se já foi excluído (soft delete): a chave
   * continua pertencendo a ele. `null` se a chave nunca foi usada.
   */
  async encontrarPorChaveDeIdempotencia(idempotencyKey: string): Promise<ProdutoDocument | null> {
    return this.produtoModel.findOne({ idempotencyKey }).exec();
  }

  /** Fase 60.4.3.4.15 — `sessao` opcional: dentro de uma transação a leitura usa o snapshot dela. */
  async encontrarPorId(id: string, sessao?: ClientSession): Promise<ProdutoDocument | null> {
    if (!isValidObjectId(id)) return null;
    return this.produtoModel.findOne({ _id: id }).session(sessao ?? null).exec();
  }

  /** Aquisições — produtos existentes entre os ids informados (os excluídos simplesmente não voltam). */
  async listarPorIds(ids: readonly (string | Types.ObjectId)[]): Promise<ProdutoDocument[]> {
    const validos = ids.map(String).filter((id) => isValidObjectId(id));
    if (validos.length === 0) return [];
    return this.produtoModel.find({ _id: { $in: validos } }).exec();
  }

  async encontrarPorIdOuFalhar(id: string, sessao?: ClientSession): Promise<ProdutoDocument> {
    const produto = sessao ? await this.encontrarPorId(id, sessao) : await this.encontrarPorId(id);
    if (!produto) throw ApiException.notFound("Produto não encontrado.");
    return produto;
  }

  /**
   * Adiciona uma variante de forma atômica: o filtro `"variantes.corNormalizada": { $ne }`
   * faz parte da MESMA operação `findOneAndUpdate` que insere a variante — não
   * existe janela de tempo entre "verificar duplicidade" e "gravar" onde uma
   * segunda requisição concorrente pudesse inserir a mesma cor. Se nenhum
   * documento casar o filtro, o retorno é `null` (produto não existe, já foi
   * excluído, ou a cor já está cadastrada — o service decide qual).
   */
  async adicionarVarianteAtomico(produtoId: string, variante: DadosNovaVariante, sessao?: ClientSession): Promise<ProdutoDocument | null> {
    if (!isValidObjectId(produtoId)) return null;
    return this.produtoModel
      .findOneAndUpdate(
        { _id: produtoId, "variantes.corNormalizada": { $ne: variante.corNormalizada } },
        { $push: { variantes: variante } },
        { returnDocument: "after" },
      )
      .session(sessao ?? null)
      .exec();
  }

  /**
   * Aplica `mutar` sobre o documento e salva, usando o versionamento
   * otimista padrão do Mongoose (`__v`) como proteção de concorrência: se o
   * documento foi alterado por outra requisição entre a leitura e a gravação,
   * `save()` rejeita com `VersionError` e a operação é refeita do zero (nova
   * leitura, nova aplicação de `mutar`) — nunca sobrescreve um estado que não
   * viu. Cobre edição de variante, tamanhos e entrada/saída de estoque.
   *
   * Fase 56.3.1 — se TODAS as tentativas terminarem em `VersionError`, a
   * operação termina com o conflito de negócio abaixo (HTTP 409), nunca com o
   * `VersionError` cru (que o filtro global transformava em HTTP 500).
   * Qualquer outro erro continua sendo relançado na hora, sem retentativa.
   *
   * Fase 60.4.3.4.15 (F04) — com `sessao` (dentro de `executarEmTransacao`): UMA leitura e UMA gravação na sessão,
   * sem laço interno e sem capturar nada. Um `VersionError` ou `WriteConflict` sobe para o executor da transação, que
   * repete a transação INTEIRA — repetir só esta gravação dentro de uma transação já abortada no servidor é inválido.
   */
  async salvarComRetentativa(
    id: string,
    mutar: (produto: ProdutoDocument) => void,
    tentativas = 3,
    sessao?: ClientSession,
  ): Promise<ProdutoDocument> {
    if (sessao) {
      const produto = await this.encontrarPorIdOuFalhar(id, sessao);
      mutar(produto);
      return produto.save({ session: sessao });
    }
    for (let tentativa = 1; tentativa <= tentativas; tentativa += 1) {
      const produto = await this.encontrarPorIdOuFalhar(id);
      mutar(produto);
      try {
        return await produto.save();
      } catch (erro) {
        if (!(erro instanceof MongooseErrors.VersionError)) throw erro;
      }
    }
    // Todas as tentativas perderam a corrida de versão: nada foi gravado.
    throw ApiException.conflict(
      "Não foi possível salvar as alterações: o produto foi modificado por outra operação simultânea. Tente novamente.",
    );
  }

  async listarComFacetas(params: ListarProdutosParams): Promise<ListaProdutosResultado> {
    const base = filtroSempreAtivo(params.busca);
    const filtroCompleto = combinarFiltros(base, params.selecao);

    const campoOrdenacao = params.ordenarPor === "precoVenda" ? "precoEfetivoOrdenacao" : params.ordenarPor;
    const direcao = params.ordem === "desc" ? -1 : 1;
    const skip = (params.page - 1) * params.limit;
    const paginar = params.paginar ?? true;

    /** Estágios de corte de página — omitidos quando `paginar` é `false` (Etapa 20.01A: contrato legado sem truncar). */
    const estagiosDePaginacao: PipelineStage.FacetPipelineStage[] = paginar
      ? [{ $skip: skip }, { $limit: params.limit }]
      : [];

    const pipeline: PipelineStage[] = [
      { $match: base },
      {
        // ATENÇÃO: esta regra PRECISA existir aqui, dentro do pipeline do Mongo (a ordenação por preço roda no banco,
        // antes da paginação), então não dá para chamar `precoEfetivo()` daqui. A fonte de verdade da regra é
        // `precoEfetivo()` em `utils/precos.util.ts`: se ela mudar, atualize as DUAS ao mesmo tempo, senão a
        // ordenação por preço passa a divergir do preço realmente cobrado/exibido.
        $addFields: {
          precoEfetivoOrdenacao: {
            $cond: [
              { $and: ["$ehPromocao", { $gt: ["$precoPromocional", 0] }] },
              "$precoPromocional",
              "$precoVenda",
            ],
          },
        },
      },
      {
        $facet: {
          categorias: [
            { $match: combinarFiltros(base, params.selecao, FACETAS_PRODUTO.categorias) },
            { $group: { _id: "$categoria", count: { $sum: 1 } } },
          ],
          colecoes: [
            { $match: combinarFiltros(base, params.selecao, FACETAS_PRODUTO.colecoes) },
            { $match: { colecaoId: { $ne: null } } },
            { $group: { _id: "$colecaoId", count: { $sum: 1 } } },
          ],
          campanhas: [
            { $match: combinarFiltros(base, params.selecao, FACETAS_PRODUTO.campanhas) },
            { $match: { campanhaId: { $ne: null } } },
            { $group: { _id: "$campanhaId", count: { $sum: 1 } } },
          ],
          fornecedores: [
            { $match: combinarFiltros(base, params.selecao, FACETAS_PRODUTO.fornecedores) },
            { $match: { fornecedorId: { $ne: null } } },
            { $group: { _id: "$fornecedorId", count: { $sum: 1 } } },
          ],
          estoque: [
            { $match: combinarFiltros(base, params.selecao, FACETAS_PRODUTO.estoque) },
            {
              $group: {
                _id: { $cond: [{ $gt: ["$quantidadeTotal", 0] }, COM_ESTOQUE, SEM_ESTOQUE] },
                count: { $sum: 1 },
              },
            },
          ],
          aptos: [{ $match: { $and: [combinarFiltros(base, params.selecao, FACETAS_PRODUTO.estoque), condicaoAptosExclusao()] } }, { $count: "count" }],
          promocao: [
            { $match: combinarFiltros(base, params.selecao, FACETAS_PRODUTO.promocao) },
            {
              $group: {
                _id: { $cond: ["$ehPromocao", EM_PROMOCAO, SEM_PROMOCAO] },
                count: { $sum: 1 },
              },
            },
          ],
          novidade: [
            { $match: combinarFiltros(base, params.selecao, FACETAS_PRODUTO.novidade) },
            {
              $group: {
                _id: { $cond: ["$ehNovidade", EH_NOVIDADE, SEM_NOVIDADE] },
                count: { $sum: 1 },
              },
            },
          ],
          total: [{ $match: filtroCompleto }, { $count: "valor" }],
          pagina: [
            { $match: filtroCompleto },
            { $sort: { [campoOrdenacao]: direcao } },
            ...estagiosDePaginacao,
            // Campo só existe para permitir ordenar pelo preço vigente — nunca deve vazar na resposta pública.
            { $unset: "precoEfetivoOrdenacao" },
          ],
        },
      },
    ];

    const [resultado] = await this.produtoModel.aggregate(pipeline).exec();
    const total = (resultado?.total?.[0]?.valor as number | undefined) ?? 0;

    // Hidrata os documentos da página como instâncias reais do Model (para o
    // `toJSON` do schema — `_id`→`id`, campos ocultos — ser aplicado normalmente).
    const itens = (resultado?.pagina ?? []).map((doc: unknown) => this.produtoModel.hydrate(doc));

    const facets: ApiFacets = {
      [FACETAS_PRODUTO.categorias]: mapearOpcoes(resultado?.categorias),
      [FACETAS_PRODUTO.colecoes]: mapearOpcoes(resultado?.colecoes),
      [FACETAS_PRODUTO.campanhas]: mapearOpcoes(resultado?.campanhas),
      [FACETAS_PRODUTO.fornecedores]: mapearOpcoes(resultado?.fornecedores),
      [FACETAS_PRODUTO.estoque]: [
        ...mapearOpcoesFixas(resultado?.estoque, ROTULOS_ESTOQUE),
        { valor: APTOS_EXCLUSAO, count: (resultado?.aptos?.[0]?.count as number | undefined) ?? 0 },
      ],
      [FACETAS_PRODUTO.promocao]: mapearOpcoesFixas(resultado?.promocao, ROTULOS_PROMOCAO),
      [FACETAS_PRODUTO.novidade]: mapearOpcoesFixas(resultado?.novidade, ROTULOS_NOVIDADE),
    };

    return { itens, total, facets };
  }

  /**
   * Aquisições — EXCLUSÃO FÍSICA (na transação da exclusão): apaga o produto só se ele continua na versão lida e com
   * saldo zero. `false` = outra operação mexeu nele (venda, entrada, edição) — a exclusão é recusada.
   */
  async apagarSeVersaoZerada(produtoId: string, versao: number, sessao: ClientSession): Promise<boolean> {
    const resultado = await this.produtoModel.deleteOne({ _id: produtoId, __v: versao, quantidadeTotal: 0 }).session(sessao).exec();
    return resultado.deletedCount === 1;
  }

  /** Usado pela listagem de Estoque — sem paginação nem facetas, mesma base de filtros simples de hoje. */
  async listarTodosAtivos(filtro: Record<string, unknown> = {}): Promise<ProdutoDocument[]> {
    return this.produtoModel.find({ ...filtro }).exec();
  }
}

interface GrupoAgregado {
  _id: string;
  count: number;
}

function mapearOpcoes(grupos: GrupoAgregado[] | undefined): FacetOption[] {
  return (grupos ?? [])
    .filter((grupo) => grupo._id !== null && grupo._id !== undefined)
    .map((grupo) => ({ valor: grupo._id, count: grupo.count }))
    .sort((a, b) => a.valor.localeCompare(b.valor, "pt-BR"));
}

/** Garante que ambos os rótulos apareçam sempre, mesmo com contagem zero (facetas de 2 valores fixos). */
function mapearOpcoesFixas(grupos: GrupoAgregado[] | undefined, rotulos: string[]): FacetOption[] {
  const porValor = new Map((grupos ?? []).map((grupo) => [grupo._id, grupo.count]));
  return rotulos.map((valor) => ({ valor, count: porValor.get(valor) ?? 0 }));
}
