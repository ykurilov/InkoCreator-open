import { describe, expect, it, vi } from "vitest";
import type { AdminKeySet, AntidebotMcpStatusResponse } from "@shared/api/key-sets";
import {
  MCP_PENDING_TTL_MS,
  createKeySetExpansionState,
  dateInputAfterDays,
  dateInputEndOfMonth,
  expandKeySet,
  formatProxyLocation,
  formatRemainingCountdown,
  humanizeMcpError,
  isKeySetProblematic,
  keySetOptionView,
  mcpConnectionView,
  mcpPendingDeadline,
  pollMcpStep,
  sameUserIdOrder,
  sortKeySetsByPriority,
  splitCreditsPair,
  syncKeySetExpansion,
  toggleKeySetExpanded,
} from "@/features/admin/mcp-status";

function makeMcpSet(overrides: Partial<AdminKeySet> = {}): AdminKeySet {
  return {
    id: "ks-1",
    name: "MCP ElevenLabs",
    note: "",
    enabled: true,
    archived: false,
    elevenlabsMcpProfileId: "prof-1",
    elevenlabsMcpConnected: false,
    elevenlabsMcpConnectedAt: null,
    elevenlabsMcpProxyExitIp: null,
    elevenlabsMcpProxyCountry: null,
    elevenlabsMcpMaxUsers: 2,
    elevenlabsMcpLastStatus: "disconnected",
    elevenlabsMcpLastError: null,
    elevenlabsMcpCheckedAt: null,
    keyUnreadable: false,
    users: 0,
    boundUsers: [],
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:00:00.000Z",
    ...overrides,
  };
}

describe("mcpConnectionView", () => {
  it("новый профиль без ошибок и истории подключений показывает «Не подключён» и кнопку «Подключить MCP»", () => {
    const view = mcpConnectionView(makeMcpSet(), false);
    expect(view).toEqual({ kind: "idle", label: "Не подключён", tone: "neutral", isRecovery: false });
  });

  it("подключённый набор показывает зелёный статус «MCP подключён»", () => {
    const view = mcpConnectionView(
      makeMcpSet({
        elevenlabsMcpConnected: true,
        elevenlabsMcpConnectedAt: "2026-12-20T12:00:00.000Z",
        elevenlabsMcpLastStatus: "connected",
      }),
      false,
    );
    expect(view).toEqual({ kind: "connected", label: "MCP подключён", tone: "success", isRecovery: false });
  });

  it("во время опроса или в свежем статусе pending показывает «Ждём подтверждения в браузере»", () => {
    const checkedAt = "2026-12-21T10:00:00.000Z";
    const withinTtl = Date.parse("2026-12-21T10:04:00.000Z");
    expect(
      mcpConnectionView(
        makeMcpSet({ elevenlabsMcpLastStatus: "pending", elevenlabsMcpCheckedAt: checkedAt }),
        false,
        withinTtl,
      ),
    ).toEqual({
      kind: "pending",
      label: "Ждём подтверждения в браузере",
      tone: "live",
      isRecovery: false,
    });
    expect(mcpConnectionView(makeMcpSet(), true)).toEqual({
      kind: "pending",
      label: "Ждём подтверждения в браузере",
      tone: "live",
      isRecovery: false,
    });
  });

  it("просроченный pending без активного опроса показывает ошибку «Подтверждение истекло» и режим восстановления (после 15 минут)", () => {
    const checkedAt = "2026-12-21T10:00:00.000Z";
    const atElevenMin = Date.parse("2026-12-21T10:11:00.000Z");
    const afterTtl = Date.parse("2026-12-21T10:16:00.000Z");
    const pendingSet = makeMcpSet({ elevenlabsMcpLastStatus: "pending", elevenlabsMcpCheckedAt: checkedAt });
    expect(MCP_PENDING_TTL_MS).toBe(15 * 60_000);
    expect(mcpConnectionView(pendingSet, false, atElevenMin)).toEqual({
      kind: "pending",
      label: "Ждём подтверждения в браузере",
      tone: "live",
      isRecovery: false,
    });
    expect(mcpConnectionView(pendingSet, false, afterTtl)).toEqual({
      kind: "broken",
      label: "Подтверждение истекло",
      tone: "danger",
      isRecovery: true,
    });
    expect(isKeySetProblematic(pendingSet, afterTtl)).toBe(true);
  });

  it("при карантине прокси показывает «Прокси недоступен» и режим восстановления", () => {
    const view = mcpConnectionView(makeMcpSet({ elevenlabsMcpLastStatus: "quarantined" }), false);
    expect(view).toEqual({ kind: "quarantined", label: "Прокси недоступен", tone: "danger", isRecovery: true });
  });

  it("при разрыве, ошибке или нечитаемом токене показывает «Соединение разорвано» и режим восстановления", () => {
    expect(mcpConnectionView(makeMcpSet({ elevenlabsMcpLastStatus: "error", elevenlabsMcpLastError: "token expired" }), false)).toEqual({
      kind: "broken",
      label: "Соединение разорвано",
      tone: "danger",
      isRecovery: true,
    });
    expect(
      mcpConnectionView(
        makeMcpSet({ elevenlabsMcpConnected: true, elevenlabsMcpLastStatus: "disconnected" }),
        false,
      ).isRecovery,
    ).toBe(true);
    expect(mcpConnectionView(makeMcpSet({ keyUnreadable: true }), false).isRecovery).toBe(true);
  });
});

