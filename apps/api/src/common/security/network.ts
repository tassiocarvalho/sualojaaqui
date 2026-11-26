import { isIP } from 'node:net';

/**
 * Regras de rede usadas pela integração (quem pode chamar) e pela impressora de rede
 * (para onde a API pode abrir conexão). Só IPv4/IPv6 literais: nomes são resolvidos antes.
 */

/** Tira o prefixo "::ffff:" que o Node põe em IPv4 recebido por um socket IPv6. */
export function normalizeIp(ip: string | undefined | null): string {
  const value = (ip ?? '').trim();
  return value.toLowerCase().startsWith('::ffff:') && isIP(value.slice(7)) === 4 ? value.slice(7) : value;
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function inIpv4Cidr(ip: string, base: string, bits: number): boolean {
  if (bits === 0) return true;
  const mask = (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

export function isLoopback(ip: string): boolean {
  const value = normalizeIp(ip);
  if (isIP(value) === 4) return inIpv4Cidr(value, '127.0.0.0', 8);
  return value === '::1';
}

/** Rede local (privada ou link-local), sem o próprio computador (loopback). */
export function isPrivateLan(ip: string): boolean {
  const value = normalizeIp(ip);
  if (isIP(value) === 4) {
    return (
      inIpv4Cidr(value, '10.0.0.0', 8) ||
      inIpv4Cidr(value, '172.16.0.0', 12) ||
      inIpv4Cidr(value, '192.168.0.0', 16) ||
      inIpv4Cidr(value, '169.254.0.0', 16)
    );
  }
  if (isIP(value) === 6) {
    const first = parseInt(value.split(':')[0] || '0', 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80; // fc00::/7 e fe80::/10
  }
  return false;
}

/** Lê "192.168.0.10, 10.0.0.0/8" numa lista de regras. Entradas inválidas derrubam a inicialização. */
export function parseAllowList(text: string): string[] {
  const entries = text
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of entries) {
    const [ip, bits, extra] = entry.split('/');
    const version = isIP(ip);
    const validBits = bits === undefined || (/^\d+$/.test(bits) && Number(bits) <= (version === 4 ? 32 : 128));
    if (!version || extra !== undefined || !validBits || (bits !== undefined && version !== 4)) {
      throw new Error(`PDV_ALLOWED_IPS: "${entry}" não é um IP válido (use IPv4, IPv4/máscara ou IPv6)`);
    }
  }
  return entries;
}

export function matchesAllowList(ip: string, entries: string[]): boolean {
  const value = normalizeIp(ip);
  return entries.some((entry) => {
    const [base, bits] = entry.split('/');
    if (bits === undefined) return normalizeIp(base) === value;
    return isIP(value) === 4 && inIpv4Cidr(value, base, Number(bits));
  });
}

/** Portas RAW/JetDirect usadas por impressoras térmicas de rede. */
export const PRINTER_PORT_MIN = 9100;
export const PRINTER_PORT_MAX = 9109;
