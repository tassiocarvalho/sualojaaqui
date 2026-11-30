import { http } from '@/lib/api';
import type { Paginated } from '@/lib/types';

const PAGE_SIZE = 100;

/**
 * Baixa todas as páginas de uma lista para a cópia offline (produtos, clientes).
 *
 * A API ordena por nome e id (ordem estável), e cada registro entra uma vez só (pelo id). Se o cadastro
 * mudar durante a cópia, uma página pode deslocar e faltar alguém: a contagem final não bate com o total
 * e a cópia é refeita. Se ainda assim não bater, devolve `complete: false` — quem chama mantém o que
 * já tinha no aparelho em vez de apagar registros que existem.
 */
export async function downloadAll<T extends { id: string }>(
  path: string,
  query: Record<string, string | number | boolean | undefined> = {},
  maxPages = 500,
): Promise<{ items: T[]; complete: boolean }> {
  let last: T[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const byId = new Map<string, T>();
    let total = 0;
    for (let page = 1; page <= maxPages; page++) {
      const result = await http.get<Paginated<T>>(path, { ...query, page, pageSize: PAGE_SIZE });
      total = result.total;
      for (const item of result.items) byId.set(item.id, item);
      if (page * result.pageSize >= result.total) break;
    }
    last = [...byId.values()];
    if (byId.size === total) return { items: last, complete: true };
  }
  return { items: last, complete: false };
}

/** Cópia incompleta: junta com a anterior (o que não veio desta vez continua no aparelho até a próxima cópia completa). */
export function mergeById<T extends { id: string }>(previous: T[], fresh: T[]) {
  const merged = new Map(previous.map((item) => [item.id, item]));
  for (const item of fresh) merged.set(item.id, item);
  return [...merged.values()];
}
