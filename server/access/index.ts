// Модуль access: вход по почте и паролю, сессии, роли и доступ; «кто этот запрос».
export { accessState, createAccount, ensureFirstAdmin, setPassword, upsertAdmin } from "./accounts.ts";
export { fileViewer, invalidateViewer, invalidateViewerUser, mayViewFile } from "./file-viewer.ts";
export { currentUser, requireAdmin, requireUser, pageIdentity, pageUser } from "./middleware.ts";
export { routes } from "./routes.ts";
export { deleteExpiredSessions, deleteUserSessions, type Session } from "./sessions.ts";
