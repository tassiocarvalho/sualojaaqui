/**
 * Estado da venda em andamento no caixa (carrinho) — reducer puro.
 * Fica salvo no aparelho: se a página recarregar ou o PC travar, a venda não se perde.
 */
import { uuid } from '@/lib/format';
import type { Discount, Unit } from '@/lib/types';
import type { SoldKitComponent } from '../offline/offline-store';

export interface CartItem {
  key: string;
  productId: string;
  name: string;
  sku: string;
  barcode: string | null;
  unit: Unit;
  unitPrice: number;
  quantity: number;
  discount: Discount | null;
  kitComponents?: SoldKitComponent[];
  /**
   * Valor impresso na etiqueta da balança (modo preço): é o que o cliente paga pelo item, mesmo
   * quando o peso em 3 casas não dá exatamente esse valor. Some se a quantidade for alterada.
   */
  labelPrice?: number;
}

export interface RemovedItem {
  productId: string;
  name: string;
  quantity: number;
  at: string;
}

export interface CartState {
  /** Id da venda, gerado já na abertura do cupom (garante idempotência no envio). */
  saleId: string;
  items: CartItem[];
  orderDiscount: Discount | null;
  /** Itens cancelados antes de finalizar — vão para a auditoria junto com a venda. */
  removed: RemovedItem[];
  selectedKey: string | null;
  /** Autorização de desconto do supervisor, presa a esta venda. */
  authorization: { token: string; supervisor: string } | null;
  /** Cliente identificado e/ou CPF/CNPJ na nota. */
  customer: { id: string; name: string; document: string | null } | null;
  customerDocument: string | null;
  /**
   * Quando o cupom foi entregue ao envio (pagamento confirmado). Até a resposta do servidor, o cupom não
   * muda: nem nesta aba, nem nas outras, que leem o mesmo cupom guardado no aparelho.
   */
  sending: string | null;
}

export type CartProduct = Pick<CartItem, 'productId' | 'name' | 'sku' | 'barcode' | 'unit' | 'unitPrice' | 'kitComponents'>;

export type CartAction =
  | { type: 'add'; product: CartProduct; quantity: number; labelPrice?: number }
  | { type: 'setQuantity'; key: string; quantity: number }
  | { type: 'remove'; key: string }
  | { type: 'select'; key: string | null }
  | { type: 'moveSelection'; delta: number }
  | { type: 'itemDiscount'; key: string; discount: Discount | null }
  | { type: 'orderDiscount'; discount: Discount | null }
  | { type: 'authorize'; token: string; supervisor: string }
  | { type: 'customer'; customer: CartState['customer']; document: string | null }
  | { type: 'reset' }
  /** Libera o cupom de uma venda já finalizada (só se ele ainda for o dessa venda). */
  | { type: 'resetSale'; saleId: string }
  /** Pagamento confirmado: o cupom vai para o envio e trava. */
  | { type: 'lockForSending'; at: string }
  /** Envio recusado (nada foi gravado): o cupom volta a ser editável. */
  | { type: 'unlock' }
  /** O cupom guardado mudou em outra aba (ou fora desta tela): passa a valer o guardado. */
  | { type: 'replace'; state: CartState };

export const emptyCart = (): CartState => ({
  saleId: uuid(),
  items: [],
  orderDiscount: null,
  removed: [],
  selectedKey: null,
  authorization: null,
  customer: null,
  customerDocument: null,
  sending: null,
});

const roundQuantity = (value: number) => Math.round(value * 1000) / 1000;

/** Produto vendido por peso/volume: cada pesagem é uma linha separada. */
const isWeighed = (unit: Unit) => ['KG', 'G', 'L', 'ML', 'M'].includes(unit);

/** O que muda o conteúdo do cupom: nada disso vale com o cupom no envio. */
const EDITS = new Set<CartAction['type']>(['add', 'setQuantity', 'remove', 'itemDiscount', 'orderDiscount', 'authorize', 'customer']);

