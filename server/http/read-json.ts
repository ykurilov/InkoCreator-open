import type { Context } from "hono";
import { invalid } from "./errors.ts";

/** Тело запроса JSON; не JSON — 422. */
export async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw invalid([{ path: "", message: "Ожидается JSON" }]);
  }
}
