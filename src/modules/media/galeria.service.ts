import { randomUUID } from "node:crypto";
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Types } from "mongoose";
import { ApiException } from "../../common/exceptions/api.exception.js";
import type { Configuration } from "../../config/configuration.js";
import { ProdutosRepository } from "../produtos/produtos.repository.js";
import type { ProdutoDocument } from "../produtos/schemas/produto.schema.js";
import { idPrincipalDaVariante, imagensDaVariante, midiasOrdenadas } from "../produtos/utils/midias.util.js";
import type { ConfirmarUploadDto, SolicitarUploadGaleriaDto } from "./dto/galeria.dto.js";
import { chavesDaConfiguracao, exigirBaseUrlPublica, storageConfigurado } from "./media-config.util.js";
import { assinaturaDoFormatoConfere, validarArquivoDeclarado } from "./media-validacao.util.js";
import {
  BYTES_ASSINATURA_FORMATO,
  CACHE_CONTROL_MIDIA,
  EXPIRACAO_UPLOAD_SEGUNDOS,
  LIMITE_MIDIAS_GALERIA,
  MEDIA_STORAGE,
  PRAZO_LIMPEZA_UPLOAD_MS,
  type EstadoUploadMidia,
  type TipoMidia,
} from "./media.constants.js";
import type { MediaStorage, UploadGaleriaAutorizado } from "./media.types.js";
import type { UploadMidiaDocument } from "./uploads/schemas/upload-midia.schema.js";
import { UploadsMidiaRepository } from "./uploads/uploads-midia.repository.js";
import { MENSAGEM_DE_RECUSA } from "./validacao/validacao-midia.types.js";
import { ValidadorMidiaService } from "./validacao/validador-midia.service.js";
import { FotosHistoricasRepository } from "./fotos-historicas/fotos-historicas.repository.js";

/** Elemento de `Produto.midias` (subdocumento serializado com `id` no lugar de `_id`). */
export type MidiaSubdocumento = ProdutoDocument["midias"][number];

/** Fase 7 — principal efetiva de cada variante (todas as variantes do produto, na ordem delas). */
export interface PrincipalDaVariante {
  varianteId: string;
  /** A marcada ou a primeira imagem da variante pela ordem; `null` se a variante não tem imagens. */
  midiaPrincipalId: string | null;
}

export interface GaleriaResposta {
  /** Mídias ativas: imagens variante a variante (na ordem de cada galeria) e, por último, o vídeo do produto. */
  midias: MidiaSubdocumento[];
  variantes: PrincipalDaVariante[];
}

export interface ConfirmacaoResposta extends GaleriaResposta {
  midia: MidiaSubdocumento;
}

/**
 * Fase 7 — resposta do `DELETE`. `arquivoPendente: true` = a mídia já saiu da galeria, mas a exclusão do arquivo no
 * storage falhou; repetir o `DELETE` (ou rodar `midias:limpar-abandonadas`) conclui a exclusão. Nunca silencioso.
 */
export interface RemocaoResposta extends GaleriaResposta {
  arquivoPendente: boolean;
}

const ROTULO_ESTADO: Record<EstadoUploadMidia, string> = {
  pendente: "pendente",
  confirmando: "em confirmação",
  confirmado: "confirmado",
  removido: "removido",
  limpando: "em limpeza (expirado)",
  descartado: "descartado",
};

const MENSAGEM_MIDIA_NAO_ENCONTRADA = "Mídia não encontrada neste produto.";
const MENSAGEM_TIPO_SUBSTITUICAO = "A substituição precisa ser do mesmo tipo: imagem por imagem, vídeo por vídeo.";
const MENSAGEM_VARIANTE_SUBSTITUICAO = "A substituição precisa ser na mesma variante da imagem substituída.";
const MENSAGEM_VARIANTE_NAO_ENCONTRADA = "Variante não encontrada neste produto.";

function rotuloDoTipo(tipo: TipoMidia, quantidade: number): string {
  if (tipo === "image") return quantidade === 1 ? "imagem" : "imagens";
  return quantidade === 1 ? "vídeo" : "vídeos";
}

function contemMidia(produto: ProdutoDocument, midiaId: string): boolean {
  return produto.midias.some((midia) => midia._id === midiaId);
}

function encontrarMidiaOuFalhar(produto: ProdutoDocument, midiaId: string): MidiaSubdocumento {
  const midia = produto.midias.find((item) => item._id === midiaId);
  if (!midia) throw ApiException.notFound(MENSAGEM_MIDIA_NAO_ENCONTRADA);
  return midia;
}

function encontrarVariante(produto: ProdutoDocument, varianteId: string) {
  return produto.variantes.find((variante) => String(variante._id) === varianteId) ?? null;
}

