import { describe, expect, it } from "vitest";
import { mimeOfKey } from "@server/files/storage";

// Сервер отдаёт файлы с типом по расширению ключа: плеер аудио в браузере ждёт audio/mpeg.

describe("тип файла по ключу", () => {
  it("картинка, ролик и аудио — свои типы, незнакомое — octet-stream", () => {
    expect(mimeOfKey("u/reference/a.webp")).toBe("image/webp");
    expect(mimeOfKey("u/reference/a.mp4")).toBe("video/mp4");
    expect(mimeOfKey("u/reference/a.mp3")).toBe("audio/mpeg");
    expect(mimeOfKey("u/reference/a.bin")).toBe("application/octet-stream");
  });
});
