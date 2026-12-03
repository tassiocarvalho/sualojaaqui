import { AlertTriangle, RefreshCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button, IconButton } from '@/components/ui/Button';
import { ConfirmDialog, Modal } from '@/components/ui/Modal';
import { errorMessage } from '@/lib/api';
import { formatDateTime, formatMoney, formatQuantity } from '@/lib/format';
import { MOVEMENT_LABELS } from '@/lib/labels';
import { useAuth } from '../auth/AuthProvider';
import { announceDiscard } from './discard-result';
import { useOffline } from './OfflineProvider';

type Discarding = { kind: 'sale' | 'movement'; id: string; label: string };

/**
 * O que está guardado neste aparelho esperando envio: mostra o motivo de cada erro e deixa
 * tentar de novo ou descartar (a venda descartada some de vez: confira antes).
 */
export function PendingQueueModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { online, pending, pendingSales, syncing, sync, discard, discardSale } = useOffline();
  const { user } = useAuth();
  const [discarding, setDiscarding] = useState<Discarding | null>(null);
  const [confirmLegacy, setConfirmLegacy] = useState(false);
  const hasLegacy = pending.some((item) => !item.operatorId) ||
    pendingSales.some((sale) => !sale.operatorId && !sale.payload.operatorToken);
  const operatorMessage = (id?: string, proof?: string) => {
    if (proof || id === user?.id) return undefined;
    return id ? 'Entre com o operador que registrou esta operação.' : 'Registro antigo sem operador verificado.';
  };

  const confirmDiscard = async () => {
    if (!discarding) return;
    try {
      const result = await (discarding.kind === 'sale' ? discardSale(discarding.id) : discard(discarding.id));
      announceDiscard(result, discarding.kind);
    } catch (error) {
      toast.error(errorMessage(error));
    }
    setDiscarding(null);
  };

  const errorLine = (error?: string) =>
    error ? (
      <p className="mt-1 flex items-start gap-1.5 text-xs font-medium text-red-600">
        <AlertTriangle className="mt-px size-3.5 shrink-0" /> {error}
      </p>
    ) : (
      <p className="mt-1 text-xs text-slate-500">Aguardando envio</p>
    );

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title="Aguardando envio"
        description="Registros feitos neste aparelho que ainda não chegaram ao servidor."
        size="lg"
        footer={
          <>
            <Button variant="outline" onClick={onClose}>
              Fechar
            </Button>
            <Button icon={<RefreshCw className="size-4" />} loading={syncing} disabled={!online} onClick={() => {
              if (hasLegacy) setConfirmLegacy(true);
              else void sync({ retryFailed: true });
            }}>
              Tentar enviar de novo
            </Button>
          </>
        }
      >
        {pendingSales.length + pending.length === 0 ? (
          <p className="text-sm text-slate-600">Tudo enviado.</p>
        ) : (
          <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200">
            {pendingSales.map((sale) => (
              <li key={sale.id} className="flex items-start gap-3 px-3 py-2.5 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-slate-900">
                    Venda de {formatMoney(sale.total)} · {sale.payload.items.length} item(ns)
                  </p>
                  <p className="text-xs text-slate-500">Feita em {formatDateTime(sale.payload.occurredAt)}</p>
                  {errorLine(sale.error ?? operatorMessage(sale.operatorId, sale.payload.operatorToken))}
                </div>
                <IconButton
                  label="Descartar venda"
                  disabled={syncing}
                  onClick={() => setDiscarding({ kind: 'sale', id: sale.id, label: `a venda de ${formatMoney(sale.total)}` })}
                >
                  <Trash2 className="size-4" />
                </IconButton>
              </li>
            ))}
            {pending.map((item) => (
              <li key={item.id} className="flex items-start gap-3 px-3 py-2.5 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-slate-900">
                    {MOVEMENT_LABELS[item.payload.type]}: {item.productName} · {formatQuantity(item.payload.quantity, item.unit)}
                  </p>
                  <p className="text-xs text-slate-500">Registrada em {formatDateTime(item.payload.occurredAt)}</p>
                  {errorLine(item.error ?? operatorMessage(item.operatorId))}
                </div>
                <IconButton
                  label="Descartar movimentação"
                  disabled={syncing}
                  onClick={() => setDiscarding({ kind: 'movement', id: item.id, label: `a movimentação de ${item.productName}` })}
                >
                  <Trash2 className="size-4" />
                </IconButton>
              </li>
            ))}
          </ul>
        )}
      </Modal>
      <ConfirmDialog
        open={confirmLegacy}
        title="Enviar registros antigos?"
        description="A fila tem registros sem operador verificado. Se forem aceitos, ficarão no nome da conta atual. Confira a origem antes de enviar."
        confirmLabel="Confirmar envio"
        onConfirm={() => {
          setConfirmLegacy(false);
          void sync({ retryFailed: true, confirmLegacyOperator: true });
        }}
        onClose={() => setConfirmLegacy(false)}
      />
      <ConfirmDialog
        open={Boolean(discarding)}
        title="Descartar?"
        description={
          <>
            Descartar {discarding?.label}? Antes, o sistema confere se ela já chegou ao servidor (um envio sem resposta pode ter sido
            gravado). Se não chegou, ela é apagada deste aparelho e o servidor passa a recusá-la, mesmo que um envio antigo chegue
            depois. Isso não pode ser desfeito.
          </>
        }
        confirmLabel="Descartar"
        onConfirm={() => void confirmDiscard()}
        onClose={() => setDiscarding(null)}
      />
    </>
  );
}