function erroDeValidacao(campo: string, mensagem: string): ApiException {
  return ApiException.validation(mensagem, [{ field: campo, message: mensagem }]);
}

/** Imagens da galeria de uma variante, ou o vídeo do produto (`varianteId: null`). */
function midiasDoEscopo(produto: ProdutoDocument, tipo: TipoMidia, varianteId: string | null): MidiaSubdocumento[] {
  if (tipo === "image") return varianteId ? imagensDaVariante(produto.midias, varianteId) : [];
  return produto.midias.filter((midia) => midia.tipo === "video");
}

/**
 * Galeria de mídia do produto (`Produto.midias`) e ciclo de vida dos uploads (`uploads_midia`). Fase 7 — cada
 * IMAGEM pertence a uma variante (galeria por variante: ordem, principal e limite próprios); o vídeo é do produto.
 * O backend é a autoridade da associação: o cliente nunca envia URL nem chave, só `uploadId`, e a variante fica
 * fixada na solicitação.
 *
 * Toda mutação do produto passa por `ProdutosRepository.salvarComRetentativa` (concorrência otimista pelo `__v`,
 * 409 ao esgotar) e acontece numa ÚNICA escrita do documento. A coerência com `uploads_midia` e com o R2 segue uma
 * regra só: o produto é a verdade; o registro de upload e o objeto no storage são ajustados DEPOIS, por transições
 * condicionais idempotentes, reconciliáveis por uma nova chamada.
 */
/** Fase 8.6 — parâmetros do ciclo de manutenção da galeria. */
export const MANUTENCAO_GALERIA = {
  atrasoInicialMs: 60_000,
  intervaloMs: 10 * 60_000,
  loteProdutos: 20,
  loteArquivos: 50,
} as const;

export interface ResultadoManutencaoGaleria {
  /** Registros de upload apagados (produto excluído fisicamente e objeto já excluído do R2). */
  registrosRemovidos: number;
  /** Fotos históricas órfãs excluídas do R2. */
  fotosOrfasExcluidas: number;
  /** Arquivos excluídos do R2 neste ciclo. */
  arquivosExcluidos: number;
  /** Arquivos cuja exclusão continua pendente (tentados de novo no próximo ciclo). */
  arquivosPendentes: number;
}

