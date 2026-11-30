import { Controller, Get, Module } from '@nestjs/common';
import { APP_VERSION } from '../../common/app-version';

const startedAt = new Date().toISOString();

/**
 * Informações do sistema para a tela "Sobre o sistema" e para o suporte.
 * Só para quem está logado: a versão exata ajuda quem procura falhas conhecidas.
 */
@Controller('system')
class SystemController {
  @Get('info')
  info() {
    return { version: APP_VERSION, startedAt };
  }
}

@Module({ controllers: [SystemController] })
export class SystemModule {}
