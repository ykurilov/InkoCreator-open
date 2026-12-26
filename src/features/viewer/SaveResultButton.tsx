import { useEffect, useState } from "react";
import { CaretDownIcon, DownloadSimpleIcon } from "@phosphor-icons/react";
import { Button, Menu, useToast, type ToastApi } from "@ykurilov/ds-react";
import type { FeedItem } from "@shared/api/feed";
import { tip } from "@/app/TipLayer";
import { downloadUrl } from "./actions";
import { fixedFormatOf, formatChoiceOf, formatHint, formatLabel, rememberDownloadFormat, useDownloadFormat, type DownloadFormat, type FormatChoice } from "./download-format";
import { photoFiles, savesThroughShare, shareFile, type ShareOutcome } from "./save-to-photos";

const PRELOAD_DELAY_MS = 400;
const viaShare = savesThroughShare(typeof navigator === "undefined" ? undefined : navigator);

function clickDownload(href: string, name = "") {
  Object.assign(document.createElement("a"), { href, download: name }).click();
}

export type ShareSaveOptions = { onSuccess?: () => void };

function report(
  toast: ToastApi,
  outcome: ShareOutcome,
  file: File,
  item: FeedItem,
  share: (file: File) => Promise<ShareOutcome> = shareFile,
  download: (href: string, name?: string) => void = clickDownload,
  onSuccess?: () => void,
): boolean {
  if (outcome === "saved") {
    onSuccess?.();
    return true;
  }
  if (outcome === "needs-tap") {
    toast.show({
      message: item.kind === "video" ? "Видео готово" : "Картинка готова", actionLabel: "Сохранить", duration: 15_000,
      onAction: () => void share(file).then((again) => report(toast, again === "needs-tap" ? "failed" : again, file, item, share, download, onSuccess)),
    });
    return false;
  }
  if (outcome === "unsupported") {
    const url = URL.createObjectURL(file);
    download(url, file.name);
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    onSuccess?.();
    return true;
  }
  if (outcome === "failed") toast.show({ message: "Не получилось сохранить. Попробуйте ещё раз." });
  return false;
}

export async function runShareSave(params: {
  item: FeedItem;
  format: DownloadFormat;
  toast: ToastApi;
  setSaving?: (saving: boolean) => void;
  store?: Pick<typeof photoFiles, "loaded" | "preload">;
  share?: (file: File) => Promise<ShareOutcome>;
  download?: (href: string, name?: string) => void;
  onSuccess?: () => void;
}): Promise<boolean> {
  const { item, format, toast, setSaving, store = photoFiles, share = shareFile, download = clickDownload } = params;
  let succeeded = false;
  const onceSuccess = params.onSuccess
    ? () => {
        if (succeeded) return;
        succeeded = true;
        params.onSuccess?.();
      }
    : undefined;
  const ready = store.loaded(item.id, format);
  if (ready) return report(toast, await share(ready), ready, item, share, download, onceSuccess);
  setSaving?.(true);
  try {
    const file = await store.preload(item.id, format);
    return report(toast, await share(file), file, item, share, download, onceSuccess);
  } catch {
    toast.show({ message: "Не получилось загрузить файл. Проверьте интернет и попробуйте ещё раз." });
    return false;
  } finally {
    setSaving?.(false);
  }
}

export async function saveOtherFormatViaShare(
  save: (format: DownloadFormat, options?: ShareSaveOptions) => Promise<boolean>,
  format: DownloadFormat,
  callbacks: { remember?: (format: DownloadFormat) => void; onDone?: () => void } = {},
): Promise<boolean> {
  let completed = false;
  const onSuccess = () => {
    if (completed) return;
    completed = true;
    (callbacks.remember ?? rememberDownloadFormat)(format);
    callbacks.onDone?.();
  };
  const ok = await save(format, { onSuccess });
  if (ok) onSuccess();
  return ok;
}

