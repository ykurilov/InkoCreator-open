import { describe, expect, it } from "vitest";
import { shareTokenOf } from "@shared/api/shares";

// Поле админа «Ссылка на публикацию» (specs/024-share-publish): токен из вставленной ссылки или сам токен.

const TOKEN = "AbCdEfGhIjKlMnOpQrSt_-";

describe("shareTokenOf", () => {
  it("берёт токен из полной ссылки, пути и самого токена", () => {
    expect(shareTokenOf(`https://studio.example.com/w/${TOKEN}`)).toBe(TOKEN);
    expect(shareTokenOf(`  https://studio.example.com/w/${TOKEN}/  `)).toBe(TOKEN);
    expect(shareTokenOf(`/w/${TOKEN}`)).toBe(TOKEN);
    expect(shareTokenOf(TOKEN)).toBe(TOKEN);
  });

  it("чужие и кривые ссылки — null", () => {
    for (const input of ["", "https://studio.example.com/", `https://studio.example.com/p/${TOKEN}`, "/w/short", `/w/${TOKEN}/file`, "https://studio.example.com/w/", "%%%"]) {
      expect(shareTokenOf(input)).toBeNull();
    }
  });
});
