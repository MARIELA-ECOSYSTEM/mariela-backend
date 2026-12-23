import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Types, type ClientSession, type Model } from "mongoose";
import { FotoHistorica, type FotoHistoricaDocument } from "./foto-historica.schema.js";

@Injectable()
export class FotosHistoricasRepository {
  constructor(@InjectModel(FotoHistorica.name) private readonly modelo: Model<FotoHistoricaDocument>) {}

  /**
   * Registra a chave efetiva da foto histórica (na transação da exclusão). Uma chave anterior DIFERENTE (produto
   * reconstruído e excluído de novo) vira órfã, para a manutenção apagá-la do R2.
   */
  async registrar(produtoId: string, chave: string, url: string, versao: number, sessao: ClientSession): Promise<void> {
    const _id = new Types.ObjectId(produtoId);
    const anterior = await this.modelo.findById(_id).session(sessao).lean<{ chave: string | null }>().exec();
    const orfa = anterior?.chave && anterior.chave !== chave ? anterior.chave : null;
    await this.modelo
      .updateOne(
        { _id },
        // A chave efetiva nova nunca fica na lista de órfãs (defesa: a manutenção jamais a apagaria).
        { $set: { chave, url, versao }, ...(orfa ? { $addToSet: { orfas: orfa } } : {}) },
        { upsert: true },
      )
      .session(sessao)
      .exec();
    await this.modelo.updateOne({ _id }, { $pull: { orfas: chave } }).session(sessao).exec();
  }

  /** Chave efetiva ATUAL (leitura no primário, fora de sessão) — a manutenção confere antes de apagar cada órfã. */
  async chaveEfetiva(produtoId: Types.ObjectId | string): Promise<string | null> {
    const doc = await this.modelo.findById(new Types.ObjectId(String(produtoId)), { chave: 1 }).lean<{ chave: string | null }>().exec();
    return doc?.chave ?? null;
  }

  /** Fora de transação: guarda uma chave gravada no R2 que não chegou a ser efetiva (remoção imediata falhou). */
  async registrarOrfa(produtoId: string, chave: string): Promise<void> {
    await this.modelo.updateOne({ _id: new Types.ObjectId(produtoId) }, { $addToSet: { orfas: chave } }, { upsert: true }).exec();
  }

  async retirarOrfa(produtoId: Types.ObjectId | string, chave: string): Promise<void> {
    await this.modelo.updateOne({ _id: new Types.ObjectId(String(produtoId)) }, { $pull: { orfas: chave } }).exec();
  }

  async listarComOrfas(limite: number): Promise<FotoHistoricaDocument[]> {
    return this.modelo.find({ "orfas.0": { $exists: true } }).limit(limite).exec();
  }

  /** Mapa produtoId → URL efetiva, para os produtos informados que têm foto histórica. */
  async urlsPorProduto(produtoIds: readonly string[]): Promise<Map<string, string>> {
    const ids = produtoIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
    if (ids.length === 0) return new Map();
    const docs = await this.modelo.find({ _id: { $in: ids }, url: { $ne: null } }, { url: 1 }).lean<{ _id: Types.ObjectId; url: string }[]>().exec();
    return new Map(docs.map((doc) => [String(doc._id), doc.url]));
  }
}
