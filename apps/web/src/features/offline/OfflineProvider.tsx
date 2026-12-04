import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { ApiError, errorMessage, http, isCanceled, isNetworkError, outcomeUnknown } from '@/lib/api';
import { formatMoney } from '@/lib/format';
import type { Product, Sale } from '@/lib/types';
import { useAuth } from '../auth/AuthProvider';
import type { DiscardResult } from './discard-result';
import { downloadAll } from './download-all';
import {
  catalog,
  confirmsMovement,
  outbox,
  saleConfirmation,
  salesOutbox,
  UnconfirmedResponseError,
  withQueueLock,
  withSaleLock,
  type PendingMovement,
  type PendingSale,
} from './offline-store';

/** Venda do balcão: gravada pelo servidor (duplicated: o envio anterior já tinha chegado) ou na fila. */
export type SubmitResult = { outcome: 'recorded'; sale: Sale; duplicated: boolean } | { outcome: 'queued' };
export type ReconcileResult = { outcome: 'recorded'; sale: Sale; duplicated: boolean } | { outcome: 'gone' } | { outcome: 'busy' };

/**
 * O cupom já foi entregue ao envio (em outra aba, ou antes de o sistema fechar) e está guardado no
 * aparelho: a venda gravada ali não é trocada por outra com o mesmo id.
 */
export class SaleAlreadySubmittedError extends Error {
  constructor() {
    super('Este cupom já foi finalizado (em outra aba ou antes de o sistema fechar). Ele está guardado neste computador e é conferido com o servidor.');
    this.name = 'SaleAlreadySubmittedError';
  }
}

/** Não foi possível gravar a venda no aparelho antes do envio: ela não é enviada (não haveria como retomá-la). */
export class LocalSaveError extends Error {
  constructor() {
    super('Não foi possível guardar a venda neste aparelho antes de enviar. Confira o armazenamento e tente de novo.');
    this.name = 'LocalSaveError';
  }
}

/**
 * Venda gravada antes do envio do balcão ainda dentro do tempo de espera: não aparece como "aguardando
 * envio" (o operador está vendo o envio acontecer). Passado esse tempo, é envio interrompido.
 */
const SENDING_GRACE_MS = 30_000;
const visibleSales = (sales: PendingSale[]) =>
  sales.filter((sale) => sale.state !== 'sending' || !sale.attemptedAt || Date.now() - Date.parse(sale.attemptedAt) > SENDING_GRACE_MS);

/** Avisa o resultado de uma venda cujo envio foi interrompido (o programa fechou no meio). */
function announceRecovered(sale: Sale, duplicated: boolean, total: number) {
  if (duplicated) {
    toast.info(`A venda nº ${sale.number} já estava registrada no servidor`, {
      description: `O sistema fechou durante o envio, mas a venda de ${formatMoney(total)} tinha chegado. Nada foi lançado em dobro.`,
      duration: Infinity,
    });
  } else {
    toast.success(`Venda de ${formatMoney(total)} registrada agora (nº ${sale.number})`, {
      description: 'O sistema fechou durante o envio e ela não tinha chegado ao servidor. A mesma venda foi enviada de novo.',
      duration: Infinity,
    });
  }
}

interface OfflineContextValue {
  online: boolean;
  pending: PendingMovement[];
  /** Vendas do caixa feitas sem internet, aguardando envio (sem as que acabaram de ir para o envio do balcão). */
  pendingSales: PendingSale[];
  /** Todas as vendas guardadas no aparelho, inclusive as que estão sendo enviadas agora: o fechamento do turno espera todas. */
  queuedSales: PendingSale[];
  syncing: boolean;
  enqueue: (movement: PendingMovement) => Promise<void>;
  /**
   * Venda finalizada no balcão: gravada no aparelho ANTES do envio. Confirmada pelo servidor, sai da fila;
   * sem resposta, fica na fila (o reenvio com o mesmo id não duplica); recusada, sai e o erro sobe.
   */
  submitSale: (sale: PendingSale, options: { headers?: Record<string, string>; timeoutMs: number }) => Promise<SubmitResult>;
  /** Registra uma venda recusada com a autorização do gerente (conciliação, fica na auditoria). */
  reconcileSale: (id: string, extra?: { kitResolutions?: { index: number; components: { productId: string; quantity: number }[] }[] }) => Promise<ReconcileResult>;
  /** retryFailed: tenta de novo também o que deu erro antes (envio pedido pelo usuário). */
  sync: (options?: { retryFailed?: boolean; confirmLegacyOperator?: boolean }) => Promise<void>;
  /** Descarta da fila depois de conferir no servidor se o registro já foi gravado (ver discard-result.ts). */
  discard: (id: string) => Promise<DiscardResult>;
  discardSale: (id: string) => Promise<DiscardResult>;
  /** Atualiza a cópia local dos produtos (preços e saldos) usada sem internet. */
  refreshCatalog: () => Promise<void>;
}

