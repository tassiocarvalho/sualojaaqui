import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Badge, Card, EmptyState, ErrorState, LoadingState, PageHeader, Pagination, Tabs } from '@/components/ui/Display';
import { errorMessage, http } from '@/lib/api';
import { formatDateTime, formatMoney, formatNumber } from '@/lib/format';
import { AUDIT_ACTION_LABELS } from '@/lib/labels';
import type { AuditIntegrity, AuditLog, Paginated } from '@/lib/types';

type View = 'all' | 'divergences';

const VIEW_ACTION: Record<View, string | undefined> = { all: undefined, divergences: 'sale.price-divergence' };

const isSecurityEvent = (action: string) =>
  action === 'auth.login-failed' || action === 'auth.account-locked' || action === 'audit.tampering-detected';

function describe(log: AuditLog) {
  const details = log.details ?? {};
  const parts = ['name', 'sku', 'username', 'role'].map((key) => details[key]).filter(Boolean);
  if (details.from && details.to) parts.push(`${details.from} → ${details.to}`);
  return parts.join(' · ');
}

interface DivergenceItem {
  name: string;
  charged: number;
  registered: number;
}

function divergenceOf(log: AuditLog) {
  const details = (log.details ?? {}) as { number?: number; items?: DivergenceItem[] };
  const items = Array.isArray(details.items) ? details.items : [];
  const difference = items.reduce((sum, item) => sum + (Number(item.charged) - Number(item.registered)), 0);
  return { number: details.number, items, difference };
}

const ANCHOR_TEXT: Record<AuditIntegrity['anchor'], string> = {
  ok: 'Último registro conferido com a cópia guardada fora do banco.',
  missing: 'A cópia do último registro (fora do banco) não foi encontrada: não dá para garantir que nada foi apagado no fim.',
  invalid: 'A cópia do último registro (fora do banco) foi alterada ou está corrompida.',
  mismatch: 'Os registros mais recentes não batem com a cópia guardada fora do banco.',
  disabled: 'Sem cópia do último registro fora do banco nesta instalação.',
};

