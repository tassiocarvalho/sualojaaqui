import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { ApiError, errorMessage, http, isCanceled, isNetworkError } from '@/lib/api';
import type { Product } from '@/lib/types';
import { useAuth } from '../auth/AuthProvider';
import { downloadAll, mergeById } from './download-all';
import { catalog, outbox, salesOutbox, type PendingMovement, type PendingSale } from './offline-store';

interface OfflineContextValue {
  online: boolean;
  pending: PendingMovement[];
  /** Vendas do caixa feitas sem internet, aguardando envio. */
  pendingSales: PendingSale[];
  syncing: boolean;
  enqueue: (movement: PendingMovement) => Promise<void>;
  enqueueSale: (sale: PendingSale) => Promise<void>;
  /** retryFailed: tenta de novo também o que deu erro antes (envio pedido pelo usuário). */
  sync: (options?: { retryFailed?: boolean }) => Promise<void>;
  /** false: não descartou porque o envio está em andamento. */
  discard: (id: string) => Promise<boolean>;
  discardSale: (id: string) => Promise<boolean>;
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
  const { items, complete } = await downloadAll<Product>('/products');
  const fresh = items.map(({ id, name, sku, barcode, unit, currentStock, status, salePrice, scaleCode, isKit }) => ({
    id, name, sku, barcode, unit, currentStock, status, salePrice, scaleCode, isKit,
  }));
  await catalog.save(complete ? fresh : mergeById(await catalog.all(), fresh));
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

  const reload = useCallback(async () => {
    const [movements, sales] = await Promise.all([outbox.list(), salesOutbox.list()]);
    setPending(movements);
    setPendingSales(sales);
  }, []);

  const sync = useCallback(async ({ retryFailed = false }: { retryFailed?: boolean } = {}) => {
    // Só envia com a conta liberada (termo aceito e senha definitiva).
    if (syncingRef.current || !user || user.mustChangePassword || !user.termsAccepted) return;
    syncingRef.current = true;
    setSyncing(true);
    let sent = 0;
    let salesSent = 0;
    try {
      // Uma fila só, na ordem em que as coisas aconteceram no balcão: uma entrada registrada antes de
      // uma venda chega antes dela (o saldo e a reposição automática seguem a mesma história).
      for (const job of await pendingJobs()) {
        if (job.error && !retryFailed) continue; // erro de negócio: aguarda a decisão do usuário
        // Descartado depois que a lista foi lida: não envia.
        if (!(await (job.kind === 'sale' ? salesOutbox.has(job.id) : outbox.has(job.id)))) continue;
        try {
          if (job.kind === 'sale') {
            await http.post('/sales', { ...job.sale.payload, offline: true }, {
              silent: true,
              headers: job.sale.authorizationToken ? { 'X-Supervisor-Token': job.sale.authorizationToken } : undefined,
            });
            await salesOutbox.remove(job.id);
            salesSent++;
          } else {
            await http.post(`/stock/${job.item.kind}`, job.item.payload);
            await outbox.remove(job.id);
            sent++;
          }
        } catch (error) {
          // Falha passageira (rede, servidor ocupado ou fora do ar): para aqui, sem marcar erro, e o
          // próximo ciclo tenta de novo a partir deste item — a ordem é mantida.
          if (isTransient(error) || isCanceled(error) || isPendingAccountStep(error)) break;
          const message = errorMessage(error);
          await (job.kind === 'sale' ? salesOutbox.markError(job.id, message) : outbox.markError(job.id, message));
        }
      }
    } finally {
      syncingRef.current = false;
      setSyncing(false);
      await reload();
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
    void reload().then(() => sync());
    if (user.permissions.includes('product:read')) void refreshCatalogFromApi().catch(() => undefined);

    const timer = setInterval(() => {
      if (navigator.onLine) void sync();
    }, SYNC_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [user, reload, sync]);

  const enqueue = useCallback(
    async (movement: PendingMovement) => {
      await outbox.add(movement);
      await reload();
    },
    [reload],
  );

  const enqueueSale = useCallback(
    async (sale: PendingSale) => {
      await salesOutbox.add(sale);
      await reload();
    },
    [reload],
  );

  /**
   * Durante o envio, nada é descartado: o item pode estar a caminho do servidor (e ser gravado lá)
   * mesmo apagado deste aparelho. Devolve false quando não descartou.
   */
  const discardSale = useCallback(
    async (id: string) => {
      if (syncingRef.current) return false;
      await salesOutbox.remove(id);
      await reload();
      return true;
    },
    [reload],
  );

  const refreshCatalog = useCallback(() => refreshCatalogFromApi(), []);

  const discard = useCallback(
    async (id: string) => {
      if (syncingRef.current) return false;
      await outbox.remove(id);
      await reload();
      return true;
    },
    [reload],
  );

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
