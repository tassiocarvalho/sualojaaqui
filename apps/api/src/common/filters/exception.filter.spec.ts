import { ArgumentsHost, BadRequestException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppExceptionFilter, errorReference } from './exception.filter';

function run(error: unknown, request: Record<string, unknown> = { method: 'POST', path: '/api/sales', user: { id: 'u-1' } }) {
  const sent: { status?: number; body?: Record<string, unknown> } = {};
  const response = {
    headersSent: false,
    status(code: number) {
      sent.status = code;
      return this;
    },
    json(body: Record<string, unknown>) {
      sent.body = body;
      return this;
    },
  };
  const host = { switchToHttp: () => ({ getResponse: () => response, getRequest: () => request }) } as unknown as ArgumentsHost;
  new AppExceptionFilter().catch(error, host);
  return sent;
}

const prismaError = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError('falha', { code, clientVersion: 'teste', meta });

describe('AppExceptionFilter', () => {
  afterEach(() => vi.restoreAllMocks());

  it('erro esperado responde como sempre, sem código de referência', () => {
    const sent = run(new BadRequestException('Informe a quantidade'));
    expect(sent.status).toBe(400);
    expect(sent.body).toMatchObject({ statusCode: 400, message: 'Informe a quantidade' });
    expect(sent.body).not.toHaveProperty('reference');
  });

  it('erro conhecido do banco vira mensagem amigável', () => {
    expect(run(prismaError('P2002', { target: ['sku'] })).body?.message).toContain('SKU');
    expect(run(prismaError('P2025')).status).toBe(404);
  });

  it('erro inesperado: 500 com código na mensagem e a mesma referência no log, sem a query', () => {
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const sent = run(new TypeError('cannot read x of undefined'), { method: 'GET', path: '/api/reports/sales', user: { id: 'u-9' } });
    expect(sent.status).toBe(500);
    const reference = sent.body?.reference as string;
    expect(reference).toMatch(/^ERR-[A-HJ-NP-Z2-9]{6}$/);
    expect(sent.body?.message).toContain(reference);
    expect(sent.body?.message).not.toContain('cannot read'); // detalhe interno não vai para a tela
    const [line] = logged.mock.calls[0] as [string];
    expect(line).toContain(reference);
    expect(line).toContain('GET /api/reports/sales usuário=u-9');
    expect(line).toContain('cannot read x of undefined');
  });

  it('erro de banco não previsto também ganha código de referência', () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const sent = run(prismaError('P1001'));
    expect(sent.status).toBe(500);
    expect(sent.body?.reference).toMatch(/^ERR-/);
  });

  it('JSON malformado (erro do body-parser) continua 400', () => {
    const parseError = Object.assign(new SyntaxError('Unexpected token'), { status: 400, expose: true });
    expect(run(parseError)).toMatchObject({ status: 400, body: { statusCode: 400 } });
  });

  it('códigos de referência variam', () => {
    expect(new Set(Array.from({ length: 50 }, errorReference)).size).toBe(50);
  });
});
