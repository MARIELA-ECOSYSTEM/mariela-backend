import type { Types } from "mongoose";

/**
 * Fase 7 — leitura da galeria POR VARIANTE. Única fonte destas regras: galeria, PDV, Estoque e Vendas chamam estas
 * funções, nunca reimplementam a decisão.
 *
 * - Cada imagem pertence a uma variante (`varianteId`); a ordem é comparada só dentro da variante.
 * - Principal da variante: `variante.midiaPrincipalId` se ainda for uma imagem DELA; senão a primeira pela ordem.
 * - Capa do produto: a principal da primeira variante (na ordem das variantes) que tem imagens.
 */
export interface MidiaParaLeitura {
  _id: string;
  tipo: string;
  url: string;
  ordem: number;
  varianteId: Types.ObjectId | null;
}

export interface VarianteParaLeitura {
  _id: Types.ObjectId;
  midiaPrincipalId: string | null;
}

export interface GaleriaParaLeitura {
  midias: readonly MidiaParaLeitura[];
  variantes: readonly VarianteParaLeitura[];
}

/** Imagens de UMA variante, pela ordem (desempate estável pela posição no array). */
export function imagensDaVariante<T extends MidiaParaLeitura>(midias: readonly T[], varianteId: string): T[] {
  return midias
    .filter((midia) => midia.tipo === "image" && midia.varianteId !== null && String(midia.varianteId) === varianteId)
    .sort((a, b) => a.ordem - b.ordem);
}

/** `_id` da principal efetiva da variante, ou `null` se ela não tem imagens. */
export function idPrincipalDaVariante(midias: readonly MidiaParaLeitura[], variante: VarianteParaLeitura): string | null {
  const imagens = imagensDaVariante(midias, String(variante._id));
  const marcada = imagens.find((midia) => midia._id === variante.midiaPrincipalId);
  return (marcada ?? imagens[0])?._id ?? null;
}

/** Mídia principal efetiva da variante (o item inteiro da galeria), ou `null` (variante sem imagens). */
export function midiaPrincipalDaVariante<T extends MidiaParaLeitura>(produto: { midias: readonly T[] }, variante: VarianteParaLeitura): T | null {
  const id = idPrincipalDaVariante(produto.midias, variante);
  return produto.midias.find((midia) => midia._id === id) ?? null;
}

/** URL da principal efetiva da variante, ou `null` (variante sem imagens). */
export function fotoDaVariante(produto: Pick<GaleriaParaLeitura, "midias">, variante: VarianteParaLeitura): string | null {
  return midiaPrincipalDaVariante(produto, variante)?.url ?? null;
}

/** Capa do produto: principal da primeira variante com imagens; `null` sem nenhuma imagem. */
export function urlCapaDoProduto(produto: GaleriaParaLeitura): string | null {
  return midiaCapaDoProduto(produto)?.url ?? null;
}

/** Aquisições — a mídia da capa (a "fotografia principal" do produto), base da foto histórica na exclusão física. */
export function midiaCapaDoProduto<T extends MidiaParaLeitura>(produto: { midias: readonly T[]; variantes: readonly VarianteParaLeitura[] }): T | null {
  for (const variante of produto.variantes) {
    const midia = midiaPrincipalDaVariante(produto, variante);
    if (midia) return midia;
  }
  return null;
}

/** URLs de todas as imagens: variante a variante (na ordem das variantes), principal primeiro, depois a ordem. */
export function urlsImagensDoProduto(produto: GaleriaParaLeitura): string[] {
  return produto.variantes.flatMap((variante) => {
    const imagens = imagensDaVariante(produto.midias, String(variante._id));
    const principal = idPrincipalDaVariante(produto.midias, variante);
    return [...imagens.filter((m) => m._id === principal), ...imagens.filter((m) => m._id !== principal)].map((m) => m.url);
  });
}

/** Galeria em ordem de exibição: variante a variante (na ordem das variantes) e, por último, o vídeo do produto. */
export function midiasOrdenadas<T extends MidiaParaLeitura>(produto: { midias: readonly T[]; variantes: readonly VarianteParaLeitura[] }): T[] {
  const imagens = produto.variantes.flatMap((variante) => imagensDaVariante(produto.midias, String(variante._id)));
  const videos = produto.midias.filter((midia) => midia.tipo !== "image").sort((a, b) => a.ordem - b.ordem);
  return [...imagens, ...videos];
}
