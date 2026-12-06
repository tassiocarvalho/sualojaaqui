import { useQuery } from '@tanstack/react-query';
import { ArrowDownCircle, ArrowUpCircle, CloudOff, LockOpen, Monitor } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';
import { ErrorState, LoadingState } from '@/components/ui/Display';
import { Field, Input, Textarea } from '@/components/ui/Form';
import { ConfirmDialog, Modal } from '@/components/ui/Modal';
import { ApiError, errorMessage, http, isCanceled, NetworkError, outcomeUnknown } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatDateTime, formatDecimal, formatMoney, parseMoney, uuid } from '@/lib/format';
import { CASH_MOVEMENT_LABELS } from '@/lib/labels';
import type { CashMovement, CashMovementType, CashSession, CashTransfer } from '@/lib/types';
import { useBranding } from '../../branding/BrandingProvider';
import { salesOutbox } from '../../offline/offline-store';
import {
  AttemptPendingError,
  clearAttempt,
  confirmsAttempt,
  loadAttempt,
  saveAttempt,
  usePendingAttempt,
  type CashMovementAttempt,
} from '../cash-movement-attempt';
import { MoneyInput } from './MoneyInput';

/** Tela de abertura de caixa: nome do terminal e troco inicial (suprimento de abertura). */
export function OpenCashScreen({
  terminal,
  online,
  onOpen,
}: {
  terminal: string;
  online: boolean;
  onOpen: (terminal: string, openingAmount: number) => Promise<void>;
}) {
  const { branding, logo } = useBranding();
  const [name, setName] = useState(terminal);
  const [amount, setAmount] = useState('');
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const value = amount.trim() === '' ? 0 : parseMoney(amount);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (Number.isNaN(value) || value < 0 || !name.trim()) return;
    setLoading(true);
    setError(undefined);
    try {
      await onOpen(name.trim(), value);
    } catch (e) {
      if (!isCanceled(e)) setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <form onSubmit={submit} className="w-full max-w-sm space-y-5 rounded-2xl border border-slate-200 bg-white p-6 shadow-card">
        <div className="flex items-center gap-3">
          <img src={logo} alt="" className="size-11 rounded-xl object-contain" />
          <div>
            <h1 className="text-lg font-semibold text-slate-900">Abrir caixa</h1>
            <p className="text-sm text-slate-500">{branding.name}</p>
          </div>
        </div>
        <Field label="Terminal" hint="Nome deste caixa (fica salvo neste computador)">
          {(id) => (
            <div className="relative">
              <Monitor className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-400" />
              <Input id={id} value={name} maxLength={40} onChange={(e) => setName(e.target.value)} className="pl-9" />
            </div>
          )}
        </Field>
        <div>
          <label htmlFor="opening-amount" className="mb-1.5 block text-sm font-medium text-slate-700">
            Troco inicial (fundo de caixa)
          </label>
          <MoneyInput id="opening-amount" autoFocus value={amount} placeholder="0,00" onChange={(e) => setAmount(e.target.value)} aria-invalid={Number.isNaN(value)} />
        </div>
        {!online && (
          <p className="flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <CloudOff className="size-4 shrink-0" /> Sem internet: a abertura do caixa precisa de conexão. Depois de aberto, o caixa vende offline.
          </p>
        )}
        {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
        <Button type="submit" size="lg" className="w-full" loading={loading} disabled={!online || Number.isNaN(value)} icon={<LockOpen className="size-5" />}>
          Abrir caixa
        </Button>
        <p className="text-center text-xs text-slate-400">
          <Link to="/" className="hover:underline">
            Voltar ao painel
          </Link>
        </p>
      </form>
    </div>
  );
}

/** Lançamento devolvido pela API. duplicated: já estava gravado (reenvio), nada foi lançado agora. */
export type CashMovementResult = CashMovement & { terminal: string; duplicated?: boolean };

/** Transferência devolvida pela API. duplicated: já estava gravada (reenvio). */
export type CashTransferResult = CashTransfer & { sessionId: string; terminal: string; duplicated: boolean };

/**
 * O turno está com outro aparelho: o que mexe no dinheiro da gaveta (sangria, suprimento, devolução e
 * recebimento de fiado em dinheiro) e o fechamento são feitos nele (o que ficou sem
 * confirmação do servidor só ele sabe). Aqui, só depois de transferir o turno para este aparelho.
 */
function OtherDeviceNotice({ action, onTransfer }: { action: string; onTransfer: () => void }) {
  return (
    <div role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
      <p className="font-medium">Este turno está com outro aparelho</p>
      <p className="mt-0.5">
        {action} é feito no aparelho que está com o turno: lá pode haver lançamento ainda sem confirmação do servidor. Para fazer aqui,
        transfira o turno para este aparelho, com um supervisor e a gaveta contada.
      </p>
      <Button type="button" size="sm" variant="outline" className="mt-2" onClick={onTransfer}>
        Transferir para este aparelho
      </Button>
    </div>
  );
}

const DEVICE_CHANGED_MESSAGE =
  'Este turno passou para outro aparelho e o lançamento não entrou nele. Se o dinheiro já mudou de mãos, avise o gerente: a contagem da transferência mostra a diferença.';

/**
 * Sangria (retirada) ou suprimento (entrada) de dinheiro, com justificativa obrigatória (F6).
 * O lançamento é guardado no aparelho antes do envio, com um id próprio. Se a resposta se perder, ele
 * fica travado na tela até o servidor dizer o que aconteceu: reenviar (o servidor devolve o que já
 * gravou, sem lançar de novo) ou desistir (o servidor confere se ele entrou e, se não, passa a recusá-lo).
 * Lançamento novo só no aparelho com o turno; o pendente pode ser reenviado de qualquer jeito (se já
 * entrou, o servidor devolve; se não, recusa, porque o turno passou para outro aparelho).
 */
export function CashMovementModal({
  open,
  session,
  onClose,
  onDone,
  onTransfer,
  onDeviceChanged,
}: {
  open: boolean;
  session: CashSession;
  onClose: () => void;
  onDone: (movement: CashMovementResult) => void;
  /** Abre a transferência do turno para este aparelho. */
  onTransfer: () => void;
  /** O servidor disse que o turno está com outro aparelho: a tela atualiza o turno. */
  onDeviceChanged: () => void;
}) {
  const [type, setType] = useState<CashMovementType>('WITHDRAWAL');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  /** Enviado sem confirmação do servidor: só pode ser reenviado (mesmo id) ou desistido. */
  const [pending, setPending] = useState<CashMovementAttempt | null>(null);
  const [confirmGiveUp, setConfirmGiveUp] = useState(false);
  const value = parseMoney(amount);
  const valid = value > 0 && reason.trim().length >= 3;
  const pendingLabel = pending ? CASH_MOVEMENT_LABELS[pending.type] : '';
  /** Turno com outro aparelho e nada pendente aqui: não há o que lançar neste aparelho. */
  const blocked = session.device === 'other' && !pending;

  const showPending = (saved: CashMovementAttempt | null) => {
    setPending(saved);
    setType(saved?.type ?? 'WITHDRAWAL');
    setAmount(saved ? formatDecimal(saved.amount) : '');
    setReason(saved?.reason ?? '');
  };

  useEffect(() => {
    if (!open) return;
    showPending(loadAttempt(session.id));
    setError(undefined);
    setConfirmGiveUp(false);
  }, [open, session.id]);

  // Um lançamento sem confirmação que aparece em outra aba enquanto este diálogo está aberto passa a ser
  // o deste diálogo: ele é resolvido antes de qualquer lançamento novo.
  const stored = usePendingAttempt(open ? session.id : undefined);
  useEffect(() => {
    if (open && !loading && stored && stored.id !== pending?.id) showPending(stored);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored?.id]);

  const send = async (attempt: CashMovementAttempt) => {
    setLoading(true);
    setError(undefined);
    try {
      saveAttempt(session.id, attempt);
    } catch (e) {
      setLoading(false);
      if (e instanceof AttemptPendingError) {
        showPending(e.pending);
        setError(e.message);
      } else {
        setError('Não foi possível guardar o lançamento neste aparelho antes de enviar. Confira o armazenamento e tente de novo.');
      }
      return;
    }
    setPending(attempt);
    try {
      const movement = await http.post<CashMovementResult>(`/cash/${session.id}/movements`, attempt);
      if (!confirmsAttempt(movement, attempt)) throw new NetworkError('O servidor respondeu sem confirmar o lançamento');
      clearAttempt(session.id, attempt.id);
      setPending(null);
      onDone(movement);
    } catch (e) {
      if (outcomeUnknown(e)) {
        setError(errorMessage(e));
      } else if (e instanceof ApiError && e.code === 'CASH_CLOSED') {
        // O turno foi fechado (em outro aparelho) sem este lançamento: ele não entra mais neste caixa.
        clearAttempt(session.id, attempt.id);
        setPending(null);
        setError('Este caixa já foi fechado e o lançamento não entrou nele. Se o dinheiro mudou de mãos, a diferença aparece no fechamento: avise o gerente.');
      } else if (e instanceof ApiError && e.code === 'CASH_OTHER_DEVICE') {
        // O turno passou para outro aparelho sem este lançamento: daqui ele não entra mais.
        clearAttempt(session.id, attempt.id);
        setPending(null);
        setError(DEVICE_CHANGED_MESSAGE);
        onDeviceChanged();
      } else {
        // Recusado (ou a autorização foi cancelada): nada foi gravado, e o formulário volta a ficar livre.
        clearAttempt(session.id, attempt.id);
        setPending(null);
        if (!isCanceled(e)) setError(errorMessage(e));
      }
    } finally {
      setLoading(false);
    }
  };

  const giveUp = async () => {
    setConfirmGiveUp(false);
    if (!pending) return;
    setLoading(true);
    setError(undefined);
    try {
      const result = await http.post<{ recorded: boolean; movement: CashMovementResult | null }>(`/cash/movements/${pending.id}/discard`);
      if (typeof result?.recorded !== 'boolean') throw new NetworkError('O servidor respondeu sem confirmar');
      clearAttempt(session.id, pending.id);
      setPending(null);
      if (result.recorded && result.movement) {
        onDone(result.movement);
      } else {
        toast.success(pending.type === 'WITHDRAWAL' ? 'Sangria descartada: não entra no caixa' : 'Suprimento descartado: não entra no caixa');
        onClose();
      }
    } catch (e) {
      if (outcomeUnknown(e)) setError('Sem conexão com o servidor: não dá para saber se o lançamento entrou. Tente de novo quando a conexão voltar.');
      else if (!isCanceled(e)) setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (pending) return void send(pending);
    if (!valid || blocked) return;
    void send({ id: uuid(), type, amount: value, reason: reason.trim() });
  };

  return (
    <>
      <Modal open={open} onClose={onClose} title="Sangria / suprimento" size="sm">
        <form onSubmit={submit} className="space-y-4">
          {blocked && <OtherDeviceNotice action="A sangria ou o suprimento" onTransfer={onTransfer} />}
          {pending && !loading && (
            <div role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <p className="font-medium">
                {pendingLabel} de {formatMoney(pending.amount)} sem confirmação do servidor
              </p>
              <p className="mt-0.5">
                O envio ficou sem resposta e pode já ter sido registrado. Envie de novo para conferir: se já entrou, não é lançado outra vez.
              </p>
            </div>
          )}
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Tipo de lançamento">
            {(['WITHDRAWAL', 'SUPPLY'] as const).map((option) => {
              const Icon = option === 'WITHDRAWAL' ? ArrowUpCircle : ArrowDownCircle;
              return (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={type === option}
                  disabled={Boolean(pending)}
                  onClick={() => setType(option)}
                  className={cn(
                    'flex flex-col items-center gap-1 rounded-lg border px-3 py-3 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-60',
                    type === option ? 'border-brand-600 bg-brand-50 text-brand-800 ring-1 ring-brand-600' : 'border-slate-200 text-slate-600 hover:bg-slate-50',
                  )}
                >
                  <Icon className="size-5" />
                  {CASH_MOVEMENT_LABELS[option]}
                  <span className="text-xs font-normal text-slate-500">{option === 'WITHDRAWAL' ? 'Retirar dinheiro' : 'Colocar dinheiro'}</span>
                </button>
              );
            })}
          </div>
          <div>
            <label htmlFor="movement-amount" className="mb-1.5 block text-sm font-medium text-slate-700">
              Valor
            </label>
            <MoneyInput id="movement-amount" autoFocus value={amount} readOnly={Boolean(pending)} onChange={(e) => setAmount(e.target.value)} />
            {type === 'WITHDRAWAL' && (
              <p className="mt-1 text-xs text-slate-500">Dinheiro esperado na gaveta: {formatMoney(session.summary.expectedCash)}</p>
            )}
          </div>
          <Field label="Justificativa" hint="Obrigatória. Ex.: depósito no cofre, troco do banco.">
            {(id) => <Textarea id={id} maxLength={200} value={reason} readOnly={Boolean(pending)} onChange={(e) => setReason(e.target.value)} />}
          </Field>
          {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
          <Button type="submit" size="lg" className="w-full" loading={loading} disabled={!pending && (!valid || blocked)}>
            {pending ? 'Enviar de novo' : `Registrar ${CASH_MOVEMENT_LABELS[type].toLowerCase()}`}
          </Button>
          {pending && (
            <Button type="button" variant="outline" className="w-full" disabled={loading} onClick={() => setConfirmGiveUp(true)}>
              Desistir deste lançamento
            </Button>
          )}
        </form>
      </Modal>
      <ConfirmDialog
        open={confirmGiveUp}
        title="Desistir deste lançamento?"
        description={`Antes, o sistema confere no servidor se ${pending?.type === 'SUPPLY' ? 'o suprimento entrou' : 'a sangria entrou'}. Se entrou, nada é desfeito e você vê o lançamento. Se não entrou, ele não será registrado nem se o envio antigo chegar depois: se o dinheiro já saiu ou entrou na gaveta, lance de novo.`}
        confirmLabel="Desistir"
        onConfirm={() => void giveUp()}
        onClose={() => setConfirmGiveUp(false)}
      />
    </>
  );
}

/**
 * Fechamento do caixa (F10): confere o resumo, informa o dinheiro contado e vê a diferença. Só no aparelho
 * com o turno (o servidor também confere); em outro, depois de transferir o turno para ele.
 */
export function CloseCashModal({
  open,
  sessionId,
  pendingSales,
  pendingMovement,
  onResolveMovement,
  onTransfer,
  onClose,
  onClosed,
}: {
  open: boolean;
  sessionId: string;
  pendingSales: number;
  /** Sangria ou suprimento sem confirmação do servidor: o turno só fecha depois de resolvido. */
  pendingMovement: CashMovementAttempt | null;
  onResolveMovement: () => void;
  /** Abre a transferência do turno para este aparelho. */
  onTransfer: () => void;
  onClose: () => void;
  onClosed: (session: CashSession) => void;
}) {
  const { data: session, isLoading, isError, refetch } = useQuery({
    queryKey: ['cash', 'report', sessionId],
    queryFn: () => http.get<CashSession>(`/cash/sessions/${sessionId}`),
    enabled: open,
    staleTime: 0,
  });
  const [counted, setCounted] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  /** Vendas deste caixa guardadas no aparelho, lidas do próprio aparelho (inclui a que está sendo enviada agora). */
  const [storedSales, setStoredSales] = useState(0);
  const waitingSales = Math.max(pendingSales, storedSales);

  useEffect(() => {
    if (!open) return;
    setCounted('');
    setNote('');
    setError(undefined);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let canceled = false;
    const read = () =>
      void salesOutbox
        .list()
        .then((sales) => !canceled && setStoredSales(sales.filter((sale) => sale.payload.sessionId === sessionId).length))
        .catch(() => undefined);
    read();
    const timer = setInterval(read, 3_000);
    return () => {
      canceled = true;
      clearInterval(timer);
    };
  }, [open, sessionId]);

  const countedValue = parseMoney(counted);
  const difference = session && !Number.isNaN(countedValue) ? Math.round((countedValue - session.summary.expectedCash) * 100) / 100 : null;
  const otherDevice = session?.device === 'other';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (Number.isNaN(countedValue) || waitingSales > 0 || pendingMovement || otherDevice) return;
    setLoading(true);
    setError(undefined);
    try {
      // Conferência final no próprio aparelho: a venda que acabou de ir para o envio (nesta ou em outra
      // aba) ainda pode não estar na contagem da tela.
      const waiting = (await salesOutbox.list()).filter((sale) => sale.payload.sessionId === sessionId).length;
      if (waiting > 0) {
        setError(`Há ${waiting} venda(s) deste caixa ainda não enviada(s) ao servidor. Aguarde o envio para fechar.`);
        return;
      }
      const closed = await http.post<CashSession>(`/cash/${sessionId}/close`, { countedCash: countedValue, note: note.trim() || undefined });
      onClosed(closed);
    } catch (e) {
      // O turno passou para outro aparelho depois que esta tela abriu: o resumo novo mostra isso.
      if (e instanceof ApiError && e.code === 'CASH_OTHER_DEVICE') void refetch();
      else setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Fechar caixa" size="lg">
      {isLoading ? (
        <LoadingState />
      ) : isError || !session ? (
        <ErrorState message="Não foi possível carregar o resumo do caixa (é preciso estar online)" onRetry={refetch} />
      ) : (
        <form onSubmit={submit} className="grid gap-5 sm:grid-cols-2">
          <div className="space-y-1.5 text-sm">
            <p className="mb-2 text-slate-500">
              {session.terminal} · aberto em {formatDateTime(session.openedAt)} por {session.openedBy.name}
            </p>
            <Line label="Vendas" value={String(session.summary.salesCount)} />
            <Line label="Canceladas" value={String(session.summary.canceledCount)} />
            <Line label="Total vendido" value={formatMoney(session.summary.salesTotal)} strong />
            <hr className="my-2 border-slate-200" />
            {session.summary.methods.map((m) => (
              <Line key={m.id} label={m.name} value={formatMoney(m.amount)} />
            ))}
            {session.summary.receiptsCount > 0 && (
              <>
                <hr className="my-2 border-slate-200" />
                <Line label={`Recebimentos de fiado (${session.summary.receiptsCount})`} value={formatMoney(session.summary.receiptsTotal)} strong />
                {session.summary.receiptMethods.map((m) => (
                  <Line key={m.id} label={m.name} value={formatMoney(m.amount)} />
                ))}
              </>
            )}
            {session.summary.returnsCount > 0 && (
              <Line label={`Devoluções (${session.summary.returnsCount})`} value={`−${formatMoney(session.summary.returnsTotal)}`} />
            )}
            <hr className="my-2 border-slate-200" />
            <Line label="Troco inicial" value={formatMoney(session.summary.openingAmount)} />
            <Line label="Suprimentos" value={formatMoney(session.summary.supplies)} />
            <Line label="Sangrias" value={`−${formatMoney(session.summary.withdrawals)}`} />
            {session.summary.cashReceipts > 0 && <Line label="Fiado recebido em dinheiro" value={formatMoney(session.summary.cashReceipts)} />}
            {session.summary.cashRefunds > 0 && <Line label="Devolvido em dinheiro" value={`−${formatMoney(session.summary.cashRefunds)}`} />}
            <Line label="Dinheiro esperado na gaveta" value={formatMoney(session.summary.expectedCash)} strong />
            {session.transfers.map((transfer) => (
              <Line
                key={transfer.id}
                label={`Turno transferido em ${formatDateTime(transfer.createdAt)}`}
                value={transfer.difference === 0 ? 'gaveta conferia' : `${transfer.difference > 0 ? 'sobra' : 'falta'} de ${formatMoney(Math.abs(transfer.difference))}`}
              />
            ))}
          </div>
          <div className="space-y-4">
            <div>
              <label htmlFor="counted-cash" className="mb-1.5 block text-sm font-medium text-slate-700">
                Dinheiro contado na gaveta
              </label>
              <MoneyInput id="counted-cash" autoFocus value={counted} onChange={(e) => setCounted(e.target.value)} />
            </div>
            {difference !== null && (
              <div
                className={cn(
                  'rounded-lg px-3 py-2 text-center',
                  difference === 0 ? 'bg-emerald-50 text-emerald-700' : difference < 0 ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-800',
                )}
              >
                <p className="text-xs font-semibold uppercase">{difference === 0 ? 'Caixa confere' : difference < 0 ? 'Falta' : 'Sobra'}</p>
                <p className="text-2xl font-bold tabular-nums">{formatMoney(Math.abs(difference))}</p>
              </div>
            )}
            <Field label="Observação (opcional)">
              {(id) => <Textarea id={id} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />}
            </Field>
            {otherDevice && <OtherDeviceNotice action="O fechamento" onTransfer={onTransfer} />}
            {pendingMovement && (
              <div role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
                <p className="font-medium">
                  {CASH_MOVEMENT_LABELS[pendingMovement.type]} de {formatMoney(pendingMovement.amount)} sem confirmação do servidor
                </p>
                <p className="mt-0.5">
                  Resolva antes de fechar: o lançamento pode já ter entrado no caixa, ou o dinheiro pode já ter mudado de mãos.
                </p>
                <Button type="button" size="sm" variant="outline" className="mt-2" onClick={onResolveMovement}>
                  Resolver agora
                </Button>
              </div>
            )}
            {waitingSales > 0 && (
              <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
                Há {waitingSales} venda(s) deste caixa ainda não enviada(s) ao servidor. Aguarde o envio para fechar.
              </p>
            )}
            {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
            <Button
              type="submit"
              variant="danger"
              size="lg"
              className="w-full"
              loading={loading}
              disabled={Number.isNaN(countedValue) || waitingSales > 0 || Boolean(pendingMovement) || otherDevice}
            >
              Fechar caixa e imprimir
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/**
 * Transfere o turno para este aparelho (o anterior travou, quebrou ou ficou sem rede): a gaveta é contada
 * agora e um supervisor autoriza (o pedido de PIN abre sozinho para quem não tem a permissão). A diferença
 * entre o contado e o esperado fica registrada. Daí em diante só este aparelho lança sangria e suprimento
 * e fecha; o que o anterior ainda tiver sem confirmação é recusado, e nada entra duas vezes na gaveta.
 */
export function TransferCashModal({
  open,
  sessionId,
  onClose,
  onDone,
}: {
  open: boolean;
  sessionId: string;
  onClose: () => void;
  onDone: (transfer: CashTransferResult) => void;
}) {
  const { data: session, isLoading, isError, refetch } = useQuery({
    queryKey: ['cash', 'report', sessionId, 'transfer'],
    queryFn: () => http.get<CashSession>(`/cash/sessions/${sessionId}`),
    enabled: open,
    staleTime: 0,
  });
  const [counted, setCounted] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  /** O mesmo id em todas as tentativas desta contagem: o reenvio (resposta perdida) não transfere duas vezes. */
  const [transferId, setTransferId] = useState(uuid);
  /** Enviada sem resposta: pode já ter sido gravada, então só vai de novo com a mesma contagem. */
  const [unconfirmed, setUnconfirmed] = useState(false);

  useEffect(() => {
    if (!open) return;
    setCounted('');
    setNote('');
    setError(undefined);
    setTransferId(uuid());
    setUnconfirmed(false);
  }, [open]);

  const countedValue = parseMoney(counted);
  const valid = counted.trim() !== '' && !Number.isNaN(countedValue) && countedValue >= 0;
  const difference = session && valid ? Math.round((countedValue - session.summary.expectedCash) * 100) / 100 : null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!session || !valid) return;
    setLoading(true);
    setError(undefined);
    try {
      const transfer = await http.post<CashTransferResult>(`/cash/${sessionId}/transfer`, {
        id: transferId,
        countedCash: countedValue,
        expectedCash: session.summary.expectedCash,
        note: note.trim() || undefined,
      });
      if (transfer?.id !== transferId) throw new NetworkError('O servidor respondeu sem confirmar a transferência');
      onDone(transfer);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'CASH_CHANGED') {
        // Entrou um lançamento enquanto a gaveta era contada: o resumo é atualizado e ela é contada de novo.
        // O servidor confere o reenvio antes do esperado: se recusou assim, a transferência não foi gravada,
        // e a nova contagem vai com outro id e com o campo liberado.
        setTransferId(uuid());
        setUnconfirmed(false);
        setCounted('');
        void refetch();
        setError(e.message);
      } else if (outcomeUnknown(e)) {
        setUnconfirmed(true);
        setError(`${errorMessage(e)}. A transferência pode já ter sido registrada: envie de novo com a mesma contagem para conferir.`);
      } else if (!isCanceled(e)) {
        setError(errorMessage(e));
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Transferir o turno para este aparelho" size="sm">
      {isLoading ? (
        <LoadingState />
      ) : isError || !session ? (
        <ErrorState message="Não foi possível carregar o turno (é preciso estar online)" onRetry={refetch} />
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <p className="text-sm text-slate-600">
            Use quando o aparelho com o turno de <strong>{session.terminal}</strong> travou, quebrou ou ficou sem rede. Conte o dinheiro da
            gaveta agora: a diferença fica registrada, e um supervisor autoriza. Depois disso, o outro aparelho não lança mais nada neste turno.
          </p>
          <div className="flex items-baseline justify-between rounded-lg bg-slate-50 px-3 py-2 text-sm">
            <span className="text-slate-600">Dinheiro esperado na gaveta</span>
            <span className="text-lg font-semibold text-slate-900 tabular-nums">{formatMoney(session.summary.expectedCash)}</span>
          </div>
          <div>
            <label htmlFor="transfer-counted" className="mb-1.5 block text-sm font-medium text-slate-700">
              Dinheiro contado na gaveta
            </label>
            <MoneyInput id="transfer-counted" autoFocus value={counted} readOnly={unconfirmed} onChange={(e) => setCounted(e.target.value)} />
          </div>
          {difference !== null && (
            <p
              role="status"
              className={cn(
                'rounded-lg px-3 py-2 text-center text-sm font-semibold',
                difference === 0 ? 'bg-emerald-50 text-emerald-700' : difference < 0 ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-800',
              )}
            >
              {difference === 0 ? 'Gaveta confere' : `${difference < 0 ? 'Falta' : 'Sobra'} de ${formatMoney(Math.abs(difference))}`}
            </p>
          )}
          <Field label="Observação (opcional)" hint="Ex.: o outro computador travou.">
            {(id) => <Textarea id={id} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />}
          </Field>
          {error && (
            <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
              {error}
            </p>
          )}
          <Button type="submit" size="lg" className="w-full" loading={loading} disabled={!valid}>
            {unconfirmed ? 'Enviar de novo' : 'Transferir para este aparelho'}
          </Button>
        </form>
      )}
    </Modal>
  );
}

function Line({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={cn('flex justify-between gap-3', strong && 'font-semibold text-slate-900')}>
      <span className={strong ? undefined : 'text-slate-600'}>{label}</span>
      <span className="tabular-nums">{value}</span>
    </div>
  );
}
