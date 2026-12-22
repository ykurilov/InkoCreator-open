import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { AdminShares } from "@/features/share/AdminShares";
import { adminKeys, listUsers } from "./admin-api";
import { AdminClients } from "./AdminClients";
import { AdminKeySets } from "./AdminKeySets";
import { AdminModels } from "./AdminModels";
import { AdminPricing } from "./AdminPricing";
import { mcpConnectionView } from "./mcp-status";
import { useKeySets } from "./queries";

export type AdminTab = "users" | "keys" | "prices" | "models" | "shares";
const TABS: { id: AdminTab; href: string; label: string }[] = [
  { id: "users", href: "/admin", label: "Клиенты" },
  { id: "keys", href: "/admin/keys", label: "Наборы MCP" },
  { id: "prices", href: "/admin/prices", label: "Цены" },
  { id: "models", href: "/admin/models", label: "Модели" },
  { id: "shares", href: "/admin/shares", label: "Публикации" },
];

export function AdminPage({ tab = "users", userId }: { tab?: AdminTab; userId?: string }) {
  const keySets = useKeySets();
  const brokenKeySets = (keySets.data ?? []).filter((set) => {
    if (!set.enabled || set.archived) return false;
    const view = mcpConnectionView(set, false);
    return view.kind === "broken" || view.kind === "quarantined" || set.keyUnreadable;
  });

  const noKeySetQuery = useQuery({
    queryKey: adminKeys.users({ role: "user", access: "active", keySetId: "none" }),
    queryFn: () => listUsers({ role: "user", access: "active", keySetId: "none" }),
  });
  const expiredQuery = useQuery({
    queryKey: adminKeys.users({ role: "user", access: "expired" }),
    queryFn: () => listUsers({ role: "user", access: "expired" }),
  });

  const brokenCount = brokenKeySets.length;
  const noKeySetCount = noKeySetQuery.data?.total ?? 0;
  const expiredCount = expiredQuery.data?.total ?? 0;
  const hasProblems = brokenCount > 0 || noKeySetCount > 0 || expiredCount > 0;

  return (
    <div className="flex w-full min-w-0 flex-col gap-5 p-4 md:p-6">
      <nav className="flex flex-wrap gap-2" aria-label="Разделы админки">
        {TABS.map((item) => (
          <Link
            key={item.id}
            href={item.href}
            aria-current={item.id === tab ? "page" : undefined}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm no-underline ${
              item.id === tab ? "border-[var(--yk-text)] bg-[var(--yk-text)] text-[var(--yk-bg)]" : "border-[var(--yk-border)] text-[var(--yk-text)]"
            }`}
          >
            <span>{item.label}</span>
            {item.id === "keys" && brokenCount > 0 && (
              <span
                className="inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-[var(--yk-danger,#d93829)] px-1.5 text-xs font-semibold leading-5 text-white"
                data-testid="admin-keys-broken-badge"
              >
                {brokenCount}
              </span>
            )}
          </Link>
        ))}
      </nav>

      {hasProblems && (
        <div
          className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--yk-border)] bg-[var(--yk-surface-2)] px-3 py-2 text-xs"
          role="region"
          aria-label="Требует внимания"
          data-testid="admin-attention-strip"
        >
          <span className="font-medium text-[var(--yk-muted)]">Требует внимания:</span>
          {brokenCount > 0 && (
            <Link
              href={`/admin/keys?set=${brokenKeySets[0]!.id}`}
              className="inline-flex items-center rounded-full bg-[color-mix(in_srgb,var(--yk-danger,#d93829)_14%,transparent)] px-2.5 py-1 font-medium text-[var(--yk-danger,#d93829)] no-underline hover:underline"
              data-testid="admin-attention-broken-mcp"
            >
              Сломано MCP: {brokenCount}
            </Link>
          )}
          {noKeySetCount > 0 && (
            <Link
              href="/admin?keySetId=none&access=active"
              className="inline-flex items-center rounded-full bg-[color-mix(in_srgb,var(--yk-warning,#b45309)_14%,transparent)] px-2.5 py-1 font-medium text-[var(--yk-text)] no-underline hover:underline"
              data-testid="admin-attention-no-keyset"
            >
              Без набора: {noKeySetCount}
            </Link>
          )}
          {expiredCount > 0 && (
            <Link
              href="/admin?access=expired"
              className="inline-flex items-center rounded-full bg-[color-mix(in_srgb,var(--yk-warning,#b45309)_14%,transparent)] px-2.5 py-1 font-medium text-[var(--yk-text)] no-underline hover:underline"
              data-testid="admin-attention-expired"
            >
              Истёк доступ: {expiredCount}
            </Link>
          )}
        </div>
      )}

      {tab === "keys" ? (
        <AdminKeySets />
      ) : tab === "prices" ? (
        <AdminPricing />
      ) : tab === "models" ? (
        <AdminModels />
      ) : tab === "shares" ? (
        <AdminShares />
      ) : (
        <AdminClients userId={userId} />
      )}
    </div>
  );
}
