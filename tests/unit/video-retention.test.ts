import { describe, expect, it } from "vitest";
import { formatVideoRetentionDays, videoDaysLeft, videoRetentionNotice } from "@/lib/video-retention";

const DAY = 24 * 60 * 60_000;

describe("подписи срока хранения видео", () => {
  it("склоняет дни по-русски", () => {
    expect(formatVideoRetentionDays(1)).toBe("1 день");
    expect(formatVideoRetentionDays(2)).toBe("2 дня");
    expect(formatVideoRetentionDays(4)).toBe("4 дня");
    expect(formatVideoRetentionDays(5)).toBe("5 дней");
    expect(formatVideoRetentionDays(11)).toBe("11 дней");
    expect(formatVideoRetentionDays(14)).toBe("14 дней");
    expect(formatVideoRetentionDays(21)).toBe("21 день");
    expect(formatVideoRetentionDays(23)).toBe("23 дня");
    expect(formatVideoRetentionDays(25)).toBe("25 дней");
  });

  it("формирует подсказку и помечает срочной при <= 3 дней", () => {
    const now = Date.parse("2026-12-21T12:00:00.000Z");
    const inTenDays = new Date(now + 10 * DAY).toISOString();
    const inThreeDays = new Date(now + 3 * DAY).toISOString();
    const inOneDay = new Date(now + 1 * DAY).toISOString();

    expect(videoRetentionNotice(null, now)).toBeNull();
    expect(videoRetentionNotice(undefined, now)).toBeNull();

    const calm = videoRetentionNotice(inTenDays, now);
    expect(calm).not.toBeNull();
    expect(calm!.urgent).toBe(false);
    expect(calm!.text).toMatch(/^Хранится до \d{2}\.\d{2} — скачайте заранее$/);
    expect(calm!.shortText).toMatch(/^До \d{2}\.\d{2}$/);
    expect(videoDaysLeft(inTenDays, now)).toBe(10);

    expect(videoRetentionNotice(inThreeDays, now)!.urgent).toBe(true);
    expect(videoRetentionNotice(inOneDay, now)!.urgent).toBe(true);
    expect(videoDaysLeft(new Date(now - DAY).toISOString(), now)).toBe(0);
  });
});
