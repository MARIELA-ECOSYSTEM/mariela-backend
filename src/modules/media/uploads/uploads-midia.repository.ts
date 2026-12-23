import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import type { ClientSession, Model, Types } from "mongoose";
import type { TipoMidia } from "../media.constants.js";
import { UploadMidia, type UploadMidiaDocument } from "./schemas/upload-midia.schema.js";

export type DadosCriarUploadMidia = Omit<
  UploadMidia,
  "estado" | "confirmadoEm" | "removidoEm" | "objetoExcluidoEm" | "tokenReserva" | "reservadoEm" | "limpezaIniciadaEm"
>;

/**
 * Fase 60.1 — transições de estado de `uploads_midia`. Cada transição é UMA escrita condicional pelo estado de
 * origem (`updateOne` com filtro), então duas operações concorrentes nunca "desfazem" uma à outra: por exemplo,
 * um registro já `removido` nunca volta a `confirmado`. Todas devolvem se a transição aconteceu.
 *
 * Fase 60.3.1 — reserva de confirmação (`confirmando`), mutuamente exclusiva com a reserva da limpeza
 * (`limpando`, adquirida pelo comando `limpar-uploads-abandonados`): as duas só nascem de `pendente`, por escrita
 * condicional atômica no MESMO documento — no máximo uma vence. A confirmação só grava o produto depois de vencer.
 */
@Injectable()
export class UploadsMidiaRepository {
  constructor(@InjectModel(UploadMidia.name) private readonly uploadModel: Model<UploadMidiaDocument>) {}

  async criar(dados: DadosCriarUploadMidia): Promise<UploadMidiaDocument> {
    return this.uploadModel.create({
      ...dados,
      estado: "pendente",
      confirmadoEm: null,
      removidoEm: null,
      objetoExcluidoEm: null,
      tokenReserva: null,
      reservadoEm: null,
      limpezaIniciadaEm: null,
    });
  }

  /**
   * Fase 22.8.9.9 — uploads NOVOS (sem `substituiMidiaId`) do produto e tipo que ainda podem virar mídia da galeria e,
   * por isso, ocupam vaga: `confirmando` (confirmação em andamento) ou `pendente` com a URL assinada ainda válida e
   * nunca tocado pela limpeza. Um `pendente` com a URL vencida deixa de reservar vaga (um envio abandonado não
   * bloqueia o produto por 24 h); se o arquivo tiver sido enviado a tempo e for confirmado depois, o limite é
   * conferido de novo na confirmação, dentro da escrita do produto. `idsNaGaleria`: uploads já gravados no produto
   * (o registro ainda não foi marcado) não contam duas vezes.
   */
  async contarReservasDeVagas(
    produtoId: Types.ObjectId,
    tipo: TipoMidia,
    varianteId: Types.ObjectId | null,
    agora: Date,
    idsNaGaleria: readonly string[],
  ): Promise<number> {
    return this.uploadModel
      .countDocuments({
        produtoId,
        tipo,
        // Fase 7 — imagem: vagas por VARIANTE; vídeo: do produto (`varianteId: null`).
        varianteId,
        substituiMidiaId: null,
        _id: { $nin: [...idsNaGaleria] },
        $or: [{ estado: "confirmando" }, { estado: "pendente", urlExpiraEm: { $gt: agora }, limpezaIniciadaEm: null }],
      })
      .exec();
  }

  async encontrarPorId(uploadId: string): Promise<UploadMidiaDocument | null> {
    return this.uploadModel.findById(uploadId).exec();
  }

  /**
   * Reserva para confirmação: `pendente` NUNCA tocado pela limpeza (`limpezaIniciadaEm` ausente) e ainda dentro do
   * prazo (`limpezaApos` no futuro), tudo conferido no MESMO comando atômico → `confirmando`; ou reentrada em
   * `confirmando` (retomada de uma confirmação interrompida ou repetida — a limpeza nunca toca `confirmando`, e um
   * registro só chega a `confirmando` por este mesmo filtro). Falha (`false`) se a limpeza já assumiu o registro
   * alguma vez, se ele venceu ou se já saiu do ciclo (confirmado, removido, descartado).
   */
  async reservarParaConfirmacao(uploadId: string, token: string, agora: Date): Promise<boolean> {
    const resultado = await this.uploadModel
      .updateOne(
        { _id: uploadId, $or: [{ estado: "pendente", limpezaIniciadaEm: null, limpezaApos: { $gt: agora } }, { estado: "confirmando" }] },
        { $set: { estado: "confirmando", tokenReserva: token, reservadoEm: agora } },
      )
      .exec();
    return resultado.modifiedCount === 1;
  }

  /**
   * `confirmando` → `pendente`, SÓ pelo dono da reserva (token) e só quando a escrita do produto foi recusada com
   * certeza (erro de domínio antes de gravar). Outra confirmação que reentrou (token diferente) não é afetada.
   */
  async liberarReservaDeConfirmacao(uploadId: string, token: string): Promise<boolean> {
    const resultado = await this.uploadModel
      .updateOne({ _id: uploadId, estado: "confirmando", tokenReserva: token }, { $set: { estado: "pendente", tokenReserva: null, reservadoEm: null } })
      .exec();
    return resultado.modifiedCount === 1;
  }

