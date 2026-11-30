import { http } from '@/lib/api';

const FIRST_CURSOR = '00000000-0000-0000-0000-000000000000';

/** A cópia local é substituída só depois de todas as páginas terem chegado. */
export async function downloadAll<T>(
  path: string,
  query: Record<string, string | number | boolean | undefined> = {},
): Promise<T[]> {
  const items: T[] = [];
  let afterId: string | null = FIRST_CURSOR;
  while (afterId) {
    const page: { items: T[]; nextCursor: string | null } = await http.get(path, { ...query, afterId, pageSize: 100 });
    if (page.nextCursor === undefined || (page.nextCursor && page.nextCursor <= afterId)) {
      throw new Error('A lista não avançou para a próxima página');
    }
    items.push(...page.items);
    afterId = page.nextCursor;
  }
  return items;
}
