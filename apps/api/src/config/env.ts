import 'dotenv/config';
import { z } from 'zod';

const optionalText = z
  .string()
  .optional()
  .transform((value) => value?.trim() || undefined);

/** Variáveis de ambiente validadas na inicialização: a API não sobe com configuração insegura. */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().url(),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  WEB_ORIGIN: z.string().url().default('http://localhost:5173'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET precisa ter pelo menos 32 caracteres'),
  SESSION_HOURS: z.coerce.number().int().min(1).max(24).default(12),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  PDV_API_KEY: z.string().min(24).optional().or(z.literal('').transform(() => undefined)),
  /** IPs/redes (CIDR) que podem usar a integração, separados por vírgula. Vazio = só a rede local. */
  PDV_ALLOWED_IPS: optionalText,
  /** Chave da cadeia de integridade da auditoria. Vazio = derivada do JWT_SECRET. */
  AUDIT_SECRET: z.string().min(32).optional().or(z.literal('').transform(() => undefined)),
  /**
   * Chave dos segredos guardados no banco (senha do e-mail). O app desktop deriva da chave de recuperação
   * do backup: a restauração num computador novo continua lendo esses segredos. Vazio = derivada do JWT_SECRET.
   */
  DATA_SECRET: z.string().min(32).optional().or(z.literal('').transform(() => undefined)),
  /** Arquivo fora do banco com o último elo da auditoria (detecta registros apagados no fim). */
  AUDIT_ANCHOR_FILE: optionalText,
  /** HTTPS para a rede local: porta extra e certificado (PFX com senha, ou PEM). */
  TLS_PORT: z.coerce.number().int().positive().optional().or(z.literal('').transform(() => undefined)),
  TLS_PFX_FILE: optionalText,
  TLS_PFX_PASSPHRASE: optionalText,
  TLS_CERT_FILE: optionalText,
  TLS_KEY_FILE: optionalText,
});

const checkedSchema = envSchema.superRefine((value, ctx) => {
  if (value.TLS_PORT && !value.TLS_PFX_FILE && !(value.TLS_CERT_FILE && value.TLS_KEY_FILE)) {
    ctx.addIssue({ code: 'custom', path: ['TLS_PORT'], message: 'informe TLS_PFX_FILE ou TLS_CERT_FILE e TLS_KEY_FILE' });
  }
});

const parsed = checkedSchema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
  throw new Error(`Configuração inválida no arquivo .env:\n${issues}`);
}

export const env = parsed.data;
export const isProduction = env.NODE_ENV === 'production';
