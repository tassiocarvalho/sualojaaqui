import type { INestApplication } from '@nestjs/common';
import { PrismaClient, Unit } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';

export const ADMIN_INITIAL_PASSWORD = 'Admin-Inicial-123';
export const ADMIN_PASSWORD = 'Admin-Definitiva-456';
export const ADMIN_PIN = '482915';

/** Tabelas preenchidas pelas próprias migrations (formas de pagamento de fábrica): não são apagadas. */
const KEEP_TABLES = new Set(['_prisma_migrations', 'payment_methods']);

export interface TestContext {
  app: INestApplication;
  baseUrl: string;
  prisma: PrismaClient;
  close: () => Promise<void>;
}

/** Apaga todos os dados (o banco volta ao estado de uma instalação nova). */
export async function resetDatabase(prisma: PrismaClient) {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
  const names = tables.map((t) => t.tablename).filter((name) => !KEEP_TABLES.has(name));
  if (names.length) await prisma.$executeRawUnsafe(`TRUNCATE ${names.map((n) => `"${n}"`).join(', ')} CASCADE`);
}

/** Sobe a API real (mesma configuração da produção) numa porta livre, com o banco limpo. */
export async function startApp(): Promise<TestContext> {
  const prisma = new PrismaClient();
  await resetDatabase(prisma);
  rmSync(process.env.AUDIT_ANCHOR_FILE!, { force: true });

  const { createApp } = await import('../../src/app.setup');
  // TEST_API_LOG=1 mostra os erros da API (útil para investigar um 500).
  const app = await createApp({ logger: process.env.TEST_API_LOG ? ['error', 'warn'] : false });
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as { port: number };

  return {
    app,
    baseUrl: `http://127.0.0.1:${port}/api`,
    prisma,
    close: async () => {
      await app.close();
      await prisma.$disconnect();
    },
  };
}

export interface ApiResponse<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

/** Cliente HTTP com cookie de sessão, como o navegador (inclui o cabeçalho anti-CSRF). */
export class ApiClient {
  private cookie = '';
  supervisorToken?: string;
  /** Aparelho de onde as requisições saem (o navegador manda o dele no cabeçalho X-Device-Id). */
  deviceId?: string;

  constructor(private readonly baseUrl: string) {}

  async request<T = any>(
    method: string,
    path: string,
    body?: unknown,
    options: { csrf?: boolean; headers?: Record<string, string> } = {},
  ): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = { ...options.headers };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (options.csrf !== false) headers['x-requested-with'] = 'XMLHttpRequest';
    if (this.cookie) headers.cookie = this.cookie;
    if (this.supervisorToken) headers['x-supervisor-token'] = this.supervisorToken;
    if (this.deviceId) headers['x-device-id'] = this.deviceId;

    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const [name, value] = pair.split('=');
      if (name === 'vl_session') this.cookie = value ? `${name}=${value}` : '';
    }
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* resposta sem JSON */
    }
    return { status: response.status, body: parsed as T, headers: response.headers };
  }

  get = <T = any>(path: string) => this.request<T>('GET', path);
  post = <T = any>(path: string, body: unknown = {}) => this.request<T>('POST', path, body);
  patch = <T = any>(path: string, body: unknown) => this.request<T>('PATCH', path, body);

  async login(username: string, password: string) {
    return this.post('/auth/login', { username, password });
  }

  /** A mesma pessoa logada em outro aparelho (sem gastar um login: a API limita os logins por minuto). */
  onDevice(deviceId: string) {
    const copy = new ApiClient(this.baseUrl);
    copy.cookie = this.cookie;
    copy.deviceId = deviceId;
    return copy;
  }

  hasSession() {
    return Boolean(this.cookie);
  }
}

/** Primeiro acesso do admin: senha provisória → senha definitiva, PIN, e-mail e aceite do termo. */
export async function adminClient(baseUrl: string): Promise<ApiClient> {
  const client = new ApiClient(baseUrl);
  const login = await client.login('admin', ADMIN_INITIAL_PASSWORD);
  if (login.status !== 200) throw new Error(`login do admin falhou: ${login.status} ${JSON.stringify(login.body)}`);
  const changed = await client.post('/auth/change-password', {
    newPassword: ADMIN_PASSWORD,
    pin: ADMIN_PIN,
    email: 'admin@loja-teste.com.br',
    acceptTerms: true,
  });
  if (changed.status !== 200) throw new Error(`primeiro acesso falhou: ${changed.status} ${JSON.stringify(changed.body)}`);
  return client;
}

/** Cria um usuário pela API (como o administrador faz na tela de usuários) e já faz o primeiro acesso dele. */
export async function createUser(
  admin: ApiClient,
  baseUrl: string,
  data: { username: string; role: 'CASHIER' | 'MANAGER' | 'STOCKIST'; pin?: string },
) {
  const temporary = 'Provisoria-789';
  const created = await admin.post('/users', { name: data.username, username: data.username, role: data.role, password: temporary, pin: data.pin });
  if (created.status !== 201) throw new Error(`criar usuário falhou: ${created.status} ${JSON.stringify(created.body)}`);
  const client = new ApiClient(baseUrl);
  await client.login(data.username, temporary);
  const finalPassword = 'Senha-Do-Usuario-321';
  const changed = await client.post('/auth/change-password', {
    newPassword: finalPassword,
    acceptTerms: true,
    ...(data.pin ? {} : { pin: '135790' }),
  });
  if (changed.status !== 200) throw new Error(`primeiro acesso de ${data.username} falhou: ${changed.status} ${JSON.stringify(changed.body)}`);
  return { client, id: created.body.id as string, password: finalPassword };
}

/** Produto com estoque inicial, gravado direto no banco (o cadastro pela tela tem testes próprios). */
export async function seedProduct(
  prisma: PrismaClient,
  data: { name: string; sku: string; barcode?: string; salePrice: number; stock: number; unit?: Unit },
) {
  const category =
    (await prisma.category.findFirst()) ?? (await prisma.category.create({ data: { name: 'Mercearia de teste' } }));
  return prisma.product.create({
    data: {
      name: data.name,
      sku: data.sku,
      barcode: data.barcode,
      categoryId: category.id,
      unit: data.unit ?? Unit.UN,
      avgDailyConsumption: 1,
      maxDailyConsumption: 2,
      leadTimeDays: 3,
      minimumStock: 3,
      safetyStock: 3,
      reorderPoint: 6,
      currentStock: data.stock,
      salePrice: data.salePrice,
      costPrice: data.salePrice / 2,
    },
  });
}

export const newId = () => randomUUID();
