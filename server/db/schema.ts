import type { LegacyColor } from "../../shared/photo-edit/legacy-color.ts";
import type { Annotation } from "../../shared/photo-edit/annotations.ts";
import type { EditRecipe } from "../../shared/photo-edit/recipe.ts";
type ImageBox = { x: number; y: number; width: number; height: number; prompt: string; referenceId?: string };
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Схема базы. Id создаёт приложение (server/db/ids.ts).

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const userRole = pgEnum("user_role", ["user", "admin"]);
export const userAccess = pgEnum("user_access", ["invited", "active", "blocked"]);
/**
 * grant — начисление админом (без срока или партией со сроком credit_lots); charge — списание за генерацию;
 * refund — возврат за вариант; expire — сгорел остаток партии со сроком.
 */
export const creditOperationKind = pgEnum("credit_operation_kind", ["grant", "debit", "charge", "refund", "expire"]);
export const generationStatus = pgEnum("generation_status", [
  "queued",
  "submitting",
  "running",
  "completed",
  "partial",
  "failed",
]);
export const generationKind = pgEnum("generation_kind", ["image", "video"]);
/**
 * Поставщик генераций: Runware или ElevenLabs. local — делает сам сервер
 * (сохранение правки «Редактора» в фоне, edit_saves): задач у поставщиков у неё нет, опрос и отправка её не трогают.
 */
export const generationProvider = pgEnum("generation_provider", ["runware", "elevenlabs", "local"]);
/** queued — ждёт отправки; submitting — отправляется или исход отправки неясен; running — принята поставщиком. */
export const providerTaskStatus = pgEnum("provider_task_status", ["queued", "submitting", "running", "completed", "failed"]);
export const resultKind = pgEnum("result_kind", ["image", "video"]);
export const resultStatus = pgEnum("result_status", ["pending", "ready", "failed"]);
export const referenceSource = pgEnum("reference_source", ["upload", "result", "video_frame"]);
export const referenceRole = pgEnum("reference_role", ["reference", "first_frame", "last_frame"]);
/** Референс-картинка или референс-видео (видео уходит в модель как `referenceVideos`). */
export const referenceKind = pgEnum("reference_kind", ["image", "video", "audio"]);
/**
 * Набор ключей поставщиков (этап 3б): у каждого клиента свой. Ключи и секрет вебхука — зашифрованы (server/key-sets/crypto.ts),
 * наружу уходит только маска. Хотя бы один ключ задан всегда. Выключенный набор не принимает новых запусков, начатое
 * доводится; набор с генерациями не удаляется, а уходит в архив (archived_at).
 */
export const keySets = pgTable(
  "key_sets",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    elevenlabsKey: text("elevenlabs_key"),
    runwareKey: text("runware_key"),
    /** Секрет HMAC вебхука воркспейса ElevenLabs этого ключа; нет — только опрос. */
    elevenlabsWebhookSecret: text("elevenlabs_webhook_secret"),
    /** Вебхук, который приложение само создало в аккаунте ElevenLabs этого ключа (для замены и удаления); нет — вебхук ручной или не настроен. */
    elevenlabsWebhookId: text("elevenlabs_webhook_id"),
    /** Модели ElevenLabs, открытые этому ключу после одобрения (ByteDance). */
    elevenlabsApprovedModels: text("elevenlabs_approved_models").array().notNull().default(sql`'{}'::text[]`),
    /** Режим работы с ElevenLabs: прямой API-ключ (api_key) или защищённый MCP-шлюз через Antidebot (mcp). */
    elevenlabsMode: text("elevenlabs_mode").notNull().default("api_key"),
    /** Идентификатор профиля Antidebot для MCP-набора. */
    elevenlabsMcpProfileId: text("elevenlabs_mcp_profile_id"),
    /** Полный URL MCP-шлюза профиля (<antidebotBase>/api/profiles/<profileId>/mcp). */
    elevenlabsMcpUrl: text("elevenlabs_mcp_url"),
    /** Зашифрованный gateway_token профиля Antidebot (AES-256-GCM, место <id>:elevenlabs_mcp_token). */
    elevenlabsMcpToken: text("elevenlabs_mcp_token"),
    /** Выходной IP прокси профиля Antidebot (не секрет). */
    elevenlabsMcpProxyExitIp: text("elevenlabs_mcp_proxy_exit_ip"),
    /** Код или название страны прокси профиля Antidebot (не секрет). */
    elevenlabsMcpProxyCountry: text("elevenlabs_mcp_proxy_country"),
    /** Когда MCP-подключение было успешно подтверждено и сохранено. */
    elevenlabsMcpConnectedAt: timestamp("elevenlabs_mcp_connected_at", { withTimezone: true }),
    /** Максимум привязанных пользователей: для MCP по умолчанию 2, для api_key — null. */
    elevenlabsMcpMaxUsers: integer("elevenlabs_mcp_max_users"),
    /** Последний известный статус MCP-соединения (connected | pending | error | quarantined | disconnected). */
    elevenlabsMcpLastStatus: text("elevenlabs_mcp_last_status"),
    /** Последняя ошибка MCP/прокси для админа (без секретов). */
    elevenlabsMcpLastError: text("elevenlabs_mcp_last_error"),
    /** Когда последний раз проверяли статус MCP-подключения (keepalive или вручную). */
    elevenlabsMcpCheckedAt: timestamp("elevenlabs_mcp_checked_at", { withTimezone: true }),
    note: text("note").notNull().default(""),
    enabled: boolean("enabled").notNull().default(true),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("key_sets_has_key", sql`${t.elevenlabsKey} IS NOT NULL OR ${t.runwareKey} IS NOT NULL OR ${t.elevenlabsMode} = 'mcp'`),
    check("key_sets_elevenlabs_mode", sql`${t.elevenlabsMode} IN ('api_key', 'mcp')`),
  ],
);

