import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

const UNIQUE_FIELD_MESSAGES: Record<string, string> = {
  sku: 'Já existe um produto com este SKU (verifique também a lixeira)',
  barcode: 'Já existe um produto com este código de barras (verifique também a lixeira)',
  username: 'Já existe um usuário com esse login',
};

/**
 * Traduz erros conhecidos do banco em respostas amigáveis, sem vazar detalhes internos.
 * Devolve null quando o erro não é uma situação esperada (vira erro interno com código de referência).
 */
export function translatePrismaError(error: Prisma.PrismaClientKnownRequestError): [number, string] | null {
  switch (error.code) {
    case 'P2002': {
      const fields = ([] as string[]).concat((error.meta?.target as string[] | string) ?? []);
      const field = fields.find((f) => UNIQUE_FIELD_MESSAGES[f]);
      return [HttpStatus.CONFLICT, field ? UNIQUE_FIELD_MESSAGES[field] : 'Registro duplicado'];
    }
    case 'P2025':
      return [HttpStatus.NOT_FOUND, 'Registro não encontrado'];
    case 'P2003':
      return [HttpStatus.CONFLICT, 'Registro em uso por outros dados'];
    default:
      return null;
  }
}
