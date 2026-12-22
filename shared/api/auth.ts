import { z } from "zod";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "../password-rules.ts";
import type { SessionUser } from "./common.ts";

// Вход по почте и паролю: /api/auth/*.

export { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH };

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email({ error: "Проверьте почту" }));

/** Новый пароль: при создании клиента, сбросе админом и смене своего. */
export const newPasswordSchema = z
  .string({ error: "Введите пароль" })
  .min(PASSWORD_MIN_LENGTH, `Пароль — не короче ${PASSWORD_MIN_LENGTH} символов`)
  .max(PASSWORD_MAX_LENGTH, `Пароль — не длиннее ${PASSWORD_MAX_LENGTH} символов`);

/** POST /api/auth/login → 200 { user } и cookie сессии; 401 invalid_credentials; 429 too_many_attempts; 403 access_*. */
export const loginBodySchema = z.object({
  email: emailSchema,
  password: z.string({ error: "Введите пароль" }).min(1, "Введите пароль").max(PASSWORD_MAX_LENGTH),
});
export type LoginBody = z.input<typeof loginBodySchema>;

/** POST /api/auth/password → 200 { user }: прочие сессии гаснут, эта получает новую cookie. 400 invalid_credentials — неверный текущий. */
export const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1, "Введите текущий пароль").max(PASSWORD_MAX_LENGTH),
  newPassword: newPasswordSchema,
});
export type ChangePasswordBody = z.input<typeof changePasswordBodySchema>;

/** GET /api/auth/me и ответ входа. */
export type MeResponse = { user: SessionUser };
