import { Prisma, PrismaClient } from '@prisma/client';

type Tx = Prisma.TransactionClient;

/**
 * Travas de linha das operações que mexem em dinheiro ou estoque.
 *
 * Ordem das travas (sempre a mesma, para duas transações nunca esperarem uma pela outra):
 *   0. a operação enviada pelo aparelho, pelo id gerado nele (venda ou movimentação da fila) — o
 *      descarte da fila segura só esta (e a auditoria, no fim);
 *   1. o caixa (turno) ou a nota de entrada;
 *   2. a venda;
 *   3. o cliente (fiado);
 *   4. o vale-troca e as parcelas;
 *   5. os produtos, em ordem crescente de id;
 *   6. a cadeia da auditoria (AuditService.logInTransaction), sempre o último passo: quem a segura não
 *      espera mais nenhuma trava de negócio, então ela não entra em ciclo com as outras.
 *
 * Exclusivas usam "FOR NO KEY UPDATE", nunca "FOR UPDATE": nenhuma dessas operações muda a chave
 * da linha, e "FOR UPDATE" conflitaria com a trava leve que o PostgreSQL põe na linha citada por
 * uma chave estrangeira (ex.: o produto, quando a venda grava os itens) — essa trava segue a ordem
 * dos itens, não a dos ids, e o conflito vira deadlock.
 */

/** Ordem crescente de id (a ordem em que os produtos são travados). */
export const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Espaço das travas por operação (as travas de chave dupla não se misturam com as de chave única). */
const OPERATION_LOCK_SPACE = 7301;

/**
 * Trava a venda ou movimentação pelo id gerado no aparelho, antes de existir a linha: gravar e descartar
 * a mesma operação passam um de cada vez. Sem isso, o descarte podia conferir "não gravada" enquanto a
 * gravação ainda estava em andamento, e ela entrava logo depois de sair da fila.
 */
export async function lockOperation(tx: Tx, id: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${OPERATION_LOCK_SPACE}::int, hashtext(${id}))`;
}

/** Trava o produto antes de ler algo que depende do saldo (ex.: custo médio na entrada de nota). */
export async function lockProduct(tx: Tx, productId: string) {
  await tx.$queryRaw`SELECT id FROM products WHERE id = ${productId}::uuid FOR NO KEY UPDATE`;
}

/**
 * Trava o caixa e devolve a situação dele já travado (null se não existe).
 *  - "share": várias vendas ao mesmo tempo, mas o fechamento espera todas terminarem;
 *  - "exclusive": fechamento e saídas de dinheiro (sangria, devolução em dinheiro), que conferem
 *    o dinheiro da gaveta e não podem ser intercaladas com nada do mesmo caixa.
 */
export async function lockCashSession(tx: Tx, sessionId: string, mode: 'share' | 'exclusive'): Promise<string | null> {
  return (await lockCashSessionRow(tx, sessionId, mode))?.status ?? null;
}

/**
 * Trava o caixa como lockCashSession e devolve também o aparelho responsável pelo turno (null: turno
 * aberto antes da regra de aparelho). Conferido com o caixa travado, uma transferência do turno não
 * passa no meio de uma sangria, suprimento ou fechamento.
 */
export async function lockCashSessionRow(tx: Tx, sessionId: string, mode: 'share' | 'exclusive'): Promise<{ status: string; deviceId: string | null } | null> {
  const rows =
    mode === 'exclusive'
      ? await tx.$queryRaw<{ status: string; deviceId: string | null }[]>`
          SELECT status::text AS status, "deviceId"::text AS "deviceId" FROM cash_sessions WHERE id = ${sessionId}::uuid FOR NO KEY UPDATE`
      : await tx.$queryRaw<{ status: string; deviceId: string | null }[]>`
          SELECT status::text AS status, "deviceId"::text AS "deviceId" FROM cash_sessions WHERE id = ${sessionId}::uuid FOR SHARE`;
  return rows[0] ?? null;
}

/**
 * Trava a nota de entrada: salvar o rascunho, excluir e lançar a mesma nota passam um de cada vez,
 * e o lançamento usa exatamente os itens gravados. Devolve a situação dela (null se não existe).
 */
export async function lockInvoice(tx: Tx, invoiceId: string): Promise<string | null> {
  const rows = await tx.$queryRaw<{ status: string }[]>`SELECT status::text AS status FROM purchase_invoices WHERE id = ${invoiceId}::uuid FOR NO KEY UPDATE`;
  return rows[0]?.status ?? null;
}

/** Trava a venda (cancelamento e devoluções da mesma venda passam um de cada vez). Devolve a situação dela. */
export async function lockSale(tx: Tx, saleId: string): Promise<string | null> {
  const rows = await tx.$queryRaw<{ status: string }[]>`SELECT status::text AS status FROM sales WHERE id = ${saleId}::uuid FOR NO KEY UPDATE`;
  return rows[0]?.status ?? null;
}

/**
 * Trava o cliente para conferir o limite do fiado (duas vendas no fiado ao mesmo tempo não estouram o limite)
 * e para receber o fiado (dois recebimentos do mesmo cliente passam um de cada vez).
 * Vendas que só citam o cliente não esperam.
 */
export async function lockCustomer(tx: Tx, customerId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM customers WHERE id = ${customerId}::uuid FOR NO KEY UPDATE`;
  return rows.length > 0;
}

/**
 * Limites das transações do caixa. Sem isso valem os padrões do Prisma (2 s para conseguir conexão,
 * 5 s de duração), curtos demais para uma venda grande num computador modesto ou com outro caixa
 * segurando a mesma trava por um instante.
 */
export const POS_TRANSACTION = { maxWait: 10_000, timeout: 30_000 } as const;

const MAX_ATTEMPTS = 3;

/**
 * Conflito que o banco resolve desfazendo uma das transações: deadlock (40P01) ou falha de
 * serialização (40001). O Prisma às vezes traduz para P2034, às vezes repassa o erro bruto.
 */
export function isTransactionConflict(error: unknown) {
  if (error instanceof Prisma.PrismaClientKnownRequestError) return error.code === 'P2034';
  if (error instanceof Prisma.PrismaClientUnknownRequestError) return /\b(40P01|40001)\b/.test(error.message);
  return false;
}

/**
 * Transação interativa com limites de tempo e nova tentativa automática em conflito.
 * Repetir é seguro: a transação desfeita não deixou nada gravado. Só repete trabalho de banco —
 * efeitos externos (auditoria, e-mail, impressão) ficam fora do `work`.
 */
export async function transactionWithRetry<T>(
  prisma: PrismaClient,
  work: (tx: Tx) => Promise<T>,
  options: { maxWait: number; timeout: number } = POS_TRANSACTION,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(work, options);
    } catch (error) {
      if (!isTransactionConflict(error) || attempt >= MAX_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt + Math.random() * 30));
    }
  }
}