@Injectable()
export class GaleriaService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(GaleriaService.name);

  constructor(
    private readonly configService: ConfigService<Configuration>,
    private readonly produtosRepository: ProdutosRepository,
    private readonly uploadsRepository: UploadsMidiaRepository,
    @Inject(MEDIA_STORAGE) private readonly storage: MediaStorage,
    private readonly validador: ValidadorMidiaService,
    private readonly fotosHistoricas: FotosHistoricasRepository,
  ) {}

  /** Fila por escopo (`produto:tipo:variante`) da reserva de vaga na solicitação (ver `emFilaDaGaleria`). */
  /** Fase 8.6 (B-05/B-14) — ciclo periódico de manutenção da galeria (ver `executarManutencao`). */
  private temporizadorManutencao: ReturnType<typeof setInterval> | null = null;
  private manutencaoEmAndamento: Promise<ResultadoManutencaoGaleria> | null = null;

  onApplicationBootstrap(): void {
    // Só com o storage configurado e fora dos testes (que chamam `executarManutencao` diretamente). `unref`: nunca
    // segura o processo; no plano Free do Render, roda enquanto a instância está acordada.
    if (process.env["NODE_ENV"] === "test" || !storageConfigurado(this.configService)) return;
    const ciclo = () => void this.executarManutencao().catch(() => undefined);
    setTimeout(ciclo, MANUTENCAO_GALERIA.atrasoInicialMs).unref();
    this.temporizadorManutencao = setInterval(ciclo, MANUTENCAO_GALERIA.intervaloMs);
    this.temporizadorManutencao.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.temporizadorManutencao) clearInterval(this.temporizadorManutencao);
    this.temporizadorManutencao = null;
    await Promise.allSettled([this.manutencaoEmAndamento]);
  }

  /**
   * Um ciclo de manutenção, nunca concorrente dentro do processo:
   *  1. (B-05) registros `removido` cujo arquivo ainda está no R2 (exclusão que falhou depois que a mídia saiu da
   *     galeria, ou mídias de produto excluído fisicamente): o objeto é excluído, com a proteção de prefixo do `DELETE`.
   *     Aquisições (ajuste A-5) — quando o produto já não existe, o REGISTRO só é apagado depois da exclusão confirmada
   *     do objeto; com o R2 indisponível, continua pendente para o próximo ciclo.
   *  2. (A-1) fotos históricas órfãs (gravadas por exclusões que não se concretizaram): apagadas do R2.
   * Falhas ficam para o próximo ciclo; nada é lançado para o chamador.
   */
  executarManutencao(): Promise<ResultadoManutencaoGaleria> {
    this.manutencaoEmAndamento ??= this.manutencao().finally(() => {
      this.manutencaoEmAndamento = null;
    });
    return this.manutencaoEmAndamento;
  }

  private async manutencao(): Promise<ResultadoManutencaoGaleria> {
    const resultado: ResultadoManutencaoGaleria = { registrosRemovidos: 0, arquivosExcluidos: 0, arquivosPendentes: 0, fotosOrfasExcluidas: 0 };
    for (const registro of await this.uploadsRepository.listarExclusoesPendentes(MANUTENCAO_GALERIA.loteArquivos)) {
      const produtoId = String(registro.produtoId);
      const pendente = await this.excluirArquivo(produtoId, registro._id, registro.chave);
      if (pendente) {
        resultado.arquivosPendentes += 1;
        continue;
      }
      resultado.arquivosExcluidos += 1;
      if (!(await this.produtosRepository.encontrarPorId(produtoId))) {
        await this.tolerarFalha("remover o registro do upload de produto excluído", registro._id, async () => {
          if (await this.uploadsRepository.removerRegistroComObjetoExcluido(registro._id)) resultado.registrosRemovidos += 1;
        });
      }
    }
    for (const foto of await this.fotosHistoricas.listarComOrfas(MANUTENCAO_GALERIA.loteProdutos)) {
      const chaves = chavesDaConfiguracao(this.configService);
      for (const orfa of foto.orfas) {
        // Releitura da chave efetiva IMEDIATAMENTE antes de cada exclusão (a listagem pode estar desatualizada): a foto
        // efetiva nunca é apagada. Com chaves únicas por tentativa (riscos 9.2/9.3), uma órfã nunca vira efetiva depois.
        if (orfa === foto.chave || orfa === (await this.fotosHistoricas.chaveEfetiva(foto._id))) {
          await this.fotosHistoricas.retirarOrfa(foto._id, orfa);
          continue;
        }
        if (!chaves.pertenceAoHistoricoDoProduto(orfa, String(foto._id))) {
          this.logger.error(`Foto órfã recusada: a chave não pertence ao histórico do produto ${String(foto._id)}.`);
          continue;
        }
        try {
          await this.storage.excluirObjeto(orfa);
          await this.fotosHistoricas.retirarOrfa(foto._id, orfa);
          resultado.fotosOrfasExcluidas += 1;
        } catch {
          resultado.arquivosPendentes += 1;
        }
      }
    }
    if (resultado.registrosRemovidos + resultado.arquivosExcluidos + resultado.arquivosPendentes + resultado.fotosOrfasExcluidas > 0) {
      this.logger.log(
        `Manutenção da galeria: ${resultado.arquivosExcluidos} arquivo(s) excluído(s), ${resultado.registrosRemovidos} registro(s) removido(s), ${resultado.fotosOrfasExcluidas} foto(s) histórica(s) órfã(s) excluída(s), ${resultado.arquivosPendentes} pendente(s).`,
      );
    }
    return resultado;
  }

  private readonly filasDaGaleria = new Map<string, Promise<void>>();

  /**
   * Autoriza um upload: cria o registro `pendente` (toda chave assinada fica rastreada) e só então assina a URL.
   * Não altera a galeria. Se a assinatura falhar, o registro vira `descartado` e a resposta é `STORAGE_UNAVAILABLE`.
   */
  async solicitarUpload(produtoId: string, dto: SolicitarUploadGaleriaDto, usuarioId: string | null): Promise<UploadGaleriaAutorizado> {
    exigirBaseUrlPublica(this.configService);
    const produto = await this.produtosRepository.encontrarPorIdOuFalhar(produtoId);
    const { extensao } = validarArquivoDeclarado(dto);

    // Fase 7 — imagem: variante obrigatória e do PRÓPRIO produto; vídeo: do produto, nunca de uma variante.
    const varianteId = dto.kind === "image" ? (dto.varianteId ?? null) : null;
    if (dto.kind === "video" && dto.varianteId) throw erroDeValidacao("varianteId", "Vídeos são do produto e não podem ser associados a uma variante.");
    if (dto.kind === "image" && (!varianteId || !encontrarVariante(produto, varianteId))) {
      throw erroDeValidacao("varianteId", MENSAGEM_VARIANTE_NAO_ENCONTRADA);
    }

    // Substituição: o alvo precisa ser uma mídia ATIVA deste produto, do MESMO tipo e (imagem) da MESMA variante. Ela
    // não conta no limite (sai na mesma escrita que a nova entra).
    const substituiMidiaId = dto.substituiMidiaId ?? null;
    if (substituiMidiaId) {
      const antiga = produto.midias.find((midia) => midia._id === substituiMidiaId);
      if (!antiga) throw ApiException.notFound("Mídia a substituir não encontrada neste produto.");
      if (antiga.tipo !== dto.kind) throw erroDeValidacao("substituiMidiaId", MENSAGEM_TIPO_SUBSTITUICAO);
      if (dto.kind === "image" && String(antiga.varianteId) !== varianteId) throw erroDeValidacao("substituiMidiaId", MENSAGEM_VARIANTE_SUBSTITUICAO);
    }

    const uploadId = randomUUID();
    // Chave 100% controlada pelo backend: produto + UUID novo + extensão canônica (nunca o nome original). Fase 7.6.2:
    // sob o prefixo de ambiente (`R2_KEY_PREFIX`), se houver — sem ele, exatamente a chave de antes.
    const chave = chavesDaConfiguracao(this.configService).chaveDaGaleria(produto.id, uploadId, extensao);
    const varianteObjectId = varianteId ? new Types.ObjectId(varianteId) : null;
    // "Conferir vagas" e "registrar o pendente" acontecem juntos, em fila por escopo: duas solicitações simultâneas
    // nunca contam a mesma vaga livre. A fila é deste processo; a garantia final é a revalidação na confirmação.
    await this.emFilaDaGaleria(`${produto.id}:${dto.kind}:${varianteId ?? "produto"}`, async () => {
      const atual = await this.produtosRepository.encontrarPorIdOuFalhar(produtoId);
      await this.garantirVagaNaSolicitacao(atual, dto.kind, varianteId, substituiMidiaId);
      const agora = Date.now();
      await this.uploadsRepository.criar({
        _id: uploadId,
        produtoId: produto._id,
        chave,
        tipo: dto.kind,
        contentType: dto.contentType,
        tamanho: dto.size,
        nomeOriginal: dto.fileName.trim(),
        substituiMidiaId,
        varianteId: varianteObjectId,
        criadoPor: usuarioId,
        criadoEm: new Date(agora),
        urlExpiraEm: new Date(agora + EXPIRACAO_UPLOAD_SEGUNDOS * 1000),
        limpezaApos: new Date(agora + PRAZO_LIMPEZA_UPLOAD_MS),
      });
    });

    let uploadUrl: string;
    try {
      uploadUrl = await this.storage.assinarUpload({
        key: chave,
        contentType: dto.contentType,
        contentLength: dto.size,
        expiresInSeconds: EXPIRACAO_UPLOAD_SEGUNDOS,
        cacheControl: CACHE_CONTROL_MIDIA,
      });
    } catch (erro) {
      await this.tolerarFalha("descartar registro após falha de assinatura", uploadId, () => this.uploadsRepository.marcarDescartado(uploadId));
      throw erro instanceof ApiException ? erro : ApiException.storageUnavailable();
    }

    return {
      uploadId,
      uploadUrl,
      method: "PUT",
      headers: { "Content-Type": dto.contentType, "Cache-Control": CACHE_CONTROL_MIDIA },
      expiresIn: EXPIRACAO_UPLOAD_SEGUNDOS,
    };
  }

  /**
   * Confirma um upload e inclui a mídia na galeria da variante registrada. Ordem: registro do produto → produto
   * ativo → reconciliação (o produto já referencia o `uploadId`) → estado `pendente` → prazo → objeto no storage
   * (existência, tamanho, `Content-Type`) → assinatura real do formato → conteúdo completo (ETag) → validação
   * estrutural e decodificação (subprocesso isolado) → reserva `confirmando` → escrita atômica do produto (variante,
   * limite, substituição e principal validados DENTRO da mutação) → registro `confirmado` → exclusão do arquivo
   * substituído. Qualquer recusa ou falha antes da escrita deixa o registro `pendente` e a galeria intacta.
   */
  async confirmarUpload(produtoId: string, uploadId: string, dto: ConfirmarUploadDto, usuarioId: string | null): Promise<ConfirmacaoResposta> {
    const registro = await this.uploadsRepository.encontrarPorId(uploadId);
    if (!registro || String(registro.produtoId) !== produtoId) throw ApiException.notFound("Upload não encontrado para este produto.");

    // A intenção registrada na SOLICITAÇÃO é a fonte de verdade da substituição. O corpo pode repeti-la, nunca
    // trocá-la nem introduzi-la.
    const alvo = registro.substituiMidiaId ?? null;
    if (dto.substituiMidiaId !== undefined && dto.substituiMidiaId !== alvo) {
      throw ApiException.conflict(
        alvo
          ? "O substituiMidiaId informado é diferente do registrado na solicitação deste upload."
          : "Este upload foi solicitado sem substituição; a confirmação não pode introduzir uma.",
      );
    }

    const produto = await this.produtosRepository.encontrarPorIdOuFalhar(produtoId);
    if (contemMidia(produto, uploadId)) {
      // Repetição (ou retomada depois de falha parcial): a mídia já está na galeria — só conclui os registros.
      await this.concluirRegistros(produtoId, uploadId, alvo && !contemMidia(produto, alvo) ? alvo : null, true);
      return this.respostaConfirmacao(produto, uploadId);
    }

    // `confirmando` = retomada/repetição de uma confirmação (a limpeza nunca toca esse estado).
    if (registro.estado !== "pendente" && registro.estado !== "confirmando") {
      throw ApiException.conflict(`Este upload não pode ser confirmado: ele está ${ROTULO_ESTADO[registro.estado]}.`);
    }
    if (registro.estado === "pendente" && Date.now() > registro.limpezaApos.getTime()) {
      throw ApiException.conflict("Upload expirado. Solicite um novo upload.");
    }
    if (registro.tipo === "video" && dto.principal) throw erroDeValidacao("principal", "Somente imagens podem ser a imagem principal.");
    const varianteId = registro.varianteId ? String(registro.varianteId) : null;
    if (registro.tipo === "image" && !varianteId) {
      // Registro sem variante (anterior à Fase 7): não há galeria de destino — um novo upload resolve.
      throw ApiException.conflict("Este upload não tem variante registrada. Solicite um novo upload para a variante desejada.");
    }

    const baseUrl = exigirBaseUrlPublica(this.configService);
    await this.verificarObjeto(registro);

    // RESERVA atômica antes de gravar o produto: as verificações acima são assíncronas e o estado lido no início pode
    // estar velho. Se a limpeza assumiu o registro (`limpando`) ou ele venceu, nenhuma escrita no produto acontece.
    const tokenReserva = randomUUID();
    if (!(await this.uploadsRepository.reservarParaConfirmacao(uploadId, tokenReserva, new Date()))) {
      const atual = await this.produtosRepository.encontrarPorIdOuFalhar(produtoId);
      if (contemMidia(atual, uploadId)) {
        // Uma confirmação concorrente do mesmo upload concluiu primeiro: resultado idempotente.
        await this.concluirRegistros(produtoId, uploadId, null, true);
        return this.respostaConfirmacao(atual, uploadId);
      }
      throw ApiException.conflict("Este upload não pode mais ser confirmado (expirado, em limpeza ou encerrado). Solicite um novo upload.");
    }

    const agora = new Date();
    const desfecho: { substituida: { id: string; chave: string } | null } = { substituida: null };
    const salvo = await this.gravarComReserva(uploadId, tokenReserva, () =>
      this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
        desfecho.substituida = null;
        // Uma confirmação concorrente do mesmo upload já gravou: nada a fazer (nunca duplica).
        if (contemMidia(documento, uploadId)) return;

        // A variante pode ter sido removida entre a solicitação e a confirmação: a imagem não tem mais destino.
        const variante = varianteId ? encontrarVariante(documento, varianteId) : null;
        if (registro.tipo === "image" && !variante) throw ApiException.conflict("A variante desta imagem não existe mais. Solicite um novo upload.");

        const doEscopo = midiasDoEscopo(documento, registro.tipo, varianteId);
        let ordem = doEscopo.reduce((maior, midia) => Math.max(maior, midia.ordem + 1), 0);
        let principal = dto.principal === true;
        let antiga: MidiaSubdocumento | null = null;

        if (alvo) {
          // Revalidado DENTRO da mutação: o alvo pode ter sido removido (ou já substituído) depois da solicitação.
          antiga = documento.midias.find((midia) => midia._id === alvo) ?? null;
          if (!antiga) throw ApiException.conflict("A mídia a ser substituída não está mais na galeria. Solicite um novo upload.");
          if (antiga.tipo !== registro.tipo) throw ApiException.conflict(MENSAGEM_TIPO_SUBSTITUICAO);
          if (registro.tipo === "image" && String(antiga.varianteId) !== varianteId) throw ApiException.conflict(MENSAGEM_VARIANTE_SUBSTITUICAO);
          ordem = antiga.ordem;
          if (variante && variante.midiaPrincipalId === antiga._id) principal = true;
        }

        this.garantirLimite(doEscopo.length, registro.tipo, antiga?._id ?? null);

        if (antiga) {
          if (variante && variante.midiaPrincipalId === antiga._id) variante.midiaPrincipalId = null;
          documento.midias.pull({ _id: antiga._id });
          desfecho.substituida = { id: antiga._id, chave: antiga.chave };
        }
        documento.midias.push({
          _id: uploadId,
          tipo: registro.tipo,
          chave: registro.chave,
          url: `${baseUrl}/${registro.chave}`,
          contentType: registro.contentType,
          tamanho: registro.tamanho,
          nomeOriginal: registro.nomeOriginal,
          varianteId: registro.tipo === "image" ? registro.varianteId : null,
          ordem,
          criadoEm: agora,
          criadoPor: usuarioId,
        });
        if (principal && variante) variante.midiaPrincipalId = uploadId;
      }),
    );

    await this.concluirRegistros(produtoId, uploadId, desfecho.substituida?.id ?? null, false);
    // O arquivo substituído saiu da galeria nesta escrita: o objeto também sai do storage (pendência registrada se falhar).
    if (desfecho.substituida) await this.excluirArquivo(produtoId, desfecho.substituida.id, desfecho.substituida.chave);
    return this.respostaConfirmacao(salvo, uploadId);
  }

  async listar(produtoId: string): Promise<GaleriaResposta> {
    return this.galeria(await this.produtosRepository.encontrarPorIdOuFalhar(produtoId));
  }

  /** A imagem passa a ser a principal da variante a que pertence (só da própria galeria). */
  async definirPrincipal(produtoId: string, midiaId: string): Promise<GaleriaResposta> {
    const salvo = await this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
      const midia = encontrarMidiaOuFalhar(documento, midiaId);
      if (midia.tipo !== "image") throw erroDeValidacao("midiaId", "Somente imagens podem ser a imagem principal.");
      const variante = midia.varianteId ? encontrarVariante(documento, String(midia.varianteId)) : null;
      if (!variante) throw ApiException.conflict("A imagem não pertence a nenhuma variante deste produto.");
      variante.midiaPrincipalId = midiaId;
    });
    return this.galeria(salvo);
  }

  /** `midiaIds` precisa ser exatamente o conjunto atual das imagens DA VARIANTE (conferido dentro da mutação). */
  async reordenar(produtoId: string, varianteId: string, midiaIds: string[]): Promise<GaleriaResposta> {
    if (new Set(midiaIds).size !== midiaIds.length) {
      throw erroDeValidacao("midiaIds", "A lista de mídias contém ids repetidos.");
    }
    const salvo = await this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
      if (!encontrarVariante(documento, varianteId)) throw erroDeValidacao("varianteId", MENSAGEM_VARIANTE_NAO_ENCONTRADA);
      const atuais = imagensDaVariante(documento.midias, varianteId);
      const idsAtuais = new Set(atuais.map((midia) => midia._id));
      if (midiaIds.length !== idsAtuais.size || midiaIds.some((id) => !idsAtuais.has(id))) {
        throw erroDeValidacao("midiaIds", "A lista deve conter exatamente todas as imagens atuais da variante, sem ausentes nem de outras variantes.");
      }
      for (const midia of atuais) midia.ordem = midiaIds.indexOf(midia._id);
    });
    return this.galeria(salvo);
  }

  /**
   * Tira a mídia da galeria (e da principal da variante) numa escrita só; marca o registro `removido`; e EXCLUI o
   * objeto do storage. Falha no storage depois da escrita = `arquivoPendente: true` (a mídia já saiu da galeria).
   * Repetir o `DELETE` de uma mídia que já saiu retoma a exclusão pendente do arquivo (idempotente).
   */
  async remover(produtoId: string, midiaId: string): Promise<RemocaoResposta> {
    const produto = await this.produtosRepository.encontrarPorIdOuFalhar(produtoId);
    if (!contemMidia(produto, midiaId)) {
      // Retomada: a mídia já saiu da galeria antes. Conclui a marcação e/ou a exclusão do arquivo, se pendentes.
      await this.uploadsRepository.marcarRemovidoSeConfirmado(midiaId, produtoId, new Date());
      const registro = await this.uploadsRepository.encontrarPorId(midiaId);
      if (!registro || String(registro.produtoId) !== produtoId || registro.estado !== "removido") {
        throw ApiException.notFound(MENSAGEM_MIDIA_NAO_ENCONTRADA);
      }
      const arquivoPendente = registro.objetoExcluidoEm ? false : await this.excluirArquivo(produtoId, registro._id, registro.chave);
      return { ...this.galeria(produto), arquivoPendente };
    }

    let chave = "";
    const salvo = await this.produtosRepository.salvarComRetentativa(produtoId, (documento) => {
      const midia = encontrarMidiaOuFalhar(documento, midiaId);
      chave = midia.chave;
      const variante = midia.varianteId ? encontrarVariante(documento, String(midia.varianteId)) : null;
      if (variante && variante.midiaPrincipalId === midiaId) variante.midiaPrincipalId = null;
      documento.midias.pull({ _id: midiaId });
    });
    await this.tolerarFalha("marcar upload como removido", midiaId, () => this.uploadsRepository.marcarRemovido(midiaId, new Date()));
    const arquivoPendente = await this.excluirArquivo(produtoId, midiaId, chave);
    return { ...this.galeria(salvo), arquivoPendente };
  }

  /**
   * Fase 7 — exclui o objeto de uma mídia que JÁ saiu da galeria e registra a exclusão. Devolve `true` quando a
   * exclusão ficou PENDENTE (falha do storage). Proteção: só exclui chaves do próprio produto
   * (`[prefixo/]products/{produtoId}/…`, Fase 7.6.2), nunca uma chave arbitrária nem fora do prefixo de ambiente; a
   * exclusão no S3/R2 é idempotente.
   */
  private async excluirArquivo(produtoId: string, uploadId: string, chave: string): Promise<boolean> {
    if (!chavesDaConfiguracao(this.configService).pertenceAoProduto(chave, produtoId)) {
      this.logger.error(`Exclusão recusada: a chave do upload ${uploadId} não pertence ao produto ${produtoId}.`);
      return true;
    }
    try {
      await this.storage.excluirObjeto(chave);
    } catch (erro) {
      const nome = erro instanceof Error ? erro.name : typeof erro;
      this.logger.warn(`Exclusão do arquivo do upload ${uploadId} pendente (${nome}); será retomada pela manutenção da galeria (ou por novo DELETE).`);
      return true;
    }
    await this.tolerarFalha("registrar a exclusão do arquivo", uploadId, () => this.uploadsRepository.marcarObjetoExcluido(uploadId, new Date()));
    return false;
  }

  /**
   * Executa a escrita do produto segurando a reserva de confirmação. Se a escrita for RECUSADA com certeza (erro de
   * domínio antes de qualquer gravação), a reserva volta a `pendente` (só pelo dono, via token). Qualquer outro erro
   * mantém `confirmando`: a limpeza nunca o toca, e a próxima confirmação reentra e reconcilia.
   */
  private async gravarComReserva<T>(uploadId: string, token: string, gravar: () => Promise<T>): Promise<T> {
    try {
      return await gravar();
    } catch (erro) {
      if (erro instanceof ApiException) {
        await this.tolerarFalha("liberar a reserva de confirmação", uploadId, () => this.uploadsRepository.liberarReservaDeConfirmacao(uploadId, token));
      }
      throw erro;
    }
  }

  /** Limite do escopo (imagens da variante ou vídeos do produto). Substituição não consome vaga. */
  private garantirLimite(quantidadeAtual: number, tipo: TipoMidia, substituida: string | null): void {
    if (substituida) return;
    const limite = LIMITE_MIDIAS_GALERIA[tipo];
    if (quantidadeAtual >= limite) {
      throw ApiException.conflict(`Limite de ${limite} ${rotuloDoTipo(tipo, limite)} ${tipo === "image" ? "por variante" : "por produto"} atingido.`);
    }
  }

  /** Na SOLICITAÇÃO, além das mídias ativas, contam as vagas reservadas por uploads novos em andamento no mesmo escopo. */
  private async garantirVagaNaSolicitacao(produto: ProdutoDocument, tipo: TipoMidia, varianteId: string | null, substituida: string | null): Promise<void> {
    const atuais = midiasDoEscopo(produto, tipo, varianteId).length;
    this.garantirLimite(atuais, tipo, substituida);
    if (substituida) return;
    const limite = LIMITE_MIDIAS_GALERIA[tipo];
    const reservas = await this.uploadsRepository.contarReservasDeVagas(
      produto._id,
      tipo,
      varianteId ? new Types.ObjectId(varianteId) : null,
      new Date(),
      produto.midias.map((midia) => midia._id),
    );
    if (atuais + reservas >= limite) {
      throw ApiException.conflict(
        `Limite de ${limite} ${rotuloDoTipo(tipo, limite)} ${tipo === "image" ? "por variante" : "por produto"} atingido, contando ${reservas} envio(s) ainda não confirmado(s). ` +
          "Conclua esses envios ou aguarde até 10 minutos para que expirem.",
      );
    }
  }

  /** Executa `operacao` depois de todas as anteriores com a mesma chave (fila em memória, deste processo). */
  private async emFilaDaGaleria<T>(chave: string, operacao: () => Promise<T>): Promise<T> {
    const anterior = this.filasDaGaleria.get(chave) ?? Promise.resolve();
    const atual = anterior.then(operacao, operacao);
    const marcador = atual.then(
      () => undefined,
      () => undefined,
    );
    this.filasDaGaleria.set(chave, marcador);
    try {
      return await atual;
    } finally {
      if (this.filasDaGaleria.get(chave) === marcador) this.filasDaGaleria.delete(chave);
    }
  }

  private async verificarObjeto(registro: UploadMidiaDocument): Promise<void> {
    const ausente = () => erroDeValidacao("uploadId", "O arquivo não foi encontrado no armazenamento. Envie o arquivo antes de confirmar.");
    const inspecao = await this.chamarStorage(() => this.storage.inspecionarObjeto(registro.chave));
    if (!inspecao.existe) throw ausente();
    if (inspecao.tamanho !== registro.tamanho) {
      throw erroDeValidacao("size", "O tamanho do arquivo enviado é diferente do declarado na solicitação.");
    }
    const tipoRecebido = inspecao.contentType?.split(";")[0]?.trim().toLowerCase() ?? null;
    if (tipoRecebido !== registro.contentType) {
      throw erroDeValidacao("contentType", "O tipo do arquivo enviado é diferente do declarado na solicitação.");
    }
    // Rejeição barata antes de baixar o arquivo inteiro: os primeiros bytes já precisam ser do formato declarado.
    const bytes = await this.chamarStorage(() => this.storage.lerPrimeirosBytes(registro.chave, BYTES_ASSINATURA_FORMATO));
    if (bytes === null) throw ausente();
    if (!assinaturaDoFormatoConfere(registro.contentType, bytes)) {
      throw erroDeValidacao("contentType", "O conteúdo do arquivo não corresponde ao formato declarado.");
    }

    // Conteúdo COMPLETO (≤ tamanho registrado), condicionado ao ETag inspecionado, e validação estrutural +
    // decodificação real num subprocesso isolado. Só depois disso a reserva e a escrita da galeria acontecem.
    const leitura = await this.chamarStorage(() =>
      this.storage.lerObjeto(registro.chave, { tamanhoMaximo: registro.tamanho, ...(inspecao.etag ? { ifMatch: inspecao.etag } : {}) }),
    );
    if (leitura.estado === "ausente") throw ausente();
    if (leitura.estado === "alterado" || leitura.bytes.length !== registro.tamanho) {
      throw ApiException.conflict("O arquivo foi alterado durante a confirmação. Confirme novamente.");
    }
    const resultado = await this.validador.validar(registro.contentType, leitura.bytes);
    if (!resultado.valido) {
      // O detalhe técnico fica só no log; o cliente recebe a mensagem pública do motivo.
      this.logger.warn(`Upload ${registro._id} recusado na validação de conteúdo (${resultado.motivo}: ${resultado.detalhe}).`);
      throw erroDeValidacao("arquivo", MENSAGEM_DE_RECUSA[resultado.motivo]);
    }
  }

  /** Falha inesperada de uma implementação de storage vira `STORAGE_UNAVAILABLE` (o provider R2 já lança assim). */
  private async chamarStorage<T>(operacao: () => Promise<T>): Promise<T> {
    try {
      return await operacao();
    } catch (erro) {
      throw erro instanceof ApiException ? erro : ApiException.storageUnavailable();
    }
  }

  /**
   * Ajusta `uploads_midia` depois que o produto já reflete a verdade. Melhor esforço: uma falha aqui é registrada e
   * NÃO desfaz a resposta (o produto já foi gravado) — a próxima confirmação/remoção reconcilia.
   */
  private async concluirRegistros(produtoId: string, uploadId: string, substituida: string | null, reconciliando: boolean): Promise<void> {
    await this.tolerarFalha("marcar upload como confirmado", uploadId, () => this.uploadsRepository.marcarConfirmado(uploadId, new Date()));
    if (!substituida) return;
    // Na reconciliação só um registro `confirmado` (que de fato esteve na galeria) pode virar `removido`.
    await this.tolerarFalha("marcar upload substituído como removido", substituida, () =>
      reconciliando
        ? this.uploadsRepository.marcarRemovidoSeConfirmado(substituida, produtoId, new Date())
        : this.uploadsRepository.marcarRemovido(substituida, new Date()),
    );
  }

  private async tolerarFalha(operacao: string, uploadId: string, acao: () => Promise<unknown>): Promise<void> {
    try {
      await acao();
    } catch (erro) {
      const nome = erro instanceof Error ? erro.name : typeof erro;
      this.logger.warn(`Falha ao ${operacao} (upload ${uploadId}, ${nome}); será reconciliado na próxima chamada.`);
    }
  }

  private galeria(produto: ProdutoDocument): GaleriaResposta {
    return {
      midias: midiasOrdenadas(produto),
      variantes: produto.variantes.map((variante) => ({
        varianteId: String(variante._id),
        midiaPrincipalId: idPrincipalDaVariante(produto.midias, variante),
      })),
    };
  }

  private respostaConfirmacao(produto: ProdutoDocument, uploadId: string): ConfirmacaoResposta {
    return { midia: encontrarMidiaOuFalhar(produto, uploadId), ...this.galeria(produto) };
  }
}
