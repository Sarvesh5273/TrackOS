// Reads every row of a query. The database API caps each response (1000 rows by
// default on Supabase), so a single request can silently return a partial result.

export const PAGE_SIZE = 1000;

interface Page<T> {
  data: T[] | null;
  error: { code?: string; message?: string } | null;
  count?: number | null;
}

/**
 * `page(from, to)` must build a fresh query with a deterministic order that ends
 * in a unique column, and apply `.range(from, to)`. Ask for `{ count: "exact" }`
 * to avoid one extra empty request. Works with any server cap.
 */
export async function fetchAll<T = any>(
  page: (from: number, to: number) => PromiseLike<Page<T>>,
  max = Number.POSITIVE_INFINITY
): Promise<{ data: T[]; error: Page<T>["error"] }> {
  const rows: T[] = [];
  const seen = new Set<unknown>();
  let offset = 0;
  while (offset < max) {
    const { data, error, count } = await page(offset, Math.min(offset + PAGE_SIZE, max) - 1);
    if (error) return { data: [], error };
    if (!data || data.length === 0) break;
    offset += data.length;
    for (const row of data) {
      // A row inserted between two requests can shift another onto the next page too.
      const id = (row as { id?: unknown }).id;
      if (id !== undefined) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      rows.push(row);
    }
    if (typeof count === "number" && offset >= count) break;
  }
  return { data: rows, error: null };
}

/** Splits long `.in()` lists so the request URL stays within server limits. */
export function chunk<T>(items: T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
