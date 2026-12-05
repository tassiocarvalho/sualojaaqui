/** Item de uma composição de kit: o produto e a quantidade por kit. */
export type KitPartRef = { productId: string; quantity: number };

/** Mesma composição: os mesmos itens, cada um na mesma quantidade (a ordem não importa). */
export function sameParts(a: KitPartRef[], b: KitPartRef[]) {
  return (
    a.length === b.length &&
    new Set(a.map((c) => c.productId)).size === a.length &&
    a.every((c) => b.some((part) => part.productId === c.productId && Number(part.quantity) === Number(c.quantity)))
  );
}

/** Composição normalizada para guardar no histórico: em ordem de produto, quantidades como número. */
export function normalizeParts(parts: KitPartRef[]): KitPartRef[] {
  return parts
    .map((c) => ({ productId: c.productId, quantity: Number(c.quantity) }))
    .sort((x, y) => (x.productId < y.productId ? -1 : x.productId > y.productId ? 1 : 0));
}

/** Uma composição do histórico do kit (kit_composition_versions). */
export interface KitVersion {
  validFrom: Date;
  /** Quando foi substituída ou encerrada (vazio: é a composição em vigor). */
  validTo: Date | null;
  components: KitPartRef[];
}

/**
 * Folga entre o cadastro do produto e a primeira composição dele: as duas são gravadas na mesma
 * operação, com alguns milissegundos de diferença, e esse instante não é um período de produto simples.
 */
const CREATION_GAP_MS = 60_000;

/**
 * O que o produto foi em algum momento de [from, to], pelo histórico de composições: as composições de
 * kit que valeram nesse intervalo (sem repetir) e se ele foi produto simples em algum momento dele (antes
 * de virar kit, entre duas composições ou depois de deixar de ser kit). `createdAt` é o cadastro do produto.
 * Intervalo inteiro antes de o produto existir (relógio do caixa muito errado): só um produto que nunca
 * foi kit tem resposta (simples); os demais ficam sem nenhum estado.
 */
export function statesDuring(versions: KitVersion[], createdAt: Date, from: Date, to: Date): { simple: boolean; kits: KitPartRef[][] } {
  const sorted = [...versions].sort((a, b) => a.validFrom.getTime() - b.validFrom.getTime());
  const start = Math.min(createdAt.getTime(), sorted[0]?.validFrom.getTime() ?? Infinity);
  const lo = Math.max(from.getTime(), start);
  const hi = to.getTime();
  if (lo > hi) return { simple: sorted.length === 0, kits: [] };

  /** O trecho [begin, end) do histórico cruza o intervalo pedido. */
  const overlaps = (begin: number, end: number) => begin <= hi && end > lo;
  const kits: KitPartRef[][] = [];
  let simple = false;
  let cursor = start;
  for (const [i, version] of sorted.entries()) {
    const begin = version.validFrom.getTime();
    const end = version.validTo?.getTime() ?? Infinity;
    // Antes desta composição o produto era simples (a primeira gravada junto com o cadastro não conta).
    const gap = i === 0 ? begin - cursor > CREATION_GAP_MS : begin > cursor;
    if (gap && overlaps(cursor, begin)) simple = true;
    if (overlaps(begin, end)) {
      if (!version.components.length) simple = true;
      else if (!kits.some((parts) => sameParts(parts, version.components))) kits.push(version.components);
    }
    cursor = Math.max(cursor, end);
  }
  // Depois da última composição encerrada (ou sem nenhuma), o produto é simples.
  if (cursor !== Infinity && overlaps(cursor, Infinity)) simple = true;
  return { simple, kits };
}
