import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { ConfigService } from "@nestjs/config";
import type { Configuration } from "../../../config/configuration.js";
import { ChaveR2ForaDoEscopoError } from "../chaves-r2.js";
import { R2PresignerProvider } from "./r2-presigner.provider.js";

/**
 * Fase 7.6.2 — o provider R2 confere TODA chave contra o prefixo de ambiente ANTES de assinar ou chamar a rede.
 * Credenciais FICTÍCIAS e `S3Client.send` substituído por um espião: nenhuma conexão com o R2 é aberta.
 */

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const BUCKET = "mariela-midia";
const PRODUTO = "64b0f0f0f0f0f0f0f0f0f0f0";
const UPLOAD = "11111111-2222-3333-4444-555555555555";
const CHAVE_PRODUCAO = `products/${PRODUTO}/${UPLOAD}.jpg`;
const CHAVE_HOMOLOGACAO = `homologacao-fase76/products/${PRODUTO}/${UPLOAD}.jpg`;
const FOTO_VENDA_HOMOLOGACAO = "homologacao-fase76/sales-snapshots/65a1a1a1a1a1a1a1a1a1a1a1/65b2b2b2b2b2b2b2b2b2b2b2.webp";

function provider(prefixoChaves?: string): R2PresignerProvider {
  const storage = {
    r2: { accountId: ACCOUNT, accessKeyId: "AKIAFICTICIO", secretAccessKey: "segredo-ficticio", bucketName: BUCKET, publicBaseUrl: "https://midia.exemplo.com" },
    ...(prefixoChaves === undefined ? {} : { prefixoChaves }),
  };
  return new R2PresignerProvider({ get: () => storage } as unknown as ConfigService<Configuration>);
}

