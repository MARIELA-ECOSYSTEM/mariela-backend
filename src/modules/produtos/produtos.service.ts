import { forwardRef, HttpStatus, Inject, Injectable } from "@nestjs/common";
import { InjectConnection, InjectModel } from "@nestjs/mongoose";
import type { ClientSession, Connection, Model, Types } from "mongoose";
import { ERROR_CODES } from "../../common/constants/error-codes.constant.js";
import { ApiException } from "../../common/exceptions/api.exception.js";
import { executarEmTransacao } from "../../database/transacao.util.js";
import { registrarMovimentacaoEstoque } from "../estoque/registrar-movimentacao-estoque.js";
import { MovimentacaoEstoque, type MovimentacaoEstoqueDocument } from "../estoque/schemas/movimentacao-estoque.schema.js";
import type { ApiFacets, ApiMeta } from "../../common/types/api-response.interface.js";
import { CampanhasRepository } from "../campanhas/campanhas.repository.js";
import { ColecoesRepository } from "../colecoes/colecoes.repository.js";
import { ConfiguracoesRepository } from "../configuracoes/configuracoes.repository.js";
import { FornecedoresRepository } from "../fornecedores/fornecedores.repository.js";
import { CHAVE_SEQUENCIA_PRODUTO, DIGITOS_CODIGO_PRODUTO, PREFIXO_CODIGO_PRODUTO } from "./produtos.constants.js";
import { SequenciasService } from "../sequencias/sequencias.service.js";
import type { AdicionarTamanhoDto } from "./dto/adicionar-tamanho.dto.js";
import type { AdicionarTamanhosLoteDto } from "./dto/adicionar-tamanhos-lote.dto.js";
import type { AtualizarProdutoDto } from "./dto/atualizar-produto.dto.js";
import type { AtualizarVarianteDto } from "./dto/atualizar-variante.dto.js";
import type { CriarProdutoDto } from "./dto/criar-produto.dto.js";
import type { CriarVarianteDto } from "./dto/criar-variante.dto.js";
import type { DefinirNovidadeDto } from "./dto/definir-novidade.dto.js";
import type { DefinirPromocaoDto } from "./dto/definir-promocao.dto.js";
import type { ListarProdutosQueryDto } from "./dto/listar-produtos-query.dto.js";
import { conflitoTamanhoUnico, formatarCodigoVariante, normalizarCategoria, normalizarCor, normalizarSegmentoCodigo, normalizarTamanho } from "./utils/normalizacao.util.js";
import { arredondarMoeda, calcularMargem, precoEfetivo } from "./utils/precos.util.js";
import { ProdutosRepository } from "./produtos.repository.js";
import type { DadosNovaVariante, VarianteSubdocumento } from "./produtos.types.js";
import { EventoProduto, type EventoProdutoDocument } from "./schemas/evento-produto.schema.js";
import type { ProdutoDocument } from "./schemas/produto.schema.js";
import type { VarianteDocument } from "./schemas/variante.schema.js";
import type { SelecaoFacetas } from "./produtos-filtros.util.js";

export interface ResultadoListaProdutos {
  data: ProdutoDocument[];
  meta: ApiMeta;
  facets: ApiFacets;
}

@Injectable()
export class ProdutosService {
  constructor(
    private readonly produtosRepository: ProdutosRepository,
    private readonly sequenciasService: SequenciasService,
    @InjectModel(EventoProduto.name) private readonly eventoModel: Model<EventoProdutoDocument>,
    // Etapa 10.23 — correção 6.10: injeção via `forwardRef` (ver
    // `produtos.module.ts`) — dependência circular genuína entre módulos,
    // resolvida da forma padrão do NestJS, nunca acesso direto ao Mongoose
    // dessas 3 entidades (sempre pelo Repository que já é a autoridade de
    // cada uma, mesmo princípio já estabelecido no resto do projeto).
    @Inject(forwardRef(() => FornecedoresRepository)) private readonly fornecedoresRepository: FornecedoresRepository,
    @Inject(forwardRef(() => ColecoesRepository)) private readonly colecoesRepository: ColecoesRepository,
    @Inject(forwardRef(() => CampanhasRepository)) private readonly campanhasRepository: CampanhasRepository,
    // Fase 54.2 — autoridade para validar se uma cor/tamanho usado por uma
    // variante existe em `configuracoes.cores`/`configuracoes.tamanhos`.
    @Inject(forwardRef(() => ConfiguracoesRepository)) private readonly configuracoesRepository: ConfiguracoesRepository,
    // Fase 22.3 — ledger do saldo inicial de um tamanho, gravado na mesma transação do saldo.
    @InjectModel(MovimentacaoEstoque.name) private readonly movimentacaoModel: Model<MovimentacaoEstoqueDocument>,
    @InjectConnection() private readonly conexao: Connection,
  ) {}

