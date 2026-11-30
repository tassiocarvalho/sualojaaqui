import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import { translatePrismaError } from './prisma-errors';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O e 1/I: fácil de ditar por telefone

/** Código curto que a pessoa informa ao suporte e que aparece na mesma linha do log. */
export function errorReference() {
  return `ERR-${[...randomBytes(6)].map((byte) => ALPHABET[byte % ALPHABET.length]).join('')}`;
}

/** Erros do body-parser e afins (JSON malformado, corpo grande demais): já dizem o status certo. */
const isClientHttpError = (error: unknown): error is { status: number; message: string; expose?: boolean } =>
  typeof error === 'object' &&
  error !== null &&
  typeof (error as { status?: unknown }).status === 'number' &&
  (error as { status: number }).status >= 400 &&
  (error as { status: number }).status < 500 &&
  (error as { expose?: boolean }).expose === true;

/**
 * Filtro único de erros da API.
 *  - Erros esperados (validação, não encontrado, conflito...) respondem como sempre.
 *  - Erros conhecidos do banco viram mensagens amigáveis.
 *  - Qualquer outro erro vira "erro interno" com um código de referência: a pessoa vê o código na tela,
 *    e o suporte encontra no log a linha com o mesmo código, a rota e o usuário (sem dados da requisição).
 */
@Catch()
export class AppExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('Erro');

  catch(error: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const request = http.getRequest<Request & { user?: { id?: string } }>();
    if (response.headersSent) return;

    if (error instanceof HttpException) {
      const body = error.getResponse();
      response.status(error.getStatus()).json(typeof body === 'string' ? { statusCode: error.getStatus(), message: body } : body);
      return;
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      const known = translatePrismaError(error);
      if (known) {
        const [status, message] = known;
        response.status(status).json({ statusCode: status, message });
        return;
      }
    }
    if (isClientHttpError(error)) {
      response.status(error.status).json({ statusCode: error.status, message: error.message });
      return;
    }

    const reference = errorReference();
    // Só método, caminho (sem a query, que pode ter token) e id do usuário: nada do corpo da requisição.
    const where = `${request?.method ?? '?'} ${request?.path ?? '?'} usuário=${request?.user?.id ?? '-'}`;
    const detail = error instanceof Error ? error : new Error(String(error));
    this.logger.error(`${reference} ${where}: ${detail.message}`, detail.stack);
    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      code: 'INTERNAL_ERROR',
      reference,
      message: `Erro interno. Tente novamente; se continuar, informe ao suporte o código ${reference}.`,
    });
  }
}