export function pickDownloadFormat(params: {
  format: DownloadFormat;
  viaShare: boolean;
  save: (format: DownloadFormat, options?: ShareSaveOptions) => Promise<boolean>;
  download: () => void;
  remember?: (format: DownloadFormat) => void;
}): void {
  const remember = params.remember ?? rememberDownloadFormat;
  if (params.viaShare) {
    void params.save(params.format, { onSuccess: () => remember(params.format) });
    return;
  }
  remember(params.format);
  params.download();
}

function useShareSave(item: FeedItem, enabled: boolean, format: DownloadFormat, preloadDelayMs = PRELOAD_DELAY_MS) {
  const toast = useToast();
  const [savingId, setSavingId] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled || item.kind !== "image") return;
    const timer = setTimeout(() => photoFiles.preload(item.id, format).catch(() => undefined), preloadDelayMs);
    return () => clearTimeout(timer);
  }, [enabled, item.id, item.kind, format, preloadDelayMs]);

  const save = (as: DownloadFormat = format, options?: ShareSaveOptions): Promise<boolean> =>
    runShareSave({
      item,
      format: as,
      toast,
      setSaving: (saving) => setSavingId((cur) => (saving ? item.id : cur === item.id ? null : cur)),
      onSuccess: options?.onSuccess,
    });
  return { saving: savingId === item.id, save };
}

export function SaveResultButton({ item, look, variant = "secondary", className }: { item: FeedItem; look: "icon" | "text"; variant?: "primary" | "secondary"; className?: string }) {
  const ready = item.status === "ready", choice = formatChoiceOf(item), remembered = useDownloadFormat();
  const format = choice ? remembered : "original", expiredVideo = item.kind === "video" && item.fileExpired;
  const share = useShareSave(item, viaShare && ready && !expiredVideo, format);
  if (expiredVideo) return null;

  const formatName = choice ? formatLabel(format, choice) : fixedFormatOf(item, viaShare);
  const label = `${viaShare ? "Сохранить" : "Скачать"}${formatName ? ` ${formatName}` : ""}`;
  const mainClass = look === "text" && choice ? undefined : className;
  const shape = look === "icon" ? { variant: "ghost" as const, ...tip(label) } : { variant, children: label };
  const main = !ready
    ? <Button icon={DownloadSimpleIcon} className={mainClass} disabled {...shape} />
    : viaShare
      ? <Button icon={DownloadSimpleIcon} className={mainClass} loading={share.saving} onClick={() => void share.save()} data-testid="viewer-save" {...shape} />
      : <Button icon={DownloadSimpleIcon} className={mainClass} href={downloadUrl(item.id, format)} download {...shape} />;
  if (look === "icon" || !choice) return main;

  const pick = (as: DownloadFormat) =>
    pickDownloadFormat({
      format: as,
      viaShare,
      save: share.save,
      download: () => clickDownload(downloadUrl(item.id, as)),
    });
  return (
    <div className={["save-split", className].filter(Boolean).join(" ")}>
      {main}
      <Menu
        label="Формат скачивания" align="end"
        trigger={<Button variant={variant} icon={CaretDownIcon} className="save-split__more" {...tip("Формат скачивания")} />}
        entries={(["original", "jpeg"] as const).map((as) => ({ label: `${formatLabel(as, choice)} — ${formatHint(as, choice)}`, onSelect: () => pick(as) }))}
      />
    </div>
  );
}

export function SaveOtherFormatRow({ item, choice, className, onDone }: { item: FeedItem; choice: FormatChoice; className?: string; onDone?: () => void }) {
  const format = useDownloadFormat() === "jpeg" ? "original" : "jpeg";
  const share = useShareSave(item, viaShare, format, 0);
  const content = <>{viaShare ? "Сохранить" : "Скачать"} {formatLabel(format, choice)} <span className="save-format-hint">{formatHint(format, choice)}</span></>;
  const common = { variant: "link" as const, icon: DownloadSimpleIcon, className, "data-testid": "viewer-save-other-format" };
  return viaShare ? (
    <Button {...common} loading={share.saving} onClick={() => void saveOtherFormatViaShare(share.save, format, { onDone })}>{content}</Button>
  ) : (
    <Button {...common} href={downloadUrl(item.id, format)} download onClick={() => { rememberDownloadFormat(format); onDone?.(); }}>{content}</Button>
  );
}