  /**
   * `pendente`/`confirmando` → `confirmado`. Só é chamado depois de o produto comprovadamente referenciar a mídia.
   * Nunca a partir de `limpando` (a limpeza decide sozinha, depois de rever as referências).
   */
  async marcarConfirmado(uploadId: string, em: Date): Promise<boolean> {
    const resultado = await this.uploadModel
      .updateOne(
        { _id: uploadId, estado: { $in: ["pendente", "confirmando"] } },
        { $set: { estado: "confirmado", confirmadoEm: em, tokenReserva: null, reservadoEm: null } },
      )
      .exec();
    return resultado.modifiedCount === 1;
  }

  /** `pendente`/`confirmando`/`confirmado` → `removido`: a mídia saiu (ou nunca chegou a ficar) na galeria. Sem registro (mídia legada), não faz nada. */
  async marcarRemovido(uploadId: string, em: Date): Promise<boolean> {
    const resultado = await this.uploadModel
      .updateOne(
        { _id: uploadId, estado: { $in: ["pendente", "confirmando", "confirmado"] } },
        { $set: { estado: "removido", removidoEm: em, tokenReserva: null, reservadoEm: null } },
      )
      .exec();
    return resultado.modifiedCount === 1;
  }

  /**
   * `confirmado` → `removido`, restrito a um produto. Usado só para RECONCILIAR quando o produto já não referencia a
   * mídia: um registro `confirmado` que o produto não referencia mais só pode ter saído da galeria. Nunca toca um
   * `pendente` (que é um upload ainda não confirmado, legitimamente fora da galeria).
   */
  async marcarRemovidoSeConfirmado(uploadId: string, produtoId: string, em: Date): Promise<boolean> {
    const resultado = await this.uploadModel
      .updateOne({ _id: uploadId, produtoId, estado: "confirmado" }, { $set: { estado: "removido", removidoEm: em } })
      .exec();
    return resultado.modifiedCount === 1;
  }

  /** Fase 7 — o objeto de um registro `removido` foi excluído do R2 (idempotente: só a primeira marcação vale). */
  async marcarObjetoExcluido(uploadId: string, em: Date): Promise<boolean> {
    const resultado = await this.uploadModel
      .updateOne({ _id: uploadId, estado: "removido", objetoExcluidoEm: null }, { $set: { objetoExcluidoEm: em } })
      .exec();
    return resultado.modifiedCount === 1;
  }

  /**
   * Fase 7 — exclusões de arquivo PENDENTES: registros `removido` cujo objeto ainda não saiu do R2 (o `DELETE` da
   * mídia gravou o produto, mas a exclusão no storage falhou). `produtoId` restringe a um produto.
   */
  async listarExclusoesPendentes(limite: number, produtoId?: Types.ObjectId): Promise<UploadMidiaDocument[]> {
    return this.uploadModel
      .find({ estado: "removido", objetoExcluidoEm: null, ...(produtoId ? { produtoId } : {}) })
      .sort({ removidoEm: 1 })
      .limit(limite)
      .exec();
  }

  /**
   * Aquisições — exclusão física do produto: todos os registros ainda vivos do produto viram `removido` NA MESMA
   * transação que apaga o produto; a manutenção (B-05) exclui os arquivos depois.
   */
  async marcarRemovidosDoProduto(produtoId: Types.ObjectId | string, em: Date, sessao: ClientSession): Promise<number> {
    const resultado = await this.uploadModel
      .updateMany(
        { produtoId, estado: { $in: ["pendente", "confirmando", "confirmado"] } },
        { $set: { estado: "removido", removidoEm: em, tokenReserva: null, reservadoEm: null } },
      )
      .session(sessao)
      .exec();
    return resultado.modifiedCount;
  }

  /**
   * Aquisições (ajuste A-5) — apaga o REGISTRO de um upload só depois que o objeto foi confirmadamente excluído do R2
   * (`objetoExcluidoEm` preenchido). Usado quando o produto não existe mais: nada mais precisa do registro.
   */
  async removerRegistroComObjetoExcluido(uploadId: string): Promise<boolean> {
    const resultado = await this.uploadModel.deleteOne({ _id: uploadId, estado: "removido", objetoExcluidoEm: { $ne: null } }).exec();
    return resultado.deletedCount === 1;
  }

  /** `pendente` → `descartado`: a assinatura falhou e a URL nunca chegou ao cliente. */
  async marcarDescartado(uploadId: string): Promise<boolean> {
    const resultado = await this.uploadModel.updateOne({ _id: uploadId, estado: "pendente" }, { $set: { estado: "descartado" } }).exec();
    return resultado.modifiedCount === 1;
  }
}