  /**
   * Fase 8.1 (DT-02) — `idempotencyKey` OPCIONAL:
   *   - sem chave: comportamento de sempre (cada chamada cria um produto; o código é reservado fora de transação);
   *   - chave já usada com a MESMA assinatura: replay — nada é criado de novo; devolve o produto original (estado atual);
   *   - chave já usada com assinatura DIFERENTE, ou cujo produto já foi excluído: 409 `IDEMPOTENCY_KEY_CONFLICT`;
   *   - chamadas simultâneas com a mesma chave: código e produto são gravados numa transação; o índice único parcial
   *     deixa só uma confirmar, a outra é abortada INTEIRA (inclusive o incremento da sequência — nenhum código fica
   *     queimado) e cai no replay acima.
   * O replay vem antes das validações de referência: repetir um pedido já atendido não pode falhar porque uma coleção,
   * campanha ou categoria mudou depois.
   */
  async criar(dto: CriarProdutoDto, usuarioId: string | null): Promise<ProdutoDocument> {
    const dados = dadosNormalizadosDeCriacao(dto);
    const idempotencyKey = dto.idempotencyKey;
    const assinatura = idempotencyKey ? assinaturaDaCriacao(dados) : undefined;

    if (idempotencyKey && assinatura) {
      const anterior = await this.replayDaCriacao(idempotencyKey, assinatura);
      if (anterior) return anterior;
    }

    await this.validarReferencias({ fornecedorId: dados.fornecedorId, colecaoId: dados.colecaoId, campanhaId: dados.campanhaId });
    // Fase 55.1 — toda criação de produto introduz um vínculo novo com a categoria, igual a cor/tamanho na Fase 54.2.
    await this.validarCategoriaCadastrada(dto.categoria);

    const montar = (codProduto: string) => ({
      codProduto,
      ...dados,
      margemLucro: calcularMargem(dados.precoCusto, precoEfetivo({ precoVenda: dados.precoVenda, ehPromocao: false, precoPromocional: null })),
      ehPromocao: false as const,
      precoPromocional: null,
      quantidadeTotal: 0 as const,
      estoqueZeradoEm: null,
      excluidoEm: null,
      variantes: [] as [],
      midias: [] as [],
    });

    let produto: ProdutoDocument;
    if (!idempotencyKey || !assinatura) {
      const codProduto = await this.sequenciasService.proximoCodigo(CHAVE_SEQUENCIA_PRODUTO, PREFIXO_CODIGO_PRODUTO, DIGITOS_CODIGO_PRODUTO);
      produto = await this.produtosRepository.criar(montar(codProduto));
    } else {
      try {
        produto = await executarEmTransacao(this.conexao, async (sessao) => {
          const codProduto = await this.sequenciasService.proximoCodigo(
            CHAVE_SEQUENCIA_PRODUTO,
            PREFIXO_CODIGO_PRODUTO,
            DIGITOS_CODIGO_PRODUTO,
            sessao,
          );
          return this.produtosRepository.criar({ ...montar(codProduto), idempotencyKey, idempotencyAssinatura: assinatura }, sessao);
        });
      } catch (erro) {
        if (ehChaveDeIdempotenciaDuplicada(erro)) {
          const vencedor = await this.replayDaCriacao(idempotencyKey, assinatura);
          if (vencedor) return vencedor;
        }
        throw erro;
      }
    }

    await this.registrarEvento(produto.id, null, "produto.criado", usuarioId, { codProduto: produto.codProduto });
    return produto;
  }

  /** `null` se a chave nunca foi usada; 409 se foi usada para outro pedido ou se o produto já foi excluído; senão o produto. */
  private async replayDaCriacao(idempotencyKey: string, assinatura: string): Promise<ProdutoDocument | null> {
    const existente = await this.produtosRepository.encontrarPorChaveDeIdempotencia(idempotencyKey);
    if (!existente) return null;
    if (existente.idempotencyAssinatura !== assinatura) {
      throw ApiException.idempotencyConflict(
        "Esta idempotencyKey já foi usada para criar um produto com dados diferentes. Gere uma nova chave para este cadastro.",
      );
    }
    if (existente.excluidoEm) {
      throw ApiException.idempotencyConflict(
        "O produto criado com esta idempotencyKey já foi excluído. Gere uma nova chave para cadastrar outro produto.",
      );
    }
    return existente;
  }

  /**
   * Etapa 20.01A — `paginado` decide se a página `data` é truncada por
   * `page`/`limit` ou devolvida por completo; ver `ProdutosController.listar`
   * para o critério de quando cada modo é usado. Busca/ordenação/facetas são
   * SEMPRE aplicadas da mesma forma nos dois modos — só a paginação em si
   * muda. Quando `paginado` é `false`, `meta` reflete a lista inteira (mesmo
   * formato hoje devolvido pelo mock do Backoffice: `limit === total`).
   */
  async listar(query: ListarProdutosQueryDto, paginado = true): Promise<ResultadoListaProdutos> {
    const selecao: SelecaoFacetas = {
      categorias: query.categorias,
      colecoes: query.colecoes,
      campanhas: query.campanhas,
      fornecedores: query.fornecedores,
      estoque: query.estoque,
      promocao: query.promocao,
      novidade: query.novidade,
    };

    const { itens, total, facets } = await this.produtosRepository.listarComFacetas({
      busca: query.busca,
      ordenarPor: query.ordenarPor,
      ordem: query.ordem,
      selecao,
      page: query.page,
      limit: query.limit,
      paginar: paginado,
    });

    if (!paginado) {
      return {
        data: itens,
        meta: { total, page: 1, limit: total, totalPages: 1 },
        facets,
      };
    }

    return {
      data: itens,
      meta: {
        total,
        page: query.page,
        limit: query.limit,
        totalPages: Math.max(1, Math.ceil(total / query.limit)),
      },
      facets,
    };
  }

  async obterPorId(id: string): Promise<ProdutoDocument> {
    return this.produtosRepository.encontrarPorIdOuFalhar(id);
  }

  async atualizar(id: string, dto: AtualizarProdutoDto, usuarioId: string | null): Promise<ProdutoDocument> {
    const colecaoId = dto.colecaoId?.trim() || null;
    const campanhaId = dto.campanhaId?.trim() || null;
    const fornecedorId = dto.fornecedorId?.trim() || null;
    await this.validarReferencias({ fornecedorId, colecaoId, campanhaId });

    // Fase 55.1 — só valida contra `configuracoes.categorias` quando a
    // categoria está REALMENTE mudando (comparação por valor normalizado):
    // atualizar preço/descrição/etc. reenviando a mesma categoria (o DTO
    // exige o campo sempre) nunca deve falhar por causa de um dado histórico
    // cuja categoria não está mais cadastrada — mesmo princípio de
    // `atualizarVariante` para cor (Fase 54.2).
    const categoriaNormalizada = normalizarCategoria(dto.categoria);
    const produtoAtual = await this.produtosRepository.encontrarPorIdOuFalhar(id);
    if (normalizarCategoria(produtoAtual.categoria) !== categoriaNormalizada) {
      await this.validarCategoriaCadastrada(dto.categoria);
    }

    const precoCusto = arredondarMoeda(dto.precoCusto);
    const precoVenda = arredondarMoeda(dto.precoVenda);

    const produto = await this.produtosRepository.salvarComRetentativa(id, (documento) => {
      // Integridade > conveniência: reduzir o preço de venda para menos do que
      // o preço promocional ativo quebraria o invariante "promocional < venda"
      // silenciosamente — bloqueado, ao invés de desativar a promoção sem avisar.
      if (documento.ehPromocao && documento.precoPromocional && precoVenda <= documento.precoPromocional) {
        throw ApiException.validation("Dados inválidos.", [
          {
            field: "precoVenda",
            message:
              "O preço de venda deve ser maior que o preço promocional ativo. Desative a promoção antes de reduzir o preço.",
          },
        ]);
      }

      documento.nome = dto.nome.trim();
      documento.descricao = dto.descricao?.trim() ?? "";
      documento.categoria = dto.categoria.trim();
      documento.colecaoId = colecaoId;
      documento.campanhaId = campanhaId;
      documento.fornecedorId = fornecedorId;
      documento.precoCusto = precoCusto;
      documento.precoVenda = precoVenda;
      documento.ehNovidade = dto.ehNovidade ?? false;
      this.recalcularDerivados(documento);
    });

    await this.registrarEvento(produto.id, null, "produto.atualizado", usuarioId, {});
    return produto;
  }

