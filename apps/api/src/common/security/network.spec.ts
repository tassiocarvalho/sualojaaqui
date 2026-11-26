import { describe, expect, it } from 'vitest';
import { isLoopback, isPrivateLan, matchesAllowList, normalizeIp, parseAllowList } from './network';

describe('rede local', () => {
  it('reconhece as faixas privadas e recusa a internet e o próprio computador', () => {
    for (const ip of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.50', '169.254.10.1', 'fd00::1', 'fe80::1']) {
      expect(isPrivateLan(ip)).toBe(true);
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '127.0.0.1', '::1', '200.150.1.1', 'impressora', '']) {
      expect(isPrivateLan(ip)).toBe(false);
    }
  });

  it('entende IPv4 vindo por socket IPv6', () => {
    expect(normalizeIp('::ffff:192.168.0.9')).toBe('192.168.0.9');
    expect(isPrivateLan('::ffff:192.168.0.9')).toBe(true);
    expect(isLoopback('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopback('::1')).toBe(true);
  });
});

describe('lista de IPs permitidos', () => {
  it('aceita IP exato e rede com máscara', () => {
    const list = parseAllowList(' 192.168.0.10 , 10.0.0.0/8,::1');
    expect(matchesAllowList('192.168.0.10', list)).toBe(true);
    expect(matchesAllowList('::ffff:10.20.30.40', list)).toBe(true);
    expect(matchesAllowList('::1', list)).toBe(true);
    expect(matchesAllowList('192.168.0.11', list)).toBe(false);
  });

  it('recusa entradas inválidas', () => {
    expect(() => parseAllowList('192.168.0.300')).toThrow();
    expect(() => parseAllowList('10.0.0.0/33')).toThrow();
    expect(() => parseAllowList('loja.com')).toThrow();
  });
});