const OfflineContext = createContext<OfflineContextValue | null>(null);

/**
 * Recusas que dependem da sessão (login expirado, termo de uso pendente, senha provisória), não da venda:
 * a fila espera e tenta de novo depois do login, em vez de marcar a venda com erro.
 */
const isPendingAccountStep = (error: unknown) =>
  error instanceof ApiError &&
  (error.status === 401 || error.code === 'TERMS_ACCEPTANCE_REQUIRED' || error.code === 'PASSWORD_CHANGE_REQUIRED');
const SYNC_INTERVAL_MS = 30_000;

/**
 * Falhas que passam sozinhas: sem rede, tempo esgotado, servidor ocupado (429) ou com problema (5xx).
 * Não são culpa do registro: ele continua na fila, sem marca de erro, para o próximo ciclo.
 */
const isTransient = (error: unknown) =>
  isNetworkError(error) || (error instanceof ApiError && (error.status === 408 || error.status === 429 || error.status >= 500));

type PendingJob =
  | { kind: 'sale'; id: string; occurredAt: string; error?: string; sale: PendingSale }
  | { kind: 'movement'; id: string; occurredAt: string; error?: string; item: PendingMovement };

function jobResources(job: PendingJob) {
  if (job.kind === 'movement') return [job.item.payload.productId];
  const { items, customerId, payments } = job.sale.payload;
  return [
    ...items.flatMap((item) => [item.productId, ...(item.kitComponents ?? []).map((component) => component.productId)]),
    ...(customerId ? [customerId] : []),
    ...payments.flatMap((payment) => payment.storeCreditId ? [payment.storeCreditId] : []),
  ];
}

/** Vendas e movimentações juntas, da mais antiga para a mais nova. */
async function pendingJobs(): Promise<PendingJob[]> {
  const [sales, movements] = await Promise.all([salesOutbox.list(), outbox.list()]);
  return [
    ...sales.map((sale) => ({ kind: 'sale' as const, id: sale.id, occurredAt: sale.payload.occurredAt, error: sale.error, sale })),
    ...movements.map((item) => ({ kind: 'movement' as const, id: item.id, occurredAt: item.payload.occurredAt, error: item.error, item })),
  ].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
}

/** Baixa o catálogo completo de produtos para consulta offline. */
async function refreshCatalogFromApi() {
  const items = await downloadAll<Product>('/products');
  const fresh = items.map(({ id, name, sku, barcode, unit, currentStock, status, salePrice, scaleCode, isKit, components }) => ({
    id, name, sku, barcode, unit, currentStock, status, salePrice, scaleCode, isKit,
    components: components.map(({ productId, quantity }) => ({ productId, quantity })),
  }));
  await catalog.save(fresh);
}

/**
 * Mantém o estado de conexão, envia a fila de movimentações registradas offline
 * e atualiza o catálogo local de produtos.
 */
