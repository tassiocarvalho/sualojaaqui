import { describe, expect, it } from 'vitest';
import { normalizeParts, sameParts } from './kit-composition';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

describe('composição do kit', () => {
  it('mesma composição em qualquer ordem; quantidade vinda do banco como texto decimal também confere', () => {
    expect(sameParts([{ productId: A, quantity: 1 }, { productId: B, quantity: 2 }], [{ productId: B, quantity: 2 }, { productId: A, quantity: 1 }])).toBe(true);
    expect(sameParts([{ productId: A, quantity: 0.5 }], [{ productId: A, quantity: '0.500' as unknown as number }])).toBe(true);
    expect(sameParts([], [])).toBe(true);
  });

  it('item a mais, a menos, repetido ou com outra quantidade não confere', () => {
    expect(sameParts([{ productId: A, quantity: 1 }], [{ productId: A, quantity: 2 }])).toBe(false);
    expect(sameParts([{ productId: A, quantity: 1 }], [{ productId: A, quantity: 1 }, { productId: B, quantity: 1 }])).toBe(false);
    expect(sameParts([{ productId: A, quantity: 1 }, { productId: A, quantity: 1 }], [{ productId: A, quantity: 1 }, { productId: B, quantity: 1 }])).toBe(false);
    expect(sameParts([{ productId: A, quantity: 1 }], [])).toBe(false);
  });

  it('normaliza para o histórico: em ordem de produto, quantidade como número', () => {
    expect(normalizeParts([{ productId: B, quantity: '2.000' as unknown as number }, { productId: A, quantity: 1 }])).toEqual([
      { productId: A, quantity: 1 },
      { productId: B, quantity: 2 },
    ]);
  });
});
