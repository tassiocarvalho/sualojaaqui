import { createStore, del, entries, get, set } from 'idb-keyval';
import { NetworkError } from '@/lib/api';
import type { Customer, Discount, MovementType, PaymentKind, Product, Sale, Unit } from '@/lib/types';

/**
 * Armazenamento local (IndexedDB) para funcionar sem internet:
 *  - outbox:  movimentações registradas offline, aguardando envio;
 *  - sales:   vendas do caixa aguardando envio. Toda venda finalizada passa por aqui ANTES do envio
 *    (ver OfflineProvider.submitSale): se o programa fechar no meio, a fila retoma o mesmo envio;
 *  - catalog: cópia resumida dos produtos (com preço), para vender e bipar offline;
 *  - customers: nome e documento dos clientes ativos, para identificar o cliente offline
 *    (dados pessoais: apagados do aparelho no logout).
 */
const outboxStore = createStore('vl-estoque-outbox', 'movements');
const salesStore = createStore('pdv-sales-outbox', 'sales');
const catalogStore = createStore('vl-estoque-catalog', 'catalog');
let queueBusy = false;

/** Coordena envio e descarte entre abas da mesma origem. */
export async function withQueueLock(work: () => Promise<void>): Promise<boolean> {
  if (navigator.locks) {
    return navigator.locks.request('sualojaaqui-offline-queue', { ifAvailable: true }, async (lock) => {
      if (!lock) return false;
      await work();
      return true;
    });
  }
  if (queueBusy) return false;
  queueBusy = true;
  try {
    await work();
    return true;
  } finally {
    queueBusy = false;
  }
}

export interface PendingMovement {
  id: string;
  operatorId?: string;
  kind: 'entries' | 'exits';
  payload: {
    id: string;
    productId: string;
    type: MovementType;
    quantity: number;
    note?: string;
    occurredAt: string;
  };
  productName: string;
  unit: Unit;
  error?: string;
}

/** Corpo do POST /sales, guardado como foi montado no caixa. */
export interface SalePayload {
  id: string;
  sessionId: string;
  occurredAt: string;
  items: {
    productId: string;
    quantity: number;
    unitPrice: number;
    discount?: Discount;
    kitComponents?: SoldKitComponent[];
    /** Valor impresso na etiqueta da balança (modo preço). */
    labelPrice?: number;
  }[];
  orderDiscount?: Discount;
  /**
   * methodId: forma cadastrada. method: código de fábrica (vendas offline de versões anteriores).
   * snapshot: a forma como estava no balcão; na venda offline é ela que vale (a forma pode mudar até o envio).
   */
  payments: {
    methodId?: string;
    method?: string;
    amount: number;
    storeCreditId?: string;
    installments?: number;
    snapshot?: { name: string; kind: PaymentKind; allowsChange: boolean; requiresCustomer: boolean; feePercent: number; settlementDays: number };
  }[];
  customerId?: string;
  customerDocument?: string;
  removedItems?: { productId: string; name: string; quantity: number; at: string }[];
  /** Comprovante de quem vendeu (GET /auth/offline-token): o envio pode ser feito depois por outra pessoa. */
  operatorToken?: string;
}

export interface PendingSale {
  id: string;
  operatorId?: string;
  payload: SalePayload;
  /** Token de autorização de desconto do supervisor (preso a esta venda). */
  authorizationToken?: string;
  total: number;
  /**
   * Recusa definitiva do servidor (4xx). A venda aconteceu e foi paga: continua na fila até ser
   * reenviada (depois de corrigida a causa), conciliada pelo gerente ou descartada de propósito.
   */
  error?: string;
  /**
   * sending: gravada antes do envio do balcão, com o cliente esperando. Se o programa fechar no meio,
   * a fila retoma o MESMO envio e avisa se ele tinha chegado ao servidor. queued (ou ausente): na fila.
   */
  state?: 'sending' | 'queued';
  /** Quando o envio do balcão começou (ISO). */
  attemptedAt?: string;
}

/**
 * Resposta que não confirma o registro enviado (corpo vazio, página de um proxy ou portal de Wi-Fi,
 * outro id): não se sabe se ele foi gravado. É tratada como falha de conexão: o registro fica na fila
 * e o reenvio (mesmo id) não duplica.
 */
export class UnconfirmedResponseError extends NetworkError {
  constructor() {
    super('O servidor respondeu sem confirmar o registro');
  }
}

/** A resposta do POST /sales confirma ESTA venda gravada (id igual e número de venda). */
export function saleConfirmation(response: unknown, id: string): { sale: Sale; duplicated: boolean } | null {
  if (typeof response !== 'object' || response === null) return null;
  const { sale, duplicated } = response as { sale?: { id?: unknown; number?: unknown }; duplicated?: unknown };
  if (!sale || sale.id !== id || typeof sale.number !== 'number' || !Number.isInteger(sale.number) || sale.number <= 0) return null;
  return { sale: sale as unknown as Sale, duplicated: duplicated === true };
}

/** A resposta do POST /stock/... confirma ESTA movimentação gravada. */
export const confirmsMovement = (response: unknown, id: string) =>
  typeof response === 'object' && response !== null && (response as { movement?: { id?: unknown } }).movement?.id === id;

