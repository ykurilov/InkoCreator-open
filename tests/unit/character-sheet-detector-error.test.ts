import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@server/http/errors";

const { mainFaceMock } = vi.hoisted(() => ({
  mainFaceMock: vi.fn(),
}));

vi.mock("@server/character-sheets/face-detection", () => ({
  mainFace: mainFaceMock,
}));

import { composeCharacterSheet, FaceDetectorUnavailableError } from "@server/character-sheets/layout";
import { createCharacterSheetForUser } from "@server/character-sheets/routes";

const samplePng = () => sharp({ create: { width: 200, height: 200, channels: 3, background: "#6688aa" } }).png().toBuffer();

describe("character-sheets: системный сбой детектора лиц YuNet", () => {
  beforeEach(() => {
    mainFaceMock.mockReset();
  });

  it("Audit12 Task7: исключение mainFace бросает FaceDetectorUnavailableError вместо null", async () => {
    mainFaceMock.mockRejectedValue(new Error("ONNX session failed to initialize"));
    const photo = await samplePng();
    await expect(composeCharacterSheet({ faces: [photo], body: photo })).rejects.toBeInstanceOf(FaceDetectorUnavailableError);
  });

  it("штатный null от mainFace не бросает ошибку и возвращает faceFound: false", async () => {
    mainFaceMock.mockResolvedValue(null);
    const photo = await samplePng();
    const sheet = await composeCharacterSheet({ faces: [photo], body: photo });
    expect(sheet.faceFound).toEqual([false, false]);
  });

  it("Audit12 Task7: createCharacterSheetForUser преобразует FaceDetectorUnavailableError в 503 unavailable (а не 422 no_face)", async () => {
    mainFaceMock.mockRejectedValue(new Error("YuNet model missing"));
    const photo = await samplePng();
    const refId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const fileKey = `u/${userId}/reference/${refId}.png`;

    const fakeDb = {
      select: () => ({
        from: () => ({
          leftJoin: () => ({
            where: async () => [{ id: refId, kind: "image", source: "upload", fileKey, originalKey: null, lastFrameKey: null }],
          }),
        }),
      }),
    };

    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "inko-face-err-"));
    try {
      const fullPath = path.join(dir, fileKey);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, photo);

      const deps = {
        db: fakeDb,
        config: { files: { dir, urlSecret: "x".repeat(40) } },
        clock: { now: () => new Date() },
      };

      const caught = await createCharacterSheetForUser(deps as never, userId, {
        name: "Тест",
        faceReferenceIds: [refId],
        bodyReferenceId: refId,
      }).catch((e) => e);

      expect(caught).toBeInstanceOf(HttpError);
      expect(caught).toMatchObject({ status: 503, code: "unavailable" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
