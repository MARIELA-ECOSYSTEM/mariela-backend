import { HttpStatus, Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectConnection } from "@nestjs/mongoose";
import { randomBytes } from "node:crypto";
import { isValidObjectId, Types, type Connection } from "mongoose";
import { ERROR_CODES } from "../../common/constants/error-codes.constant.js";
import { ApiException } from "../../common/exceptions/api.exception.js";
import type { Configuration } from "../../config/configuration.js";
import { executarEmTransacao } from "../../database/transacao.util.js";
import { DIAS_ZERADO_PARA_EXCLUSAO } from "../produtos/produtos.constants.js";
import { aptoParaExclusaoEm } from "../produtos/produtos-filtros.util.js";
import { ProdutosRepository } from "../produtos/produtos.repository.js";
import type { ProdutoDocument } from "../produtos/schemas/produto.schema.js";
import { midiaCapaDoProduto } from "../produtos/utils/midias.util.js";
import { FotosHistoricasRepository } from "./fotos-historicas/fotos-historicas.repository.js";
import { chavesDaConfiguracao, exigirBaseUrlPublica } from "./media-config.util.js";
import { CACHE_CONTROL_FOTO_HISTORICA, MEDIA_STORAGE, TAMANHO_MAXIMO_BYTES } from "./media.constants.js";
import type { MediaStorage } from "./media.types.js";
import { FOTO_VENDA, reduzirFotoParaVenda } from "./reduzir-foto.js";
import { UploadsMidiaRepository } from "./uploads/uploads-midia.repository.js";

/** Tamanho máximo de um lote de exclusão por requisição (nenhuma transação gigante: uma por produto). */
export const LIMITE_EXCLUSAO_EM_LOTE = 25;

export type MotivoBloqueioExclusao =
  | "SALDO_POSITIVO"
  | "PRAZO_NAO_CUMPRIDO"
  | "EM_AQUISICAO_RASCUNHO"
  | "DEVOLUCAO_PENDENTE"
  | "MOVIMENTACAO_CONCORRENTE"
  | "FOTO_HISTORICA_FALHOU";

export interface BloqueioExclusao {
  motivo: MotivoBloqueioExclusao;
  mensagem: string;
  /** Só em `PRAZO_NAO_CUMPRIDO`. */
  aptoEm?: string;
}

export interface ResultadoExclusaoEmLote {
  solicitados: number;
  excluidos: number;
  bloqueados: { id: string; codProduto: string | null; nome: string | null; motivo: MotivoBloqueioExclusao; mensagem: string }[];
}

/**
 * Aquisições (spec v3, seção 12; ajustes A-1 e A-5) — EXCLUSÃO FÍSICA do cadastro operacional do produto.
 *  1. Fora da transação: gera a foto histórica da capa ATUAL numa chave versionada pelo `__v` lido.
 *  2. Transação: relê o produto, exige a mesma versão e a elegibilidade, apaga o documento (condicional à versão e ao
 *     saldo zero), registra a chave efetiva em `fotos_historicas` e marca os uploads do produto como `removido`.
 *  3. Depois do commit: a manutenção da galeria (B-05) apaga os arquivos e, confirmada a exclusão, os registros.
 * Nada histórico é tocado (aquisições, vendas, movimentações). Se a transação falhar, a foto recém-gravada é apagada
 * (ou fica registrada como órfã para a manutenção).
 */
@Injectable()
export class ExclusaoProdutosService {
  private readonly logger = new Logger(ExclusaoProdutosService.name);

  constructor(
    private readonly produtosRepository: ProdutosRepository,
    private readonly uploadsRepository: UploadsMidiaRepository,
    private readonly fotosHistoricas: FotosHistoricasRepository,
    @InjectConnection() private readonly conexao: Connection,
    @Optional() @Inject(MEDIA_STORAGE) private readonly storage: MediaStorage | null,
    @Optional() private readonly configService?: ConfigService<Configuration>,
  ) {}

  /** Relógio (substituível em teste). */
  agora(): Date {
    return new Date();
  }

