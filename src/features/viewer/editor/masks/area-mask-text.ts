import { ApiRequestError } from "@/lib/api";

export type AreaMaskError = { text: string; retry: boolean; unavailable?: boolean; code?: string };

const BY_CODE: Record<string, AreaMaskError> = {
  mask_failed: { text: "Не получилось выделить. Попробуйте ещё раз чуть позже", retry: true },
  not_image: { text: "На этой картинке выделить не получится", retry: false },
  not_found: { text: "Картинка не найдена — возможно, её удалили", retry: false },
  unavailable: { text: "Это выделение сейчас недоступно. Кисть и градиенты работают", retry: false, unavailable: true },
};

export function areaMaskError(failure: unknown): AreaMaskError {
  if (failure instanceof ApiRequestError && BY_CODE[failure.code]) return { ...BY_CODE[failure.code]!, code: failure.code };
  if (failure instanceof Error && failure.message) return { text: failure.message, retry: true };
  return { text: "Не получилось выделить. Попробуйте ещё раз", retry: true };
}
