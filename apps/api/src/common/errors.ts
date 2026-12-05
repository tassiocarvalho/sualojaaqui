import { HttpException, HttpStatus } from '@nestjs/common';

/** Códigos de erro que o front-end usa para reagir (ex.: abrir o pedido de PIN). */
export enum ErrorCode {
  PIN_REQUIRED = 'PIN_REQUIRED',
  PIN_INVALID = 'PIN_INVALID',
  PIN_NOT_SET = 'PIN_NOT_SET',
  PASSWORD_CHANGE_REQUIRED = 'PASSWORD_CHANGE_REQUIRED',
  TERMS_ACCEPTANCE_REQUIRED = 'TERMS_ACCEPTANCE_REQUIRED',
  INSUFFICIENT_STOCK = 'INSUFFICIENT_STOCK',
  CONFLICT = 'CONFLICT',
  /** A ação exige um supervisor: o caixa abre o diálogo de autorização e repete a requisição. */
  AUTHORIZATION_REQUIRED = 'AUTHORIZATION_REQUIRED',
  /** Não há caixa aberto (ou o turno informado já foi fechado). */
  CASH_CLOSED = 'CASH_CLOSED',
  /** A venda ou movimentação foi descartada da fila do caixa antes de chegar: o envio atrasado é recusado. */
  DISCARDED = 'DISCARDED',
  /** O id de uma venda já gravada chegou com outro conteúdo (outra aba, outro cupom): não é reenvio, é outra venda. */
  SALE_ID_CONFLICT = 'SALE_ID_CONFLICT',
  /**
   * A composição de um kit vendido offline não pode ser confirmada (o kit mudou, ou o caixa antigo não a
   * mandou): o gerente valida os itens que saíram na conciliação. A resposta traz as composições conhecidas.
   */
  KIT_VALIDATION_REQUIRED = 'KIT_VALIDATION_REQUIRED',
  /** A forma de pagamento da venda foi excluída depois dela: recriada com o mesmo nome, a venda entra. */
  PAYMENT_METHOD_REMOVED = 'PAYMENT_METHOD_REMOVED',
  /**
   * O turno está com outro aparelho: sangria, suprimento e fechamento só no aparelho responsável (o que
   * ficou sem confirmação do servidor só ele sabe). Outro aparelho assume o turno por transferência.
   */
  CASH_OTHER_DEVICE = 'CASH_OTHER_DEVICE',
  /** O dinheiro esperado na gaveta mudou enquanto ela era contada (transferência): confere-se de novo. */
  CASH_CHANGED = 'CASH_CHANGED',
}

export class AppException extends HttpException {
  constructor(status: HttpStatus, message: string, code?: ErrorCode, extra?: Record<string, unknown>) {
    super({ statusCode: status, message, code, ...extra }, status);
  }
}

export const notFound = (what: string) => new AppException(HttpStatus.NOT_FOUND, `${what} não encontrado(a)`);
export const conflict = (message: string) => new AppException(HttpStatus.CONFLICT, message, ErrorCode.CONFLICT);
export const badRequest = (message: string) => new AppException(HttpStatus.BAD_REQUEST, message);