function IntegrityResult({ result }: { result: AuditIntegrity }) {
  const anchorWarning = result.anchor !== 'ok' && result.anchor !== 'disabled';
  const clean = result.ok && !anchorWarning;
  return (
    <Card className="mb-5 overflow-hidden">
      <div
        role="status"
        className={clean ? 'flex gap-3 bg-emerald-50 px-5 py-4 text-emerald-900' : 'flex gap-3 bg-red-50 px-5 py-4 text-red-900'}
      >
        {clean ? (
          <ShieldCheck className="mt-0.5 size-5 shrink-0 text-emerald-700" aria-hidden="true" />
        ) : (
          <ShieldAlert className="mt-0.5 size-5 shrink-0 text-red-700" aria-hidden="true" />
        )}
        <div className="min-w-0 text-sm">
          <p className="font-semibold">
            {clean
              ? 'Nenhuma alteração encontrada'
              : result.problemCount > 0
                ? `${formatNumber(result.problemCount)} problema(s) encontrado(s) na auditoria`
                : 'Atenção na conferência da auditoria'}
          </p>
          <p className="mt-0.5 text-[13px] opacity-90">
            {formatNumber(result.checked)} registro(s) conferido(s) em {formatDateTime(result.checkedAt)}.{' '}
            {ANCHOR_TEXT[result.anchor]}
            {result.legacy > 0 && ` ${formatNumber(result.legacy)} registro(s) anteriores à proteção não entram na conferência.`}
          </p>
        </div>
      </div>
      {result.problems.length > 0 && (
        <ul className="divide-y divide-slate-100">
          {result.problems.map((problem, index) => (
            <li key={`${problem.kind}-${problem.id ?? problem.seq}-${index}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-5 py-2.5 text-sm">
              <span className="whitespace-nowrap font-mono text-xs text-slate-500">
                {problem.createdAt ? formatDateTime(problem.createdAt) : '—'}
              </span>
              <span className="min-w-0 text-slate-800">{problem.message}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export function AuditPage() {
  const [page, setPage] = useState(1);
  const [view, setView] = useState<View>('all');
  const action = VIEW_ACTION[view];

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['audit', view, page],
    queryFn: () => http.get<Paginated<AuditLog>>('/audit', { page, pageSize: 30, action }),
    placeholderData: keepPreviousData,
  });

  const integrity = useMutation({ mutationFn: () => http.get<AuditIntegrity>('/audit/integrity') });

  const changeView = (next: View) => {
    setView(next);
    setPage(1);
  };

  return (
    <>
      <PageHeader
        title="Auditoria"
        description="Registro de acessos e ações importantes: quem fez, o quê e quando."
        actions={
          <Button
            variant="outline"
            icon={<ShieldCheck className="size-4" aria-hidden="true" />}
            loading={integrity.isPending}
            onClick={() => integrity.mutate()}
          >
            Verificar integridade
          </Button>
        }
      />

      {integrity.isError && (
        <p role="alert" className="mb-5 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {errorMessage(integrity.error)}
        </p>
      )}
      {integrity.data && <IntegrityResult result={integrity.data} />}

      <div className="mb-3">
        <Tabs
          value={view}
          onChange={changeView}
          options={[
            { value: 'all', label: 'Todos os registros' },
            { value: 'divergences', label: 'Preço diferente (offline)' },
          ]}
        />
      </div>

      <Card className="overflow-hidden">
        {isLoading ? (
          <LoadingState />
        ) : isError ? (
          <ErrorState message="Não foi possível carregar a auditoria" onRetry={refetch} />
        ) : !data || data.items.length === 0 ? (
          <EmptyState
            title={view === 'divergences' ? 'Nenhuma venda com preço diferente' : 'Nenhum registro'}
            description={view === 'divergences' ? 'Vendas feitas sem internet com preço diferente do cadastro aparecem aqui.' : undefined}
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              {view === 'divergences' ? (
                <table className="table-base">
                  <thead>
                    <tr>
                      <th>Data</th>
                      <th>Operador</th>
                      <th>Venda</th>
                      <th>Itens</th>
                      <th className="text-right">Diferença</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((log) => {
                      const { number, items, difference } = divergenceOf(log);
                      return (
                        <tr key={log.id}>
                          <td className="whitespace-nowrap text-slate-600">{formatDateTime(log.createdAt)}</td>
                          <td className="text-slate-800">{log.user?.name ?? <span className="text-slate-400">Sistema</span>}</td>
                          <td className="whitespace-nowrap tabular-nums text-slate-700">{number ? `nº ${number}` : '—'}</td>
                          <td className="text-slate-600">
                            {items.length === 0 && <span className="text-slate-400">—</span>}
                            <ul className="space-y-0.5 break-words">
                              {items.map((item, index) => (
                                <li key={index} className="min-w-0">
                                  <span className="text-slate-800">{item.name}</span>: cobrado {formatMoney(Number(item.charged))}, cadastro{' '}
                                  {formatMoney(Number(item.registered))}
                                </li>
                              ))}
                            </ul>
                          </td>
                          <td className="whitespace-nowrap text-right tabular-nums">
                            {difference < 0 ? (
                              <Badge tone="red">{formatMoney(difference)}</Badge>
                            ) : (
                              <span className="text-slate-700">{formatMoney(difference)}</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : (
                <table className="table-base">
                  <thead>
                    <tr>
                      <th>Data</th>
                      <th>Usuário</th>
                      <th>Ação</th>
                      <th className="hidden lg:table-cell">Detalhes</th>
                      <th className="hidden md:table-cell">IP</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((log) => (
                      <tr key={log.id}>
                        <td className="whitespace-nowrap text-slate-600">{formatDateTime(log.createdAt)}</td>
                        <td className="text-slate-800">{log.user?.name ?? <span className="text-slate-400">Sistema</span>}</td>
                        <td>
                          {isSecurityEvent(log.action) ? (
                            <Badge tone="red">{AUDIT_ACTION_LABELS[log.action] ?? log.action}</Badge>
                          ) : (
                            <span className="text-slate-700">{AUDIT_ACTION_LABELS[log.action] ?? log.action}</span>
                          )}
                        </td>
                        <td className="hidden max-w-xs truncate text-slate-500 lg:table-cell">{describe(log)}</td>
                        <td className="hidden font-mono text-xs text-slate-500 md:table-cell">{log.ip ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <Pagination page={data.page} pageSize={data.pageSize} total={data.total} onChange={setPage} />
          </>
        )}
      </Card>
    </>
  );
}
