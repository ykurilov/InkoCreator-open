import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { REFERENCES_PER_REMOVAL, type RemoveReferencesResponse, type RestoreReferencesResponse, type UploadedReferencesPage } from "@shared/api/references";
import { api } from "@/lib/api";

export const uploadedKey = ["references", "uploaded"] as const;

type UploadedList = InfiniteData<UploadedReferencesPage>;
type UploadedItem = UploadedReferencesPage["items"][number];

const post = <T>(path: string, ids: string[]) =>
  api<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }) });

async function inBatches<T>(ids: string[], send: (batch: string[]) => Promise<T[]>): Promise<T[]> {
  const done: T[] = [];
  for (let start = 0; start < ids.length; start += REFERENCES_PER_REMOVAL) {
    done.push(...(await send(ids.slice(start, start + REFERENCES_PER_REMOVAL))));
  }
  return done;
}

function returnToList(client: QueryClient, before: UploadedList | undefined, ids: Set<string>) {
  client.setQueryData<UploadedList>(uploadedKey, (data) => {
    if (!data || !before) return data;
    const listed = new Set(data.pages.flatMap((p) => p.items.map((item) => item.id)));
    const previous = before.pages.flatMap((p) => p.items);
    const after = new Map<string | null, UploadedItem[]>();
    let neighbour: string | null = null;
    for (const item of previous) {
      if (listed.has(item.id)) neighbour = item.id;
      else if (ids.has(item.id)) after.set(neighbour, [...(after.get(neighbour) ?? []), item]);
    }
    const first = previous.find((item) => listed.has(item.id))?.id;
    const top = after.get(null) ?? [];
    const pages = data.pages.map((page) => ({
      ...page,
      items: page.items.flatMap((item) => [...(item.id === first ? top : []), item, ...(after.get(item.id) ?? [])]),
    }));
    if (first === undefined && top.length > 0 && pages[0]) pages[0] = { ...pages[0], items: [...top, ...pages[0].items] };
    return { ...data, pages };
  });
}

export async function removeUploaded(client: QueryClient, ids: string[]): Promise<{ removed: string[]; error?: unknown }> {
  await client.cancelQueries({ queryKey: uploadedKey });
  const before = client.getQueryData<UploadedList>(uploadedKey);
  const drop = new Set(ids);
  client.setQueryData<UploadedList>(uploadedKey, (data) =>
    data && { ...data, pages: data.pages.map((page) => ({ ...page, items: page.items.filter((item) => !drop.has(item.id)) })) },
  );
  try {
    return { removed: await inBatches(ids, async (batch) => (await post<RemoveReferencesResponse>("/api/references/remove", batch)).removed) };
  } catch (error) {
    returnToList(client, before, drop);
    return { removed: ids, error };
  } finally {
    void client.invalidateQueries({ queryKey: uploadedKey });
  }
}

export async function restoreUploaded(client: QueryClient, ids: string[]): Promise<void> {
  try {
    await inBatches(ids, async (batch) => (await post<RestoreReferencesResponse>("/api/references/restore", batch)).restored);
  } catch (error) {
    await client.invalidateQueries({ queryKey: uploadedKey });
    const listed = new Set((client.getQueryData<UploadedList>(uploadedKey)?.pages ?? []).flatMap((p) => p.items.map((item) => item.id)));
    if (!ids.every((id) => listed.has(id))) throw error;
    return;
  }
  await client.invalidateQueries({ queryKey: uploadedKey });
}
