import { describe, expect, it } from "vitest";
import { searchModels } from "@shared/model-search";

// Поиск в окне выбора модели (specs/013-my-models): по названию и описанию, прямо в браузере.

const MODELS = [
  { id: "gpt", name: "GPT Image 2.5 Sunburst", note: "Аккуратнее на сложных правках" },
  { id: "nb21", name: "Nano Banana 2.1", note: "Недорогая, держит до 14 референсов" },
  { id: "nbpro", name: "Nano Banana Pro", note: "Самая дорогая" },
  { id: "kling", name: "Kling 4.0", note: "Флагман: до 30 с" },
  { id: "mini", name: "Seedance 2.0 Mini", note: "Самый дешёвый Seedance, для проб" },
  { id: "mm", name: "MiniMax H3 Fast", note: "Быстро и дёшево" },
];

const ids = (query: string) => searchModels(MODELS, query).map((model) => model.id);

describe("searchModels", () => {
  it("пустой запрос — весь список", () => {
    expect(ids("  ")).toEqual(MODELS.map((model) => model.id));
  });

  it("без учёта регистра, пробелов, точек и дефисов", () => {
    expect(ids("NANOBANANA")).toEqual(["nb21", "nbpro"]);
    expect(ids("gpt 2.5")).toEqual(["gpt"]);
    expect(ids("nano-banana 21")).toEqual(["nb21"]);
  });

  it("русская запись латинских названий", () => {
    expect(ids("нано банана")).toEqual(["nb21", "nbpro"]);
    expect(ids("гпт")).toEqual(["gpt"]);
    expect(ids("клинг")).toEqual(["kling"]);
    expect(ids("минимакс")).toEqual(["mm"]);
  });

  it("по описанию, ё = е", () => {
    expect(ids("дешев")).toEqual(["mini", "mm"]);
    expect(ids("референс")).toEqual(["nb21"]);
  });

  it("совпадения в названии — выше совпадений в описании, внутри каждых порядок прежний", () => {
    const list = [
      { id: "about", name: "MiniMax H3", note: "Дешевле Nano Banana 2.1" },
      { id: "nb", name: "Nano Banana 2.1", note: "" },
      { id: "pro", name: "Nano Banana Pro", note: "" },
    ];
    expect(searchModels(list, "нано банана").map((model) => model.id)).toEqual(["nb", "pro", "about"]);
  });

  it("ничего не нашлось — пусто", () => {
    expect(ids("квазар")).toEqual([]);
  });
});
