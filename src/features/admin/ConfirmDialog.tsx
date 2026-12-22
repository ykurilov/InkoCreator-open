import { Button, Dialog } from "@ykurilov/ds-react";
import type { ReactNode } from "react";

export function ConfirmDialog({
  open, title, eyebrow, confirmLabel, tone = "primary", loading, onConfirm, onClose, children,
}: {
  open: boolean; title: string; eyebrow?: string; confirmLabel: string; tone?: "primary" | "danger";
  loading?: boolean; onConfirm(): void; onClose(): void; children: ReactNode;
}) {
  return (
    <Dialog open={open} onClose={onClose} title={title} eyebrow={eyebrow} actions={
      <>
        <Button variant="outline" onClick={onClose}>Отмена</Button>
        <Button variant={tone === "danger" ? "danger" : "primary"} loading={loading} onClick={onConfirm}>{confirmLabel}</Button>
      </>
    }>
      <div className="text-sm">{children}</div>
    </Dialog>
  );
}