describe("вспомогательные функции MCP и кредитов", () => {
  it("форматирует IP и страну прокси", () => {
    expect(formatProxyLocation("203.0.113.10", "ID")).toBe("203.0.113.10 · ID");
    expect(formatProxyLocation("203.0.113.10", null)).toBe("203.0.113.10");
    expect(formatProxyLocation(null, null)).toBeNull();
  });

  it("делит общий лимит на двоих точно как сервер", () => {
    expect(splitCreditsPair(10000)).toEqual([5000, 5000]);
    expect(splitCreditsPair(10001)).toEqual([5000, 5001]);
  });

  it("объясняет технические ошибки MCP простым языком", () => {
    expect(humanizeMcpError(null)).toBeNull();
    expect(humanizeMcpError("401 unauthorized")).toContain("Восстановить подключение");
    expect(humanizeMcpError("proxy quarantined")).toContain("Прокси заблокирован");
  });
});

describe("keySetOptionView", () => {
  it("MCP-набор без лимита показывает пометку MCP и пометки выключения/архива", () => {
    expect(keySetOptionView(makeMcpSet({ name: "Основной", elevenlabsMcpMaxUsers: null, users: 5 }))).toEqual({
      label: "Основной (MCP)",
      disabled: false,
    });
    expect(keySetOptionView(makeMcpSet({ name: "Старый", elevenlabsMcpMaxUsers: null, enabled: false }))).toEqual({
      label: "Старый (MCP, выключен)",
      disabled: false,
    });
    expect(keySetOptionView(makeMcpSet({ name: "Архивный", elevenlabsMcpMaxUsers: null, archived: true }))).toEqual({
      label: "Архивный (MCP, в архиве)",
      disabled: false,
    });
  });

  it("MCP-набор показывает занятость и отключает заполненный набор для непривязанного клиента", () => {
    expect(keySetOptionView(makeMcpSet({ name: "Бали", users: 1, elevenlabsMcpMaxUsers: 2 }))).toEqual({
      label: "Бали (MCP · 1 из 2)",
      disabled: false,
    });
    expect(keySetOptionView(makeMcpSet({ name: "Бали", users: 2, elevenlabsMcpMaxUsers: 2 }))).toEqual({
      label: "Бали (MCP · 2 из 2 — мест нет)",
      disabled: true,
    });
  });

  it("заполненный MCP-набор остаётся доступным для клиента, который уже к нему привязан", () => {
    const fullSet = makeMcpSet({ id: "ks-full", name: "Бали", users: 2, elevenlabsMcpMaxUsers: 2 });
    expect(keySetOptionView(fullSet, "ks-full")).toEqual({
      label: "Бали (MCP · 2 из 2 — мест нет)",
      disabled: false,
    });
    expect(keySetOptionView(fullSet, "ks-other")).toEqual({
      label: "Бали (MCP · 2 из 2 — мест нет)",
      disabled: true,
    });
  });
});

