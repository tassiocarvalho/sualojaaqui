import { useMutation, useQuery } from '@tanstack/react-query';
import { LifeBuoy, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';
import { Badge, Card, CardHeader } from '@/components/ui/Display';
import { errorMessage, http } from '@/lib/api';

interface SystemInfo {
  version: string;
  startedAt: string;
}

const WEB_VERSION = __APP_VERSION__;

/**
 * Versão instalada e ajuda para o suporte.
 * Se as telas guardadas no navegador forem de uma versão anterior à do sistema (logo depois de uma
 * atualização), avisa e oferece recarregar. O arquivo para o suporte só existe no app desktop.
 */
export function AboutSystemCard() {
  const info = useQuery({ queryKey: ['system', 'info'], queryFn: () => http.get<SystemInfo>('/system/info') });
  const desktop = typeof window !== 'undefined' ? window.vlDesktop : undefined;
  const outdated = Boolean(info.data && info.data.version !== WEB_VERSION);

  const support = useMutation({
    mutationFn: () => desktop!.createSupportFile(),
    onSuccess: ({ fileName }) => toast.success(`Arquivo salvo na Área de Trabalho: ${fileName}`),
    onError: (error) =>
      toast.error(`Não foi possível gerar o arquivo: ${errorMessage(error)}. Tente de novo ou use o atalho Ctrl+Shift+L.`),
  });

  return (
    <Card>
      <CardHeader
        title="Sobre o sistema"
        description="Versão instalada e ajuda para o suporte técnico"
        actions={<Badge tone={outdated ? 'amber' : 'neutral'}>Versão {info.data?.version ?? WEB_VERSION}</Badge>}
      />
      <div className="space-y-5 p-5">
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
          <dt className="text-slate-500">Sistema</dt>
          <dd className="font-medium text-slate-800 tabular-nums">{info.data?.version ?? (info.isError ? 'sem resposta' : '…')}</dd>
          <dt className="text-slate-500">Telas</dt>
          <dd className="font-medium text-slate-800 tabular-nums">{WEB_VERSION}</dd>
        </dl>

        {outdated && (
          <div role="status" className="flex flex-col gap-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-900 sm:flex-row sm:items-center sm:justify-between">
            <p>
              Estas telas são da versão {WEB_VERSION}, e o sistema já está na {info.data!.version}. Recarregue para usar a versão nova.
            </p>
            <Button variant="outline" size="sm" icon={<RefreshCw className="size-4" />} onClick={() => window.location.reload()}>
              Recarregar a tela
            </Button>
          </div>
        )}

        <div className="border-t border-slate-100 pt-5">
          <p className="text-sm font-medium text-slate-800">Arquivo para o suporte</p>
          <p className="mt-1 text-xs leading-relaxed text-slate-500">
            Junta os registros de funcionamento e um resumo do computador num arquivo para enviar ao suporte. Senhas, chaves, e-mails e CPF/CNPJ
            ficam de fora.
          </p>
          {desktop ? (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button variant="secondary" icon={<LifeBuoy className="size-4" />} loading={support.isPending} onClick={() => support.mutate()}>
                Gerar arquivo para o suporte
              </Button>
              <span className="text-xs text-slate-500">
                Atalho: <kbd translate="no" className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px]">Ctrl+Shift+L</kbd>
              </span>
            </div>
          ) : (
            <p className="mt-3 text-xs text-slate-500">Disponível no computador do caixa, no aplicativo <span translate="no">V&amp;L&nbsp;Estoque</span>.</p>
          )}
        </div>
      </div>
    </Card>
  );
}
