import { describe, expect, it } from "bun:test";
import { Types } from "mongoose";
import {
  fotoDaVariante,
  idPrincipalDaVariante,
  imagensDaVariante,
  midiasOrdenadas,
  urlCapaDoProduto,
  urlsImagensDoProduto,
  type MidiaParaLeitura,
} from "./midias.util.js";

const varianteA = new Types.ObjectId();
const varianteB = new Types.ObjectId();
const varianteC = new Types.ObjectId();

function midia(id: string, ordem: number, extra: Partial<MidiaParaLeitura> = {}): MidiaParaLeitura {
  return { _id: id, tipo: "image", url: `https://m.exemplo.com/${id}`, ordem, varianteId: varianteA, ...extra };
}

describe("midias.util — galeria por variante (Fase 7)", () => {
  // A tem a1/a2 (ordem própria); B tem b1/b2 com ordens que se cruzam com as de A; o vídeo é do produto.
  const midias = [
    midia("v", 0, { tipo: "video", varianteId: null }),
    midia("a2", 1),
    midia("b2", 0, { varianteId: varianteB }),
    midia("a1", 0),
    midia("b1", 5, { varianteId: varianteB }),
  ];

  it("imagens da variante pela ORDEM DELA, sem imagens de outras variantes nem vídeos", () => {
    expect(imagensDaVariante(midias, String(varianteA)).map((m) => m._id)).toEqual(["a1", "a2"]);
    expect(imagensDaVariante(midias, String(varianteB)).map((m) => m._id)).toEqual(["b2", "b1"]);
    expect(imagensDaVariante(midias, String(varianteC))).toEqual([]);
  });

  it("principal da variante: a marcada; marcada de OUTRA variante, removida ou vídeo → primeira da própria variante", () => {
    expect(idPrincipalDaVariante(midias, { _id: varianteA, midiaPrincipalId: "a2" })).toBe("a2");
    expect(idPrincipalDaVariante(midias, { _id: varianteA, midiaPrincipalId: null })).toBe("a1");
    expect(idPrincipalDaVariante(midias, { _id: varianteA, midiaPrincipalId: "b1" })).toBe("a1");
    expect(idPrincipalDaVariante(midias, { _id: varianteA, midiaPrincipalId: "removida" })).toBe("a1");
    expect(idPrincipalDaVariante(midias, { _id: varianteA, midiaPrincipalId: "v" })).toBe("a1");
    expect(idPrincipalDaVariante(midias, { _id: varianteC, midiaPrincipalId: null })).toBeNull();
  });

  it("foto da variante = URL da principal dela; variante sem imagens → null (fallback visual no PDV)", () => {
    expect(fotoDaVariante({ midias }, { _id: varianteB, midiaPrincipalId: "b1" })).toBe("https://m.exemplo.com/b1");
    expect(fotoDaVariante({ midias }, { _id: varianteC, midiaPrincipalId: null })).toBeNull();
  });

  it("capa do produto: principal da PRIMEIRA variante (na ordem das variantes) que tem imagens", () => {
    const variantes = [
      { _id: varianteC, midiaPrincipalId: null },
      { _id: varianteB, midiaPrincipalId: "b1" },
      { _id: varianteA, midiaPrincipalId: null },
    ];
    expect(urlCapaDoProduto({ midias, variantes })).toBe("https://m.exemplo.com/b1");
    expect(urlCapaDoProduto({ midias: [midias[0]!], variantes })).toBeNull();
    expect(urlCapaDoProduto({ midias: [], variantes: [] })).toBeNull();
  });

  it("todas as imagens do produto: variante a variante, principal primeiro; ordem de exibição termina no vídeo", () => {
    const variantes = [
      { _id: varianteA, midiaPrincipalId: "a2" },
      { _id: varianteB, midiaPrincipalId: null },
    ];
    expect(urlsImagensDoProduto({ midias, variantes })).toEqual([
      "https://m.exemplo.com/a2",
      "https://m.exemplo.com/a1",
      "https://m.exemplo.com/b2",
      "https://m.exemplo.com/b1",
    ]);
    expect(midiasOrdenadas({ midias, variantes }).map((m) => m._id)).toEqual(["a1", "a2", "b2", "b1", "v"]);
  });
});
