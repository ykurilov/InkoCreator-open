import { expect, test, type Page } from "@playwright/test";
import type { AdminKeySet, KeySetsResponse } from "@shared/api/key-sets";

// Этап 3 MCP-шлюза Antidebot: создание MCP-набора, профиль с прокси, окно браузера, автоопрос статуса подключения,
// таблица привязанных пользователей с делением лимита поровну, состояние разрыва и кнопка «Восстановить подключение».
// Все запросы /api/admin/key-sets* и /api/admin/antidebot/vnc/* мокаются локально — живые ElevenLabs и Antidebot не вызываются.

const EXPECTED_VNC_PATH = "/api/admin/antidebot/vnc/embed.html";

async function loginAsAdmin(page: Page) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `admin-mcp-${unique}@test.local`, role: "admin" } });
  return unique;
}

function makeMcpKeySet(overrides: Partial<AdminKeySet> = {}): AdminKeySet {
  const id = overrides.id ?? "11111111-1111-4111-8111-111111111111";
  return {
    id,
    name: "MCP Тест",
    note: "",
    enabled: true,
    archived: false,
    elevenlabsMcpProfileId: null,
    elevenlabsMcpConnected: false,
    elevenlabsMcpConnectedAt: null,
    elevenlabsMcpProxyExitIp: null,
    elevenlabsMcpProxyCountry: null,
    elevenlabsMcpMaxUsers: 2,
    elevenlabsMcpLastStatus: null,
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

test("админ: создание MCP-набора → профиль с прокси → окно браузера → подключение и автообновление до «MCP подключён»", async ({ page }) => {
  await loginAsAdmin(page);

  let sets: AdminKeySet[] = [];
  let statusPolls = 0;
  let finalizeCalls = 0;
  let lastBrowserStartPayload: { openUrl?: string; forceOpenUrl?: boolean } | undefined;

  await page.route("**/api/admin/antidebot/vnc/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html><body><h1>Mock Antidebot VNC</h1><script>
        window.__pastedMessages = [];
        window.addEventListener("message", (event) => {
          if (event.origin === window.location.origin && event.data && event.data.type === "anko-vnc-paste") {
            window.__pastedMessages.push(event.data.text);
          }
        });
      </script></body></html>`,
    });
  });

  await page.route("**/api/admin/key-sets**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;
    const method = req.method();

    if (pathname === "/api/admin/key-sets" && method === "GET") {
      const body: KeySetsResponse = { keySets: sets, antidebot: { configured: true, vncAvailable: true } };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
      return;
    }

    if (pathname === "/api/admin/key-sets" && method === "POST") {
      const payload = req.postDataJSON() as { name: string; note?: string; elevenlabsMcpMaxUsers?: number };
      expect(payload.elevenlabsMcpMaxUsers).toBe(2);
      const created = makeMcpKeySet({
        name: payload.name,
        note: payload.note ?? "",
        elevenlabsMcpMaxUsers: payload.elevenlabsMcpMaxUsers ?? 2,
      });
      sets = [created, ...sets];
      await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ keySet: created }) });
      return;
    }

    if (pathname.endsWith("/antidebot/profile") && method === "POST") {
      const payload = req.postDataJSON() as { proxy: string; protocol: string };
      expect(payload.proxy).toBe("203.0.113.10:1080:user1:pass1");
      expect(payload.protocol).toBe("socks5");
      sets = sets.map((item) => ({
        ...item,
        elevenlabsMcpProfileId: "prof-abc",
        elevenlabsMcpProxyExitIp: "203.0.113.10",
        elevenlabsMcpProxyCountry: "ID",
        elevenlabsMcpLastStatus: "disconnected",
        elevenlabsMcpLastError: null,
        elevenlabsMcpCheckedAt: "2026-12-21T08:00:00.000Z",
      }));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          keySet: sets[0],
          proxyStatus: "ok",
          exitIp: "203.0.113.10",
          country: "ID",
        }),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/browser/start") && method === "POST") {
      lastBrowserStartPayload = req.postDataJSON() as { openUrl?: string; forceOpenUrl?: boolean };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ running: true, vncPath: EXPECTED_VNC_PATH }),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/mcp/connect") && method === "POST") {
      sets = sets.map((item) => ({
        ...item,
        elevenlabsMcpLastStatus: "pending",
        elevenlabsMcpLastError: null,
      }));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "pending",
          authorizeUrl: "https://elevenlabs.io/oauth/authorize",
          expiresAt: "2026-12-21T08:15:00.000Z",
          openedInBrowser: true,
          vncPath: EXPECTED_VNC_PATH,
          keySet: sets[0],
        }),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/mcp/status") && method === "GET") {
      statusPolls += 1;
      if (statusPolls === 1) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            status: "pending",
            proxyStatus: "ok",
            exitIp: "203.0.113.10",
            lastError: null,
            connectedInApp: false,
            browserStopped: false,
            keySet: sets[0],
          }),
        });
        return;
      }

      // GET /mcp/status теперь строго читающий: подтверждённый статус возвращает connectedInApp: false,
      // пока клиент не вызовет POST /mcp/finalize.
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "connected",
          proxyStatus: "ok",
          exitIp: "203.0.113.10",
          lastError: null,
          connectedInApp: false,
          browserStopped: false,
          keySet: sets[0],
        }),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/mcp/finalize") && method === "POST") {
      finalizeCalls += 1;
      sets = sets.map((item) => ({
        ...item,
        elevenlabsMcpConnected: true,
        elevenlabsMcpConnectedAt: "2026-12-21T08:05:00.000Z",
        elevenlabsMcpLastStatus: "connected",
        elevenlabsMcpLastError: null,
        elevenlabsMcpCheckedAt: "2026-12-21T08:05:00.000Z",
      }));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "connected",
          proxyStatus: "ok",
          exitIp: "203.0.113.10",
          lastError: null,
          connectedInApp: true,
          browserStopped: true,
          keySet: sets[0],
        }),
      });
      return;
    }

    await route.continue();
  });

  await page.goto("/settings/admin/keys");
  await page.getByTestId("admin-new-key-set").click();

  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Название").fill("MCP Пара Бали");
  await dialog.getByLabel("Заметка").fill("Аккаунт ElevenLabs на двоих");
  await expect(dialog.getByTestId("key-set-mcp-fields")).toBeVisible();
  await expect(dialog.getByTestId("key-set-mcp-models-note")).toContainText("Клиентам открыты все поддерживаемые модели");
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Создать" }).click();

  const card = page.getByTestId("admin-key-set").filter({ hasText: "MCP Пара Бали" });
  await expect(card).toBeVisible();
  await expect(card).toContainText("Мест занято: 0 из 2");

  // Шаг 1: создаём профиль и проверяем прокси (поле скрыто как password, есть кнопка «Показать»).
  const proxyStep = card.getByTestId("mcp-step-proxy");
  const proxyInput = proxyStep.getByLabel("Прокси");
  await expect(proxyInput).toHaveAttribute("type", "password");
  await proxyStep.getByRole("button", { name: "Показать" }).click();
  await expect(proxyInput).toHaveAttribute("type", "text");
  await proxyInput.fill("203.0.113.10:1080:user1:pass1");
  await proxyStep.getByLabel("Протокол").selectOption("socks5");
  await proxyStep.getByRole("button", { name: "Создать профиль и проверить прокси" }).click();

  await expect(proxyStep.getByTestId("mcp-proxy-badge")).toContainText("203.0.113.10 · ID");
  await expect(proxyStep.getByRole("button", { name: "Проверить прокси" })).toBeVisible();

  // Шаг 2: открываем онлайн-браузер (без forceOpenUrl, чтобы не плодить вкладки при повторном открытии).
  const browserStep = card.getByTestId("mcp-step-browser");
  await browserStep.getByRole("button", { name: "Открыть браузер" }).click();
  expect(lastBrowserStartPayload).toEqual({ openUrl: "https://elevenlabs.io/app/sign-up" });

  const browserDialog = page.getByTestId("antidebot-browser-dialog");
  await expect(browserDialog).toBeVisible();
  await expect(browserDialog.getByTestId("antidebot-browser-iframe")).toHaveAttribute("src", EXPECTED_VNC_PATH);
  await expect(browserDialog.getByRole("button", { name: "Вставить" })).toBeVisible();
  await expect(browserDialog.getByRole("button", { name: "Закрыть браузер" })).toBeVisible();

  // «Регистрация ElevenLabs» и «Открыть в новой вкладке» живут в меню «Ещё».
  await browserDialog.getByTestId("antidebot-browser-more").click();
  await expect(browserDialog.getByRole("link", { name: "Открыть в новой вкладке" })).toHaveAttribute("href", EXPECTED_VNC_PATH);
  await expect(browserDialog.getByRole("button", { name: "Регистрация ElevenLabs" })).toBeVisible();

  // Кнопка «Регистрация ElevenLabs» в меню «Ещё» передаёт forceOpenUrl: true.
  await browserDialog.getByRole("button", { name: "Регистрация ElevenLabs" }).click();
  await expect.poll(() => lastBrowserStartPayload).toEqual({
    openUrl: "https://elevenlabs.io/app/sign-up",
    forceOpenUrl: true,
  });

  // Проверяем невидимую вставку кнопкой «Вставить» (текст уходит в iframe через postMessage и не появляется в DOM).
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        readText: async () => "S3cr3t!Pass#2026",
      },
    });
  });
  const vncFrame = page.frameLocator('[data-testid="antidebot-browser-iframe"]');
  await expect(vncFrame.getByText("Mock Antidebot VNC")).toBeVisible();
  await browserDialog.getByTestId("antidebot-browser-paste").click();
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const iframe = document.querySelector('[data-testid="antidebot-browser-iframe"]') as HTMLIFrameElement | null;
        return (iframe?.contentWindow as (Window & { __pastedMessages?: string[] }) | null)?.__pastedMessages ?? [];
      }),
    )
    .toEqual(["S3cr3t!Pass#2026"]);
  await expect(browserDialog).not.toContainText("S3cr3t!Pass#2026");

  // Если браузер отказал в доступе к буферу — показываем короткую подсказку и поле ручной вставки.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        readText: async () => {
          throw new DOMException("Denied", "NotAllowedError");
        },
      },
    });
  });
  await browserDialog.getByTestId("antidebot-browser-paste").click();
  await expect(browserDialog.getByTestId("antidebot-browser-paste-error")).toContainText("не дал доступ к буферу обмена");
  await expect(browserDialog.getByTestId("antidebot-browser-manual-paste-form")).toBeVisible();

  // Шаг 3: запускаем подключение MCP из панели браузера и ждём автоопрос статуса.
  await browserDialog.getByRole("button", { name: "Подключить MCP" }).click();
  await expect(browserDialog.getByTestId("antidebot-browser-mcp-status")).toContainText("Ждём подтверждения в браузере");

  // После второго опроса и POST /mcp/finalize браузер закрывается сам, статус становится «MCP подключён».
  await expect(browserDialog).toBeHidden({ timeout: 10_000 });
  await expect(card.getByTestId("mcp-connection-status")).toContainText("MCP подключён");
  await expect(card.getByTestId("mcp-connect-notice")).toContainText("MCP подключён, браузер закрыт");
  expect(statusPolls).toBeGreaterThanOrEqual(2);
  expect(finalizeCalls).toBe(1);
});

test("админ: таблица пользователей MCP, итоги и диалог «Разделить лимит поровну»", async ({ page }) => {
  await loginAsAdmin(page);

  let splitPayload: {
    totalCredits: number;
    expiresAt?: string | null;
    reason?: string | null;
    clientId: string;
    expectedUserIds?: string[];
  } | null = null;
  let keySet = makeMcpKeySet({
    id: "22222222-2222-4222-8222-222222222222",
    name: "MCP Команда",
    elevenlabsMcpProfileId: "prof-team",
    elevenlabsMcpConnected: true,
    elevenlabsMcpConnectedAt: "2026-12-10T10:00:00.000Z",
    elevenlabsMcpProxyExitIp: "198.51.100.10",
    elevenlabsMcpProxyCountry: "NL",
    elevenlabsMcpLastStatus: "connected",
    elevenlabsMcpMaxUsers: 2,
    users: 2,
    boundUsers: [
      {
        id: "u-1",
        email: "anna@example.com",
        name: "Анна",
        access: "active",
        accessUntil: "2027-01-31T20:59:59.999Z",
        balance: 2500,
        expiringBalance: 1000,
        expiringSettleAt: "2027-01-15T20:59:59.999Z",
        spentTotal: 7500,
        spentLast30Days: 3000,
      },
      {
        id: "u-2",
        email: "boris@example.com",
        name: "Борис",
        access: "active",
        accessUntil: null,
        balance: 1500,
        expiringBalance: 0,
        expiringSettleAt: null,
        spentTotal: 4500,
        spentLast30Days: 1200,
      },
    ],
  });

  await page.route("**/api/admin/key-sets**", async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname === "/api/admin/key-sets" && req.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ keySets: [keySet], antidebot: { configured: true, vncAvailable: true } } satisfies KeySetsResponse),
      });
      return;
    }

    if (pathname.endsWith("/split-credits") && req.method() === "POST") {
      splitPayload = req.postDataJSON() as typeof splitPayload;
      keySet = {
        ...keySet,
        boundUsers: [
          { ...keySet.boundUsers[0]!, balance: keySet.boundUsers[0]!.balance + 5000 },
          { ...keySet.boundUsers[1]!, balance: keySet.boundUsers[1]!.balance + 5001 },
        ],
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          keySet,
          grants: [
            { userId: "u-1", email: "anna@example.com", amount: 5000, balance: 7500, operationId: "op-1" },
            { userId: "u-2", email: "boris@example.com", amount: 5001, balance: 6501, operationId: "op-2" },
          ],
        }),
      });
      return;
    }

    await route.continue();
  });

  await page.goto("/admin/keys");
  const card = page.getByTestId("admin-key-set").filter({ hasText: "MCP Команда" });
  const usersBlock = card.getByTestId("mcp-bound-users");
  await expect(usersBlock).toContainText("Клиенты и места · занято 2 из 2");
  await expect(usersBlock).toContainText("по очереди через один прокси");

  const rows = usersBlock.getByTestId("mcp-bound-user-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("anna@example.com");
  await expect(rows.nth(0)).toContainText("Анна");
  await expect(rows.nth(0)).toContainText(/3\s000/);
  await expect(rows.nth(0)).toContainText(/2\s500/);
  await expect(rows.nth(0)).toContainText(/со сроком 1\s000 · ближайшее/);

  await expect(rows.nth(1)).toContainText("boris@example.com");
  await expect(rows.nth(1)).toContainText("Бессрочно");

  const totalRow = usersBlock.getByTestId("mcp-bound-users-total");
  await expect(totalRow).toContainText("Итого по этому MCP");
  await expect(totalRow).toContainText(/4\s200/);
  await expect(totalRow).toContainText(/12\s000/);
  await expect(totalRow).toContainText(/4\s000/);

  // Открываем «Начислить поровну».
  await usersBlock.getByTestId("mcp-split-credits-btn").click();
  const dialog = page.getByRole("dialog", { name: "Начислить поровну" });
  await dialog.getByLabel("Сколько кредитов студии добавить на двоих").fill("10001");

  const preview = dialog.getByTestId("split-credits-preview");
  await expect(preview).toContainText("anna@example.com");
  await expect(preview).toContainText("Анна");
  await expect(preview).toContainText(/\+5\s000/);
  await expect(preview).toContainText("boris@example.com");
  await expect(preview).toContainText("Борис");
  await expect(preview).toContainText(/\+5\s001/);

  await dialog.getByLabel("Срок действия кредитов").fill("2027-01-31");
  await dialog.getByLabel("Комментарий").fill("Январский лимит");
  await dialog.getByRole("button", { name: "Начислить обоим" }).click();

  await expect(dialog).toBeHidden();
  expect(splitPayload).not.toBeNull();
  expect(splitPayload!.totalCredits).toBe(10001);
  expect(splitPayload!.reason).toBe("Январский лимит");
  expect(splitPayload!.expiresAt).toBeTruthy();
  expect(splitPayload!.clientId.length).toBeGreaterThan(10);
  expect(splitPayload!.expectedUserIds).toEqual(["u-1", "u-2"]);

  await expect(usersBlock.getByTestId("mcp-split-credits-notice")).toContainText("Начислено поровну:");
  await expect(rows.nth(0)).toContainText(/7\s500/);
  await expect(rows.nth(1)).toContainText(/6\s501/);
});

test("админ: разрыв MCP показывает ошибку и кнопку «Восстановить подключение»; при не настроенном VNC выводит предупреждение", async ({ page }) => {
  await loginAsAdmin(page);

  let sets: AdminKeySet[] = [
    makeMcpKeySet({
      id: "33333333-3333-4333-8333-333333333333",
      name: "MCP Сбойный",
      elevenlabsMcpProfileId: "prof-broken",
      elevenlabsMcpConnected: false,
      elevenlabsMcpConnectedAt: "2026-12-01T10:00:00.000Z",
      elevenlabsMcpProxyExitIp: "192.0.2.10",
      elevenlabsMcpProxyCountry: "DE",
      elevenlabsMcpLastStatus: "error",
      elevenlabsMcpLastError: "401 unauthorized: session expired",
      users: 1,
      boundUsers: [
        {
          id: "u-3",
          email: "expired@example.com",
          name: "Иван",
          access: "active",
          accessUntil: "2025-01-01T00:00:00.000Z",
          balance: 400,
          expiringBalance: 0,
          expiringSettleAt: null,
          spentTotal: 600,
          spentLast30Days: 0,
        },
      ],
    }),
  ];

  await page.route("**/api/admin/key-sets**", async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname === "/api/admin/key-sets" && req.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ keySets: sets, antidebot: { configured: true, vncAvailable: false } } satisfies KeySetsResponse),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/mcp/connect") && req.method() === "POST") {
      sets = sets.map((item) => ({
        ...item,
        elevenlabsMcpLastStatus: "pending",
        elevenlabsMcpLastError: null,
      }));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "pending",
          authorizeUrl: "https://elevenlabs.io/oauth/authorize",
          expiresAt: "2026-12-21T09:00:00.000Z",
          openedInBrowser: true,
          vncPath: EXPECTED_VNC_PATH,
          keySet: sets[0],
        }),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/mcp/status") && req.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "pending",
          proxyStatus: "ok",
          exitIp: "192.0.2.10",
          lastError: null,
          connectedInApp: false,
          browserStopped: false,
          keySet: sets[0],
        }),
      });
      return;
    }

    await route.continue();
  });

  await page.goto("/settings/admin/keys");
  const card = page.getByTestId("admin-key-set").filter({ hasText: "MCP Сбойный" });

  await expect(card.getByTestId("mcp-connection-status")).toContainText("Соединение разорвано");
  await expect(card.getByTestId("mcp-last-error")).toContainText("Сессия ElevenLabs истекла");
  await expect(card.getByTestId("mcp-vnc-warning")).toContainText("ANTIDEBOT_VNC_URL");

  // При 1 пользователе кнопка «Начислить поровну» выключена, а истёкший доступ помечен чипом.
  await expect(card.getByTestId("mcp-bound-users")).toContainText("Клиенты и места · занято 1 из 2");
  await expect(card.getByTestId("mcp-bound-user-row").first()).toContainText("Доступ истёк");
  await expect(card.getByTestId("mcp-split-credits-btn")).toBeDisabled();

  // Нажимаем «Восстановить подключение» → окно браузера честно сообщает про ANTIDEBOT_VNC_URL.
  const recoverBtn = card.getByTestId("mcp-connect-btn");
  await expect(recoverBtn).toHaveText("Восстановить подключение");
  await recoverBtn.click();

  const browserDialog = page.getByTestId("antidebot-browser-dialog");
  await expect(browserDialog).toBeVisible();
  await expect(browserDialog.getByTestId("antidebot-vnc-unavailable")).toContainText("ANTIDEBOT_VNC_URL");
});

test("админ: неподключённый Antidebot показывает подсказку про настройки, а «Отключить MCP» просит подтверждения", async ({ page }) => {
  await loginAsAdmin(page);

  let configured = false;
  let keySet = makeMcpKeySet({
    id: "44444444-4444-4444-8444-444444444444",
    name: "MCP Активный",
    elevenlabsMcpProfileId: "prof-active",
    elevenlabsMcpConnected: true,
    elevenlabsMcpConnectedAt: "2026-12-20T12:00:00.000Z",
    elevenlabsMcpProxyExitIp: "198.51.100.20",
    elevenlabsMcpProxyCountry: "FI",
    elevenlabsMcpLastStatus: "connected",
  });

  await page.route("**/api/admin/key-sets**", async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname === "/api/admin/key-sets" && req.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ keySets: [keySet], antidebot: { configured, vncAvailable: configured } } satisfies KeySetsResponse),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/mcp/disconnect") && req.method() === "POST") {
      keySet = {
        ...keySet,
        elevenlabsMcpConnected: false,
        elevenlabsMcpConnectedAt: null,
        elevenlabsMcpLastStatus: "disconnected",
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ disconnected: true, keySet }),
      });
      return;
    }

    await route.continue();
  });

  await page.goto("/settings/admin/keys");

  // При configured=false в диалоге создания и карточке есть подсказка про ANTIDEBOT_BASE_URL и ANTIDEBOT_API_TOKEN.
  const card = page.getByTestId("admin-key-set").filter({ hasText: "MCP Активный" });
  await expect(card.getByTestId("mcp-not-configured")).toContainText("ANTIDEBOT_BASE_URL");
  await expect(card.getByTestId("mcp-not-configured")).toContainText("ANTIDEBOT_API_TOKEN");

  await page.getByTestId("admin-new-key-set").click();
  const createDialog = page.getByRole("dialog");
  await expect(createDialog.getByTestId("key-set-antidebot-hint")).toContainText("ANTIDEBOT_BASE_URL");
  await createDialog.getByRole("button", { name: "Отмена" }).click();

  // Включаем configured=true, обновляем страницу, раскрываем компактный здоровый набор и проверяем отключение MCP через ConfirmDialog.
  configured = true;
  await page.reload();
  await expect(card.getByTestId("mcp-compact-bar")).toBeVisible();
  await expect(card.getByTestId("mcp-connection-status")).toContainText("MCP подключён");
  await card.getByTestId("mcp-toggle-setup").click();
  await card.getByTestId("mcp-disconnect-btn").click();
  const confirm = page.getByRole("dialog", { name: "Отключить MCP?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Отключить" }).click();
  await expect(card.getByTestId("mcp-connection-status")).toContainText("Не подключён");
  await expect(card.getByTestId("mcp-connect-notice")).toContainText("MCP отключён");
});

test("админ: окно онлайн-браузера держит пропорции 16:9 без пустых полос на 1280×720 и 1920×1080, в том числе с баннером ошибки", async ({
  page,
}) => {
  await loginAsAdmin(page);

  const keySet = makeMcpKeySet({
    id: "55555555-5555-4555-8555-555555555555",
    name: "ElevenLabs MCP (Тест)",
    elevenlabsMcpProfileId: "prof-geo",
    elevenlabsMcpProxyExitIp: "198.51.100.30",
    elevenlabsMcpProxyCountry: "NL",
    elevenlabsMcpLastStatus: "disconnected",
  });

  await page.route("**/api/admin/antidebot/vnc/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><body style='margin:0;background:#111'></body></html>",
    });
  });

  await page.route("**/api/admin/key-sets**", async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname === "/api/admin/key-sets" && req.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ keySets: [keySet], antidebot: { configured: true, vncAvailable: true } } satisfies KeySetsResponse),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/browser/start") && req.method() === "POST") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ running: true, vncPath: EXPECTED_VNC_PATH }),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/mcp/connect") && req.method() === "POST") {
      await route.fulfill({
        status: 502,
        contentType: "application/json",
        body: JSON.stringify({ error: "Не удалось открыть страницу подтверждения ElevenLabs" }),
      });
      return;
    }

    await route.continue();
  });

  for (const viewport of [
    { width: 1280, height: 720, minIframeWidth: 1050 },
    { width: 1920, height: 1080, minIframeWidth: 1650 },
  ]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto("/settings/admin/keys");

    const card = page.getByTestId("admin-key-set").filter({ hasText: "ElevenLabs MCP (Тест)" });
    await card.getByTestId("mcp-step-browser").getByRole("button", { name: "Открыть браузер" }).click();

    const dialog = page.getByTestId("antidebot-browser-dialog");
    const iframe = dialog.getByTestId("antidebot-browser-iframe");
    await expect(dialog).toBeVisible();
    await expect(iframe).toBeVisible();

    const dialogBox = await dialog.boundingBox();
    const iframeBox = await iframe.boundingBox();
    expect(dialogBox).not.toBeNull();
    expect(iframeBox).not.toBeNull();

    // Диалог полностью помещается в экран без обрезки и вертикальной прокрутки.
    expect(dialogBox!.x).toBeGreaterThanOrEqual(0);
    expect(dialogBox!.y).toBeGreaterThanOrEqual(0);
    expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(viewport.height + 1);
    expect(dialogBox!.height).toBeLessThanOrEqual(viewport.height * 0.96 + 2);

    // Область iframe имеет точные пропорции 16:9 и занимает максимум места.
    const ratio = iframeBox!.width / iframeBox!.height;
    expect(Math.abs(ratio - 16 / 9)).toBeLessThan(0.03);
    expect(iframeBox!.width).toBeGreaterThan(viewport.minIframeWidth);

    // При появлении баннера ошибки на маленьком экране диалог не вылезает за 96vh и сохраняет 16:9.
    if (viewport.width === 1280) {
      await dialog.getByRole("button", { name: "Подключить MCP" }).click();
      await expect(dialog).toContainText("Что-то пошло не так. Попробуйте ещё раз");
      // Даём ResizeObserver один кадр пересчитать ширину под появившийся баннер.
      await expect
        .poll(async () => {
          const b = await iframe.boundingBox();
          return b ? Math.abs(b.width / b.height - 16 / 9) : 99;
        })
        .toBeLessThan(0.02);
      const boxWithBanner = await dialog.boundingBox();
      expect(boxWithBanner).not.toBeNull();
      expect(boxWithBanner!.y).toBeGreaterThanOrEqual(0);
      expect(boxWithBanner!.y + boxWithBanner!.height).toBeLessThanOrEqual(viewport.height + 1);
      expect(boxWithBanner!.height).toBeLessThanOrEqual(viewport.height * 0.96 + 2);
    }

    await dialog.getByRole("button", { name: "Свернуть" }).click();
    await expect(dialog).toBeHidden();
  }
});

test("админ: «Свернуть» не убивает автоопрос MCP, а восстановление со старым токеном не даёт ложный успех на pending", async ({
  page,
}) => {
  await loginAsAdmin(page);

  let statusPolls = 0;
  let finalizeCalls = 0;
  // Набор уже имел старый токен (elevenlabsMcpConnected: true), но связь сломана — админ жмёт «Восстановить подключение».
  let keySet = makeMcpKeySet({
    id: "66666666-6666-4666-8666-666666666666",
    name: "MCP Переподключение",
    elevenlabsMcpProfileId: "prof-reconnect",
    elevenlabsMcpConnected: true,
    elevenlabsMcpConnectedAt: "2026-12-01T10:00:00.000Z",
    elevenlabsMcpProxyExitIp: "203.0.113.42",
    elevenlabsMcpProxyCountry: "NL",
    elevenlabsMcpLastStatus: "error",
    elevenlabsMcpLastError: "401 unauthorized: session expired",
  });

  await page.route("**/api/admin/antidebot/vnc/**", async (route) => {
    await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><html><body>VNC</body></html>" });
  });

  await page.route("**/api/admin/key-sets**", async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname === "/api/admin/key-sets" && req.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ keySets: [keySet], antidebot: { configured: true, vncAvailable: true } } satisfies KeySetsResponse),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/mcp/connect") && req.method() === "POST") {
      const nowIso = new Date().toISOString();
      keySet = {
        ...keySet,
        elevenlabsMcpLastStatus: "pending",
        elevenlabsMcpLastError: null,
        elevenlabsMcpCheckedAt: nowIso,
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "pending",
          authorizeUrl: "https://elevenlabs.io/oauth/authorize",
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          openedInBrowser: true,
          vncPath: EXPECTED_VNC_PATH,
          keySet,
        }),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/mcp/status") && req.method() === "GET") {
      statusPolls += 1;
      if (statusPolls === 1) {
        // Даже если в ответе ещё висит старый connectedInApp=true, статус pending не считается успехом.
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            status: "pending",
            proxyStatus: "ok",
            exitIp: "203.0.113.42",
            lastError: null,
            connectedInApp: true,
            browserStopped: false,
            keySet,
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "connected",
          proxyStatus: "ok",
          exitIp: "203.0.113.42",
          lastError: null,
          connectedInApp: true,
          browserStopped: false,
          keySet,
        }),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/mcp/finalize") && req.method() === "POST") {
      finalizeCalls += 1;
      keySet = {
        ...keySet,
        elevenlabsMcpConnected: true,
        elevenlabsMcpConnectedAt: new Date().toISOString(),
        elevenlabsMcpLastStatus: "connected",
        elevenlabsMcpLastError: null,
        elevenlabsMcpCheckedAt: new Date().toISOString(),
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "connected",
          proxyStatus: "ok",
          exitIp: "203.0.113.42",
          lastError: null,
          connectedInApp: true,
          browserStopped: true,
          keySet,
        }),
      });
      return;
    }

    await route.continue();
  });

  await page.goto("/settings/admin/keys");
  const card = page.getByTestId("admin-key-set").filter({ hasText: "MCP Переподключение" });
  await card.getByTestId("mcp-connect-btn").click();

  const browserDialog = page.getByTestId("antidebot-browser-dialog");
  await expect(browserDialog).toBeVisible();

  // Нажимаем «Свернуть»: модалка закрывается, но автоопрос в карточке продолжает идти!
  await browserDialog.getByRole("button", { name: "Свернуть" }).click();
  await expect(browserDialog).toBeHidden();
  await expect(card.getByTestId("mcp-connection-status")).toContainText("Ждём подтверждения в браузере");

  // Первый опрос (pending) не дал ложного успеха; после второго опроса и POST /finalize карточка обновилась сама.
  await expect(card.getByTestId("mcp-connection-status")).toContainText("MCP подключён", { timeout: 10_000 });
  await expect(card.getByTestId("mcp-connect-notice")).toContainText("MCP подключён, браузер закрыт");
  expect(statusPolls).toBeGreaterThanOrEqual(2);
  expect(finalizeCalls).toBe(1);
});

test("админ: после перезагрузки страницы в статусе pending автоопрос MCP сам возобновляется и завершается через finalize", async ({
  page,
}) => {
  await loginAsAdmin(page);

  let finalizeCalls = 0;
  let keySet = makeMcpKeySet({
    id: "77777777-7777-4777-8777-777777777777",
    name: "MCP Автовозобновление",
    elevenlabsMcpProfileId: "prof-resume",
    elevenlabsMcpConnected: false,
    elevenlabsMcpLastStatus: "pending",
    elevenlabsMcpCheckedAt: new Date(Date.now() - 60_000).toISOString(),
  });

  await page.route("**/api/admin/key-sets**", async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname === "/api/admin/key-sets" && req.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ keySets: [keySet], antidebot: { configured: true, vncAvailable: true } } satisfies KeySetsResponse),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/mcp/status") && req.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "connected",
          proxyStatus: "ok",
          exitIp: "203.0.113.55",
          lastError: null,
          connectedInApp: false,
          browserStopped: false,
          keySet,
        }),
      });
      return;
    }

    if (pathname.endsWith("/antidebot/mcp/finalize") && req.method() === "POST") {
      finalizeCalls += 1;
      keySet = {
        ...keySet,
        elevenlabsMcpConnected: true,
        elevenlabsMcpConnectedAt: new Date().toISOString(),
        elevenlabsMcpLastStatus: "connected",
        elevenlabsMcpCheckedAt: new Date().toISOString(),
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "connected",
          proxyStatus: "ok",
          exitIp: "203.0.113.55",
          lastError: null,
          connectedInApp: true,
          browserStopped: true,
          keySet,
        }),
      });
      return;
    }

    await route.continue();
  });

  await page.goto("/settings/admin/keys");
  const card = page.getByTestId("admin-key-set").filter({ hasText: "MCP Автовозобновление" });
  await expect(card.getByTestId("mcp-connection-status")).toContainText("MCP подключён", { timeout: 10_000 });
  await expect(card.getByTestId("mcp-connect-notice")).toContainText("MCP подключён, браузер закрыт");
  expect(finalizeCalls).toBe(1);
});

test("админ: деление лимита сохраняет clientId после обрыва и переоткрытия диалога, а при 409 обновляет состав", async ({
  page,
}) => {
  await loginAsAdmin(page);

  const receivedPayloads: Array<{ clientId: string; expectedUserIds?: string[] }> = [];
  let keySetGets = 0;
  let splitAttemptsCount = 0;
  let keySet = makeMcpKeySet({
    id: "88888888-8888-4888-8888-888888888888",
    name: "MCP Сплит Повтор",
    elevenlabsMcpProfileId: "prof-split",
    elevenlabsMcpConnected: true,
    elevenlabsMcpLastStatus: "connected",
    users: 2,
    boundUsers: [
      {
        id: "u-a",
        email: "alice@example.com",
        name: "Алиса",
        access: "active",
        accessUntil: null,
        balance: 0,
        expiringBalance: 0,
        expiringSettleAt: null,
        spentTotal: 0,
        spentLast30Days: 0,
      },
      {
        id: "u-b",
        email: "bob@example.com",
        name: "Боб",
        access: "active",
        accessUntil: null,
        balance: 0,
        expiringBalance: 0,
        expiringSettleAt: null,
        spentTotal: 0,
        spentLast30Days: 0,
      },
    ],
  });

  await page.route("**/api/admin/key-sets**", async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname === "/api/admin/key-sets" && req.method() === "GET") {
      keySetGets += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ keySets: [keySet], antidebot: { configured: true, vncAvailable: true } } satisfies KeySetsResponse),
      });
      return;
    }

    if (pathname.endsWith("/split-credits") && req.method() === "POST") {
      splitAttemptsCount += 1;
      const payload = req.postDataJSON() as { clientId: string; expectedUserIds?: string[] };
      receivedPayloads.push(payload);

      if (splitAttemptsCount === 1) {
        // Имитация потери ответа / временного 502.
        await route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: "unavailable", message: "Временный сбой связи" }),
        });
        return;
      }

      if (splitAttemptsCount === 2) {
        // Второй раз (после закрытия и повторного открытия диалога) пришёл тот же clientId → возвращаем 409 о смене состава.
        keySet = {
          ...keySet,
          boundUsers: [
            keySet.boundUsers[0]!,
            {
              ...keySet.boundUsers[1]!,
              id: "u-c",
              email: "charlie@example.com",
              name: "Чарли",
            },
          ],
        };
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            error: "conflict",
            message: "Состав привязанных пользователей изменился — проверьте получателей",
          }),
        });
        return;
      }

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          keySet,
          grants: [
            { userId: "u-a", email: "alice@example.com", amount: 500, balance: 500, operationId: "op-a" },
            { userId: "u-c", email: "charlie@example.com", amount: 500, balance: 500, operationId: "op-c" },
          ],
        }),
      });
      return;
    }

    await route.continue();
  });

  await page.goto("/admin/keys");
  const card = page.getByTestId("admin-key-set").filter({ hasText: "MCP Сплит Повтор" });
  await card.getByTestId("mcp-split-credits-btn").click();

  let dialog = page.getByRole("dialog", { name: "Начислить поровну" });
  await dialog.getByLabel("Сколько кредитов студии добавить на двоих").fill("1000");
  await dialog.getByRole("button", { name: "Начислить обоим" }).click();
  await expect(dialog).toContainText("Временный сбой связи");

  // Закрываем диалог и открываем снова — clientId должен сохраниться из sessionStorage!
  await dialog.getByRole("button", { name: "Отмена" }).click();
  await card.getByTestId("mcp-split-credits-btn").click();
  dialog = page.getByRole("dialog", { name: "Начислить поровну" });
  await dialog.getByLabel("Сколько кредитов студии добавить на двоих").fill("1000");
  const getsBeforeConflict = keySetGets;
  await dialog.getByRole("button", { name: "Начислить обоим" }).click();

  await expect(dialog).toContainText("Состав привязанных пользователей изменился");
  // После 409 список наборов обновился, появился баннер смены состава и в предпросмотре уже новый пользователь Чарли.
  await expect.poll(() => keySetGets).toBeGreaterThan(getsBeforeConflict);
  await expect(dialog.getByTestId("split-credits-preview")).toContainText("charlie@example.com");
  await expect(dialog.getByTestId("split-credits-pair-changed")).toBeVisible();
  await dialog.getByRole("button", { name: "Обновить получателей" }).click();

  // Проверяем, что после переоткрытия диалога ушёл ровно тот же clientId.
  expect(receivedPayloads).toHaveLength(2);
  expect(receivedPayloads[0]!.clientId).toBe(receivedPayloads[1]!.clientId);
  expect(receivedPayloads[0]!.expectedUserIds).toEqual(["u-a", "u-b"]);
  expect(receivedPayloads[1]!.expectedUserIds).toEqual(["u-a", "u-b"]);

  // После обновления состава отправляем снова — новый clientId и новые expectedUserIds.
  await dialog.getByRole("button", { name: "Начислить обоим" }).click();
  await expect(dialog).toBeHidden();
  expect(receivedPayloads).toHaveLength(3);
  expect(receivedPayloads[2]!.clientId).not.toBe(receivedPayloads[1]!.clientId);
  expect(receivedPayloads[2]!.expectedUserIds).toEqual(["u-a", "u-c"]);
});

test("админ: в карточке набора с лимитом 1 расширяет до 2 в 1 клик, привязывает второго клиента и начисляет поровну без ухода со страницы", async ({
  page,
}) => {
  const unique = await loginAsAdmin(page);
  const setName = `MCP Пара-${unique}`;
  const firstEmail = `pair1-${unique}@test.local`;
  const secondEmail = `pair2-${unique}@test.local`;

  const setRes = await page.request.post("/api/admin/key-sets", {
    data: { name: setName, elevenlabsMcpMaxUsers: 1 },
  });
  expect(setRes.status()).toBe(201);
  const { keySet } = (await setRes.json()) as { keySet: { id: string } };

  const u1Res = await page.request.post("/api/admin/users", {
    data: { email: firstEmail, password: "пароль-клиента-1", name: "Первый", keySetId: keySet.id },
  });
  expect(u1Res.status()).toBe(201);
  const u2Res = await page.request.post("/api/admin/users", {
    data: { email: secondEmail, password: "пароль-клиента-2", name: "Второй" },
  });
  expect(u2Res.status()).toBe(201);

  await page.goto("/admin/keys");
  const card = page.getByTestId("admin-key-set").filter({ hasText: setName });
  const usersBlock = card.getByTestId("mcp-bound-users");

  await expect(usersBlock).toContainText("Клиенты и места · занято 1 из 1");
  await expect(usersBlock.getByTestId("mcp-split-credits-btn")).toBeDisabled();
  await expect(usersBlock.getByTestId("mcp-bind-user-btn")).toHaveCount(0);

  // Расширяем лимит до 2 в 1 клик прямо из карточки набора.
  await usersBlock.getByTestId("mcp-allow-second-client").click();
  await expect(usersBlock).toContainText("Клиенты и места · занято 1 из 2");
  await expect(usersBlock.getByTestId("mcp-bind-user-btn")).toBeVisible();

  // Привязываем второго клиента прямо из карточки набора.
  await usersBlock.getByTestId("mcp-bind-user-btn").click();
  const bindDialog = page.getByTestId("mcp-bind-user-dialog");
  await bindDialog.getByLabel("Поиск клиента по почте и имени").fill(secondEmail);
  await bindDialog.getByTestId("mcp-bind-user-option").filter({ hasText: secondEmail }).click();
  await expect(bindDialog).toBeHidden();

  await expect(usersBlock).toContainText("Клиенты и места · занято 2 из 2");
  await expect(usersBlock.getByTestId("mcp-split-credits-btn")).toBeEnabled();

  // Начисляем поровну без перехода на вкладку «Клиенты».
  await usersBlock.getByTestId("mcp-split-credits-btn").click();
  const splitDialog = page.getByRole("dialog", { name: "Начислить поровну" });
  await splitDialog.getByLabel("Сколько кредитов студии добавить на двоих").fill("2000");
  await splitDialog.getByRole("button", { name: "Начислить обоим" }).click();
  await expect(splitDialog).toBeHidden();

  await expect(page).toHaveURL(/\/admin\/keys$/);
  await expect(usersBlock.getByTestId("mcp-split-credits-notice")).toContainText("Начислено поровну:");
  await expect(usersBlock.getByTestId("mcp-bound-user-row").filter({ hasText: firstEmail })).toContainText(/1\s000/);
  await expect(usersBlock.getByTestId("mcp-bound-user-row").filter({ hasText: secondEmail })).toContainText(/1\s000/);
});