  /**
   * Fase 60.1 — soft delete pelo mesmo `salvarComRetentativa` das demais mutações: uma escrita concorrente (ex.: na
   * galeria) não vira mais `VersionError` cru (500); a exclusão é refeita sobre o estado novo e, se esgotar, 409.
   * Comportamento preservado: só marca `excluidoEm` — galeria, variantes e campos legados ficam intactos.
   *
   * Fase 8.1 (DT-01) — com saldo diferente de zero em QUALQUER tamanho de qualquer variante, a exclusão é recusada
   * (409 `PRODUCT_HAS_STOCK`) ANTES de qualquer mudança. A checagem roda sobre o documento lido em cada tentativa
   * (concorrência otimista: uma entrada de estoque concorrente muda a versão, o `save` falha e a checagem é refeita
   * sobre o saldo novo; uma entrada que leu o produto antes da exclusão falha ao gravar e, refeita, não o encontra
   * mais). O saldo negativo não é gravável pelo sistema (`Tamanho.quantidade` tem `min: 0`), mas, se existir por dado
   * inconsistente, também bloqueia — excluir esconderia a inconsistência em vez de corrigi-la.
   */
  async excluir(id: string, usuarioId: string | null): Promise<void> {
    const produto = await this.produtosRepository.salvarComRetentativa(id, (documento) => {
      const tamanhosComSaldo = documento.variantes.flatMap((variante) => variante.tamanhos.filter((tamanho) => tamanho.quantidade !== 0));
      if (tamanhosComSaldo.length > 0) throw recusaPorEstoqueDoProduto(tamanhosComSaldo.map((tamanho) => tamanho.quantidade));
      documento.excluidoEm = new Date();
    });
    await this.registrarEvento(produto.id, null, "produto.excluido", usuarioId, {});
  }

  async definirPromocao(id: string, dto: DefinirPromocaoDto, usuarioId: string | null): Promise<ProdutoDocument> {
    const produto = await this.produtosRepository.salvarComRetentativa(id, (documento) => {
      if (dto.ehPromocao) {
        const preco = arredondarMoeda(dto.precoPromocional ?? 0);
        if (preco <= 0) {
          throw ApiException.validation("Dados inválidos.", [
            { field: "precoPromocional", message: "Preço promocional deve ser maior que zero." },
          ]);
        }
        if (preco >= documento.precoVenda) {
          throw ApiException.validation("Dados inválidos.", [
            { field: "precoPromocional", message: "Preço promocional deve ser menor que o preço de venda." },
          ]);
        }
        documento.ehPromocao = true;
        documento.precoPromocional = preco;
      } else {
        // Etapa 10.23 — CORREÇÃO: zera o valor ao desativar (era mantido como
        // valor "fantasma" do banco). Sem impacto funcional em nenhum momento
        // (`precoEfetivo` sempre checa `ehPromocao` primeiro, e reativar exige
        // um novo `precoPromocional` no DTO — nunca reaproveita este campo) —
        // só higiene do dado persistido, evitando um valor antigo enganoso
        // para quem inspecionar o documento diretamente.
        documento.ehPromocao = false;
        documento.precoPromocional = null;
      }
      this.recalcularDerivados(documento);
    });

    await this.registrarEvento(
      produto.id,
      null,
      dto.ehPromocao ? "promocao.ativada" : "promocao.desativada",
      usuarioId,
      { precoPromocional: produto.precoPromocional },
    );
    return produto;
  }

  async definirNovidade(id: string, dto: DefinirNovidadeDto, usuarioId: string | null): Promise<ProdutoDocument> {
    const produto = await this.produtosRepository.salvarComRetentativa(id, (documento) => {
      documento.ehNovidade = Boolean(dto.ehNovidade);
    });
    await this.registrarEvento(produto.id, null, "novidade.alterada", usuarioId, { ehNovidade: produto.ehNovidade });
    return produto;
  }

  async adicionarVariante(produtoId: string, dto: CriarVarianteDto, usuarioId: string | null): Promise<VarianteSubdocumento> {
    // Confirma a existência do produto ANTES de tudo, só para reportar 404 vs.
    // "cor duplicada" corretamente — a inserção em si é atômica (ver repository).
    const produtoAtual = await this.produtosRepository.encontrarPorIdOuFalhar(produtoId);

    // Etapa 10.23 — CORREÇÃO: `codVariante` é `${codProduto}-${segmento}` ou,
    // quando `segmento` fica vazio (cor sem NENHUM caractere alfanumérico
    // após normalização — ex.: "!!!", "🎨", "。。。"), cai para `codProduto`
    // puro (`formatarCodigoVariante`). Uma SEGUNDA cor nessas condições no
    // MESMO produto (cores diferentes o bastante para passar na checagem de
    // unicidade de `corNormalizada`, ex.: "!!!" ≠ "@@@") geraria dois
    // `codVariante` IDÊNTICOS.
    //
    // Correção de causa raiz (Etapa 10.23, verificado empiricamente contra o
    // MongoDB real): a premissa original era "isso rejeita com duplicate-key
    // do índice único (`variantes.codVariante`), gerando um 500 não tratado"
    // — testado e CONFIRMADO FALSO: um índice único multikey do MongoDB não
    // impede duas entradas IDÊNTICAS dentro do MESMO documento (só entre
    // documentos DIFERENTES) — o `$push` de uma segunda cor colidente é
    // aceito silenciosamente. O risco real, portanto, não é um 500: é uma
    // inconsistência de dados SILENCIOSA (dois SKUs/`codVariante` iguais
    // coexistindo na mesma produto, sem nenhum erro) — potencialmente pior,
    // por ser invisível. Validado AQUI, antes de qualquer escrita, como erro
    // de domínio (400). `normalizarCor` (unicidade de cor) e
    // `formatarCodigoVariante` (geração do código) continuam exatamente como
    // estavam; só a ENTRADA passa a ser validada.
    if (!normalizarSegmentoCodigo(dto.cor)) {
      throw ApiException.validation("Dados inválidos.", [
        { field: "cor", message: "A cor deve conter ao menos um caractere alfanumérico." },
      ]);
    }
    await this.validarCorCadastrada(dto.cor);

    const corNormalizada = normalizarCor(dto.cor);
    const novaVariante: DadosNovaVariante = {
      cor: dto.cor.trim(),
      corNormalizada,
      codVariante: formatarCodigoVariante(produtoAtual.codProduto, dto.cor),
      quantidadeVariante: 0,
      midiaPrincipalId: null,
      tamanhos: [],
    };

    const produtoAtualizado = await this.produtosRepository.adicionarVarianteAtomico(produtoId, novaVariante);
    if (!produtoAtualizado) {
      throw ApiException.validation("Dados inválidos.", [
        { field: "cor", message: "Esta cor já está cadastrada neste produto." },
      ]);
    }

    const variante = produtoAtualizado.variantes[produtoAtualizado.variantes.length - 1]!;
    await this.registrarEvento(produtoId, String(variante._id), "variante.criada", usuarioId, { cor: variante.cor });
    return variante;
  }

