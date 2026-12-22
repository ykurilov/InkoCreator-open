import { useCallback, useRef, useState } from "react";
import { GearIcon, ShieldCheckIcon, SignOutIcon } from "@phosphor-icons/react";
import { Avatar, Icon, useToast } from "@ykurilov/ds-react";
import { Link } from "wouter";
import { signOut } from "@/lib/auth-client";
import { useDismiss } from "@/lib/useDismiss";
import { useSessionUser } from "./session";

export function UserMenu({ expanded, onNavigate }: { expanded: boolean; onNavigate(): void }) {
  const user = useSessionUser();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => setOpen(false), []);
  const name = user.name ?? user.email;
  useDismiss(open, rootRef, closeMenu);

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await signOut();
    } catch (error) {
      setSigningOut(false);
      toast.show({ message: error instanceof Error && error.message ? error.message : "Не удалось выйти — проверьте связь и попробуйте ещё раз" });
    }
  };

  return (
    <div className="user-menu" ref={rootRef}>
      {open && (
        <div className="user-menu__pop" role="dialog" aria-label="Профиль и настройки" data-testid="user-menu">
          <div className="user-menu__who">
            <span className="user-menu__name">{name}</span>
            {user.name && <span className="user-menu__email">{user.email}</span>}
          </div>
          <div className="user-menu__group">
            <Link className="user-menu__row" href="/settings" onClick={() => { closeMenu(); onNavigate(); }}>
              <Icon icon={GearIcon} size={18} />
              <span className="user-menu__label">Настройки</span>
            </Link>
            {user.role === "admin" && (
              <Link className="user-menu__row" href="/admin" onClick={() => { closeMenu(); onNavigate(); }}>
                <Icon icon={ShieldCheckIcon} size={18} />
                <span className="user-menu__label">Админка</span>
              </Link>
            )}
            <button type="button" className="user-menu__row" disabled={signingOut} onClick={() => void handleSignOut()}>
              <Icon icon={SignOutIcon} size={18} />
              <span className="user-menu__label">Выйти</span>
            </button>
          </div>
        </div>
      )}
      <button
        type="button"
        className="user-menu__button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`Профиль: ${user.email}`}
        data-tip={expanded ? undefined : user.email}
        data-testid="user-menu-button"
      >
        <Avatar name={name} size="sm" />
        <span className="user-menu__text">
          <span className="user-menu__name">{name}</span>
          {user.name && <span className="user-menu__email">{user.email}</span>}
        </span>
      </button>
    </div>
  );
}
