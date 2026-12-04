import { describe, expect, it } from 'vitest';
import { saleFingerprint, type FingerprintInput } from './sale-fingerprint';

const sale: FingerprintInput = {
  sessionId: '0f6c1d6e-1d27-4c38-9c6b-0f3d5b1e4a11',
  occurredAt: '2026-12-04T13:00:00.000Z',
  items: [{ productId: 'a', quantity: 0.121, unitPrice: 83, labelPrice: 10.01, discount: null, kitComponents: [{ productId: 'z', quantity: 1 }, { productId: 'y', quantity: 2 }] }],
  payments: [{ methodId: 'cash', amount: 20 }],
};

describe('impressão digital da venda', () => {
  it('é a mesma para o reenvio da mesma venda, com hora em texto ou data e componentes em outra ordem', () => {
    const resent = {
      ...sale,
      occurredAt: new Date(sale.occurredAt),
      items: [{ ...sale.items[0], kitComponents: [...sale.items[0].kitComponents!].reverse() }],
    };
    expect(saleFingerprint(resent)).toBe(saleFingerprint(sale));
  });

  it('muda quando muda o que define a venda: itens, valores, pagamentos, cliente, turno ou hora', () => {
    const base = saleFingerprint(sale);
    for (const changed of [
      { ...sale, items: [{ ...sale.items[0], quantity: 0.122 }] },
      { ...sale, items: [{ ...sale.items[0], labelPrice: 10.02 }] },
      { ...sale, items: [{ ...sale.items[0], discount: { type: 'AMOUNT', value: 1 } }] },
      { ...sale, payments: [{ methodId: 'pix', amount: 20 }] },
      { ...sale, payments: [{ methodId: 'cash', amount: 25 }] },
      { ...sale, customerId: 'c1' },
      { ...sale, sessionId: 'outro-turno' },
      { ...sale, occurredAt: '2026-12-04T13:00:01.000Z' },
    ]) {
      expect(saleFingerprint(changed)).not.toBe(base);
    }
  });

  it('desconto zerado conta como sem desconto', () => {
    expect(saleFingerprint({ ...sale, orderDiscount: { type: 'PERCENT', value: 0 } })).toBe(saleFingerprint(sale));
  });
});