describe("R2PresignerProvider com prefixo de ambiente (sem rede)", () => {
  const recebidos: unknown[] = [];
  let respostas: unknown[] = [];
  let espiao: ReturnType<typeof spyOn> | null = null;

  beforeEach(() => {
    recebidos.length = 0;
    respostas = [];
    espiao = spyOn(S3Client.prototype, "send").mockImplementation(async (comando: unknown) => {
      recebidos.push(comando);
      return respostas.shift() ?? {};
    });
  });
  afterEach(() => espiao?.mockRestore());

  const assinar = (p: R2PresignerProvider, key: string) =>
    p.assinarUpload({ key, contentType: "image/jpeg", contentLength: 10, expiresInSeconds: 600, cacheControl: "public, max-age=300" });

  it("produção (sem prefixo): assina e opera as chaves de sempre, sem mudança", async () => {
    const p = provider();
    expect(new URL(await assinar(p, CHAVE_PRODUCAO)).pathname).toBe(`/${CHAVE_PRODUCAO}`);
    await p.inspecionarObjeto(CHAVE_PRODUCAO);
    await p.excluirObjeto(CHAVE_PRODUCAO);
    expect((recebidos[0] as HeadObjectCommand).input).toEqual({ Bucket: BUCKET, Key: CHAVE_PRODUCAO });
    expect((recebidos[1] as DeleteObjectCommand).input).toEqual({ Bucket: BUCKET, Key: CHAVE_PRODUCAO });
  });

  it("homologação: upload assinado e leitura usam a MESMA chave sob homologacao-fase76/", async () => {
    const p = provider("homologacao-fase76");
    const url = new URL(await assinar(p, CHAVE_HOMOLOGACAO));
    expect(url.host).toBe(`${BUCKET}.${ACCOUNT}.r2.cloudflarestorage.com`);
    expect(url.pathname).toBe(`/${CHAVE_HOMOLOGACAO}`);
    respostas = [{ ContentLength: 10, ContentType: "image/jpeg", ETag: '"e"' }];
    await p.inspecionarObjeto(CHAVE_HOMOLOGACAO);
    await p.lerPrimeirosBytes(CHAVE_HOMOLOGACAO, 4);
    await p.lerObjeto(CHAVE_HOMOLOGACAO, { tamanhoMaximo: 100 });
    await p.gravarObjeto(FOTO_VENDA_HOMOLOGACAO, new Uint8Array([1, 2]), { contentType: "image/webp", cacheControl: "x" });
    await p.excluirObjeto(CHAVE_HOMOLOGACAO);
    expect(recebidos.map((c) => (c as { input: { Key: string } }).input.Key)).toEqual([
      CHAVE_HOMOLOGACAO,
      CHAVE_HOMOLOGACAO,
      CHAVE_HOMOLOGACAO,
      FOTO_VENDA_HOMOLOGACAO,
      CHAVE_HOMOLOGACAO,
    ]);
    expect(recebidos[1]).toBeInstanceOf(GetObjectCommand);
    expect(recebidos[3]).toBeInstanceOf(PutObjectCommand);
  });

  it("homologação: chave de PRODUÇÃO ou com traversal é recusada em toda operação, antes de qualquer rede", async () => {
    const p = provider("homologacao-fase76");
    for (const fora of [CHAVE_PRODUCAO, `homologacao-fase76/../${CHAVE_PRODUCAO}`, `homologacao-fase76x/${CHAVE_PRODUCAO}`, "", "/abs"]) {
      await expect(assinar(p, fora)).rejects.toBeInstanceOf(ChaveR2ForaDoEscopoError);
      await expect(p.inspecionarObjeto(fora)).rejects.toBeInstanceOf(ChaveR2ForaDoEscopoError);
      await expect(p.lerPrimeirosBytes(fora, 4)).rejects.toBeInstanceOf(ChaveR2ForaDoEscopoError);
      await expect(p.lerObjeto(fora, { tamanhoMaximo: 10 })).rejects.toBeInstanceOf(ChaveR2ForaDoEscopoError);
      await expect(p.gravarObjeto(fora, new Uint8Array(1), { contentType: "image/webp", cacheControl: "x" })).rejects.toBeInstanceOf(ChaveR2ForaDoEscopoError);
      await expect(p.excluirObjeto(fora)).rejects.toBeInstanceOf(ChaveR2ForaDoEscopoError);
    }
    expect(recebidos).toEqual([]);
  });

  it("listagem: recusada sem prefixo configurado, com prefixo vazio ou fora do escopo (nunca lista o bucket inteiro)", async () => {
    await expect(provider().listarObjetos("products/")).rejects.toBeInstanceOf(ChaveR2ForaDoEscopoError);
    await expect(provider("").listarObjetos("")).rejects.toBeInstanceOf(ChaveR2ForaDoEscopoError);
    const p = provider("homologacao-fase76");
    for (const prefixo of ["", "/", "products/", "homologacao-fase76", "homologacao-fase7/", "homologacao-fase76/../"]) {
      await expect(p.listarObjetos(prefixo)).rejects.toBeInstanceOf(ChaveR2ForaDoEscopoError);
    }
    expect(recebidos).toEqual([]);
  });

  it("listagem: pagina até o fim sob homologacao-fase76/ e descarta qualquer chave fora do prefixo", async () => {
    respostas = [
      { Contents: [{ Key: CHAVE_HOMOLOGACAO }, { Key: CHAVE_PRODUCAO }], IsTruncated: true, NextContinuationToken: "t1" },
      { Contents: [{ Key: FOTO_VENDA_HOMOLOGACAO }], IsTruncated: false },
    ];
    expect(await provider("homologacao-fase76").listarObjetos("homologacao-fase76/")).toEqual([CHAVE_HOMOLOGACAO, FOTO_VENDA_HOMOLOGACAO]);
    expect(recebidos).toHaveLength(2);
    expect(recebidos[0]).toBeInstanceOf(ListObjectsV2Command);
    expect((recebidos[0] as ListObjectsV2Command).input).toEqual({ Bucket: BUCKET, Prefix: "homologacao-fase76/", ContinuationToken: undefined });
    expect((recebidos[1] as ListObjectsV2Command).input.ContinuationToken).toBe("t1");
  });
});
