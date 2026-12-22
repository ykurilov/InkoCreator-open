export type ViewerBusyAction = "repeat" | "reference" | "first" | "last" | "continue";
export type ViewerBusy = Readonly<Record<string, ViewerBusyAction>>;

export const startBusy = (busy: ViewerBusy, itemId: string, action: ViewerBusyAction): ViewerBusy | null =>
  busy[itemId] ? null : { ...busy, [itemId]: action };

export function finishBusy(busy: ViewerBusy, itemId: string): ViewerBusy {
  const { [itemId]: _done, ...rest } = busy;
  return rest;
}

export const busyActionOf = (busy: ViewerBusy, itemId: string): ViewerBusyAction | null => busy[itemId] ?? null;

export const busyButton = (busy: ViewerBusyAction | null, action: ViewerBusyAction, blocked = false) => ({
  loading: busy === action,
  disabled: blocked || (busy !== null && busy !== action),
});