const salesInFlight = new Set<string>();
const saleLockName = (id: string) => `sualojaaqui-sale-${id}`;

/**
 * Um envio de cada venda por vez, entre abas e entre o envio do balcão e a fila: com `ifAvailable`, quem
 * não consegue a trava pula a venda (outro já está enviando). A trava do navegador cai sozinha se a aba
 * ou o programa fechar, e a fila então retoma o envio interrompido.
 */
export async function withSaleLock<T>(
  id: string,
  work: () => Promise<T>,
  options: { ifAvailable?: boolean } = {},
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  if (navigator.locks) {
    return navigator.locks.request(saleLockName(id), { ifAvailable: options.ifAvailable ?? false }, async (lock) =>
      lock ? { acquired: true as const, value: await work() } : { acquired: false as const },
    );
  }
  if (salesInFlight.has(id) && options.ifAvailable) return { acquired: false };
  salesInFlight.add(id);
  try {
    return { acquired: true, value: await work() };
  } finally {
    salesInFlight.delete(id);
  }
}

export const outbox = {
  async list(): Promise<PendingMovement[]> {
    const all = await entries<string, PendingMovement>(outboxStore);
    return all.map(([, value]) => value).sort((a, b) => a.payload.occurredAt.localeCompare(b.payload.occurredAt));
  },
  add: (movement: PendingMovement) => set(movement.id, movement, outboxStore),
  remove: (id: string) => del(id, outboxStore),
  async markError(id: string, error: string) {
    const current = await get<PendingMovement>(id, outboxStore);
    if (current) await set(id, { ...current, error }, outboxStore);
  },
};

/** Alguém está enviando esta venda agora (outra aba, a fila, ou esta tela antes de sair e voltar). */
export async function isSaleBeingSent(id: string) {
  if (navigator.locks?.query) {
    const { held = [] } = await navigator.locks.query();
    return held.some((lock) => lock.name === saleLockName(id));
  }
  return salesInFlight.has(id);
}

/** Espera quem está enviando esta venda terminar. */
export const waitForSaleIdle = (id: string) => withSaleLock(id, async () => undefined);

export const salesOutbox = {
  async list(): Promise<PendingSale[]> {
    const all = await entries<string, PendingSale>(salesStore);
    return all.map(([, value]) => value).sort((a, b) => a.payload.occurredAt.localeCompare(b.payload.occurredAt));
  },
  get: (id: string) => get<PendingSale>(id, salesStore),
  add: (sale: PendingSale) => set(sale.id, sale, salesStore),
  remove: (id: string) => del(id, salesStore),
  async update(id: string, patch: Partial<PendingSale>) {
    const current = await get<PendingSale>(id, salesStore);
    if (current) await set(id, { ...current, ...patch }, salesStore);
  },
  async markError(id: string, error: string) {
    const current = await get<PendingSale>(id, salesStore);
    if (current) await set(id, { ...current, error }, salesStore);
  },
};

export type SoldKitComponent = Pick<Product['components'][number], 'productId' | 'quantity'>;

export type CatalogItem = Pick<
  Product,
  'id' | 'name' | 'sku' | 'barcode' | 'unit' | 'currentStock' | 'status' | 'salePrice'
> &
  Partial<Pick<Product, 'scaleCode' | 'isKit'>> & { components?: SoldKitComponent[] };

const CATALOG_KEY = 'products';

export const catalog = {
  save: (items: CatalogItem[]) => set(CATALOG_KEY, items, catalogStore),
  all: async () => (await get<CatalogItem[]>(CATALOG_KEY, catalogStore)) ?? [],
  async findByCode(code: string) {
    const normalized = code.trim().toUpperCase();
    return (await this.all()).find((p) => p.barcode === code.trim() || p.sku === normalized);
  },
  async findByScaleCode(scaleCode: string) {
    return (await this.all()).find((p) => p.scaleCode === scaleCode);
  },
  async search(term: string, limit = 8) {
    const query = term.trim().toLowerCase();
    return (await this.all())
      .filter((p) => p.name.toLowerCase().includes(query) || p.sku.toLowerCase().includes(query) || p.barcode === term)
      .slice(0, limit);
  },
};

export type CachedCustomer = Pick<Customer, 'id' | 'name' | 'document' | 'phone'>;

const CUSTOMERS_KEY = 'customers';

export const customersCache = {
  save: (ownerId: string, items: CachedCustomer[]) => set(CUSTOMERS_KEY, { ownerId, items }, catalogStore),
  clear: () => del(CUSTOMERS_KEY, catalogStore),
  async search(ownerId: string, term: string, limit = 8): Promise<CachedCustomer[]> {
    const cached = await get<{ ownerId: string; items: CachedCustomer[] }>(CUSTOMERS_KEY, catalogStore);
    if (cached?.ownerId !== ownerId) return [];
    const query = term.trim().toLowerCase();
    const digits = term.replace(/\D/g, '');
    return cached.items
      .filter(
        (c) =>
          c.name.toLowerCase().includes(query) ||
          (digits.length >= 3 && (c.document?.startsWith(digits) || c.phone?.includes(digits))),
      )
      .slice(0, limit);
  },
};