describe("mcpPendingDeadline", () => {
  it("считает оставшийся срок от исходного elevenlabsMcpCheckedAt (15 минут, вровень с сервером), не сбрасывая таймер", () => {
    const checkedAt = "2026-12-21T10:00:00.000Z";
    const keySet = makeMcpSet({ elevenlabsMcpLastStatus: "pending", elevenlabsMcpCheckedAt: checkedAt });
    const elevenMinLater = Date.parse("2026-12-21T10:11:00.000Z");
    const sixteenMinLater = Date.parse("2026-12-21T10:16:00.000Z");

    expect(mcpPendingDeadline(keySet, elevenMinLater)).toBe(Date.parse(checkedAt) + 15 * 60_000);
    expect(mcpPendingDeadline(keySet, sixteenMinLater)).toBeNull();
  });

  it("возвращает null для архивного или не-pending набора", () => {
    const now = Date.parse("2026-12-21T10:01:00.000Z");
    expect(mcpPendingDeadline(makeMcpSet({ elevenlabsMcpLastStatus: "connected", elevenlabsMcpCheckedAt: "2026-12-21T10:00:00.000Z" }), now)).toBeNull();
    expect(mcpPendingDeadline(makeMcpSet({ archived: true, elevenlabsMcpLastStatus: "pending", elevenlabsMcpCheckedAt: "2026-12-21T10:00:00.000Z" }), now)).toBeNull();
  });
});

describe("pollMcpStep", () => {
  const statusResponse = (overrides: Partial<AntidebotMcpStatusResponse> = {}): AntidebotMcpStatusResponse => ({
    status: "pending",
    proxyStatus: "ok",
    exitIp: "203.0.113.10",
    lastError: null,
    connectedInApp: false,
    browserStopped: false,
    keySet: makeMcpSet({ elevenlabsMcpLastStatus: "pending" }),
    ...overrides,
  });

  it("при status=pending продолжает опрос, даже если в ответе остался старый connectedInApp=true", async () => {
    const finalize = vi.fn();
    const outcome = await pollMcpStep({
      getStatus: async () => statusResponse({ status: "pending", connectedInApp: true }),
      finalize,
      pendingAttempt: true,
    });
    expect(outcome.kind).toBe("continue");
    expect(finalize).not.toHaveBeenCalled();
  });

  it("при status=connected и !connectedInApp (или в pending-попытке) вызывает POST finalize и завершает только после него", async () => {
    const connectedKeySet = makeMcpSet({ elevenlabsMcpConnected: true, elevenlabsMcpLastStatus: "connected" });
    const finalize = vi.fn(async () =>
      statusResponse({
        status: "connected",
        connectedInApp: true,
        browserStopped: true,
        keySet: connectedKeySet,
      }),
    );

    const outcome = await pollMcpStep({
      getStatus: async () => statusResponse({ status: "connected", connectedInApp: false }),
      finalize,
      pendingAttempt: true,
    });
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({
      kind: "connected",
      keySet: connectedKeySet,
      browserStopped: true,
    });
  });

  it("при восстановлении со старым токеном (connectedInApp=true, pendingAttempt=true) всё равно вызывает finalize", async () => {
    const connectedKeySet = makeMcpSet({ elevenlabsMcpConnected: true, elevenlabsMcpLastStatus: "connected" });
    const finalize = vi.fn(async () =>
      statusResponse({
        status: "connected",
        connectedInApp: true,
        browserStopped: true,
        keySet: connectedKeySet,
      }),
    );

    const outcome = await pollMcpStep({
      getStatus: async () => statusResponse({ status: "connected", connectedInApp: true }),
      finalize,
      pendingAttempt: true,
    });
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe("connected");
  });

  it("при status=error|quarantined|expired|failed останавливает опрос с ошибкой даже при connectedInApp=true", async () => {
    for (const status of ["error", "quarantined", "expired", "failed"] as const) {
      const finalize = vi.fn();
      const outcome = await pollMcpStep({
        getStatus: async () => statusResponse({ status, connectedInApp: true, lastError: `${status}: boom` }),
        finalize,
        pendingAttempt: true,
      });
      expect(outcome.kind).toBe("error");
      expect(finalize).not.toHaveBeenCalled();
    }
  });

  it("при status=disconnected (отключили в другой вкладке) останавливает опрос без успеха и без finalize", async () => {
    const finalize = vi.fn();
    const outcome = await pollMcpStep({
      getStatus: async () => statusResponse({ status: "disconnected", connectedInApp: false }),
      finalize,
      pendingAttempt: true,
    });
    expect(outcome.kind).toBe("stopped");
    expect(finalize).not.toHaveBeenCalled();
  });

  it("если finalize вернул status=connected, но connectedInApp=false, не считает MCP подключённым", async () => {
    const disconnectedSet = makeMcpSet({ elevenlabsMcpConnected: false, elevenlabsMcpLastStatus: "disconnected" });
    const stoppedOutcome = await pollMcpStep({
      getStatus: async () => statusResponse({ status: "connected", connectedInApp: false }),
      finalize: async () => statusResponse({ status: "connected", connectedInApp: false, keySet: disconnectedSet }),
      pendingAttempt: true,
    });
    expect(stoppedOutcome).toEqual({ kind: "stopped", keySet: disconnectedSet });

    const brokenSet = makeMcpSet({ elevenlabsMcpConnected: false, elevenlabsMcpLastStatus: "error", elevenlabsMcpLastError: "token failed" });
    const errorOutcome = await pollMcpStep({
      getStatus: async () => statusResponse({ status: "connected", connectedInApp: false }),
      finalize: async () => statusResponse({ status: "connected", connectedInApp: false, keySet: brokenSet }),
      pendingAttempt: true,
    });
    expect(errorOutcome.kind).toBe("error");
    if (errorOutcome.kind === "error") expect(errorOutcome.message).toContain("token failed");

    const stillPendingSet = makeMcpSet({ elevenlabsMcpConnected: false, elevenlabsMcpLastStatus: "pending" });
    const continueOutcome = await pollMcpStep({
      getStatus: async () => statusResponse({ status: "connected", connectedInApp: false }),
      finalize: async () => statusResponse({ status: "connected", connectedInApp: false, keySet: stillPendingSet }),
      pendingAttempt: true,
    });
    expect(continueOutcome).toEqual({ kind: "continue", keySet: stillPendingSet });
  });
});

