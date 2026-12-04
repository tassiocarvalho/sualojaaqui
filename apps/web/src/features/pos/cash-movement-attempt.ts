/**
 * Sangria ou suprimento em envio, guardado no aparelho ANTES de ir ao servidor. Se a resposta se
 * perder (rede caiu, tempo esgotado, programa fechado), o caixa reenvia o MESMO lançamento (mesmo id)
 * e o servidor devolve o que já tinha gravado: a gaveta não muda duas vezes. Só sai daqui quando o
 * servidor confirma o lançamento, recusa (nada foi gravado) ou aceita a desistência.
 */
import type { CashMovementType } from '@/lib/types';

export interface CashMovementAttempt {
  id: string;
  type: CashMovementType;
  amount: number;
  reason: string;
}

const key = (sessionId: string) => `pdv:cash-movement:${sessionId}`;

export function loadAttempt(sessionId: string): CashMovementAttempt | null {
  try {
    const raw = localStorage.getItem(key(sessionId));
    const parsed = raw ? (JSON.parse(raw) as CashMovementAttempt) : null;
    return parsed?.id && (parsed.type === 'WITHDRAWAL' || parsed.type === 'SUPPLY') && parsed.amount > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** Grava antes do envio. Sem armazenamento não há como garantir o reenvio: quem chama não envia. */
export function saveAttempt(sessionId: string, attempt: CashMovementAttempt) {
  localStorage.setItem(key(sessionId), JSON.stringify(attempt));
}

export function clearAttempt(sessionId: string) {
  try {
    localStorage.removeItem(key(sessionId));
  } catch {
    /* sem armazenamento: nada guardado */
  }
}

/** A resposta confirma ESTE lançamento (e não um corpo vazio ou a página de um proxy). */
export const confirmsAttempt = (response: unknown, attempt: CashMovementAttempt) =>
  typeof response === 'object' && response !== null && (response as { id?: unknown }).id === attempt.id;
