import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import { GearSixIcon, ListIcon, ShieldCheckIcon, SidebarSimpleIcon, SquaresFourIcon, type Icon as PhosphorIcon } from "@phosphor-icons/react";
import { Icon } from "@ykurilov/ds-react";
import { fetchBootstrap, queryKeys } from "@/lib/bootstrap";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import { useKeyboardInset } from "@/features/feed/useKeyboardInset";
import { useIntentHandlers } from "@/lib/useIntent";
import { AppMark } from "./AppMark";
import { BalanceChip, CreditScale, MenuBalance } from "./BalanceChip";
import { preloadSection } from "./section-pages";
import { useSessionUser } from "./session";
import { readStored, writeStored } from "./storage";
import { tip, TipLayer } from "./TipLayer";
import { UserMenu } from "./UserMenu";
import "./shell.css";

export const RAIL_STORAGE_KEY = "yk-rail-open";
type NavItem = { href: string; label: string; icon: PhosphorIcon; matches: (path: string) => boolean };
const NAV: NavItem[] = [
  { href: "/", label: "Студия", icon: SquaresFourIcon, matches: (p) => p === "/" || p.startsWith("/r/") },
  { href: "/settings", label: "Настройки", icon: GearSixIcon, matches: (p) => p.startsWith("/settings") && !p.startsWith("/settings/admin") },
];
const ADMIN_NAV_ITEM: NavItem = {
  href: "/admin",
  label: "Админка",
  icon: ShieldCheckIcon,
  matches: (p) => p.startsWith("/admin") || p.startsWith("/settings/admin"),
};
const ShellContext = createContext<{ openMenu(): void }>({ openMenu: () => {} });

export function Shell({ children }: { children: ReactNode }) {
  const user = useSessionUser();
  const [location] = useLocation();
  const [railOpen, setRailOpen] = useState(() => readStored(RAIL_STORAGE_KEY) === "1");
  const [menuOpen, setMenuOpen] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  useKeyboardInset(shellRef);
  const { data: scale } = useQuery({
    queryKey: queryKeys.catalog,
    queryFn: async () => (await fetchBootstrap()).catalog,
    staleTime: Infinity,
    select: ({ creditScale, creditCurrency }) => ({ creditScale, creditCurrency }),
  });
  const navItems = user.role === "admin" ? [...NAV, ADMIN_NAV_ITEM] : NAV;

  const toggleRail = () => {
    if (menuOpen) return setMenuOpen(false);
    const next = !railOpen;
    writeStored(RAIL_STORAGE_KEY, next ? "1" : "0");
    setRailOpen(next);
  };
  const expanded = railOpen || menuOpen;
  const classes = ["app", railOpen && "app--rail-open", menuOpen && "app--menu-open"].filter(Boolean).join(" ");

  return (
    <CreditScale value={scale ?? {}}>
      <ShellContext.Provider value={{ openMenu: () => setMenuOpen(true) }}>
        <div ref={shellRef} className={classes} data-testid="app-shell">
          <TipLayer />
          <nav className="rail" aria-label="Разделы" data-testid="rail" data-expanded={expanded ? "true" : "false"}>
            <div className="rail__top">
              <div className="logo"><AppMark size={26} /><span className="logo__name">InkoCreator</span></div>
              <button type="button" className="rail__toggle" onClick={toggleRail} aria-expanded={expanded} {...tip(expanded ? "Свернуть меню" : "Развернуть меню")}>
                <Icon icon={SidebarSimpleIcon} size={20} />
              </button>
            </div>
            <div className="rail__items">
              {navItems.map((item) => <RailLink key={item.href} item={item} active={item.matches(location)} expanded={expanded} onNavigate={() => setMenuOpen(false)} />)}
            </div>
            <MenuBalance />
            <UserMenu expanded={expanded} onNavigate={() => setMenuOpen(false)} />
          </nav>
          {menuOpen && <div className="shell-backdrop" onClick={() => setMenuOpen(false)} aria-hidden="true" />}
          <div className="body">{children}</div>
        </div>
      </ShellContext.Provider>
    </CreditScale>
  );
}

function RailLink({ item, active, expanded, onNavigate }: { item: NavItem; active: boolean; expanded: boolean; onNavigate: () => void }) {
  const client = useQueryClient();
  const intent = useIntentHandlers(() => preloadSection(client, item.href));
  return (
    <Link href={item.href} className={`rail__item${active ? " is-active" : ""}`} aria-current={active ? "page" : undefined} aria-label={item.label}
      data-tip={expanded ? undefined : item.label} onClick={onNavigate} {...intent}>
      <Icon icon={item.icon} size={20} weight={active ? "fill" : "regular"} />
      <span className="rail__label">{item.label}</span>
    </Link>
  );
}

export function ShellActions({ children }: { children?: ReactNode }) {
  const { openMenu } = useContext(ShellContext);
  return (
    <div className="feed-tools__actions">
      <button type="button" className="shell-menu-button" onClick={openMenu} aria-label="Меню"><Icon icon={ListIcon} size={22} /></button>
      {children}
      <BalanceChip />
    </div>
  );
}
