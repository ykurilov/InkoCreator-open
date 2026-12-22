import { useState } from "react";
import { ShareNetworkIcon } from "@phosphor-icons/react";
import { Button, Dialog } from "@ykurilov/ds-react";
import type { FeedItem } from "@shared/api/feed";
import { tip } from "@/app/TipLayer";
import { useShareStatus } from "./queries";
import { SharePanel } from "./SharePanel";

export const SHARE_TITLE = "Поделиться";

export function ShareButton({ item, look, className, onOpen }: { item: FeedItem; look: "icon" | "link"; className?: string; onOpen?: () => void }) {
  const ready = item.status === "ready";
  const status = useShareStatus(item.id, ready);
  const [open, setOpen] = useState(false);
  const unavailable = status.data && !status.data.publishable && !status.data.url ? status.data.reason : null;
  const classes = ["share-button", className, unavailable ? "share-button--unavailable" : null].filter(Boolean).join(" ") || undefined;
  const common = {
    icon: ShareNetworkIcon, className: classes, disabled: !ready, "aria-disabled": unavailable ? true : undefined,
    "aria-haspopup": "dialog" as const, onClick: () => (onOpen ? onOpen() : setOpen(true)), "data-testid": "viewer-share",
    ...tip(unavailable ?? SHARE_TITLE),
  };
  return (
    <>
      {look === "link"
        ? <Button {...common} variant="link">{SHARE_TITLE}</Button>
        : <Button {...common} variant="ghost" />}
      {!onOpen && (
        <Dialog open={open} onClose={() => setOpen(false)} title={SHARE_TITLE}>
          {open && <SharePanel resultId={item.id} />}
        </Dialog>
      )}
    </>
  );
}
