/**
 * Comprovante do operador para as vendas feitas sem internet.
 *
 * O caixa recebe este token (assinado pelo servidor) enquanto está online e o guarda junto de cada venda
 * offline. Quando a venda é enviada — talvez horas depois, com outra pessoa logada no mesmo computador —,
 * o servidor sabe quem vendeu de verdade e confere as autorizações (desconto, fiado) desse operador.
 * Sem ele, bastaria o aparelho dizer "foi o gerente" para escapar da autorização do supervisor.
 *
 * Não serve como sessão: não tem a versão do token (`tv`) que o AuthGuard exige.
 */
export const OFFLINE_OPERATOR_AUDIENCE = 'offline-operator';
/** Uma venda pode ficar dias na fila (computador desligado, internet fora). */
export const OFFLINE_OPERATOR_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface OfflineOperatorPayload {
  sub: string;
  typ: 'offline-operator';
  canSell?: boolean;
  iat?: number;
  exp?: number;
}