export function OfflineProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [online, setOnline] = useState(navigator.onLine);
  const [pending, setPending] = useState<PendingMovement[]>([]);
  const [pendingSales, setPendingSales] = useState<PendingSale[]>([]);
  const [queuedSales, setQueuedSales] = useState<PendingSale[]>([]);
  const [syncing, setSyncing] = useState(false);
  const syncingRef = useRef(false);
  const channel = useRef<BroadcastChannel | null>(null);

  const reload = useCallback(async () => {
    const [movements, sales] = await Promise.all([outbox.list(), salesOutbox.list()]);
    setPending(movements);
    setPendingSales(visibleSales(sales));
    setQueuedSales(sales);
  }, []);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const updates = new BroadcastChannel('sualojaaqui-offline-queue');
    channel.current = updates;
    updates.onmessage = () => void reload().catch(() => undefined);
    return () => {
      channel.current = null;
      updates.close();
    };
  }, [reload]);

  const sync = useCallback(async ({
    retryFailed = false, confirmLegacyOperator = false,
  }: { retryFailed?: boolean; confirmLegacyOperator?: boolean } = {}) => {
    // Só envia com a conta liberada (termo aceito e senha definitiva).
    if (syncingRef.current || !user || user.mustChangePassword || !user.termsAccepted) return;
    syncingRef.current = true;
    setSyncing(true);
    let sent = 0;
    let salesSent = 0;
    try {
      const acquired = await withQueueLock(async () => {
        const blocked = new Set<string>();
        for (const job of await pendingJobs()) {
          const resources = jobResources(job);
          const record = job.kind === 'sale' ? job.sale : job.item;
          const hasProof = job.kind === 'sale' && Boolean(job.sale.payload.operatorToken);
          const wrongOperator = !hasProof && record.operatorId && record.operatorId !== user.id;
          const needsConfirmation = !hasProof && !record.operatorId && !confirmLegacyOperator;
          if (wrongOperator || needsConfirmation || (job.error && !retryFailed) || resources.some((id) => blocked.has(id))) {
            resources.forEach((id) => blocked.add(id));
            continue;
          }
          const store = job.kind === 'sale' ? salesOutbox : outbox;
          const expectedOperatorId = record.operatorId ?? user.id;
          try {
            if (job.kind === 'sale') {
              // Uma venda por vez: se o balcão está enviando esta mesma venda agora, a fila pula.
              const attempt = await withSaleLock(job.id, async () => {
                // Relida já com a trava: o envio do balcão pode ter terminado (e tirado a venda da fila).
                const current = await salesOutbox.get(job.id);
                if (!current) return null;
                const response = await http.post('/sales', {
                  ...current.payload,
                  offline: true,
                  expectedOperatorId: current.operatorId ?? (hasProof ? undefined : user.id),
                }, {
                  silent: !retryFailed || expectedOperatorId !== user.id,
                  headers: current.authorizationToken ? { 'X-Supervisor-Token': current.authorizationToken } : undefined,
                });
                // Só sai da fila com a confirmação desta venda (mesmo id, com número).
                const confirmed = saleConfirmation(response, job.id);
                if (!confirmed) throw new UnconfirmedResponseError();
                await salesOutbox.remove(job.id);
                return { ...confirmed, interrupted: current.state === 'sending', total: current.total };
              }, { ifAvailable: true });
              if (!attempt.acquired) {
                resources.forEach((id) => blocked.add(id));
                continue;
              }
              if (attempt.value) {
                salesSent++;
                if (attempt.value.interrupted) announceRecovered(attempt.value.sale, attempt.value.duplicated, attempt.value.total);
              }
            } else {
              const response = await http.post(`/stock/${job.item.kind}`, { ...job.item.payload, expectedOperatorId }, { silent: !retryFailed });
              if (!confirmsMovement(response, job.id)) throw new UnconfirmedResponseError();
              await store.remove(job.id);
              sent++;
            }
            channel.current?.postMessage(null);
          } catch (error) {
            // Falhas de conexão, limite ou sessão afetam toda a fila.
            if (isNetworkError(error) || isPendingAccountStep(error) || (error instanceof ApiError && error.status === 429)) break;
            resources.forEach((id) => blocked.add(id));
            if (!isTransient(error) && !isCanceled(error)) {
              await store.markError(job.id, errorMessage(error));
              channel.current?.postMessage(null);
            }
          }
        }
      });
      if (!acquired && retryFailed) toast.info('O envio já está em andamento em outra aba.');
    } catch (error) {
      toast.error('Não foi possível acessar a fila local', { description: errorMessage(error) });
    } finally {
      syncingRef.current = false;
      setSyncing(false);
      await reload().catch(() => undefined);
    }
    if (salesSent > 0) toast.success(`${salesSent} venda(s) feita(s) sem internet foram enviadas`);
    if (sent > 0) toast.success(`${sent} movimentação(ões) registrada(s) offline foram enviadas`);
    if (sent + salesSent > 0) void queryClient.invalidateQueries();
  }, [user, reload, queryClient]);

  useEffect(() => {
    const goOnline = () => {
      setOnline(true);
      void sync();
    };
    const goOffline = () => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, [sync]);

  useEffect(() => {
    if (!user) return;
    void sync();
    if (user.permissions.includes('product:read')) void refreshCatalogFromApi().catch(() => undefined);

    const timer = setInterval(() => {
      if (navigator.onLine) void sync();
    }, SYNC_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [user, reload, sync]);

  const enqueue = useCallback(
    async (movement: PendingMovement) => {
      await outbox.add(movement);
      channel.current?.postMessage(null);
      await reload().catch(() => undefined);
    },
    [reload],
  );

  const submitSale = useCallback(
    async (sale: PendingSale, { headers, timeoutMs }: { headers?: Record<string, string>; timeoutMs: number }): Promise<SubmitResult> => {
      // A trava vem antes da gravação: a fila nunca vê esta venda "em envio" sem o balcão segurando a trava
      // (a não ser que o programa feche no meio, e aí a fila retoma o mesmo envio).
      const attempt = await withSaleLock(sale.id, async (): Promise<SubmitResult> => {
        // A venda guardada no aparelho não muda: um cupom já entregue ao envio não é trocado por outro.
        let existing: PendingSale | undefined;
        try {
          existing = await salesOutbox.get(sale.id);
          if (!existing) await salesOutbox.add({ ...sale, state: 'sending', attemptedAt: new Date().toISOString(), error: undefined });
        } catch {
          throw new LocalSaveError();
        }
        if (existing) throw new SaleAlreadySubmittedError();
        // As outras abas passam a contar esta venda (o fechamento do turno espera por ela).
        channel.current?.postMessage(null);
        void reload().catch(() => undefined);
        try {
          // Online quem vende é quem está logado: o comprovante do operador só vai no envio da fila.
          const { operatorToken: _proof, ...body } = sale.payload;
          const confirmed = saleConfirmation(await http.post('/sales', body, { headers, timeoutMs }), sale.id);
          if (!confirmed) throw new UnconfirmedResponseError();
          // Se a remoção falhar, a fila reenvia, o servidor responde "já registrada" e ela sai.
          await salesOutbox.remove(sale.id).catch(() => undefined);
          return { outcome: 'recorded', ...confirmed };
        } catch (error) {
          if (outcomeUnknown(error)) {
            // Sem resposta (ou resposta sem confirmação): a venda fica na fila e o reenvio não duplica.
            await salesOutbox.update(sale.id, { state: 'queued' }).catch(() => undefined);
            return { outcome: 'queued' };
          }
          // Recusa definitiva com o cliente no balcão: nada foi gravado, e o cupom continua na tela.
          await salesOutbox.remove(sale.id).catch(() => undefined);
          throw error;
        }
      });
      channel.current?.postMessage(null);
      await reload().catch(() => undefined);
      if (!attempt.acquired) throw new LocalSaveError();
      return attempt.value;
    },
    [reload],
  );

  /**
   * Conciliação: a venda da fila foi recusada pelo servidor (comprovante do operador vencido, cliente
   * apagado, kit alterado...), mas aconteceu e foi paga. Reenvia com a autorização do gerente (quem não
   * tem a permissão vê o pedido de PIN); os ajustes ficam na auditoria. Sai da fila só com a confirmação.
   */
  const reconcileSale = useCallback(
    async (id: string, extra: { kitResolutions?: { index: number; components: { productId: string; quantity: number }[] }[] } = {}): Promise<ReconcileResult> => {
      if (syncingRef.current) return { outcome: 'busy' };
      let result: ReconcileResult = { outcome: 'busy' };
      try {
        const acquired = await withQueueLock(async () => {
          const attempt = await withSaleLock(id, async (): Promise<ReconcileResult> => {
            const current = await salesOutbox.get(id);
            if (!current) return { outcome: 'gone' };
            try {
              const response = await http.post('/sales', {
                ...current.payload,
                offline: true,
                reconcile: true,
                reconcileReason: current.error?.slice(0, 300),
                expectedOperatorId: current.operatorId,
                ...(extra.kitResolutions?.length && { kitResolutions: extra.kitResolutions }),
              }, { headers: current.authorizationToken ? { 'X-Supervisor-Token': current.authorizationToken } : undefined });
              const confirmed = saleConfirmation(response, id);
              if (!confirmed) throw new UnconfirmedResponseError();
              await salesOutbox.remove(id);
              return { outcome: 'recorded', ...confirmed };
            } catch (error) {
              // Recusada de novo: o motivo novo fica na fila (a venda continua lá).
              if (!outcomeUnknown(error) && !isCanceled(error)) await salesOutbox.markError(id, errorMessage(error));
              throw error;
            }
          }, { ifAvailable: true });
          if (attempt.acquired) result = attempt.value;
        });
        return acquired ? result : { outcome: 'busy' };
      } finally {
        channel.current?.postMessage(null);
        await reload().catch(() => undefined);
        // `result` é preenchido dentro das travas (o TypeScript não acompanha a atribuição no callback).
        if ((result as ReconcileResult).outcome === 'recorded') void queryClient.invalidateQueries();
      }
    },
    [reload, queryClient],
  );

  /**
   * Descarta um registro da fila. Durante o envio (nesta ou em outra aba), nada é descartado. O descarte
   * passa pelo servidor: se o registro já foi gravado (um envio que ficou sem resposta chegou lá), ele
   * avisa e nada se perde; senão, o servidor passa a recusar esse envio se ele chegar depois. Sem
   * conexão não há como fazer isso, e o descarte espera a internet voltar.
   */
  const discardFrom = useCallback(
    async (store: typeof salesOutbox | typeof outbox, id: string, discardPath: string, kind: 'sale' | 'movement'): Promise<DiscardResult> => {
      if (syncingRef.current) return { outcome: 'busy' };
      let result: DiscardResult = { outcome: 'busy' };
      const discardNow = async () => {
        let status: unknown;
        try {
          status = await http.post(discardPath);
        } catch (error) {
          if (isNetworkError(error)) {
            result = { outcome: 'offline' };
            return;
          }
          throw error;
        }
        // Só tira da fila com a resposta do servidor dizendo se o registro existia.
        const { recorded, number } = (typeof status === 'object' && status !== null ? status : {}) as { recorded?: unknown; number?: unknown };
        if (typeof recorded !== 'boolean') {
          result = { outcome: 'unconfirmed' };
          return;
        }
        await store.remove(id);
        channel.current?.postMessage(null);
        await reload();
        result = recorded ? { outcome: 'recorded', number: typeof number === 'number' ? number : null } : { outcome: 'discarded' };
      };
      const acquired = await withQueueLock(async () => {
        // Venda: nunca descarta enquanto o balcão (ou outra aba) envia esta mesma venda.
        if (kind === 'sale') {
          const attempt = await withSaleLock(id, discardNow, { ifAvailable: true });
          if (!attempt.acquired) result = { outcome: 'busy' };
        } else {
          await discardNow();
        }
      });
      return acquired ? result : { outcome: 'busy' };
    },
    [reload],
  );

  const discardSale = useCallback((id: string) => discardFrom(salesOutbox, id, `/sales/${id}/discard`, 'sale'), [discardFrom]);
  const discard = useCallback((id: string) => discardFrom(outbox, id, `/stock/movements/${id}/discard`, 'movement'), [discardFrom]);

  const refreshCatalog = useCallback(() => refreshCatalogFromApi(), []);

  const value = useMemo(
    () => ({ online, pending, pendingSales, queuedSales, syncing, enqueue, submitSale, reconcileSale, sync, discard, discardSale, refreshCatalog }),
    [online, pending, pendingSales, queuedSales, syncing, enqueue, submitSale, reconcileSale, sync, discard, discardSale, refreshCatalog],
  );
  return <OfflineContext.Provider value={value}>{children}</OfflineContext.Provider>;
}

export function useOffline() {
  const context = useContext(OfflineContext);
  if (!context) throw new Error('useOffline deve ser usado dentro de <OfflineProvider>');
  return context;
}