  /** Exclui um produto. Produto que já não existe → "ja_excluido" (idempotente). Bloqueio → 409 com `detalhes.motivo`. */
  async excluir(produtoId: string): Promise<"excluido" | "ja_excluido"> {
    if (!isValidObjectId(produtoId)) return "ja_excluido";
    const produto = await this.produtosRepository.encontrarPorId(produtoId);
    if (!produto) return "ja_excluido";
    const bloqueio = await this.verificarBloqueio(produto);
    if (bloqueio) throw paraConflito(bloqueio);

    const versao = produto.__v;
    const foto = await this.gerarFotoHistorica(produto, versao);
    let resultado: "excluido" | "ja_excluido";
    try {
      resultado = await executarEmTransacao(this.conexao, async (sessao) => {
        const atual = await this.produtosRepository.encontrarPorId(produtoId, sessao);
        if (!atual) return "ja_excluido" as const;
        if (atual.__v !== versao) throw paraConflito(movimentacaoConcorrente());
        const bloqueioNaTransacao = await this.verificarBloqueio(atual);
        if (bloqueioNaTransacao) throw paraConflito(bloqueioNaTransacao);
        const apagado = await this.produtosRepository.apagarSeVersaoZerada(produtoId, versao, sessao);
        if (!apagado) throw paraConflito(movimentacaoConcorrente());
        await this.uploadsRepository.marcarRemovidosDoProduto(atual._id, this.agora(), sessao);
        if (foto) await this.fotosHistoricas.registrar(produtoId, foto.chave, foto.url, versao, sessao);
        return "excluido" as const;
      });
    } catch (erro) {
      if (foto) await this.descartarFotoNaoEfetivada(produtoId, foto.chave);
      throw erro;
    }
    // Outra tentativa concorrente excluiu o produto primeiro: a foto DESTA tentativa nunca será efetiva (risco 9.2).
    if (resultado === "ja_excluido" && foto) await this.descartarFotoNaoEfetivada(produtoId, foto.chave);
    return resultado;
  }

  /** Lote sequencial (até 25 por requisição), uma transação por produto; repetível depois de interrupção. */
  async excluirEmLote(ids: readonly string[]): Promise<ResultadoExclusaoEmLote> {
    const unicos = [...new Set(ids)];
    const resultado: ResultadoExclusaoEmLote = { solicitados: unicos.length, excluidos: 0, bloqueados: [] };
    for (const id of unicos) {
      const produto = isValidObjectId(id) ? await this.produtosRepository.encontrarPorId(id) : null;
      try {
        await this.excluir(id);
        resultado.excluidos += 1;
      } catch (erro) {
        const motivo = (erro instanceof ApiException ? (erro.detalhes?.["motivo"] as MotivoBloqueioExclusao | undefined) : undefined) ?? "MOVIMENTACAO_CONCORRENTE";
        const mensagem = erro instanceof ApiException ? erro.message : "Falha inesperada ao excluir o produto.";
        if (!(erro instanceof ApiException)) this.logger.warn(`exclusao_produto.falha produtoId=${id} erro=${erro instanceof Error ? erro.name : typeof erro}`);
        resultado.bloqueados.push({ id, codProduto: produto?.codProduto ?? null, nome: produto?.nome ?? null, motivo, mensagem });
      }
    }
    return resultado;
  }

  /** Motivo pelo qual o produto NÃO pode ser excluído agora, ou `null` se é elegível. */
  async verificarBloqueio(produto: ProdutoDocument): Promise<BloqueioExclusao | null> {
    const saldoNaoZero = produto.quantidadeTotal !== 0 || produto.variantes.some((v) => v.tamanhos.some((t) => t.quantidade !== 0));
    if (saldoNaoZero) {
      return { motivo: "SALDO_POSITIVO", mensagem: "Este produto ainda tem estoque. Zere o estoque de todos os tamanhos antes de excluir." };
    }
    if (produto.aquisicaoId) {
      const emRascunho = await this.conexao.collection("aquisicoes").countDocuments({ _id: produto.aquisicaoId, situacao: "rascunho" });
      if (emRascunho > 0) {
        return { motivo: "EM_AQUISICAO_RASCUNHO", mensagem: "Este produto está numa aquisição em rascunho. Remova-o da aquisição ou descarte o rascunho antes." };
      }
    }
    const apto = aptoParaExclusaoEm(produto);
    if (!apto || apto.getTime() > this.agora().getTime()) {
      return {
        motivo: "PRAZO_NAO_CUMPRIDO",
        mensagem: `O produto só pode ser excluído depois de ${DIAS_ZERADO_PARA_EXCLUSAO} dias consecutivos com estoque zerado.`,
        ...(apto ? { aptoEm: apto.toISOString() } : {}),
      };
    }
    const devolucaoPendente = await this.conexao.collection("vendas").countDocuments({
      cancelamentos: { $elemMatch: { itens: { $elemMatch: { codProduto: produto.codProduto, restaurado: { $ne: true } } } } },
    });
    if (devolucaoPendente > 0) {
      return { motivo: "DEVOLUCAO_PENDENTE", mensagem: "Há devolução de venda deste produto aguardando retorno ao estoque. Conclua-a antes de excluir." };
    }
    return null;
  }