/**
 * Настройки сервиса — одна строка id = 'global'. Нет строки — значения по умолчанию (server/service-settings).
 * elevenlabs_prices — правки админа поверх shared/elevenlabs-prices.ts.
 */
export const serviceSettings = pgTable("service_settings", {
  id: text("id").primaryKey(),
  usdPer1000Credits: doublePrecision("usd_per_1000_credits").notNull(),
  priceMarkup: doublePrecision("price_markup").notNull(),
  elevenlabsPrices: jsonb("elevenlabs_prices").$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey(),
    /** Всегда в нижнем регистре. */
    email: text("email").notNull().unique(),
    /** scrypt с солью (server/access/passwords.ts); null — войти нельзя, пока админ не задаст пароль. */
    passwordHash: text("password_hash"),
    name: text("name"),
    role: userRole("role").notNull().default("user"),
    access: userAccess("access").notNull().default("invited"),
    /** До какого момента открыт доступ; null — бессрочно. После — вход и запросы отвечают access_expired. */
    accessUntil: timestamp("access_until", { withTimezone: true }),
    /** Всего кредитов: без срока + со сроком (expiring_balance). */
    balance: integer("balance").notNull().default(0),
    createdAt: createdAt(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    /** Сколько из balance — кредиты со сроком: сумма остатков открытых партий credit_lots. Остальное — без срока. */
    expiringBalance: integer("expiring_balance").notNull().default(0),
    /** Когда сгорает ближайшая открытая партия; null — партий нет. */
    expiringSettleAt: timestamp("expiring_settle_at", { withTimezone: true }),
    /** Набор ключей клиента; нет — генерировать нельзя. */
    keySetId: uuid("key_set_id").references(() => keySets.id),
    /** Масштаб отображения в интерфейсе. Не участвует в расчётах кошелька. */
    creditScale: doublePrecision("credit_scale"),
    creditCurrency: text("credit_currency", { enum: ["RUB", "USD", "EUR"] }),
    /** Своя наценка клиента; нет — общая из настроек сервиса. */
    priceMarkup: doublePrecision("price_markup"),
    /** Персональный доступ клиента к клиентскому MCP-серверу; у админов включён всегда. */
    mcpEnabled: boolean("mcp_enabled").notNull().default(false),
  },
  (t) => [
    check("users_balance_non_negative", sql`${t.balance} >= 0`),
    check("users_email_lowercase", sql`${t.email} = lower(${t.email})`),
    check("users_expiring_within_balance", sql`${t.expiringBalance} >= 0 AND ${t.expiringBalance} <= ${t.balance}`),
  ],
);

/**
 * Сессии входа. id — отпечаток SHA-256 токена из cookie: утечка базы не даёт войти чужими сессиями.
 * Срок продлевается визитами (server/access/sessions.ts); выход, смена пароля и блокировка удаляют строки.
 */
export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** Когда срок продлили в последний раз: продление пишется не чаще раза в сутки. */
    renewedAt: timestamp("renewed_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("sessions_user_idx").on(t.userId), index("sessions_expires_idx").on(t.expiresAt)],
);

/** Неудачные попытки входа для защиты от перебора: ключ `email:<почта>` или `ip:<адрес>`. Общие для всех копий сервера. */
export const loginFailures = pgTable(
  "login_failures",
  {
    id: uuid("id").primaryKey(),
    key: text("key").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
  },
  (t) => [index("login_failures_key_at_idx").on(t.key, t.at), index("login_failures_at_idx").on(t.at)],
);

export type ImageParams = {
  kind?: "image";
  quality?: string;
  /** SVG или GIF (GPT Image 2.6); нет — обычная картинка. */
  format?: "svg" | "gif";
  /** Без фона («Без фона» в панели); нет — обычный фон. */
  background?: "transparent";
  /** Сначала поискать в интернете (модели с webSearch); нет — не ищет. */
  webSearch?: true;
  resolution: string;
  aspect: string;
  /** Нет у «Авто»: размер выбирает модель, настоящий — у результата. */
  width?: number;
  height?: number;
  /**
   * Рамки (shared/image-boxes.ts, модели с boxes): уходят в settings.boundingBoxes. У правки кистью предметы рамок
   * берутся из оригинала — первой картинки задачи.
   */
  boxes?: ImageBox[];
  /** Увеличение готовой картинки: width и height — размер результата. */
  upscale?: {
    /** Во сколько раз выросли стороны. */
    factor: number;
    /** Уровень размера у модели с уровнями (Nano Banana 3). */
    level?: "2K" | "4K" | "8K";
    /** Запросы к модели по порядку: 8K из малой исходной — ["2K", "8K"]. */
    steps?: ("2K" | "4K" | "8K")[];
    /** Сколько Runware взял за шаги до последнего, $: к расходу результата прибавляется при приёме. */
    earlierCostUsd?: number;
  };
  /**
   * Правка кистью: оригинал — sourceResultId, маска — файл (белое — править) размера оригинала.
   * route — только у старых правок (до 20.11.2026): как ушло в модель; теперь всегда копия с пометкой. keepRest — склеить результат с оригиналом вне области; action "remove" — «Убрать»
   * (модель получает инструкцию на удаление), нет — правка по тексту. notes — пометки человека:
   * рисуются на копии для модели; рамки уже в маске, поэтому копия, не знающая notes, отправит правку по маске.
   * byNotes — человек не писал текст: в prompt подпись для ленты, модель получит просьбу сделать показанное;
   * notesOnly — модели уходит одна копия с пометками, без оригинала. Копия, не знающая их, отправит обычную правку.
   * whole — ничего не выделено: маска во всю картинку, модели уходит один оригинал, склейки нет.
   * boxesOnly — не закрашено и не помечено, есть только рамки (params.boxes): модели уходит один оригинал с рамками,
   * маска — места рамок «откуда» и «куда», по ней склейка. Закрашено и есть рамки — маска только закрашенное (его помечает
   * копия для модели), склейка добавляет к ней места рамок.
   */
  edit?: { maskKey: string; route?: "mask" | "marked"; keepRest: boolean; action?: "remove"; notes?: Annotation[]; byNotes?: true; notesOnly?: true; whole?: true; boxesOnly?: true };
  /** Кадрирование: кадр в пикселях исходной (работа — sourceResultId, загрузка — референс генерации). */
  crop?: { left: number; top: number; width: number; height: number };
  /** Цвет и свет: изменённые настройки (остальные — 0); кадр, если был, — в crop. */
  color?: LegacyColor;
  /**
   * Рецепт «Редактора»: нормальный (только изменённое), целиком — по нему правку можно
   * продолжить. Пишется у всех новых правок цвета; кадр — в crop, исходная — sourceResultId.
   */
  recipe?: EditRecipe;
  /** Карта персонажа: нашлось ли лицо на фото в рост. */
  bodyFaceFound?: boolean;
};

export type VideoParams = {
  kind: "video";
  /** Секунды, как в запросе к провайдеру. */
  duration: number;
  /** «480p» … «4K». */
  resolution: string;
  /** Пропорции, показанные пользователю (с кадром — по кадру). */
  aspect: string;
  /** `always` — модель всегда делает звук, переключателя нет. */
  sound: "on" | "off" | "always";
  /** Есть, если модель в этом режиме принимает размер. */
  width?: number;
  height?: number;
  /** Режим модели из каталога: text, first-frame, … */
  mode: string;
  /** У видео качества нет; поле нужно, чтобы код картинок читал `params.quality` без сужения типа. */
  quality?: undefined;
};

export type GenerationParams = ImageParams | VideoParams;

export const generations = pgTable(
  "generations",
  {
    id: uuid("id").primaryKey(),
    /**
     * taskUUID у Runware, UUID v4: ключ и номер задачи Runware в provider_tasks. Пишется у каждой генерации — по нему
     * принимает события копия сервера, которая про provider_tasks ещё не знает.
     */
    providerTaskId: uuid("provider_task_id").notNull().unique(),
    /** Кто сейчас делает генерацию. Задачи у поставщика — provider_tasks. */
    provider: generationProvider("provider").notNull().default("runware"),
    /** Набор ключей, которым генерация запущена: им же её доводит фоновый цикл, даже если клиента перевели. null — до этапа 3б. */
    keySetId: uuid("key_set_id").references(() => keySets.id),
    /** Наценка на момент запуска: по ней пересчёт по фактической цене. null — до этапа 3б. */
    priceMarkup: doublePrecision("price_markup"),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    clientId: uuid("client_id").notNull(),
    /** SHA-256 того, что просили запустить: повтор с тем же clientId и другими параметрами — ошибка, а не старая генерация. */
    requestHash: text("request_hash"),
    prompt: text("prompt").notNull(),
    modelId: text("model_id").notNull(),
    kind: generationKind("kind").notNull().default("image"),
    params: jsonb("params").$type<GenerationParams>().notNull(),
    count: smallint("count").notNull(),
    pricePerImage: integer("price_per_image").notNull(),
    priceTotal: integer("price_total").notNull(),
    priceVersion: text("price_version").notNull(),
    status: generationStatus("status").notNull().default("queued"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    providerCostUsd: numeric("provider_cost_usd", { precision: 12, scale: 6 }),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    /** Только видео: до какого момента ждать позднее видео после срока. */
    lateWatchUntil: timestamp("late_watch_until", { withTimezone: true }),
    /**
     * Увеличение: какую картинку увеличивали. Мягкое удаление исходной ссылку не трогает;
     * при уборке строки — null.
     */
    sourceResultId: uuid("source_result_id").references((): AnyPgColumn => results.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("generations_user_client_unique").on(t.userId, t.clientId),
    // «Увеличенные версии» исходной.
    index("generations_source_result").on(t.sourceResultId).where(sql`${t.sourceResultId} IS NOT NULL`),
    index("generations_user_id_desc").on(t.userId, t.id.desc()),
    // Частота «Моих моделей»: последние 100 своих генераций вкладки на каждом стартовом ответе.
    index("generations_user_kind_desc").on(t.userId, t.kind, t.id.desc()),
    index("generations_active_status")
      .on(t.status)
      .where(sql`${t.status} IN ('queued', 'submitting', 'running')`),
    index("generations_video_late_watch")
      .on(t.lateWatchUntil)
      .where(sql`${t.kind} = 'video' AND ${t.lateWatchUntil} IS NOT NULL`),
    // У видео запрос может быть пустым: с первым кадром модель оживляет кадр (planVideo.promptRequired).
    check(
      "generations_prompt_length",
      sql`char_length(btrim(${t.prompt})) <= 32000 AND (${t.kind}::text = 'video' OR char_length(btrim(${t.prompt})) >= 1)`,
    ),
    check("generations_count_range", sql`${t.count} BETWEEN 1 AND 4`),
    check("generations_price_total", sql`${t.priceTotal} = ${t.pricePerImage} * ${t.count}`),
  ],
);

/**
 * Задача у поставщика. У Runware одна задача на всю генерацию (variant_index = null), номер задачи даём мы — это
 * taskUUID генерации. У поставщика со своими номерами — задача на каждый вариант, повтор отправки отсекает ключ повтора. Новая попытка у того же поставщика — новая строка со следующим attempt и новым ключом.
 */
export const providerTasks = pgTable(
  "provider_tasks",
  {
    id: uuid("id").primaryKey(),
    generationId: uuid("generation_id")
      .notNull()
      .references(() => generations.id),
    provider: generationProvider("provider").notNull(),
    /** Копия generations.key_set_id: фоновый цикл берёт ключи задачи без соединения таблиц. */
    keySetId: uuid("key_set_id").references(() => keySets.id),
    attempt: smallint("attempt").notNull().default(1),
    /** Вариант, который делает задача; null — все варианты генерации одной задачей. */
    variantIndex: smallint("variant_index"),
    /** Ключ повтора: Runware — taskUUID; у других — их ключ повтора. */
    idempotencyKey: text("idempotency_key").notNull(),
    /** Номер задачи у поставщика: у Runware равен ключу и известен заранее, у других приходит в ответе на запуск. */
    externalId: text("external_id"),
    status: providerTaskStatus("status").notNull().default("queued"),
    errorCode: text("error_code"),
    /** Сколько списал поставщик за задачу, $: сумма по её готовым вариантам. */
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("provider_tasks_key_unique").on(t.provider, t.idempotencyKey),
    uniqueIndex("provider_tasks_external_unique")
      .on(t.provider, t.externalId)
      .where(sql`${t.externalId} IS NOT NULL`),
    uniqueIndex("provider_tasks_generation_variant_unique").on(t.generationId, t.provider, t.attempt, sql`coalesce(${t.variantIndex}, -1)`),
    index("provider_tasks_active")
      .on(t.generationId)
      .where(sql`${t.status} IN ('queued', 'submitting', 'running')`),
    index("provider_tasks_generation").on(t.generationId),
  ],
);

export const creditOperations = pgTable(
  "credit_operations",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    kind: creditOperationKind("kind").notNull(),
    /** grant, refund > 0; debit, charge, expire < 0. */
    amount: integer("amount").notNull(),
    balanceAfter: integer("balance_after").notNull(),
    generationId: uuid("generation_id").references(() => generations.id),
    variantIndex: smallint("variant_index"),
    actorId: uuid("actor_id").references(() => users.id),
    /** grant, debit — комментарий админа; refund — код причины. */
    reason: text("reason"),
    clientId: uuid("client_id"),
    /** Какая часть amount пришлась на кредиты со сроком, с тем же знаком. */
    expiringAmount: integer("expiring_amount").notNull().default(0),
    /** grant партией со сроком и expire: какая партия. */
    creditLotId: uuid("credit_lot_id").references((): AnyPgColumn => creditLots.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("credit_operations_one_charge_per_generation")
      .on(t.generationId)
      .where(sql`${t.kind} = 'charge'`),
    uniqueIndex("credit_operations_one_refund_per_variant")
      .on(t.generationId, t.variantIndex)
      .where(sql`${t.kind} = 'refund'`),
    uniqueIndex("credit_operations_one_grant_per_client_id")
      .on(t.clientId)
      .where(sql`${t.kind} = 'grant'`),
    uniqueIndex("credit_operations_one_debit_per_client_id")
      .on(t.clientId)
      .where(sql`${t.kind} = 'debit'`),
    index("credit_operations_user_id_desc").on(t.userId, t.id.desc()),
    check(
      "credit_operations_amount_sign",
      sql`(${t.kind}::text IN ('charge', 'expire', 'debit') AND ${t.amount} < 0) OR (${t.kind}::text IN ('grant', 'refund') AND ${t.amount} > 0)`,
    ),
    check("credit_operations_generation_required", sql`${t.kind}::text IN ('grant', 'expire', 'debit') OR ${t.generationId} IS NOT NULL`),
    // Сгорание — целиком из своей партии; начисление партией — целиком в неё.
    check(
      "credit_operations_lot_kinds",
      sql`CASE WHEN ${t.kind}::text = 'expire' THEN ${t.creditLotId} IS NOT NULL AND ${t.expiringAmount} = ${t.amount}
        WHEN ${t.kind}::text = 'grant' THEN ${t.creditLotId} IS NULL OR ${t.expiringAmount} = ${t.amount}
        ELSE ${t.creditLotId} IS NULL END`,
    ),
    check("credit_operations_expiring_part", sql`${t.expiringAmount}::bigint * ${t.amount}::bigint >= 0 AND abs(${t.expiringAmount}) <= abs(${t.amount})`),
    check("credit_operations_balance_after", sql`${t.balanceAfter} >= 0`),
  ],
);
export const results = pgTable(
  "results",
  {
    id: uuid("id").primaryKey(),
    generationId: uuid("generation_id")
      .notNull()
      .references(() => generations.id),
    /** Копия из генерации: лента читается без соединения таблиц. */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    variantIndex: smallint("variant_index").notNull(),
    kind: resultKind("kind").notNull().default("image"),
    status: resultStatus("status").notNull().default("pending"),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    originalKey: text("original_key"),
    previewKey: text("preview_key"),
    /** Средний размер для ленты (рамка 960×1280). Нет у работ, сохранённых до него, пока их не догнал middle-backfill.ts. */
    middleKey: text("middle_key"),
    thumbKey: text("thumb_key"),
    /** Видео: лёгкий клип для наведения (480 px, без звука). */
    clipKey: text("clip_key"),
    /** Видео: последний кадр, PNG в полном размере. */
    lastFrameKey: text("last_frame_key"),
    /** Видео: настоящая длительность из файла. */
    durationMs: integer("duration_ms"),
    /** Видео: есть ли звуковая дорожка в файле. */
    hasAudio: boolean("has_audio"),
    bytes: integer("bytes"),
    mime: text("mime"),
    thumbhash: text("thumbhash"),
    providerImageUuid: text("provider_image_uuid"),
    providerCostUsd: numeric("provider_cost_usd", { precision: 12, scale: 6 }),
    failureCode: text("failure_code"),
    isFavorite: boolean("is_favorite").notNull().default(false),
    favoritedAt: timestamp("favorited_at", { withTimezone: true }),
    /** Удалена пользователем: пропадает отовсюду, файлы остаются. «Вернуть» снимает пометку. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /** Видеофайл удалён после срока хранения: original_key и clip_key обнулены, карточка и превью остаются. */
    fileExpiredAt: timestamp("file_expired_at", { withTimezone: true }),
    createdAt: createdAt(),
    readyAt: timestamp("ready_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("results_generation_variant_unique").on(t.generationId, t.variantIndex),
    index("results_user_id_desc").on(t.userId, t.id.desc()),
    index("results_user_kind_id_desc").on(t.userId, t.kind, t.id.desc()),
    index("results_user_favorites")
      .on(t.userId, t.favoritedAt.desc())
      .where(sql`${t.isFavorite}`),
    index("results_video_expirable")
      .on(t.id)
      .where(sql`${t.kind} = 'video' AND ${t.status} = 'ready' AND ${t.originalKey} IS NOT NULL AND ${t.fileExpiredAt} IS NULL`),
    // Приведение к text: PostgreSQL не даёт использовать значение enum, добавленное в той же транзакции миграции.
    check(
      "results_ready_video_fields",
      sql`NOT (${t.kind}::text = 'video' AND ${t.status}::text = 'ready') OR (
        (
          (${t.fileExpiredAt} IS NULL AND ${t.originalKey} IS NOT NULL AND ${t.clipKey} IS NOT NULL)
          OR (${t.fileExpiredAt} IS NOT NULL AND ${t.originalKey} IS NULL AND ${t.clipKey} IS NULL)
        )
        AND ${t.previewKey} IS NOT NULL AND ${t.thumbKey} IS NOT NULL
        AND ${t.lastFrameKey} IS NOT NULL
        AND ${t.durationMs} IS NOT NULL AND ${t.hasAudio} IS NOT NULL
      )`,
    ),
  ],
);

export const references = pgTable(
  "references",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    source: referenceSource("source").notNull(),
    kind: referenceKind("kind").notNull().default("image"),
    /** Для source = result и video_frame: файл не копируется (у video_frame берётся results.last_frame_key). */
    resultId: uuid("result_id").references(() => results.id),
    fileKey: text("file_key"),
    thumbKey: text("thumb_key"),
    width: integer("width"),
    height: integer("height"),
    bytes: integer("bytes"),
    mime: text("mime"),
    /** Длина ролика у видео. */
    durationMs: integer("duration_ms"),
    /** UUID ролика в хранилище провайдера и время загрузки: старше 7 дней — загрузить заново. */
    providerMediaId: text("provider_media_id"),
    providerMediaAt: timestamp("provider_media_at", { withTimezone: true }),
    /** SHA-256 исходного файла загрузки: тот же файл второй раз — тот же референс. У строк старой копии и не загрузок — null. */
    contentHash: text("content_hash"),
    /** Убран из окна «Загруженные». Генерации, где он был, видят его как прежде. */
    removedAt: timestamp("removed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("references_user_id_desc").on(t.userId, t.id.desc()),
    // Уборка удалённых работ ищет их референсы.
    index("references_result_id").on(t.resultId).where(sql`${t.resultId} IS NOT NULL`),
    uniqueIndex("references_user_content_hash").on(t.userId, t.contentHash).where(sql`${t.contentHash} IS NOT NULL`),
    check(
      "references_source_fields",
      sql`(${t.source}::text IN ('result', 'video_frame') AND ${t.resultId} IS NOT NULL) OR (${t.source}::text = 'upload' AND ${t.fileKey} IS NOT NULL)`,
    ),
  ],
);

/**
 * Файл референса в хранилище поставщика, кроме Runware (у Runware — references.provider_media_id). Повторная отправка
 * той же задачи берёт тот же адрес: тело запроса с тем же ключом повтора не меняется.
 */
export const providerMedia = pgTable(
  "provider_media",
  {
    referenceId: uuid("reference_id")
      .notNull()
      .references(() => references.id, { onDelete: "cascade" }),
    provider: generationProvider("provider").notNull(),
    /** Набор ключей (аккаунт поставщика), в который загружен файл: смена набора клиента не отдаст чужой asset_id. */
    keySetId: uuid("key_set_id").references(() => keySets.id, { onDelete: "cascade" }),
    mediaId: text("media_id").notNull(),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.referenceId, t.provider] }),
    uniqueIndex("provider_media_ref_provider_key_set")
      .on(t.referenceId, t.provider, t.keySetId)
      .where(sql`${t.keySetId} IS NOT NULL`),
  ],
);

export const generationReferences = pgTable(
  "generation_references",
  {
    generationId: uuid("generation_id")
      .notNull()
      .references(() => generations.id),
    referenceId: uuid("reference_id")
      .notNull()
      .references(() => references.id),
    /** Роль задаётся только в генерации: один референс может быть и кадром, и обычным референсом. */
    role: referenceRole("role").notNull().default("reference"),
    /** Порядок важен для моделей: «референс 1», «референс 2». У кадров 0. */
    position: smallint("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.generationId, t.role, t.position] }),
    // Уборка удалённых работ проверяет, взят ли референс хоть в одну генерацию.
    index("generation_references_reference_id").on(t.referenceId),
  ],
);

/**
 * Карта персонажа: сам файл — обычный свой референс (source = upload), строка лишь помечает его картой.
 */
export const characterSheets = pgTable(
  "character_sheets",
  {
    referenceId: uuid("reference_id")
      .primaryKey()
      .references(() => references.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    /** Чья карта: имя человека или персонажа. У карт, собранных до имён, — null. */
    name: text("name"),
    createdAt: createdAt(),
  },
  (t) => [index("character_sheets_user_created").on(t.userId, t.createdAt.desc())],
);

/**
 * «Мои модели»: личный набор моделей человека на вкладку. models — порядок набора,
 * removed — модели, которые человек когда-либо убирал (новинка их не возвращает), order_mode — по частоте или свой.
 * Строка появляется при первом стартовом ответе после выпуска.
 */
export const userModelSets = pgTable(
  "user_model_sets",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: generationKind("kind").notNull(),
    models: text("models").array().notNull().default(sql`'{}'::text[]`),
    removed: text("removed").array().notNull().default(sql`'{}'::text[]`),
    orderMode: text("order_mode").notNull().default("usage"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind] }), check("user_model_sets_order_mode", sql`${t.orderMode} IN ('usage', 'manual')`)],
);

