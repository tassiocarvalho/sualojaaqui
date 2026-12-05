import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { formatDate, formatInput, parseQuantity } from '@/lib/format';

/** Item de uma composição, como o servidor devolve na recusa KIT_VALIDATION_REQUIRED. */
export interface KitPart {
  productId: string;
  name: string;
  quantity: number;
}

/** Kit vendido cuja composição o servidor não pôde confirmar (venda da fila). */
export interface KitToValidate {
  index: number;
  productId: string;
  name: string;
  reason: string;
  /** Hoje é produto simples (o kit virou produto simples perto da venda): pode ter saído o próprio produto. */
  simpleNow?: boolean;
  sold: KitPart[] | null;
  current: KitPart[];
  versions: { validFrom: string; validTo: string | null; components: KitPart[] }[];
}

/** O que o gerente validou: os itens que saíram ou, no produto que hoje é simples, o próprio produto. */
export type KitResolution = { index: number; components: { productId: string; quantity: number }[] } | { index: number; simple: true };

interface Option {
  label: string;
  parts: KitPart[];
  /** Saiu o próprio produto, como produto simples (sem itens). */
  simple?: boolean;
}

const sameParts = (a: KitPart[], b: KitPart[]) =>
  a.length === b.length && a.every((part) => b.some((other) => other.productId === part.productId && other.quantity === part.quantity));

/**
 * Composições conhecidas do kit, sem repetir: a que o caixa registrou, a de hoje e as anteriores. Se hoje
 * ele é produto simples, também a de ter saído o próprio produto.
 */
function optionsFor(kit: KitToValidate): Option[] {
  const candidates: Option[] = [
    ...(kit.sold?.length ? [{ label: 'Itens registrados no caixa', parts: kit.sold }] : []),
    ...(kit.current.length ? [{ label: 'Composição de hoje no cadastro', parts: kit.current }] : []),
    ...[...kit.versions].reverse().map((version) => ({
      label: version.validTo
        ? `Composição de ${formatDate(version.validFrom)} a ${formatDate(version.validTo)}`
        : `Composição desde ${formatDate(version.validFrom)}`,
      parts: version.components,
    })),
  ];
  const compositions = candidates.filter((option, i) => option.parts.length > 0 && candidates.findIndex((other) => sameParts(other.parts, option.parts)) === i);
  return kit.simpleNow ? [...compositions, { label: 'O próprio produto, vendido como produto simples', parts: [], simple: true }] : compositions;
}

/**
 * O gerente confere o que de fato saiu do balcão em cada kit cuja composição não pôde ser confirmada:
 * escolhe uma das composições conhecidas e ajusta as quantidades (zero tira o item). Só o que ele
 * validar sai do estoque, e a escolha fica na auditoria da venda.
 */
export function KitValidationDialog({
  open,
  kits,
  onClose,
  onConfirm,
}: {
  open: boolean;
  kits: KitToValidate[];
  onClose: () => void;
  onConfirm: (resolutions: KitResolution[]) => void;
}) {
  /** Por kit: a composição escolhida e as quantidades conferidas (texto digitado). */
  const [chosen, setChosen] = useState<Record<number, { option: number; quantities: Record<string, string> }>>({});

  useEffect(() => {
    if (open) setChosen({});
  }, [open, kits]);

  const choose = (kit: KitToValidate, option: number) => {
    const parts = optionsFor(kit)[option].parts;
    setChosen((current) => ({
      ...current,
      [kit.index]: { option, quantities: Object.fromEntries(parts.map((part) => [part.productId, formatInput(part.quantity, 3)])) },
    }));
  };

  /** Quantidade digitada: número de 0 em diante (zero tira o item); outro texto não vale. */
  const quantityOf = (text: string | undefined) => {
    const value = parseQuantity(text ?? '');
    return Number.isFinite(value) && value >= 0 && /^\s*\d+([.,]\d{1,3})?\s*$/.test(text ?? '') ? value : null;
  };
  const resolutions = kits.map((kit): KitResolution | null => {
    const pick = chosen[kit.index];
    if (!pick) return null;
    const option = optionsFor(kit)[pick.option];
    if (option.simple) return { index: kit.index, simple: true };
    const parts = option.parts.map((part) => ({ productId: part.productId, quantity: quantityOf(pick.quantities[part.productId]) }));
    if (parts.some((part) => part.quantity === null)) return null;
    const components = parts.filter((part) => part.quantity! > 0) as { productId: string; quantity: number }[];
    return components.length ? { index: kit.index, components } : null;
  });
  const complete = resolutions.every((resolution) => resolution !== null);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Conferir os itens do kit"
      description="A composição vendida não pôde ser confirmada. Confira com quem atendeu o que saiu do balcão: só os itens validados saem do estoque."
      size="lg"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button disabled={!complete} onClick={() => complete && onConfirm(resolutions as KitResolution[])}>
            Registrar com estes itens
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        {kits.map((kit) => {
          const options = optionsFor(kit);
          const pick = chosen[kit.index];
          return (
            <fieldset key={kit.index} className="rounded-lg border border-slate-200 p-3">
              <legend className="px-1 text-sm font-semibold text-slate-900">{kit.name}</legend>
              <p className="text-xs text-slate-600">Motivo: {kit.reason}.</p>
              <div className="mt-2 space-y-1.5" role="radiogroup" aria-label={`Composição de ${kit.name}`}>
                {options.map((option, i) => (
                  <label key={option.label} className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-slate-50">
                    <input type="radio" name={`kit-${kit.index}`} checked={pick?.option === i} onChange={() => choose(kit, i)} className="mt-1" />
                    <span className="min-w-0">
                      <span className="block font-medium text-slate-800">{option.label}</span>
                      <span className="block text-xs break-words text-slate-500">
                        {option.simple
                          ? `Sai do estoque o próprio "${kit.name}", sem os itens do kit.`
                          : option.parts.map((part) => `${formatInput(part.quantity, 3)} × ${part.name}`).join(', ')}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
              {pick && !options[pick.option].simple && (
                <ul className="mt-3 space-y-1.5 border-t border-slate-100 pt-3">
                  {options[pick.option].parts.map((part) => {
                    const invalid = quantityOf(pick.quantities[part.productId]) === null;
                    return (
                    <li key={part.productId} className="flex items-center justify-between gap-3 text-sm">
                      <span className="min-w-0 truncate text-slate-700">
                        {part.name}
                        {invalid && <span className="ml-2 text-xs font-medium text-red-600">quantidade inválida</span>}
                      </span>
                      <input
                        aria-invalid={invalid}
                        inputMode="decimal"
                        autoComplete="off"
                        aria-label={`Quantidade de ${part.name} que saiu`}
                        value={pick.quantities[part.productId] ?? ''}
                        onChange={(event) =>
                          setChosen((current) => ({
                            ...current,
                            [kit.index]: { ...pick, quantities: { ...pick.quantities, [part.productId]: event.target.value } },
                          }))
                        }
                        className="h-9 w-24 rounded-md border border-slate-300 px-2 text-right tabular-nums aria-[invalid=true]:border-red-500"
                      />
                    </li>
                    );
                  })}
                  <li className="text-xs text-slate-500">Quantidade zero tira o item. Pelo menos um item precisa ter saído.</li>
                </ul>
              )}
            </fieldset>
          );
        })}
      </div>
    </Modal>
  );
}
