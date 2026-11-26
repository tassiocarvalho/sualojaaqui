import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { env } from '../../config/env';
import { isLoopback, isPrivateLan, matchesAllowList, parseAllowList } from '../../common/security/network';

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Lista lida uma vez na inicialização: uma entrada inválida impede a API de subir. */
const allowList = env.PDV_ALLOWED_IPS ? parseAllowList(env.PDV_ALLOWED_IPS) : null;

/** Sem PDV_ALLOWED_IPS, só o próprio computador e a rede local podem chamar a integração. */
export function integrationIpAllowed(ip: string): boolean {
  return allowList ? matchesAllowList(ip, allowList) : isLoopback(ip) || isPrivateLan(ip);
}

/** Autentica sistemas externos (PDV) pela chave do cabeçalho X-API-Key e pela origem da chamada. */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  private readonly logger = new Logger(ApiKeyGuard.name);

  canActivate(ctx: ExecutionContext): boolean {
    if (!env.PDV_API_KEY) throw new ServiceUnavailableException('Integração com o PDV não configurada');

    const request = ctx.switchToHttp().getRequest<Request>();
    const ip = request.ip ?? request.socket.remoteAddress ?? '';
    if (!integrationIpAllowed(ip)) {
      this.logger.warn(`Integração recusada para o IP ${ip}`);
      throw new ForbiddenException('Origem não autorizada para a integração');
    }

    const provided = request.header('x-api-key') ?? '';
    // Comparação em tempo constante: não revela quantos caracteres da chave estão corretos.
    if (!timingSafeEqual(digest(provided), digest(env.PDV_API_KEY))) {
      this.logger.warn(`Chave de integração inválida (IP ${ip})`);
      throw new UnauthorizedException('Chave de integração inválida');
    }
    return true;
  }
}
