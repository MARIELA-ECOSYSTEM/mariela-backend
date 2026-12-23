import { LIMITES_VALIDACAO_MIDIA } from "./validacao/validacao-midia.constants.js";

/**
 * Parâmetros da cópia reduzida (Fase 7.1). Aquisições — usada só pela FOTO HISTÓRICA do produto, gerada na exclusão
 * física (uma por produto); não há mais cópia por venda. Alvo de tamanho (~50–80 KB) é uma expectativa, não garantia.
 */
export const FOTO_VENDA = {
  /** Maior lado da cópia; a proporção é preservada e nunca há ampliação. */
  ladoMaximo: 640,
  /** Qualidade do WebP (faixa pedida: 55–65). */
  qualidade: 60,
  contentType: "image/webp",
  extensao: "webp",
} as const;

export interface FotoReduzida {
  bytes: Uint8Array;
  largura: number;
  altura: number;
}

/**
 * Original → WebP de até 640×640 com o `Bun.Image` do runtime (libwebp embutida; sem dependência npm). A imagem é
 * decodificada e reencodada a partir dos pixels, e a orientação EXIF é aplicada antes (`autoOrient`), para a cópia
 * ficar na posição em que a foto é vista. O original não é alterado (o `Bun.Image` recebe uma cópia dos bytes).
 *
 * Metadados: medido nesta fase, o `Bun.Image` COPIA o perfil ICC do original para o WebP (chunk `ICCP`, com `VP8X`).
 * `removerMetadadosWebp` tira todo chunk que não é imagem (`ICCP`, `EXIF`, `XMP `). Consequência aceita: uma foto em
 * espaço de cor amplo (ex.: Display P3 de celular) passa a ser exibida como sRGB na miniatura — diferença discreta de
 * saturação, sem perda do conteúdo.
 *
 * Roda no processo da API: o original já passou pela validação estrutural e pela decodificação no subprocesso
 * isolado no upload (Fase 60.4.3.4.x), e `maxPixels` (o mesmo da validação) é conferido no cabeçalho antes de alocar
 * pixels. Qualquer erro aqui é tratado pelo chamador como falha de transformação (a venda não é afetada).
 */
export async function reduzirFotoParaVenda(original: Uint8Array): Promise<FotoReduzida> {
  // Mesmo pipeline portátil no Windows (desenvolvimento) e no Linux (produção) — igual à validação.
  Bun.Image.backend = "bun";
  const bytes = await new Bun.Image(original.slice(), { maxPixels: LIMITES_VALIDACAO_MIDIA.maxPixels, autoOrient: true })
    .resize(FOTO_VENDA.ladoMaximo, FOTO_VENDA.ladoMaximo, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: FOTO_VENDA.qualidade })
    .bytes();
  const limpo = removerMetadadosWebp(bytes);
  const metadados = await new Bun.Image(limpo.slice()).metadata();
  if (metadados.format !== "webp") throw new Error(`Cópia reduzida em formato inesperado: ${metadados.format}.`);
  return { bytes: limpo, largura: metadados.width, altura: metadados.height };
}

const CHUNKS_DE_METADADOS = new Set(["ICCP", "EXIF", "XMP "]);
/** Flags do `VP8X` que anunciam ICC (0x20), EXIF (0x08) e XMP (0x04). */
const FLAGS_DE_METADADOS = 0x20 | 0x08 | 0x04;
const FLAGS_DE_IMAGEM = 0x10 | 0x02; // alfa, animação

function fourcc(bytes: Uint8Array, inicio: number): string {
  return String.fromCharCode(bytes[inicio]!, bytes[inicio + 1]!, bytes[inicio + 2]!, bytes[inicio + 3]!);
}

/**
 * Tira do contêiner RIFF/WebP todo chunk de metadados. Sem alfa/animação sobra só o bitstream (`VP8 `/`VP8L`) no
 * formato simples; com alfa/animação o `VP8X` é mantido com as flags de metadados zeradas. Estrutura inesperada →
 * erro (o chamador trata como falha de transformação; nada é gravado).
 */
export function removerMetadadosWebp(webp: Uint8Array): Uint8Array {
  if (webp.length < 20 || fourcc(webp, 0) !== "RIFF" || fourcc(webp, 8) !== "WEBP") throw new Error("WebP inválido.");
  const vista = new DataView(webp.buffer, webp.byteOffset, webp.byteLength);
  const mantidos: Uint8Array[] = [];
  let flagsVp8x: number | null = null;
  for (let posicao = 12; posicao < webp.length; ) {
    if (posicao + 8 > webp.length) throw new Error("WebP truncado.");
    const tipo = fourcc(webp, posicao);
    const tamanho = vista.getUint32(posicao + 4, true);
    const fim = posicao + 8 + tamanho + (tamanho & 1);
    if (fim > webp.length) throw new Error("WebP truncado.");
    if (tipo === "VP8X") flagsVp8x = webp[posicao + 8]!;
    if (!CHUNKS_DE_METADADOS.has(tipo)) mantidos.push(webp.subarray(posicao, fim));
    posicao = fim;
  }
  const precisaVp8x = flagsVp8x !== null && (flagsVp8x & FLAGS_DE_IMAGEM) !== 0;
  const chunks = mantidos
    .filter((chunk) => precisaVp8x || fourcc(chunk, 0) !== "VP8X")
    .map((chunk) => {
      if (fourcc(chunk, 0) !== "VP8X") return chunk;
      const copia = chunk.slice();
      copia[8] = copia[8]! & ~FLAGS_DE_METADADOS;
      return copia;
    });
  const corpo = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const saida = new Uint8Array(12 + corpo);
  saida.set(webp.subarray(0, 4), 0);
  new DataView(saida.buffer).setUint32(4, 4 + corpo, true);
  saida.set(webp.subarray(8, 12), 8);
  let destino = 12;
  for (const chunk of chunks) {
    saida.set(chunk, destino);
    destino += chunk.length;
  }
  return saida;
}
