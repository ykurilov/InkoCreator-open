import { DesktopIcon, MoonIcon, SunIcon } from "@phosphor-icons/react";
import { SegmentedControl } from "@ykurilov/ds-react";
import { hasMcpAccess } from "@shared/api/common";
import { Link, Redirect } from "wouter";
import { useSessionUser } from "@/app/session";
import { useTheme, type ThemeChoice } from "@/app/theme";
import { AccountSection } from "./account/AccountSection";
import { CreditsSection } from "./credits/CreditsSection";
import { McpSection } from "./mcp/McpSection";
import { ModelsSection } from "./models/ModelsSection";
import "./settings.css";

export type SettingsSection = "appearance" | "account" | "models" | "credits" | "mcp";
const THEME_OPTIONS = [
  { value: "light", label: "Светлая", icon: SunIcon },
  { value: "dark", label: "Тёмная", icon: MoonIcon },
  { value: "system", label: "Как в системе", icon: DesktopIcon },
] as const;

function AppearanceSection() {
  const { choice, choose } = useTheme();
  return (
    <section className="settings__section" aria-labelledby="settings-theme-title" data-testid="settings-appearance">
      <div className="settings__group">
        <div className="settings__group-text">
          <h2 id="settings-theme-title" className="settings__title">Тема</h2>
          <p className="settings__hint">Светлая, тёмная или как настроено на устройстве: «Как в системе» меняется вместе с ним.</p>
        </div>
        <SegmentedControl aria-label="Тема" options={THEME_OPTIONS} value={choice} onValueChange={(v) => choose(v as ThemeChoice)} />
      </div>
    </section>
  );
}

export function SettingsPage({ section }: { section: SettingsSection }) {
  const mcpAccess = hasMcpAccess(useSessionUser());
  if (section === "mcp" && !mcpAccess) return <Redirect to="/settings" replace />;
  const sections = [
    { id: "appearance", href: "/settings", label: "Оформление" },
    { id: "models", href: "/settings/models", label: "Мои модели" },
    { id: "credits", href: "/settings/credits", label: "Кредиты" },
    ...(mcpAccess ? [{ id: "mcp", href: "/settings/mcp", label: "ИИ-агент" }] : []),
    { id: "account", href: "/settings/account", label: "Аккаунт" },
  ];
  const body = section === "models" ? <ModelsSection /> : section === "credits" ? <CreditsSection /> : section === "mcp" ? <McpSection /> : section === "account" ? <AccountSection /> : <AppearanceSection />;
  return (
    <div className="settings">
      <h1 className="settings__heading">Настройки</h1>
      <nav className="settings__nav" aria-label="Разделы настроек">
        {sections.map((item) => (
          <Link key={item.id} href={item.href} className={`settings__tab${item.id === section ? " is-active" : ""}`} aria-current={item.id === section ? "page" : undefined}>
            {item.label}
          </Link>
        ))}
      </nav>
      <div className="settings__body">{body}</div>
    </div>
  );
}

export default SettingsPage;
