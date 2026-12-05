import { uuid } from './format';

/**
 * Identificação deste aparelho (o computador ou o navegador do caixa), gerada uma vez e guardada nele.
 * Vai em toda requisição (X-Device-Id): o turno do caixa fica com o aparelho que o abriu, e só ele lança
 * sangria e suprimento e fecha, porque o que ficou sem confirmação do servidor só ele sabe. Abas do mesmo
 * navegador são o mesmo aparelho. Sem armazenamento, vale enquanto a página estiver aberta.
 */
const KEY = 'pdv:device';
const VALID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let memory: string | null = null;

export function deviceId(): string {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored && VALID.test(stored)) return stored;
    localStorage.setItem(KEY, uuid());
    // Lido de volta: duas abas abertas juntas na primeira vez ficam com a mesma identificação.
    return localStorage.getItem(KEY) ?? (memory ??= uuid());
  } catch {
    return (memory ??= uuid());
  }
}
