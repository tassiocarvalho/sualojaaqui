import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { createServer, type ServerOptions } from 'node:https';
import { APP_VERSION } from './common/app-version';
import { env } from './config/env';
import { createApp } from './app.setup';

async function bootstrap() {
  const app = await createApp();
  app.enableShutdownHooks();

  await app.listen(env.PORT, env.HOST);
  Logger.log(`V&L Estoque ${APP_VERSION}: API rodando em http://localhost:${env.PORT}/api`, 'Bootstrap');

  if (env.TLS_PORT) {
    // HTTPS para os aparelhos da rede local (celular do estoque): a sessão não trafega aberta no Wi-Fi.
    const tls: ServerOptions = env.TLS_PFX_FILE
      ? { pfx: readFileSync(env.TLS_PFX_FILE), passphrase: env.TLS_PFX_PASSPHRASE }
      : { cert: readFileSync(env.TLS_CERT_FILE!), key: readFileSync(env.TLS_KEY_FILE!) };
    const secure = createServer({ ...tls, minVersion: 'TLSv1.2' }, app.getHttpAdapter().getInstance());
    await new Promise<void>((resolve, reject) => {
      secure.once('error', reject);
      secure.listen(env.TLS_PORT, '0.0.0.0', () => resolve());
    });
    app.getHttpServer().once('close', () => secure.close());
    Logger.log(`HTTPS para a rede local na porta ${env.TLS_PORT}`, 'Bootstrap');
  }
}

void bootstrap();
