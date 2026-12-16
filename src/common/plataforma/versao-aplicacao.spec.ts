import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { commitDaPlataforma, versaoDaAplicacao, versaoDoPackageJson } from "./versao-aplicacao.js";

/** Fase 8.1 (DT-06) — versão e commit do `GET /health`. */
describe("versao-aplicacao", () => {
  it("versaoDaAplicacao devolve exatamente o `version` do package.json do backend", () => {
    const pacote = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string };
    expect(versaoDaAplicacao()).toBe(pacote.version);
    expect(versaoDaAplicacao()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("versaoDoPackageJson: só semver; JSON inválido ou sem version vira null", () => {
    expect(versaoDoPackageJson('{"version":"0.1.0"}')).toBe("0.1.0");
    expect(versaoDoPackageJson('{"version":"1.2.3-rc.1"}')).toBe("1.2.3-rc.1");
    expect(versaoDoPackageJson('{"name":"x"}')).toBeNull();
    expect(versaoDoPackageJson('{"version":"<script>"}')).toBeNull();
    expect(versaoDoPackageJson("não é json")).toBeNull();
  });

  it("commitDaPlataforma: RENDER_GIT_COMMIT válido (7–40 hex) em minúsculas; ausente ou fora do formato vira null", () => {
    expect(commitDaPlataforma({ RENDER_GIT_COMMIT: "CA6FFC9" })).toBe("ca6ffc9");
    expect(commitDaPlataforma({ RENDER_GIT_COMMIT: " ca6ffc93d9a24c8b6c6e3bb5658f79067f09078e " })).toBe("ca6ffc93d9a24c8b6c6e3bb5658f79067f09078e");
    expect(commitDaPlataforma({})).toBeNull();
    expect(commitDaPlataforma({ RENDER_GIT_COMMIT: "" })).toBeNull();
    expect(commitDaPlataforma({ RENDER_GIT_COMMIT: "abc12" })).toBeNull(); // curto demais
    expect(commitDaPlataforma({ RENDER_GIT_COMMIT: "g".repeat(40) })).toBeNull();
    expect(commitDaPlataforma({ RENDER_GIT_COMMIT: "mongodb+srv://u:p@h/db" })).toBeNull();
  });

  it("commitDaPlataforma lê SÓ RENDER_GIT_COMMIT (outras variáveis nunca influenciam)", () => {
    expect(commitDaPlataforma({ GIT_COMMIT: "ca6ffc9", COMMIT_SHA: "ca6ffc9", MONGODB_URI: "ca6ffc9" })).toBeNull();
  });
});
