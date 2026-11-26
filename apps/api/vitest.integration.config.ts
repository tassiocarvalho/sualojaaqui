import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

/** Testes de integração: API real (mesmos middlewares da produção) contra um PostgreSQL descartável. */
export default defineConfig({
  // SWC gera os metadados de decorators que a injeção de dependências do NestJS usa.
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['test/integration/**/*.spec.ts'],
    environment: 'node',
    globalSetup: ['test/integration/global-setup.ts'],
    setupFiles: ['test/integration/setup-env.ts'],
    // Um arquivo por vez: cada um começa com o banco limpo.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
