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
