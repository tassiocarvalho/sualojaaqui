import { toast } from 'sonner';

/**
 * Resultado de descartar um registro da fila offline. O descarte passa pelo servidor: um envio que
 * ficou sem resposta (tempo esgotado, conexão caiu no meio) pode ter chegado lá, e dizer "não será
 * enviado" seria falso; se não chegou, o servidor passa a recusar esse envio caso ele chegue depois.
 */
export type DiscardResult =
  | { outcome: 'discarded' }
  | { outcome: 'recorded'; number: number | null }
  | { outcome: 'offline' }
  /** O servidor respondeu sem dizer se o registro existia: nada saiu da fila. */
  | { outcome: 'unconfirmed' }
  | { outcome: 'busy' };

export function announceDiscard(result: DiscardResult, kind: 'sale' | 'movement') {
  const sale = kind === 'sale';
  switch (result.outcome) {
    case 'discarded':
      toast.success(sale ? 'Venda descartada deste aparelho' : 'Movimentação descartada deste aparelho');
      return;
    case 'recorded':
      toast.info(sale ? `Esta venda já estava registrada no sistema${result.number ? ` (venda nº ${result.number})` : ''}` : 'Esta movimentação já estava registrada no sistema', {
        description: sale
          ? 'Ela saiu da fila deste aparelho. Para desfazê-la, cancele a venda em Vendas.'
          : 'Ela saiu da fila deste aparelho. Para desfazê-la, registre a movimentação contrária.',
      });
      return;
    case 'offline':
      toast.warning('Sem conexão: não dá para conferir se o registro já chegou ao sistema', {
        description: 'Descarte quando a internet voltar.',
      });
      return;
    case 'unconfirmed':
      toast.warning('O servidor respondeu sem confirmar o descarte', { description: 'Nada saiu da fila. Tente de novo em instantes.' });
      return;
    case 'busy':
      toast.warning('O envio está em andamento. Espere terminar e confira a lista de novo antes de descartar.');
  }
}