/**
 * Отметки админа у моделей каталога: место в стартовом наборе новичка (null — не входит) и когда
 * модель отмечена новинкой (null — не новинка). Стартовые наборы по умолчанию кладёт миграция 0032.
 */
export const catalogModelMarks = pgTable(
  "catalog_model_marks",
  {
    kind: generationKind("kind").notNull(),
    modelId: text("model_id").notNull(),
    starterPosition: integer("starter_position"),
    noveltyAt: timestamp("novelty_at", { withTimezone: true }),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.modelId] })],
);

/**
 * Выделения нейросетью «Редактора»: одна маска на человека, исходный файл и область
 * (sky — своя модель на сервере; subject, skin и face — внешние сервисы). Повтор берётся отсюда и не оплачивается снова; cost_usd —
 * наш расход за вызов (0 у своей модели и у повтора). status empty — области на картинке нет. Файл маски — PNG 8 бит
 * в хранилище (file_key), длинная сторона до 1024.
 */
export const imageMasks = pgTable(
  "image_masks",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Ключ файла исходной картинки (results.original_key или файл загрузки). */
    sourceKey: text("source_key").notNull(),
    area: text("area").notNull(),
    /** Чем выделено, например runware:birefnet-general или local:skyseg. */
    model: text("model").notNull(),
    status: text("status").notNull(),
    fileKey: text("file_key"),
    width: integer("width").notNull().default(0),
    height: integer("height").notNull().default(0),
    /** Доля кадра под маской, 0–1. */
    share: real("share").notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 10, scale: 6 }).notNull().default("0"),
    /** Платные попытки этой маски (сбои тоже): идут в суточный предел. */
    attempts: smallint("attempts").notNull().default(1),
    /** Время последней попытки: по нему суточный предел и срок занятости pending. */
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("image_masks_source_area").on(t.userId, t.sourceKey, t.area),
    index("image_masks_user_day").on(t.userId, t.createdAt),
    check("image_masks_area", sql`${t.area} IN ('sky', 'subject')`),
    // pending — маску считает одна из копий сервера (другие ждут, не платят); failed — сбой, расход и попытки записаны.
    check("image_masks_status", sql`${t.status} IN ('ready', 'empty', 'pending', 'failed')`),
  ],
);

