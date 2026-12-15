import { describe, expect, it } from "bun:test";
import { fixtureDeMidia, FIXTURES_MIDIA } from "../../../test-utils/media-storage-falso.util.js";
import { FOTO_VENDA, reduzirFotoParaVenda, removerMetadadosWebp } from "./reduzir-foto-venda.js";

const ASCII = (texto: string) => new Uint8Array([...texto].map((c) => c.charCodeAt(0)));
const le32 = (valor: number) => {
  const saida = new Uint8Array(4);
  new DataView(saida.buffer).setUint32(0, valor, true);
  return saida;
};
const juntar = (...partes: Uint8Array[]) => new Uint8Array(Buffer.concat(partes));
const chunk = (tipo: string, dados: Uint8Array) => juntar(ASCII(tipo), le32(dados.length), dados, dados.length & 1 ? new Uint8Array(1) : new Uint8Array(0));
const riff = (...chunks: Uint8Array[]) => {
  const corpo = juntar(ASCII("WEBP"), ...chunks);
  return juntar(ASCII("RIFF"), le32(corpo.length), corpo);
};

function chunksDe(webp: Uint8Array): string[] {
  const vista = new DataView(webp.buffer, webp.byteOffset, webp.byteLength);
  const tipos: string[] = [];
  for (let posicao = 12; posicao + 8 <= webp.length; ) {
    tipos.push(String.fromCharCode(...webp.subarray(posicao, posicao + 4)));
    const tamanho = vista.getUint32(posicao + 4, true);
    posicao += 8 + tamanho + (tamanho & 1);
  }
  return tipos;
}

/** Bitstream VP8 real (a partir do fixture WebP 8×8 do projeto). */
function chunkVp8Real(): Uint8Array {
  const webp = fixtureDeMidia(FIXTURES_MIDIA.webp);
  return webp.subarray(12);
}

describe("Fase 7.1 — redução da foto vendida (WebP ≤ 640×640, sem metadados)", () => {
  it("parâmetros: lado máximo 640 e qualidade dentro da faixa 55–65", () => {
    expect(FOTO_VENDA.ladoMaximo).toBe(640);
    expect(FOTO_VENDA.qualidade).toBeGreaterThanOrEqual(55);
    expect(FOTO_VENDA.qualidade).toBeLessThanOrEqual(65);
    expect(FOTO_VENDA.contentType).toBe("image/webp");
  });

  it("imagem pequena nunca é ampliada; o resultado é WebP simples (só o bitstream)", async () => {
    const reduzida = await reduzirFotoParaVenda(fixtureDeMidia(FIXTURES_MIDIA.jpeg));
    expect({ largura: reduzida.largura, altura: reduzida.altura }).toEqual({ largura: 8, altura: 8 });
    expect(String.fromCharCode(...reduzida.bytes.subarray(8, 12))).toBe("WEBP");
    expect(chunksDe(reduzida.bytes)).toEqual(["VP8 "]);
  });

  it("o original não é alterado", async () => {
    const original = fixtureDeMidia(FIXTURES_MIDIA.png);
    const copia = original.slice();
    await reduzirFotoParaVenda(original);
    expect(original).toEqual(copia);
  });

  it("conteúdo não decodificável → erro (o chamador registra falha de transformação)", async () => {
    await expect(reduzirFotoParaVenda(new Uint8Array(2048).fill(0x41))).rejects.toThrow();
    await expect(reduzirFotoParaVenda(fixtureDeMidia(FIXTURES_MIDIA.n8))).rejects.toThrow();
  });

  it("removerMetadadosWebp: tira ICCP/EXIF/XMP e volta ao formato simples sem alfa/animação", () => {
    const vp8x = new Uint8Array(10);
    vp8x[0] = 0x20 | 0x08 | 0x04;
    const comMetadados = riff(chunk("VP8X", vp8x), chunk("ICCP", new Uint8Array(456).fill(7)), chunkVp8Real(), chunk("EXIF", ASCII("MM\0*GPS")), chunk("XMP ", ASCII("<x:xmpmeta/>")));
    const limpo = removerMetadadosWebp(comMetadados);
    expect(chunksDe(limpo)).toEqual(["VP8 "]);
    expect(new DataView(limpo.buffer).getUint32(4, true)).toBe(limpo.length - 8);
    expect(limpo).toEqual(fixtureDeMidia(FIXTURES_MIDIA.webp));
  });

  it("removerMetadadosWebp: com alfa, mantém VP8X (flags de metadados zeradas) e o ALPH", () => {
    const vp8x = new Uint8Array(10);
    vp8x[0] = 0x10 | 0x20 | 0x08;
    const comAlfa = riff(chunk("VP8X", vp8x), chunk("ICCP", new Uint8Array(10)), chunk("ALPH", new Uint8Array(6)), chunkVp8Real(), chunk("EXIF", new Uint8Array(4)));
    const limpo = removerMetadadosWebp(comAlfa);
    expect(chunksDe(limpo)).toEqual(["VP8X", "ALPH", "VP8 "]);
    expect(limpo[20]).toBe(0x10);
  });

  it("removerMetadadosWebp: estrutura inválida ou truncada → erro", () => {
    expect(() => removerMetadadosWebp(ASCII("RIFF\0\0\0\0WEBM0000000000"))).toThrow();
    const truncado = riff(chunkVp8Real()).subarray(0, 30);
    expect(() => removerMetadadosWebp(truncado)).toThrow();
  });
});
