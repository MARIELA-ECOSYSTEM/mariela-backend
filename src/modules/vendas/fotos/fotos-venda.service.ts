import { Inject, Injectable, Logger, Optional, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Types, type Model } from "mongoose";
import type { Configuration } from "../../../config/configuration.js";
import { chavesDaConfiguracao, exigirBaseUrlPublica } from "../../media/media-config.util.js";
import { CACHE_CONTROL_SNAPSHOT_VENDA, MEDIA_STORAGE, TAMANHO_MAXIMO_BYTES } from "../../media/media.constants.js";
import type { LeituraObjeto, MediaStorage } from "../../media/media.types.js";
import { Venda, type FotoSnapshotItem, type VendaDocument } from "../schemas/venda.schema.js";
import { FOTO_VENDA, reduzirFotoParaVenda, type FotoReduzida } from "./reduzir-foto-venda.js";

/** Desfecho de UMA tentativa de gerar a cópia de um item. */
export type DesfechoFotoVenda =
  | "gerada"
  /** O item não está mais `pendente` (outra execução concluiu, ou já falhou de vez): nada feito. */
  | "ignorada"
  /** Falha passageira (storage indisponível/não configurado): continua `pendente` para a retentativa. */
  | "adiada"
  /** Falha definitiva (origem ausente/ilegível, transformação impossível, tentativas esgotadas). */
  | "falhou";

export interface ResultadoReprocessamento {
  itens: number;
  geradas: number;
  adiadas: number;
  falhas: number;
  ignoradas: number;
}

/** Falha classificada: `definitiva` encerra o item; senão conta uma tentativa. */
class FalhaFotoVenda extends Error {
  constructor(
    readonly codigo: string,
    readonly definitiva: boolean,
  ) {
    super(codigo);
  }
}

/** Fase 7.1 — limites da geração/retentativa (constantes do projeto; sem variável de ambiente nova). */
export const RETENTATIVA_FOTOS_VENDA = {
  /** Tentativas por item (geração logo após a venda + retentativas); esgotadas → `falhou`. */
  maxTentativas: 5,
  /** Intervalo da retentativa em segundo plano. O primeiro ciclo roda depois dele (nunca no boot). */
  intervaloMs: 10 * 60 * 1000,
  /** Um item só é retentado depois de ficar este tempo sem alteração (não disputa com a geração em andamento). */
  idadeMinimaMs: 2 * 60 * 1000,
  /** Vendas lidas por ciclo. */
  loteVendas: 50,
} as const;

/**
 * Fase 7.1 — CÓPIA REDUZIDA da foto da variante vendida, preservada com a venda (`ItemVenda.fotoSnapshot`).
 *
 * Fluxo: a venda é gravada com o item `pendente` e a ORIGEM fixada (chave da principal da variante naquele momento).
 * Depois da transação confirmada, `agendar` gera a cópia EM SEGUNDO PLANO — a resposta do PDV não espera o R2 e
 * nenhuma falha daqui afeta a venda. Geração: lê o original → reduz para WebP (≤ 640×640) → grava em
 * `sales-snapshots/{vendaId}/{itemId}.webp` → só ENTÃO marca `gerada` com URL e dimensões (escrita condicional ao
 * item ainda `pendente`, com a mesma origem).
 *
 * Idempotência: a chave é determinística (uma por item); regravar substitui o mesmo objeto, nunca cria outro. Uma
 * execução que perde a corrida para outra encontra o item já `gerada` e não altera nada. Nenhum caminho EXCLUI
 * objetos de `sales-snapshots/`.
 *
 * Retentativa: falhas passageiras deixam o item `pendente` (com `tentativas` e `ultimoErro`); um ciclo periódico
 * (`setInterval` com `unref`, iniciado em `onApplicationBootstrap`, só com storage configurado) retenta os
 * pendentes "parados" há `idadeMinimaMs`. Esgotadas as tentativas, o item fica `falhou` e a interface mantém o fallback.
 */
