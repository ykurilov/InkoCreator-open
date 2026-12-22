import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signOut } from "@/lib/auth-client";

// Выход из аккаунта: редирект только после подтверждения сервера (2xx) или когда сессии уже нет (401).

describe("signOut", () => {
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    assign = vi.fn();
    vi.stubGlobal("location", { pathname: "/", search: "", assign });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("при 200 или 204 переводит на главную", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    void signOut();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
  });

  it("при 401 (сессии уже нет) переводит на главную", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 401 })));
    void signOut();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
  });

  it("при 503 не уводит на главную и бросает понятную ошибку", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    await expect(signOut()).rejects.toThrow("Не удалось выйти — проверьте связь и попробуйте ещё раз");
    expect(assign).not.toHaveBeenCalled();
  });

  it("при сетевом сбое не уводит на главную и бросает понятную ошибку", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    await expect(signOut()).rejects.toThrow("Не удалось выйти — проверьте связь и попробуйте ещё раз");
    expect(assign).not.toHaveBeenCalled();
  });
});