  async atualizarVariante(
    produtoId: string,
    varianteId: string,
    dto: AtualizarVarianteDto,
    usuarioId: string | null,
  ): Promise<VarianteDocument> {
    const corNormalizada = normalizarCor(dto.cor);

    // Só valida contra `configuracoes.cores` quando a cor está REALMENTE
    // mudando — reenviar a mesma cor (o DTO exige o campo sempre) nunca deve
    // falhar por causa de um dado histórico cuja cor não está mais nas
    // configurações (Fase 54.2, seção 7).
    const produtoAtual = await this.produtosRepository.encontrarPorIdOuFalhar(produtoId);
    const varianteAtual = this.encontrarVarianteOuFalhar(produtoAtual, varianteId);
    if (varianteAtual.corNormalizada !== corNormalizada) {
      await this.validarCorCadastrada(dto.cor);
    }

    const produto = await this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
      const variante = this.encontrarVarianteOuFalhar(documento, varianteId);
      const duplicada = documento.variantes.some(
        (item) => String(item._id) !== varianteId && item.corNormalizada === corNormalizada,
      );
      if (duplicada) {
        throw ApiException.validation("Dados inválidos.", [
          { field: "cor", message: "Esta cor já está cadastrada neste produto." },
        ]);
      }
      variante.cor = dto.cor.trim();
      variante.corNormalizada = corNormalizada;
      // `codVariante` é imutável após a criação — decisão de negócio já aprovada.
    });

    const variante = this.encontrarVarianteOuFalhar(produto, varianteId);
    await this.registrarEvento(produtoId, varianteId, "variante.atualizada", usuarioId, { cor: variante.cor });
    return variante;
  }

  async removerVariante(produtoId: string, varianteId: string, usuarioId: string | null): Promise<void> {
    let snapshot: { cor: string; codVariante: string } | null = null;

    await this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
      const variante = this.encontrarVarianteOuFalhar(documento, varianteId);
      // Fase 22.3 — nunca apaga saldo sem histórico: com estoque em qualquer tamanho, a remoção é recusada (422) ANTES de
      // qualquer mudança. A checagem roda sobre o documento lido nesta tentativa (concorrência otimista: uma entrada
      // concorrente invalida a versão e a checagem é refeita). Nenhuma baixa automática.
      const saldoDaVariante = variante.tamanhos.reduce((total, tamanho) => total + tamanho.quantidade, 0);
      if (saldoDaVariante > 0) {
        throw recusaPorSaldo(
          `Esta variante ainda tem ${saldoDaVariante} peça(s) em estoque. Zere o estoque de todos os tamanhos com uma saída de estoque (com motivo) antes de remover a variante.`,
          "varianteId",
        );
      }
      // Fase 7 — cada imagem pertence a uma variante: com fotos na galeria dela, a remoção é recusada (mesmo padrão do
      // estoque) — as fotos são removidas antes pela galeria, que também exclui os arquivos do storage. Nenhuma
      // imagem fica órfã nem é apagada sem passar pelo fluxo que registra a exclusão do arquivo.
      const fotos = documento.midias.filter((midia) => midia.varianteId !== null && String(midia.varianteId) === varianteId).length;
      if (fotos > 0) {
        throw recusaPorSaldo(
          `Esta variante ainda tem ${fotos} foto(s) na galeria. Remova as fotos da variante antes de removê-la.`,
          "varianteId",
        );
      }
      snapshot = { cor: variante.cor, codVariante: variante.codVariante };
      documento.variantes.pull({ _id: varianteId });
      this.recalcularDerivados(documento);
    });

    await this.registrarEvento(produtoId, varianteId, "variante.excluida", usuarioId, snapshot ?? {});
  }

  async adicionarTamanho(
    produtoId: string,
    varianteId: string,
    dto: AdicionarTamanhoDto,
    usuarioId: string | null,
  ): Promise<VarianteDocument> {
    const tamanhoNormalizado = normalizarTamanho(dto.tamanho);
    await this.validarTamanhoCadastrado(dto.tamanho);

    /**
     * Valida e cria o tamanho na variante (regras de duplicidade e de tamanho único inalteradas). Com `saldoInicial`, o
     * saldo é aplicado na MESMA escrita pela regra única (`aplicarAjuste`, a mesma de `ajustarQuantidadeTamanho`).
     */
    const criarTamanho = (quantidadeGravada: number, saldoInicial: number | null, sessao?: ClientSession) => {
      let aplicado: { tamanhoId: string; saldoResultante: number } | null = null;
      const salvo = this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
        const variante = this.encontrarVarianteOuFalhar(documento, varianteId);
        const tamanhosExistentes = variante.tamanhos.map((item) => item.tamanho);

        if (tamanhosExistentes.some((tamanho) => normalizarTamanho(tamanho) === tamanhoNormalizado)) {
          throw ApiException.validation("Dados inválidos.", [
            { field: "tamanho", message: "Este tamanho já está cadastrado nesta variante." },
          ]);
        }
        const conflito = conflitoTamanhoUnico(tamanhosExistentes, tamanhoNormalizado);
        if (conflito) {
          throw ApiException.validation("Dados inválidos.", [{ field: "tamanho", message: conflito }]);
        }

        variante.tamanhos.push({ tamanho: tamanhoNormalizado, quantidade: quantidadeGravada });
        const criado = variante.tamanhos[variante.tamanhos.length - 1]!;
        aplicado = saldoInicial === null
          ? null
          : this.aplicarAjuste(documento, varianteId, { tamanhoId: String(criado._id), delta: saldoInicial, exigirExistente: true });
        this.recalcularDerivados(documento);
      }, 3, sessao);
      return salvo.then((produto) => ({ produto, aplicado: aplicado as { tamanhoId: string; saldoResultante: number } | null }));
    };

    let produto: ProdutoDocument;
    if (dto.quantidade <= 0) {
      // Sem saldo inicial: nada entra no estoque, então não há movimentação — exatamente o caminho de antes (inclusive a
      // recusa do schema a uma quantidade negativa, que chega aqui sem passar pelo DTO).
      ({ produto } = await criarTamanho(dto.quantidade, null));
    } else {
      // Fase 22.3 — saldo inicial positivo: UMA transação com UMA leitura e UMA gravação do produto (tamanho criado com 0
      // e saldo aplicado pela regra única) + UMA entrada no ledger (`origem: "cadastro"`). Qualquer falha desfaz tudo; um
      // conflito transitório repete a transação inteira (`executarEmTransacao`), então o commit é um só.
      produto = await executarEmTransacao(this.conexao, async (sessao) => {
        const { produto: gravado, aplicado } = await criarTamanho(0, dto.quantidade, sessao);
        if (!aplicado) throw new Error("saldo inicial não aplicado"); // invariante: saldoInicial informado
        await registrarMovimentacaoEstoque(
          this.movimentacaoModel,
          {
            produtoId,
            varianteId,
            tamanhoId: aplicado.tamanhoId,
            tipo: "entrada",
            quantidade: dto.quantidade,
            saldoResultante: aplicado.saldoResultante,
            motivo: `Saldo inicial do tamanho ${tamanhoNormalizado}`,
            usuarioId,
            origem: "cadastro",
          },
          sessao,
        );
        return gravado;
      });
    }

    const variante = this.encontrarVarianteOuFalhar(produto, varianteId);
    await this.registrarEvento(produtoId, varianteId, "tamanho.adicionado", usuarioId, {
      tamanho: tamanhoNormalizado,
      quantidade: dto.quantidade,
    });
    return variante;
  }

  /**
   * Fase 8.6 (A-03) — vários tamanhos da MESMA variante numa operação ATÔMICA: as mesmas regras de `adicionarTamanho`
   * (tamanho cadastrado nas configurações, sem duplicidade na variante, regra do tamanho único "U", saldo inicial pela
   * regra única `aplicarAjuste`) aplicadas ao lote inteiro, numa transação com UMA gravação do produto e uma entrada no
   * ledger por saldo inicial positivo. Qualquer recusa desfaz tudo — nenhum tamanho é criado. Itens repetidos no próprio
   * lote são recusados (campo `tamanhos.<i>.tamanho`). Repetir o mesmo lote não duplica nada: os tamanhos já existem e o
   * lote é recusado inteiro.
   */
  async adicionarTamanhos(
    produtoId: string,
    varianteId: string,
    dto: AdicionarTamanhosLoteDto,
    usuarioId: string | null,
  ): Promise<VarianteDocument> {
    const itens = dto.tamanhos.map((item) => ({ ...item, normalizado: normalizarTamanho(item.tamanho) }));
    const vistos = new Map<string, number>();
    itens.forEach((item, indice) => {
      const anterior = vistos.get(item.normalizado);
      if (anterior !== undefined) {
        throw ApiException.validation("Dados inválidos.", [
          { field: `tamanhos.${indice}.tamanho`, message: `O tamanho ${item.normalizado} aparece mais de uma vez no lote.` },
        ]);
      }
      vistos.set(item.normalizado, indice);
    });
    for (const [indice, item] of itens.entries()) {
      try {
        await this.validarTamanhoCadastrado(item.tamanho);
      } catch (erro) {
        if (erro instanceof ApiException) {
          const mensagem = erro.errors[0]?.message ?? erro.message;
          throw ApiException.validation(mensagem, [{ field: `tamanhos.${indice}.tamanho`, message: mensagem }]);
        }
        throw erro;
      }
    }

    const aplicados: { tamanho: string; tamanhoId: string; quantidade: number; saldoResultante: number }[] = [];
    const produto = await executarEmTransacao(this.conexao, async (sessao) => {
      aplicados.length = 0; // a transação pode ser repetida por conflito transitório
      const gravado = await this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
        aplicados.length = 0;
        const variante = this.encontrarVarianteOuFalhar(documento, varianteId);
        for (const [indice, item] of itens.entries()) {
          const existentes = variante.tamanhos.map((t) => t.tamanho);
          if (existentes.some((t) => normalizarTamanho(t) === item.normalizado)) {
            throw ApiException.validation("Dados inválidos.", [
              { field: `tamanhos.${indice}.tamanho`, message: `O tamanho ${item.normalizado} já está cadastrado nesta variante.` },
            ]);
          }
          const conflito = conflitoTamanhoUnico(existentes, item.normalizado);
          if (conflito) throw ApiException.validation("Dados inválidos.", [{ field: `tamanhos.${indice}.tamanho`, message: conflito }]);
          variante.tamanhos.push({ tamanho: item.normalizado, quantidade: 0 });
          const criado = variante.tamanhos[variante.tamanhos.length - 1]!;
          if (item.quantidade > 0) {
            const aplicado = this.aplicarAjuste(documento, varianteId, {
              tamanhoId: String(criado._id),
              delta: item.quantidade,
              exigirExistente: true,
            });
            aplicados.push({ tamanho: item.normalizado, quantidade: item.quantidade, ...aplicado });
          }
        }
        this.recalcularDerivados(documento);
      }, 3, sessao);
      for (const aplicado of aplicados) {
        await registrarMovimentacaoEstoque(
          this.movimentacaoModel,
          {
            produtoId,
            varianteId,
            tamanhoId: aplicado.tamanhoId,
            tipo: "entrada",
            quantidade: aplicado.quantidade,
            saldoResultante: aplicado.saldoResultante,
            motivo: `Saldo inicial do tamanho ${aplicado.tamanho}`,
            usuarioId,
            origem: "cadastro",
          },
          sessao,
        );
      }
      return gravado;
    });

    const variante = this.encontrarVarianteOuFalhar(produto, varianteId);
    for (const item of itens) {
      await this.registrarEvento(produtoId, varianteId, "tamanho.adicionado", usuarioId, {
        tamanho: item.normalizado,
        quantidade: item.quantidade,
      });
    }
    return variante;
  }

  async removerTamanho(
    produtoId: string,
    varianteId: string,
    tamanhoId: string,
    usuarioId: string | null,
  ): Promise<void> {
    await this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
      const variante = this.encontrarVarianteOuFalhar(documento, varianteId);
      const tamanho = variante.tamanhos.find((item) => String(item._id) === tamanhoId);
      if (!tamanho) throw ApiException.notFound("Tamanho não encontrado.");
      // Fase 22.3 — nunca apaga saldo sem histórico: com estoque, a remoção é recusada (422) antes de qualquer mudança.
      // Nenhuma baixa automática — a saída precisa ser explícita, com motivo.
      if (tamanho.quantidade > 0) {
        throw recusaPorSaldo(
          `Este tamanho ainda tem ${tamanho.quantidade} peça(s) em estoque. Registre uma saída de estoque (com motivo) para zerar o saldo antes de remover o tamanho.`,
          "tamanhoId",
        );
      }
      variante.tamanhos.pull({ _id: tamanhoId });
      this.recalcularDerivados(documento);
    });

    await this.registrarEvento(produtoId, varianteId, "tamanho.excluido", usuarioId, { tamanhoId });
  }

  /**
   * Usado pelo módulo Estoque (entrada/saída) — mesmo documento, mesma
   * proteção de concorrência.
   *
   * `exigirTamanhoCadastrado` (Fase 54.2): `POST /estoque/entrada` permite
   * digitar um `tamanho` novo diretamente (ver `EntradaEstoqueDto` —
   * "Informe para criar um novo tamanho na variante", recurso legítimo e
   * documentado, não removido aqui). Quando esse tamanho ainda não existe
   * NESTA variante, ele só pode ser criado se já estiver cadastrado em
   * `configuracoes.tamanhos` — por isso só `EstoqueService.entrada()` passa
   * esta flag como `true`. Os demais chamadores (restauração de estoque de
   * venda cancelada, fixtures de teste, saída de estoque) continuam
   * exatamente como antes — nunca passam a flag, nunca são afetados — porque
   * eles nunca estão criando um vínculo NOVO do ponto de vista do negócio: é
   * sempre a reafirmação de um tamanho que já existiu (histórico), não uma
   * decisão nova de um administrador.
   */
  async ajustarQuantidadeTamanho(
    produtoId: string,
    varianteId: string,
    ajuste: { tamanhoId?: string; tamanho?: string; delta: number; exigirExistente: boolean; exigirTamanhoCadastrado?: boolean },
    /** Fase 60.4.3.4.15 (F04) — quando informada, a leitura e a gravação do produto fazem parte desta transação. */
    sessao?: ClientSession,
  ): Promise<{ produto: ProdutoDocument; tamanhoId: string; saldoResultante: number }> {
    if (ajuste.exigirTamanhoCadastrado && ajuste.tamanho && !ajuste.tamanhoId) {
      const produtoAtual = await this.produtosRepository.encontrarPorIdOuFalhar(produtoId);
      const varianteAtual = this.encontrarVarianteOuFalhar(produtoAtual, varianteId);
      const tamanhoNormalizado = normalizarTamanho(ajuste.tamanho);
      const jaExisteNaVariante = varianteAtual.tamanhos.some((item) => normalizarTamanho(item.tamanho) === tamanhoNormalizado);
      // Só valida contra a lista central quando o tamanho AINDA NÃO existe
      // nesta variante (vai ser criado agora) — somar quantidade a um
      // tamanho que já existe nunca deve falhar por causa de dado histórico.
      if (!jaExisteNaVariante) {
        await this.validarTamanhoCadastrado(ajuste.tamanho);
      }
    }

    let tamanhoIdAfetado = "";
    let saldoResultante = 0;

    const produto = await this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
      ({ tamanhoId: tamanhoIdAfetado, saldoResultante } = this.aplicarAjuste(documento, varianteId, ajuste));
    }, 3, sessao);

    return { produto, tamanhoId: tamanhoIdAfetado, saldoResultante };
  }

  /**
   * Fase 22.3 — a regra de alteração de saldo de `ajustarQuantidadeTamanho`, extraída SEM mudança para ser aplicada
   * também dentro da escrita do cadastro de tamanho (uma leitura e uma gravação por tentativa). Muta o documento já lido:
   * localiza (ou, sem `exigirExistente`, cria pelo nome) o tamanho, recusa saldo negativo e recalcula os derivados.
   * Continua sendo o ÚNICO ponto onde a quantidade de um tamanho existente muda.
   */
  private aplicarAjuste(
    documento: ProdutoDocument,
    varianteId: string,
    ajuste: { tamanhoId?: string; tamanho?: string; delta: number; exigirExistente: boolean },
  ): { tamanhoId: string; saldoResultante: number } {
      const variante = this.encontrarVarianteOuFalhar(documento, varianteId);

      let tamanho = ajuste.tamanhoId
        ? variante.tamanhos.find((item) => String(item._id) === ajuste.tamanhoId)
        : variante.tamanhos.find((item) => normalizarTamanho(item.tamanho) === normalizarTamanho(ajuste.tamanho ?? ""));

      if (!tamanho) {
        if (ajuste.exigirExistente) throw ApiException.notFound("Tamanho não encontrado.");
        if (!ajuste.tamanho?.trim()) {
          throw ApiException.validation("Dados inválidos.", [
            { field: "tamanho", message: "Tamanho é obrigatório." },
          ]);
        }
        const tamanhoNormalizado = normalizarTamanho(ajuste.tamanho);
        const conflito = conflitoTamanhoUnico(
          variante.tamanhos.map((item) => item.tamanho),
          tamanhoNormalizado,
        );
        if (conflito) throw ApiException.validation("Dados inválidos.", [{ field: "tamanho", message: conflito }]);

        variante.tamanhos.push({ tamanho: tamanhoNormalizado, quantidade: 0 });
        tamanho = variante.tamanhos[variante.tamanhos.length - 1];
      }

      const resultado = (tamanho!.quantidade ?? 0) + ajuste.delta;
      if (resultado < 0) {
        throw ApiException.validation("Dados inválidos.", [
          {
            field: "quantidade",
            message: `Quantidade indisponível. Estoque atual do tamanho ${tamanho!.tamanho}: ${tamanho!.quantidade}.`,
          },
        ]);
      }
      tamanho!.quantidade = resultado;
      this.recalcularDerivados(documento);
      return { tamanhoId: String(tamanho!._id), saldoResultante: resultado };
  }

  private encontrarVarianteOuFalhar(produto: ProdutoDocument, varianteId: string): VarianteDocument {
    const variante = produto.variantes.find((item) => String(item._id) === varianteId) as VarianteDocument | undefined;
    if (!variante) throw ApiException.notFound("Variante não encontrada.");
    return variante;
  }

  /**
   * Etapa 10.23 — correção 6.10: valida que `fornecedorId`/`colecaoId`/
   * `campanhaId`, quando informados, referenciam registros que EXISTEM (não
   * soft-deleted) — mesma regra já espelhada, no sentido inverso, pelo
   * bloqueio de exclusão dessas 3 entidades quando há produtos vinculados
   * (`FornecedoresService.excluir`/`ColecoesService.excluir`/
   * `CampanhasService.excluir`, todos com a mesma mensagem "possui produtos
   * vinculados"). Sem esta checagem, essa garantia era ilusória: um produto
   * sempre podia apontar para uma entidade JÁ soft-deleted, nunca bloqueada
   * na criação/edição.
   *
   * Deliberadamente NÃO valida o campo `ativo` (Coleções/Campanhas) — uma
   * entidade inativa mas não excluída é um estado reversível e válido de
   * negócio (ex.: campanha sazonal encerrada), e o próprio bloqueio de
   * exclusão espelhado também nunca considerou `ativo`, só `excluidoEm`.
   * Cada verificação é independente e só roda se o respectivo campo foi
   * informado — `null` (sem referência) nunca é validado.
   */
  private async validarReferencias(referencias: { fornecedorId: string | null; colecaoId: string | null; campanhaId: string | null }): Promise<void> {
    if (referencias.fornecedorId) {
      const fornecedor = await this.fornecedoresRepository.encontrarPorId(referencias.fornecedorId);
      if (!fornecedor) {
        throw ApiException.validation("Dados inválidos.", [{ field: "fornecedorId", message: "Fornecedor não encontrado." }]);
      }
    }
    if (referencias.colecaoId) {
      const colecao = await this.colecoesRepository.encontrarPorId(referencias.colecaoId);
      if (!colecao) {
        throw ApiException.validation("Dados inválidos.", [{ field: "colecaoId", message: "Coleção não encontrada." }]);
      }
    }
    if (referencias.campanhaId) {
      const campanha = await this.campanhasRepository.encontrarPorId(referencias.campanhaId);
      if (!campanha) {
        throw ApiException.validation("Dados inválidos.", [{ field: "campanhaId", message: "Campanha não encontrada." }]);
      }
    }
  }

  /**
   * Fase 54.2 — decisão arquitetural "Alternativa A": valida, no momento de
   * CRIAR um novo vínculo (nova variante, cor alterada, novo tamanho), que o
   * valor existe em `configuracoes.cores`/`configuracoes.tamanhos` —
   * `configuracoes` é a fonte central de valores disponíveis para novas
   * variantes. Reusa `normalizarCor`/`normalizarTamanho` já estabelecidas
   * (nunca uma segunda regra de normalização) e compara sempre pelo valor
   * normalizado, nunca pela string crua.
   *
   * Isto é proteção PRÁTICA, não uma garantia matematicamente absoluta: como
   * não há transação multi-documento disponível (MongoDB standalone, sem
   * replica set — mesma restrição já documentada na Fase 54.1), existe uma
   * janela de concorrência residual entre esta leitura e a escrita da
   * variante, caso a cor/tamanho seja excluída das configurações exatamente
   * nesse intervalo. Documentado explicitamente, não escondido — ver auditoria
   * da Fase 54.1 e a nota de risco residual no relatório desta fase.
   */
  private async validarCorCadastrada(cor: string): Promise<void> {
    const configuracao = await this.configuracoesRepository.obter();
    const corNormalizada = normalizarCor(cor);
    const existe = configuracao.cores.some((item) => normalizarCor(item) === corNormalizada);
    if (!existe) {
      // A mensagem específica vai também no nível superior (não só em
      // `errors[]`): o Backoffice só exibe `error.message` (mesmo padrão já
      // validado pela proteção de exclusão da Fase 54.0 — `MENSAGEM_VINCULO`).
      const mensagem = "Esta cor não está cadastrada nas configurações da loja. Cadastre a cor antes de utilizá-la em um produto.";
      throw ApiException.validation(mensagem, [{ field: "cor", message: mensagem }]);
    }
  }

  /** Mesmo papel de `validarCorCadastrada`, para tamanhos. */
  private async validarTamanhoCadastrado(tamanho: string): Promise<void> {
    const configuracao = await this.configuracoesRepository.obter();
    const tamanhoNormalizado = normalizarTamanho(tamanho);
    const existe = configuracao.tamanhos.some((item) => normalizarTamanho(item) === tamanhoNormalizado);
    if (!existe) {
      const mensagem = "Este tamanho não está cadastrado nas configurações da loja. Cadastre o tamanho antes de utilizá-lo em um produto.";
      throw ApiException.validation(mensagem, [{ field: "tamanho", message: mensagem }]);
    }
  }

  /** Mesmo papel de `validarCorCadastrada`/`validarTamanhoCadastrado`, para a categoria do produto (Fase 55.1). */
  private async validarCategoriaCadastrada(categoria: string): Promise<void> {
    const configuracao = await this.configuracoesRepository.obter();
    const categoriaNormalizada = normalizarCategoria(categoria);
    const existe = configuracao.categorias.some((item) => normalizarCategoria(item) === categoriaNormalizada);
    if (!existe) {
      const mensagem =
        "Esta categoria não está cadastrada nas configurações da loja. Cadastre a categoria antes de utilizá-la em um produto.";
      throw ApiException.validation(mensagem, [{ field: "categoria", message: mensagem }]);
    }
  }

  /** Única função que recalcula estoque/margem — nunca duplicar esta lógica em outro lugar do módulo. */
  private recalcularDerivados(produto: ProdutoDocument): void {
    produto.variantes.forEach((variante) => {
      variante.quantidadeVariante = variante.tamanhos.reduce((total, tamanho) => total + tamanho.quantidade, 0);
    });

    const quantidadeAnterior = produto.quantidadeTotal;
    produto.quantidadeTotal = produto.variantes.reduce((total, variante) => total + variante.quantidadeVariante, 0);

    // `estoqueZeradoEm` só é iniciado quando um produto que JÁ TINHA estoque
    // volta a zero — nunca no cadastro inicial (que já nasce zerado).
    if (quantidadeAnterior > 0 && produto.quantidadeTotal === 0) {
      produto.estoqueZeradoEm = new Date();
    } else if (produto.quantidadeTotal > 0) {
      produto.estoqueZeradoEm = null;
    }

    produto.margemLucro = calcularMargem(produto.precoCusto, precoEfetivo(produto));
  }

  private async registrarEvento(
    produtoId: string | Types.ObjectId,
    varianteId: string | null,
    tipo: string,
    usuarioId: string | null,
    detalhes: Record<string, unknown>,
  ): Promise<void> {
    await this.eventoModel.create({ produtoId, varianteId, tipo, usuarioId, detalhes });
  }
}

