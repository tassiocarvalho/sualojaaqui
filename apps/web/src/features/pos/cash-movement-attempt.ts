/**
 * Sangria ou suprimento em envio, guardado no aparelho ANTES de ir ao servidor. Se a resposta se
 * perder (rede caiu, tempo esgotado, programa fechado), o caixa reenvia o MESMO lançamento (mesmo id)
 * e o servidor devolve o que já tinha gravado: a gaveta não muda duas vezes. Só sai daqui quando o
 * servidor confirma o lançamento, recusa (nada foi gravado) ou aceita a desistência.
 */
import { useEffect, useState } from 'react';
import type { CashMovementType } from '@/lib/types';

export interface CashMovementAttempt {
  id: string;
  type: CashMovementType;
  amount: number;
  reason: string;
}

const key = (sessionId: string) => `pdv:cash-movement:${sessionId}`;
/** Avisa as telas desta aba (as outras abas recebem o evento "storage" do próprio navegador). */
const CHANGED = 'pdv:cash-movement-attempt';
const notify = () => window.dispatchEvent(new Event(CHANGED));

export function loadAttempt(sessionId: string): CashMovementAttempt | null {
  try {
    const raw = localStorage.getItem(key(sessionId));
    const parsed = raw ? (JSON.parse(raw) as CashMovementAttempt) : null;
    return parsed?.id && (parsed.type === 'WITHDRAWAL' || parsed.type === 'SUPPLY') && parsed.amount > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** Outro lançamento deste caixa está sem confirmação (em outra aba): ele é resolvido antes de um novo. */
export class AttemptPendingError extends Error {
  constructor(readonly pending: CashMovementAttempt) {
    super('Há outro lançamento deste caixa sem confirmação do servidor: resolva-o antes de lançar um novo.');
    this.name = 'AttemptPendingError';
  }
}

/**
 * Grava antes do envio. Sem armazenamento não há como garantir o reenvio: quem chama não envia. Nunca
 * troca um lançamento sem confirmação por outro (duas abas no mesmo caixa): o primeiro ficaria sem dono.
 */
export function saveAttempt(sessionId: string, attempt: CashMovementAttempt) {
  const current = loadAttempt(sessionId);
  if (current && current.id !== attempt.id) throw new AttemptPendingError(current);
  localStorage.setItem(key(sessionId), JSON.stringify(attempt));
  notify();
}

/** Tira do aparelho só ESTE lançamento (o guardado pode ser outro, de outra aba). */
export function clearAttempt(sessionId: string, id: string) {
  try {
    if (loadAttempt(sessionId)?.id === id) localStorage.removeItem(key(sessionId));
  } catch {
    /* sem armazenamento: nada guardado */
  }
  notify();
}

/**
 * O lançamento sem confirmação deste caixa, atualizado quando ele muda nesta ou em outra aba. O
 * fechamento do turno espera ele ser resolvido: senão a gaveta seria conferida sem ele (ou com ele em
 * dobro, se o servidor tinha gravado e o operador lançasse de novo).
 */
export function usePendingAttempt(sessionId: string | undefined) {
  const [attempt, setAttempt] = useState(() => (sessionId ? loadAttempt(sessionId) : null));
  useEffect(() => {
    const refresh = () => setAttempt(sessionId ? loadAttempt(sessionId) : null);
    refresh();
    window.addEventListener(CHANGED, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(CHANGED, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [sessionId]);
  return attempt;
}

/** A resposta confirma ESTE lançamento (e não um corpo vazio ou a página de um proxy). */
export const confirmsAttempt = (response: unknown, attempt: CashMovementAttempt) =>
  typeof response === 'object' && response !== null && (response as { id?: unknown }).id === attempt.id;
