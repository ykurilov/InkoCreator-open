import { describe, expect, it } from "vitest";
import { csvFile, moscowDateTime } from "@server/admin/csv";

// Файл CSV для Excel и Numbers по-русски: метка UTF-8, точка с запятой, десятичная запятая, строки через CRLF.

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("csvFile", () => {
  it("метка UTF-8 в начале, поля через «;», строки через CRLF", () => {
    const file = csvFile(["Почта", "Сумма"], [["анна@r.test", "890,00"]]);
    expect([...file.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(text(file.slice(3))).toBe("Почта;Сумма\r\nанна@r.test;890,00\r\n");
  });

  it("кавычки, «;» и перенос строки берутся в кавычки, кавычки удваиваются", () => {
    const file = csvFile(["a"], [['Он сказал "да"'], ["раз;два"], ["строка\nвторая"]]);
    expect(text(file.slice(3))).toBe('a\r\n"Он сказал ""да"""\r\n"раз;два"\r\n"строка\nвторая"\r\n');
  });

  it("текст, похожий на формулу, — с апострофом; отрицательное число остаётся числом", () => {
    const file = csvFile(["a"], [["=1+1"], ["+7 999"], ["@cmd"], ["-x"], ["-1000,00"], ["\t=1"]]);
    expect(text(file.slice(3))).toBe("a\r\n'=1+1\r\n'+7 999\r\n'@cmd\r\n'-x\r\n-1000,00\r\n'\t=1\r\n");
  });

  it("пустое и null — пустая ячейка, числа — как есть", () => {
    expect(text(csvFile(["a", "b", "c"], [[null, "", 3]]).slice(3))).toBe("a;b;c\r\n;;3\r\n");
  });
});

describe("moscowDateTime", () => {
  it("время — по Москве, «ДД.ММ.ГГГГ ЧЧ:ММ»; нет времени — пусто", () => {
    expect(moscowDateTime(new Date("2026-12-31T21:30:00Z"))).toBe("01.01.2027 00:30");
    expect(moscowDateTime(null)).toBe("");
  });
});
