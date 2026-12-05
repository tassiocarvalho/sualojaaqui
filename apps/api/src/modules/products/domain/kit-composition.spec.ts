import { describe, expect, it } from 'vitest';
import { normalizeParts, sameParts, statesDuring, type KitVersion } from './kit-composition';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const day = (n: number) => new Date(Date.UTC(2026, 10, n));
const hour = (d: number, h: number) => new Date(day(d).getTime() + h * 3_600_000);

describe('o que o produto foi num intervalo (histórico de composições)', () => {
  const kitAB: KitVersion = { validFrom: day(1), validTo: null, components: [{ productId: A, quantity: 1 }, { productId: B, quantity: 2 }] };

  it('produto que nunca foi kit: simples em qualquer data, até antes do cadastro (relógio do caixa errado)', () => {
    expect(statesDuring([], day(10), day(12), day(13))).toEqual({ simple: true, kits: [] });
    expect(statesDuring([], day(10), day(2), day(3))).toEqual({ simple: true, kits: [] });
  });

  it('kit desde o cadastro: só a composição dele, sem período de produto simples (a folga do cadastro não conta)', () => {
    const created = new Date(day(1).getTime() - 300);
    expect(statesDuring([kitAB], created, day(1), day(2))).toEqual({ simple: false, kits: [kitAB.components] });
    // Antes do cadastro não há o que dizer de um produto que já foi kit.
    expect(statesDuring([kitAB], created, new Date(0), hour(0, -1))).toEqual({ simple: false, kits: [] });
  });

  it('kit que virou produto simples: antes da conversão, kit; depois, simples; no meio, os dois', () => {
    const converted = [{ ...kitAB, validTo: day(20) }];
    expect(statesDuring(converted, day(1), day(5), day(6))).toEqual({ simple: false, kits: [kitAB.components] });
    expect(statesDuring(converted, day(1), day(21), day(22))).toEqual({ simple: true, kits: [] });
    expect(statesDuring(converted, day(1), hour(19, 12), hour(20, 12))).toEqual({ simple: true, kits: [kitAB.components] });
  });

  it('produto simples que virou kit depois: simples antes, kit depois', () => {
    const later = [{ ...kitAB, validFrom: day(10) }];
    expect(statesDuring(later, day(1), day(3), day(4))).toEqual({ simple: true, kits: [] });
    expect(statesDuring(later, day(1), hour(9, 20), hour(10, 4))).toEqual({ simple: true, kits: [kitAB.components] });
  });

  it('troca de composição perto da data: as duas; período sem composição entre duas versões conta como simples', () => {
    const first = { validFrom: day(1), validTo: day(10), components: [{ productId: A, quantity: 1 }] };
    const second = { validFrom: day(10), validTo: null, components: [{ productId: B, quantity: 1 }] };
    expect(statesDuring([second, first], day(1), hour(9, 12), hour(10, 12)).kits).toEqual([first.components, second.components]);
    expect(statesDuring([second, first], day(1), hour(9, 12), hour(10, 12)).simple).toBe(false);
    const back = { ...second, validFrom: day(15) };
    expect(statesDuring([first, back], day(1), day(12), day(13))).toEqual({ simple: true, kits: [] });
  });
});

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
