import { inject } from 'vitest';

// Definido antes de qualquer import da API: config/env.ts valida o ambiente ao ser carregado.
// Valores explícitos para não depender do .env de desenvolvimento.
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: inject('databaseUrl'),
  JWT_SECRET: 'segredo-de-teste-com-mais-de-32-caracteres-0123456789',
  SESSION_HOURS: '12',
  COOKIE_SECURE: 'false',
  HOST: '127.0.0.1',
  PORT: '3999', // não usada: cada arquivo sobe a API numa porta livre
  WEB_ORIGIN: 'http://localhost:5173',
  PDV_API_KEY: 'chave-de-integracao-de-teste-0123456789',
  PDV_ALLOWED_IPS: '',
  AUDIT_SECRET: '',
  AUDIT_ANCHOR_FILE: inject('auditAnchorFile'),
  TLS_PORT: '',
  INITIAL_ADMIN_PASSWORD: 'Admin-Inicial-123',
});