/**
 * Fase 22.3 — remoção recusada porque ainda há saldo: HTTP 422 (a requisição é válida, mas a regra de negócio a impede
 * no estado atual). Mantém o código público `VALIDATION_ERROR` (nenhum código novo no contrato) e a mensagem também no
 * nível superior, que é o que o Backoffice exibe.
 */
function recusaPorSaldo(mensagem: string, campo: string): ApiException {
  return new ApiException({
    statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
    code: ERROR_CODES.VALIDATION_ERROR,
    message: mensagem,
    errors: [{ field: campo, message: mensagem }],
  });
}

/** Campos do pedido de criação exatamente como são gravados (normalizados). Base do documento e da assinatura. */
interface DadosNormalizadosDeCriacao {
  nome: string;
  descricao: string;
  categoria: string;
  colecaoId: string | null;
  campanhaId: string | null;
  fornecedorId: string | null;
  precoCusto: number;
  precoVenda: number;
  ehNovidade: boolean;
}

function dadosNormalizadosDeCriacao(dto: CriarProdutoDto): DadosNormalizadosDeCriacao {
  return {
    nome: dto.nome.trim(),
    descricao: dto.descricao?.trim() ?? "",
    categoria: dto.categoria.trim(),
    colecaoId: dto.colecaoId?.trim() || null,
    campanhaId: dto.campanhaId?.trim() || null,
    fornecedorId: dto.fornecedorId?.trim() || null,
    precoCusto: arredondarMoeda(dto.precoCusto),
    precoVenda: arredondarMoeda(dto.precoVenda),
    ehNovidade: dto.ehNovidade ?? false,
  };
}