/**
 * Сохранение правки «Редактора» в фоне (provider = local): какая копия сервера сейчас считает файл. Копия держит
 * аренду и продлевает её, пока считает; упала или ушла посреди работы — аренда истекает, и правку берёт другая копия.
 * attempts — сколько раз брали: правку, которая роняет копию, не берут без конца. Готова или упала — строки нет.
 */
export const editSaves = pgTable("edit_saves", {
  generationId: uuid("generation_id")
    .primaryKey()
    .references(() => generations.id, { onDelete: "cascade" }),
  leaseUntil: timestamp("lease_until", { withTimezone: true }).notNull(),
  attempts: smallint("attempts").notNull().default(1),
  createdAt: createdAt(),
});

/**
 * Партия кредитов со сроком: свои кредиты, которые сгорают в expires_at. remaining — сколько из них осталось;
 * closed_at — партия закрыта (сгорела). Списание берёт сначала из партий, раньше сгорающие — первыми.
 */
export const creditLots = pgTable(
  "credit_lots",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    credits: integer("credits").notNull(),
    remaining: integer("remaining").notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("credit_lots_open").on(t.userId, t.expiresAt).where(sql`${t.closedAt} IS NULL`),
    check("credit_lots_amounts", sql`${t.credits} > 0 AND ${t.remaining} >= 0 AND ${t.remaining} <= ${t.credits}`),
  ],
);
/** Из каких партий со сроком взята (amount < 0) или куда возвращена (> 0) часть операции: возврат идёт в те же партии. */
export const creditLotMoves = pgTable(
  "credit_lot_moves",
  {
    operationId: uuid("operation_id")
      .notNull()
      .references(() => creditOperations.id),
    lotId: uuid("lot_id")
      .notNull()
      .references(() => creditLots.id),
    amount: integer("amount").notNull(),
  },
  (t) => [primaryKey({ columns: [t.operationId, t.lotId] }), index("credit_lot_moves_lot").on(t.lotId)],
);
/**
 * Публикации работ на открытой странице /w/<токен>. Токен — 16 случайных байт, ничего не
 * раскрывает. Снятая публикация остаётся строкой с unpublished_at: старая ссылка не оживает, новая публикация — новый
 * токен. Стёртая работа уносит и свои публикации.
 */