describe("сортировка, таймер и даты для карточек MCP", () => {
  it("определяет проблемные наборы и поднимает проблемные наборы с клиентами наверх", () => {
    const healthy = makeMcpSet({ id: "ks-ok", elevenlabsMcpConnected: true, elevenlabsMcpLastStatus: "connected", users: 2 });
    const brokenEmpty = makeMcpSet({ id: "ks-broken-empty", elevenlabsMcpLastStatus: "error", users: 0 });
    const brokenWithUsers = makeMcpSet({ id: "ks-broken-users", elevenlabsMcpLastStatus: "error", users: 1 });
    const quarantinedWithUsers = makeMcpSet({ id: "ks-quarantine-users", elevenlabsMcpLastStatus: "quarantined", users: 2 });
    const unreadableWithUsers = makeMcpSet({ id: "ks-unreadable-users", keyUnreadable: true, users: 1 });

    expect(isKeySetProblematic(healthy)).toBe(false);
    expect(isKeySetProblematic(brokenEmpty)).toBe(true);
    expect(isKeySetProblematic(quarantinedWithUsers)).toBe(true);
    expect(isKeySetProblematic(unreadableWithUsers)).toBe(true);

    const sorted = sortKeySetsByPriority([healthy, brokenEmpty, brokenWithUsers, quarantinedWithUsers, unreadableWithUsers]);
    expect(sorted.map((s) => s.id)).toEqual([
      "ks-broken-users",
      "ks-quarantine-users",
      "ks-unreadable-users",
      "ks-ok",
      "ks-broken-empty",
    ]);
  });

  it("форматирует оставшееся время опроса в M:SS", () => {
    expect(formatRemainingCountdown(600)).toBe("10:00");
    expect(formatRemainingCountdown(65)).toBe("1:05");
    expect(formatRemainingCountdown(9)).toBe("0:09");
    expect(formatRemainingCountdown(-5)).toBe("0:00");
  });

  it("сравнивает состав пары получателей с учётом порядка", () => {
    expect(sameUserIdOrder(["u1", "u2"], ["u1", "u2"])).toBe(true);
    expect(sameUserIdOrder(["u1", "u2"], ["u2", "u1"])).toBe(false);
    expect(sameUserIdOrder(["u1", "u2"], ["u1"])).toBe(false);
  });

  it("вычисляет быстрые даты срока действия (+7, +30, конец месяца)", () => {
    const base = new Date(2026, 11, 22, 12, 0, 0); // 22 декабря 2026
    expect(dateInputAfterDays(7, base)).toBe("2026-12-29");
    expect(dateInputAfterDays(30, base)).toBe("2027-01-21");
    expect(dateInputEndOfMonth(base)).toBe("2026-12-31");
  });
});