export function cartReducer(state: CartState, action: CartAction): CartState {
  if (state.sending && EDITS.has(action.type)) return state;
  switch (action.type) {
    case 'add': {
      const { product, quantity, labelPrice } = action;
      // Cada etiqueta da balança é uma linha: o valor dela vale só para aquele peso.
      const same = !isWeighed(product.unit) && labelPrice === undefined
        ? state.items.find((i) => i.productId === product.productId && !i.discount && i.labelPrice === undefined &&
          i.unitPrice === product.unitPrice && JSON.stringify(i.kitComponents) === JSON.stringify(product.kitComponents))
        : undefined;
      if (same) {
        return {
          ...state,
          items: state.items.map((i) => (i === same ? { ...i, quantity: roundQuantity(i.quantity + quantity) } : i)),
          selectedKey: same.key,
        };
      }
      const item: CartItem = {
        ...product, key: uuid(), quantity: roundQuantity(quantity), discount: null,
        ...(labelPrice !== undefined && { labelPrice }),
      };
      return { ...state, items: [...state.items, item], selectedKey: item.key };
    }
    case 'setQuantity': {
      const current = state.items.find((i) => i.key === action.key);
      if (!current) return state;
      const quantity = roundQuantity(action.quantity);
      // Diminuir a quantidade também é um cancelamento parcial: fica registrado.
      const removed =
        quantity < current.quantity
          ? [...state.removed, { productId: current.productId, name: current.name, quantity: roundQuantity(current.quantity - quantity), at: new Date().toISOString() }]
          : state.removed;
      // Quantidade alterada à mão: a etiqueta não vale mais (o item passa a preço × quantidade).
      return {
        ...state,
        removed,
        items: state.items.map((i) => (i.key === action.key && quantity !== i.quantity ? { ...i, quantity, labelPrice: undefined } : i)),
      };
    }
    case 'remove': {
      const index = state.items.findIndex((i) => i.key === action.key);
      if (index < 0) return state;
      const item = state.items[index];
      const items = state.items.filter((i) => i.key !== action.key);
      const next = items[Math.min(index, items.length - 1)];
      return {
        ...state,
        items,
        selectedKey: next?.key ?? null,
        removed: [...state.removed, { productId: item.productId, name: item.name, quantity: item.quantity, at: new Date().toISOString() }],
      };
    }
    case 'select':
      return { ...state, selectedKey: action.key };
    case 'moveSelection': {
      if (state.items.length === 0) return state;
      const index = state.items.findIndex((i) => i.key === state.selectedKey);
      const nextIndex = Math.min(Math.max((index < 0 ? state.items.length : index) + action.delta, 0), state.items.length - 1);
      return { ...state, selectedKey: state.items[nextIndex].key };
    }
    case 'itemDiscount':
      return { ...state, items: state.items.map((i) => (i.key === action.key ? { ...i, discount: action.discount } : i)) };
    case 'orderDiscount':
      return { ...state, orderDiscount: action.discount };
    case 'authorize':
      return { ...state, authorization: { token: action.token, supervisor: action.supervisor } };
    case 'customer':
      return { ...state, customer: action.customer, customerDocument: action.document };
    case 'reset':
      return emptyCart();
    case 'resetSale':
      return state.saleId === action.saleId ? emptyCart() : state;
    case 'lockForSending':
      return state.items.length > 0 ? { ...state, sending: action.at } : state;
    case 'unlock':
      return state.sending ? { ...state, sending: null } : state;
    case 'replace':
      return action.state;
  }
}

const cartKey = (terminal: string) => `pdv:cart:${terminal}`;

export function loadCart(terminal: string): CartState {
  try {
    const raw = localStorage.getItem(cartKey(terminal));
    if (raw) {
      const parsed = JSON.parse(raw) as CartState;
      if (parsed?.saleId && Array.isArray(parsed.items)) return { ...emptyCart(), ...parsed };
    }
  } catch {
    /* carrinho corrompido ou sem armazenamento: começa vazio */
  }
  return emptyCart();
}

/** Avisa esta aba que o cupom guardado mudou fora da tela do caixa (as outras recebem o evento "storage"). */
export const CART_CHANGED = 'pdv:cart-changed';

/**
 * Muda o cupom guardado, se ele ainda for o desta venda. Usado quando a resposta do envio chega depois
 * de a tela do caixa ter sido fechada ou aberta de novo: o cupom guardado é a fonte da verdade.
 */
export function updateStoredCart(terminal: string, saleId: string, change: (cart: CartState) => CartState) {
  const stored = loadCart(terminal);
  if (stored.saleId !== saleId) return;
  saveCart(terminal, change(stored));
  window.dispatchEvent(new CustomEvent(CART_CHANGED, { detail: terminal }));
}

export function saveCart(terminal: string, cart: CartState) {
  try {
    if (cart.items.length === 0 && cart.removed.length === 0) localStorage.removeItem(cartKey(terminal));
    else localStorage.setItem(cartKey(terminal), JSON.stringify(cart));
  } catch {
    /* sem armazenamento: a venda só não sobrevive a um recarregamento */
  }
}