@Injectable()
export class FotosVendaService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(FotosVendaService.name);
  /** Gerações em andamento NESTE processo (`vendaId:itemId`) — evita trabalho duplicado concorrente local. */
  private readonly emAndamento = new Map<string, Promise<DesfechoFotoVenda>>();
  private temporizador: ReturnType<typeof setInterval> | null = null;
  private cicloEmAndamento: Promise<ResultadoReprocessamento | null> | null = null;

  constructor(
    @InjectModel(Venda.name) private readonly vendaModel: Model<VendaDocument>,
    // Opcionais: os testes de domínio montam `VendasModule` sem `ConfigModule` (sem storage). Sem eles a geração
    // registra uma falha passageira e o item fica `pendente` — nunca quebra a venda.
    @Optional() @Inject(MEDIA_STORAGE) private readonly storage: MediaStorage | null,
    @Optional() private readonly configService?: ConfigService<Configuration>,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.storage || !this.configService) return;
    this.temporizador = setInterval(() => {
      void this.executarCiclo();
    }, RETENTATIVA_FOTOS_VENDA.intervaloMs);
    this.temporizador.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.temporizador) clearInterval(this.temporizador);
    this.temporizador = null;
    // Shutdown gracioso: deixa terminar o que já começou (cada geração é curta) para não escrever depois do fechamento.
    await Promise.allSettled([...this.emAndamento.values(), this.cicloEmAndamento]);
  }

  /** Dispara, sem esperar, a geração dos itens `pendente` da venda recém-confirmada. Nunca lança. */
  agendar(venda: VendaDocument): void {
    for (const item of venda.itens) {
      const snapshot = item.fotoSnapshot;
      if (snapshot?.estado !== "pendente") continue;
      void this.gerarItem(venda.id, String((item as unknown as { _id: Types.ObjectId })._id), snapshot.origemChave);
    }
  }

  /** Promessa de todas as gerações em andamento (testes e shutdown). */
  async aguardarEmAndamento(): Promise<void> {
    await Promise.allSettled([...this.emAndamento.values()]);
  }

  /**
   * Uma tentativa para UM item. Nunca lança: todo erro vira desfecho e é registrado no item e no log. Uma segunda
   * chamada para o mesmo item enquanto a primeira está em andamento (neste processo) recebe a mesma promessa.
   */
  gerarItem(vendaId: string, itemId: string, origemChave: string): Promise<DesfechoFotoVenda> {
    const chaveLocal = `${vendaId}:${itemId}`;
    const existente = this.emAndamento.get(chaveLocal);
    if (existente) return existente;
    const execucao = this.gerarItemInterno(vendaId, itemId, origemChave)
      .catch((erro: unknown) => {
        // Só chega aqui erro ao REGISTRAR o desfecho (ex.: banco indisponível): o item continua como estava.
        this.logger.warn(`fotos_venda.registro_falhou vendaId=${vendaId} itemId=${itemId} erro=${nomeDoErro(erro)}`);
        return "adiada" as const;
      })
      .finally(() => this.emAndamento.delete(chaveLocal));
    this.emAndamento.set(chaveLocal, execucao);
    return execucao;
  }

  /**
   * Retentativa: itens `pendente` sem alteração há `idadeMinimaMs`. Público para os testes e para operação manual.
   * Sequencial (um item por vez) — o objetivo é recuperar, não competir com as vendas por banda/CPU.
   */
  async reprocessarPendentes(opcoes: { idadeMinimaMs?: number; loteVendas?: number } = {}): Promise<ResultadoReprocessamento> {
    const limite = new Date(Date.now() - (opcoes.idadeMinimaMs ?? RETENTATIVA_FOTOS_VENDA.idadeMinimaMs));
    const vendas = await this.vendaModel
      .find({ itens: { $elemMatch: { "fotoSnapshot.estado": "pendente", "fotoSnapshot.atualizadoEm": { $lte: limite } } } }, { itens: 1 })
      .sort({ _id: 1 })
      .limit(opcoes.loteVendas ?? RETENTATIVA_FOTOS_VENDA.loteVendas)
      .lean<{ _id: Types.ObjectId; itens: { _id: Types.ObjectId; fotoSnapshot?: FotoSnapshotItem | null }[] }[]>();
    const resultado: ResultadoReprocessamento = { itens: 0, geradas: 0, adiadas: 0, falhas: 0, ignoradas: 0 };
    for (const venda of vendas) {
      for (const item of venda.itens) {
        const snapshot = item.fotoSnapshot;
        if (snapshot?.estado !== "pendente" || snapshot.atualizadoEm > limite) continue;
        resultado.itens += 1;
        const desfecho = await this.gerarItem(String(venda._id), String(item._id), snapshot.origemChave);
        if (desfecho === "gerada") resultado.geradas += 1;
        else if (desfecho === "adiada") resultado.adiadas += 1;
        else if (desfecho === "falhou") resultado.falhas += 1;
        else resultado.ignoradas += 1;
      }
    }
    return resultado;
  }

  /** Um ciclo da retentativa em segundo plano (nunca dois ao mesmo tempo neste processo). Nunca lança. */
  executarCiclo(): Promise<ResultadoReprocessamento | null> {
    if (this.cicloEmAndamento) return this.cicloEmAndamento;
    const ciclo = this.reprocessarPendentes()
      .then((resultado) => {
        if (resultado.itens > 0) {
          this.logger.log(
            `fotos_venda.retentativa itens=${resultado.itens} geradas=${resultado.geradas} adiadas=${resultado.adiadas} falhas=${resultado.falhas} ignoradas=${resultado.ignoradas}`,
          );
        }
        return resultado;
      })
      .catch((erro: unknown) => {
        this.logger.warn(`fotos_venda.retentativa_falhou erro=${nomeDoErro(erro)}`);
        return null;
      })
      .finally(() => {
        this.cicloEmAndamento = null;
      });
    this.cicloEmAndamento = ciclo;
    return ciclo;
  }

  private async gerarItemInterno(vendaId: string, itemId: string, origemChave: string): Promise<DesfechoFotoVenda> {
    // Fase 7.6.2 — mesma resolução de chaves da galeria: sob o prefixo de ambiente (`R2_KEY_PREFIX`), se houver.
    const chaves = chavesDaConfiguracao(this.configService);
    const chave = chaves.chaveDaFotoDaVenda(vendaId, itemId, FOTO_VENDA.extensao);
    // Item já gerado (ou falho de vez, ou com outra origem): nada a fazer — nem leitura nem regravação no R2.
    const atual = await this.lerSnapshot(vendaId, itemId);
    if (atual?.estado !== "pendente" || atual.origemChave !== origemChave) return "ignorada";
    try {
      const { storage, baseUrl } = this.storageConfigurado();
      // A origem precisa estar no escopo do ambiente: fora dele, nada é lido (falha definitiva, nunca retentada).
      if (!chaves.noEscopo(origemChave)) throw new FalhaFotoVenda("origem_fora_do_escopo", true);
      const original = await this.lerOriginal(storage, origemChave);
      let reduzida: FotoReduzida;
      try {
        reduzida = await reduzirFotoParaVenda(original);
      } catch (erro) {
        throw new FalhaFotoVenda(`transformacao:${codigoDoErro(erro)}`, true);
      }
      try {
        await storage.gravarObjeto(chave, reduzida.bytes, { contentType: FOTO_VENDA.contentType, cacheControl: CACHE_CONTROL_SNAPSHOT_VENDA });
      } catch {
        throw new FalhaFotoVenda("storage_indisponivel:gravar", false);
      }
      // O arquivo EXISTE: só agora a referência é gravada (condicional ao item ainda pendente com a mesma origem).
      const agora = new Date();
      const atualizado = await this.atualizarItem(vendaId, itemId, origemChave, {
        estado: "gerada",
        chave,
        url: `${baseUrl}/${chave}`,
        largura: reduzida.largura,
        altura: reduzida.altura,
        tamanho: reduzida.bytes.length,
        contentType: FOTO_VENDA.contentType,
        ultimoErro: null,
        geradaEm: agora,
        atualizadoEm: agora,
      });
      if (!atualizado) return "ignorada";
      this.logger.log(`fotos_venda.gerada vendaId=${vendaId} itemId=${itemId} bytes=${reduzida.bytes.length} dimensoes=${reduzida.largura}x${reduzida.altura}`);
      return "gerada";
    } catch (erro) {
      const falha = erro instanceof FalhaFotoVenda ? erro : new FalhaFotoVenda(`inesperado:${nomeDoErro(erro)}`, false);
      return this.registrarFalha(vendaId, itemId, origemChave, falha);
    }
  }

  private storageConfigurado(): { storage: MediaStorage; baseUrl: string } {
    if (!this.storage || !this.configService) throw new FalhaFotoVenda("storage_nao_configurado", false);
    try {
      return { storage: this.storage, baseUrl: exigirBaseUrlPublica(this.configService) };
    } catch {
      throw new FalhaFotoVenda("storage_nao_configurado", false);
    }
  }

  private async lerOriginal(storage: MediaStorage, origemChave: string): Promise<Uint8Array> {
    let leitura: LeituraObjeto;
    try {
      leitura = await storage.lerObjeto(origemChave, { tamanhoMaximo: TAMANHO_MAXIMO_BYTES.image });
    } catch {
      throw new FalhaFotoVenda("storage_indisponivel:ler", false);
    }
    if (leitura.estado === "ausente") throw new FalhaFotoVenda("origem_ausente", true);
    if (leitura.estado === "alterado") throw new FalhaFotoVenda("origem_invalida", true);
    return leitura.bytes;
  }

  private async lerSnapshot(vendaId: string, itemId: string): Promise<FotoSnapshotItem | null> {
    const venda = await this.vendaModel
      .findOne({ _id: new Types.ObjectId(vendaId), "itens._id": new Types.ObjectId(itemId) }, { "itens.$": 1 })
      .lean<{ itens: { fotoSnapshot?: FotoSnapshotItem | null }[] }>();
    return venda?.itens[0]?.fotoSnapshot ?? null;
  }

  private async registrarFalha(vendaId: string, itemId: string, origemChave: string, falha: FalhaFotoVenda): Promise<DesfechoFotoVenda> {
    const atual = await this.lerSnapshot(vendaId, itemId);
    if (atual?.estado !== "pendente" || atual.origemChave !== origemChave) return "ignorada";
    const tentativas = (atual.tentativas ?? 0) + 1;
    const definitiva = falha.definitiva || tentativas >= RETENTATIVA_FOTOS_VENDA.maxTentativas;
    const atualizado = await this.atualizarItem(vendaId, itemId, origemChave, {
      estado: definitiva ? "falhou" : "pendente",
      tentativas,
      ultimoErro: falha.codigo,
      atualizadoEm: new Date(),
    });
    if (!atualizado) return "ignorada";
    // Rastreável: venda, item, motivo e tentativa (nunca URL, credencial ou corpo de resposta do provedor).
    this.logger.warn(`fotos_venda.${definitiva ? "falhou" : "adiada"} vendaId=${vendaId} itemId=${itemId} motivo=${falha.codigo} tentativas=${tentativas}`);
    return definitiva ? "falhou" : "adiada";
  }

  /**
   * Escrita condicional: só altera o item se ele AINDA estiver `pendente` com a mesma origem. Sem `timestamps`
   * (a cópia da foto não é alteração da venda) e sem tocar no `__v` (não disputa com os fluxos financeiros).
   */
  private async atualizarItem(vendaId: string, itemId: string, origemChave: string, campos: Partial<FotoSnapshotItem>): Promise<boolean> {
    const set = Object.fromEntries(Object.entries(campos).map(([campo, valor]) => [`itens.$.fotoSnapshot.${campo}`, valor]));
    const resultado = await this.vendaModel.updateOne(
      { _id: new Types.ObjectId(vendaId), itens: { $elemMatch: { _id: new Types.ObjectId(itemId), "fotoSnapshot.estado": "pendente", "fotoSnapshot.origemChave": origemChave } } },
      { $set: set },
      { timestamps: false },
    );
    return resultado.modifiedCount === 1;
  }
}

function nomeDoErro(erro: unknown): string {
  return erro instanceof Error ? erro.name : typeof erro;
}

function codigoDoErro(erro: unknown): string {
  if (erro instanceof Error && "code" in erro && typeof erro.code === "string") return erro.code;
  return nomeDoErro(erro);
}
