import { z } from "zod";
import { userRoleSchema } from "./common.ts";

// Список пользователей админки: поиск, фильтры и сортировка; выгрузка CSV с теми же фильтрами.

export const accessFilterSchema = z.enum(["active", "invited", "blocked", "expired"]);
export type AccessFilter = z.infer<typeof accessFilterSchema>;

export const userSortSchema = z.enum(["created_desc", "created_asc", "seen_desc", "balance_desc", "balance_asc", "email_asc"]);
export type UserSort = z.infer<typeof userSortSchema>;

export const USERS_LIST_LIMIT = 200;

/** GET /api/admin/users и /api/admin/users.csv: поиск, фильтры, сортировка. Пустое значение — фильтра нет. */
export const usersFilterSchema = z.object({
  query: z.string().trim().max(200).optional(),
  access: accessFilterSchema.optional(),
  role: userRoleSchema.optional(),
  keySetId: z.union([z.literal("none"), z.uuid()]).optional(),
  sort: userSortSchema.default("created_desc"),
});
export type UsersFilter = z.input<typeof usersFilterSchema>;

export const usersListQuerySchema = usersFilterSchema.extend({
  limit: z.coerce.number().int().min(1).max(USERS_LIST_LIMIT).default(USERS_LIST_LIMIT),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
export type UsersListQuery = z.input<typeof usersListQuerySchema>;
