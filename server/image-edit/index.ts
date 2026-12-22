// Модуль «Редактор»: точные бесплатные правки готовой картинки — кадр и цвет — новой работой ленты.

export { EditImageError, colorSummaryOf, editImageFile, imageSizeOf } from "./pixels.ts";
export { editLoadedToWork, editToWork, type EditAsk } from "./edit.ts";
export { loadEditSource, sourceIdOf, type EditOrigin, type EditSource } from "./works.ts";
export {
  acceptEdit,
  EDIT_LEASE_MS,
  EDIT_MAX_ATTEMPTS,
  EDIT_SAVE_SLOTS,
  MAX_USER_EDIT_SAVES,
  editSavesSettled,
  resumeEditSaves,
  startEditSaves,
  stopEditSaves,
  takeEditSaves,
  wakeEditSaves,
} from "./saving.ts";
export { routes } from "./routes.ts";