  /** Foto histórica da capa ATUAL (se houver capa). Sem storage, com capa → bloqueia (nunca perde a foto). */
  private async gerarFotoHistorica(produto: ProdutoDocument, versao: number): Promise<{ chave: string; url: string } | null> {
    const capa = midiaCapaDoProduto(produto);
    if (!capa) return null;
    const falha = (detalhe: string): never => {
      this.logger.warn(`exclusao_produto.foto_historica_falhou produtoId=${produto.id} motivo=${detalhe}`);
      throw paraConflito({ motivo: "FOTO_HISTORICA_FALHOU", mensagem: "Não foi possível preservar a foto principal do produto. Tente novamente mais tarde." });
    };
    if (!this.storage || !this.configService) return falha("storage_nao_configurado");
    const chaves = chavesDaConfiguracao(this.configService);
    if (!chaves.noEscopo(capa.chave)) return falha("origem_fora_do_escopo");
    let baseUrl: string;
    try {
      baseUrl = exigirBaseUrlPublica(this.configService);
    } catch {
      return falha("storage_nao_configurado");
    }
    let original: Uint8Array;
    try {
      const leitura = await this.storage.lerObjeto(capa.chave, { tamanhoMaximo: TAMANHO_MAXIMO_BYTES.image });
      if (leitura.estado !== "lido") return falha(`origem_${leitura.estado}`);
      original = leitura.bytes;
    } catch {
      return falha("storage_indisponivel:ler");
    }
    let bytes: Uint8Array;
    try {
      bytes = (await reduzirFotoParaVenda(original)).bytes;
    } catch {
      return falha("transformacao");
    }
    // Uma chave NOVA por tentativa (riscos 9.2/9.3): nunca regrava nem reaproveita a chave de outra tentativa.
    const chave = chaves.chaveDaFotoHistorica(produto.id, versao, randomBytes(8).toString("hex"));
    try {
      await this.storage.gravarObjeto(chave, bytes, { contentType: FOTO_VENDA.contentType, cacheControl: CACHE_CONTROL_FOTO_HISTORICA });
    } catch {
      return falha("storage_indisponivel:gravar");
    }
    return { chave, url: `${baseUrl}/${chave}` };
  }

  /**
   * A exclusão não se concretizou (ou outra tentativa a efetivou): apaga a foto desta tentativa ou a registra como órfã
   * (manutenção). Confere antes que ela NÃO é a efetiva — cobre o commit cujo resultado chegou como erro.
   */
  private async descartarFotoNaoEfetivada(produtoId: string, chave: string): Promise<void> {
    const efetiva = await this.conexao
      .collection("fotos_historicas")
      .findOne({ _id: new Types.ObjectId(produtoId) }, { projection: { chave: 1 } });
    if (efetiva?.["chave"] === chave) return; // outra execução concorrente efetivou exatamente esta chave
    try {
      await this.storage?.excluirObjeto(chave);
    } catch {
      await this.fotosHistoricas.registrarOrfa(produtoId, chave).catch(() => undefined);
    }
  }
}

function movimentacaoConcorrente(): BloqueioExclusao {
  return { motivo: "MOVIMENTACAO_CONCORRENTE", mensagem: "O produto foi alterado durante a exclusão (venda, entrada ou edição). Tente novamente." };
}

function paraConflito(bloqueio: BloqueioExclusao): ApiException {
  return new ApiException({
    statusCode: HttpStatus.CONFLICT,
    code: bloqueio.motivo === "SALDO_POSITIVO" ? ERROR_CODES.PRODUCT_HAS_STOCK : ERROR_CODES.CONFLICT,
    message: bloqueio.mensagem,
    errors: [{ field: "produtoId", message: bloqueio.mensagem }],
    detalhes: { motivo: bloqueio.motivo, ...(bloqueio.aptoEm ? { aptoEm: bloqueio.aptoEm } : {}) },
  });
}
