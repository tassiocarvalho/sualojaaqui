import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { ApiError, errorMessage, http, isCanceled, isNetworkError } from '@/lib/api';
import type { Product } from '@/lib/types';
import { useAuth } from '../auth/AuthProvider';
import type { DiscardResult } from './discard-result';
import { downloadAll } from './download-all';
import { catalog, outbox, salesOutbox, withQueueLock, type PendingMovement, type PendingSale } from './offline-store';

interface OfflineContextValue {
  online: boolean;
  pending: PendingMovement[];
  /** Vendas do caixa feitas sem internet, aguardando envio. */
  pendingSales: PendingSale[];
  syncing: boolean;
  enqueue: (movement: PendingMovement) => Promise<void>;
  enqueueSale: (sale: PendingSale) => Promise<void>;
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
  const [syncing, setSyncing] = useState(false);
  const syncingRef = useRef(false);
  const channel = useRef<BroadcastChannel | null>(null);

  const reload = useCallback(async () => {
    const [movements, sales] = await Promise.all([outbox.list(), salesOutbox.list()]);
    setPending(movements);
    setPendingSales(sales);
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
              await http.post('/sales', {
                ...job.sale.payload,
                offline: true,
                expectedOperatorId: record.operatorId ?? (hasProof ? undefined : user.id),
              }, {
                silent: !retryFailed || expectedOperatorId !== user.id,
                headers: job.sale.authorizationToken ? { 'X-Supervisor-Token': job.sale.authorizationToken } : undefined,
              });
              salesSent++;
            } else {
              await http.post(`/stock/${job.item.kind}`, { ...job.item.payload, expectedOperatorId }, { silent: !retryFailed });
              sent++;
            }
            await store.remove(job.id);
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

  const enqueueSale = useCallback(
    async (sale: PendingSale) => {
      await salesOutbox.add(sale);
      channel.current?.postMessage(null);
      await reload().catch(() => undefined);
    },
    [reload],
  );

  /**
   * Descarta um registro da fila. Durante o envio (nesta ou em outra aba), nada é descartado. O descarte
   * passa pelo servidor: se o registro já foi gravado (um envio que ficou sem resposta chegou lá), ele
   * avisa e nada se perde; senão, o servidor passa a recusar esse envio se ele chegar depois. Sem
   * conexão não há como fazer isso, e o descarte espera a internet voltar.
   */
  const discardFrom = useCallback(
    async (store: typeof salesOutbox | typeof outbox, id: string, discardPath: string): Promise<DiscardResult> => {
      if (syncingRef.current) return { outcome: 'busy' };
      let result: DiscardResult = { outcome: 'busy' };
      const acquired = await withQueueLock(async () => {
        let status: { recorded: boolean; number?: number | null };
        try {
          status = await http.post(discardPath);
        } catch (error) {
          if (isNetworkError(error)) {
            result = { outcome: 'offline' };
            return;
          }
          throw error;
        }
        await store.remove(id);
        channel.current?.postMessage(null);
        await reload();
        result = status.recorded ? { outcome: 'recorded', number: status.number ?? null } : { outcome: 'discarded' };
      });
      return acquired ? result : { outcome: 'busy' };
    },
    [reload],
  );

  const discardSale = useCallback((id: string) => discardFrom(salesOutbox, id, `/sales/${id}/discard`), [discardFrom]);
  const discard = useCallback((id: string) => discardFrom(outbox, id, `/stock/movements/${id}/discard`), [discardFrom]);

  const refreshCatalog = useCallback(() => refreshCatalogFromApi(), []);

  const value = useMemo(
    () => ({ online, pending, pendingSales, syncing, enqueue, enqueueSale, sync, discard, discardSale, refreshCatalog }),
    [online, pending, pendingSales, syncing, enqueue, enqueueSale, sync, discard, discardSale, refreshCatalog],
  );
  return <OfflineContext.Provider value={value}>{children}</OfflineContext.Provider>;
}

export function useOffline() {
  const context = useContext(OfflineContext);
  if (!context) throw new Error('useOffline deve ser usado dentro de <OfflineProvider>');
  return context;
}