describe("раскрытие и авто-раскрытие списка наборов MCP", () => {
  const now = Date.parse("2026-12-21T10:05:00.000Z");

  it("по умолчанию держит наборы свёрнутыми, а клики позволяют раскрывать несколько и сворачивать обратно", () => {
    const idle = makeMcpSet({ id: "ks-1" });
    const connected = makeMcpSet({ id: "ks-2", elevenlabsMcpConnected: true, elevenlabsMcpLastStatus: "connected" });

    let state = syncKeySetExpansion(createKeySetExpansionState(), [idle, connected], null, now);
    expect([...state.expandedIds]).toEqual([]);

    state = toggleKeySetExpanded(state, "ks-1");
    state = toggleKeySetExpanded(state, "ks-2");
    expect([...state.expandedIds]).toEqual(["ks-1", "ks-2"]);

    state = toggleKeySetExpanded(state, "ks-1");
    expect([...state.expandedIds]).toEqual(["ks-2"]);
  });

  it("автоматически раскрывает целевой набор по ?set=<id> и новый набор, но уважает ручное сворачивание", () => {
    const a = makeMcpSet({ id: "ks-a" });
    const b = makeMcpSet({ id: "ks-b", archived: true });

    let state = syncKeySetExpansion(createKeySetExpansionState(), [a, b], "ks-b", now);
    expect(state.expandedIds.has("ks-b")).toBe(true);
    expect(state.expandedIds.has("ks-a")).toBe(false);

    // Ручное сворачивание сохраняется при повторной синхронизации после рефетча.
    state = toggleKeySetExpanded(state, "ks-b");
    expect(state.expandedIds.has("ks-b")).toBe(false);
    const afterRefetch = syncKeySetExpansion(state, [a, b], "ks-b", now);
    expect(afterRefetch).toBe(state);
    expect(afterRefetch.expandedIds.has("ks-b")).toBe(false);

    // Переход на другой ?set=<id> раскрывает новый целевой набор.
    state = syncKeySetExpansion(state, [a, b], "ks-a", now);
    expect(state.expandedIds.has("ks-a")).toBe(true);

    // Создание нового набора сразу раскрывает его.
    state = expandKeySet(state, "ks-new");
    expect(state.expandedIds.has("ks-new")).toBe(true);
  });

  it("автоматически раскрывает активный pending-набор, но не просроченный и не архивный", () => {
    const activePending = makeMcpSet({
      id: "ks-pending",
      elevenlabsMcpLastStatus: "pending",
      elevenlabsMcpCheckedAt: "2026-12-21T10:02:00.000Z",
    });
    const expiredPending = makeMcpSet({
      id: "ks-expired",
      elevenlabsMcpLastStatus: "pending",
      elevenlabsMcpCheckedAt: "2026-12-21T09:50:00.000Z",
    });
    const archivedPending = makeMcpSet({
      id: "ks-archived",
      archived: true,
      elevenlabsMcpLastStatus: "pending",
      elevenlabsMcpCheckedAt: "2026-12-21T10:03:00.000Z",
    });

    let state = syncKeySetExpansion(
      createKeySetExpansionState(),
      [activePending, expiredPending, archivedPending],
      null,
      now,
    );
    expect([...state.expandedIds]).toEqual(["ks-pending"]);

    // После завершения подключения набор остаётся открытым, чтобы админ увидел итог.
    const finished = { ...activePending, elevenlabsMcpConnected: true, elevenlabsMcpLastStatus: "connected" };
    state = syncKeySetExpansion(state, [finished, expiredPending, archivedPending], null, now);
    expect(state.expandedIds.has("ks-pending")).toBe(true);

    // Если админ свернул pending-набор вручную, рефетч не раскрывает его обратно.
    const collapsed = toggleKeySetExpanded(
      syncKeySetExpansion(createKeySetExpansionState(), [activePending], null, now),
      "ks-pending",
    );
    const resynced = syncKeySetExpansion(collapsed, [activePending], null, now);
    expect(resynced).toBe(collapsed);
    expect(resynced.expandedIds.has("ks-pending")).toBe(false);
  });
});