export const workShares = pgTable(
  "work_shares",
  {
    token: text("token").primaryKey(),
    resultId: uuid("result_id")
      .notNull()
      .references(() => results.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    unpublishedAt: timestamp("unpublished_at", { withTimezone: true }),
    /** Кто снял: owner — автор, admin — админ. */
    unpublishedBy: text("unpublished_by"),
  },
  (t) => [
    uniqueIndex("work_shares_active_result").on(t.resultId).where(sql`${t.unpublishedAt} IS NULL`),
    index("work_shares_active_created").on(t.createdAt.desc()).where(sql`${t.unpublishedAt} IS NULL`),
    check("work_shares_unpublished_by", sql`${t.unpublishedBy} IS NULL OR ${t.unpublishedBy} in ('owner', 'admin')`),
  ],
);

/**
 * Межпроцессная координация вызовов MCP-набора при blue/green-выкладке: две копии сервера
 * не отправляют старты в один профиль одновременно и соблюдают паузу между запусками.
 * Короткая транзакция захвата/освобождения занимает миллисекунды и не держит пул соединений БД во время HTTP-вызова.
 */
export const mcpPacingSlots = pgTable("mcp_pacing_slots", {
  keySetId: uuid("key_set_id")
    .primaryKey()
    .references(() => keySets.id, { onDelete: "cascade" }),
  /** Токен текущего держателя слота; null — слот свободен. */
  holderId: text("holder_id"),
  /** До какого момента слот занят держателем (страховка на случай падения процесса). */
  busyUntil: timestamp("busy_until", { withTimezone: true }),
  /** Не раньше какого момента можно начинать следующий submit этого набора. */
  nextSubmitAt: timestamp("next_submit_at", { withTimezone: true }),
});

/**
 * Персональный токен доступа клиента к MCP-серверу InkoCreator (один активный токен на пользователя).
 * В базе хранится только SHA-256 hex-отпечаток и короткий префикс для отображения в интерфейсе.
 */
export const mcpTokens = pgTable(
  "mcp_tokens",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** SHA-256 hex исходного токена. */
    tokenHash: text("token_hash").notNull(),
    /** Открытый префикс для отображения (например, inko_ab12cd34). */
    prefix: text("prefix").notNull(),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("mcp_tokens_user_unique").on(t.userId),
    uniqueIndex("mcp_tokens_hash_unique").on(t.tokenHash),
  ],
);