/**
 * Fase 8.1 (DT-02) — JSON canônico (ordem fixa) do pedido de criação, sobre os valores NORMALIZADOS: espaços nas
 * pontas, referência vazia × ausente e `ehNovidade` omitido × `false` são o mesmo pedido. `usuarioId` fica de fora: um
 * retry do mesmo pedido é a mesma operação. Nunca contém dado sensível.
 */
function assinaturaDaCriacao(dados: DadosNormalizadosDeCriacao): string {
  return JSON.stringify({
    operacao: "produto.criar",
    nome: dados.nome,
    descricao: dados.descricao,
    categoria: dados.categoria,
    colecaoId: dados.colecaoId,
    campanhaId: dados.campanhaId,
    fornecedorId: dados.fornecedorId,
    precoCusto: dados.precoCusto,
    precoVenda: dados.precoVenda,
    ehNovidade: dados.ehNovidade,
  });
}

/** E11000 especificamente no índice de `idempotencyKey` (nunca mascara outra violação de unicidade, ex.: `codProduto`). */
function ehChaveDeIdempotenciaDuplicada(erro: unknown): boolean {
  if (typeof erro !== "object" || erro === null || (erro as { code?: unknown }).code !== 11000) return false;
  const keyPattern = (erro as { keyPattern?: Record<string, unknown> }).keyPattern;
  if (keyPattern) return "idempotencyKey" in keyPattern;
  return String((erro as { message?: unknown }).message ?? "").includes("idempotencyKey");
}

/**
 * Fase 8.1 (DT-01) — exclusão de PRODUTO recusada por saldo: HTTP 409 com o código estável `PRODUCT_HAS_STOCK` e o
 * campo `produtoId` (exigência histórica do backlog). Diferente de variante/tamanho (422 `VALIDATION_ERROR`, Fase 22.3,
 * mantidos sem mudança). A mensagem traz só a quantidade de peças — nenhum id, código interno ou dado de outra entidade.
 */
function recusaPorEstoqueDoProduto(saldos: number[]): ApiException {
  const pecas = saldos.filter((saldo) => saldo > 0).reduce((total, saldo) => total + saldo, 0);
  const mensagem =
    pecas > 0
      ? `Este produto ainda tem ${pecas} peça(s) em estoque. Zere o estoque de todos os tamanhos com uma saída de estoque (com motivo) antes de excluir o produto.`
      : "O estoque deste produto está inconsistente (saldo negativo). Regularize o estoque antes de excluir o produto.";
  return new ApiException({
    statusCode: HttpStatus.CONFLICT,
    code: ERROR_CODES.PRODUCT_HAS_STOCK,
    message: mensagem,
    errors: [{ field: "produtoId", message: mensagem }],
  });
}
