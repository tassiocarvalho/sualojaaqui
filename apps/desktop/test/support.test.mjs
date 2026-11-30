import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { crc32, inflateRawSync } from 'node:zlib';
import { buildSupportPackage, createZip, redact, rotateLog, tail } from '../src/support.mjs';

const dir = mkdtempSync(join(tmpdir(), 'vl-support-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Lê o .zip pelo diretório central (como o Windows faz) e confere o CRC de cada arquivo. */
function readZip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'sem o fim do diretório central');
  const count = buffer.readUInt16LE(end + 10);
  let pointer = buffer.readUInt32LE(end + 16);
  const files = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buffer.readUInt32LE(pointer), 0x02014b50);
    const checksum = buffer.readUInt32LE(pointer + 16);
    const size = buffer.readUInt32LE(pointer + 20);
    const nameLength = buffer.readUInt16LE(pointer + 28);
    const local = buffer.readUInt32LE(pointer + 42);
    const name = buffer.subarray(pointer + 46, pointer + 46 + nameLength).toString('utf8');
    assert.equal(buffer.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + buffer.readUInt16LE(local + 26);
    const content = inflateRawSync(buffer.subarray(start, start + size));
    assert.equal(crc32(content), checksum, `CRC de ${name}`);
    files[name] = content.toString('utf8');
    pointer += 46 + nameLength;
  }
  return files;
}

describe('redact', () => {
  it('esconde senhas, chaves, tokens e dados pessoais', () => {
    const text = [
      'DATABASE_URL=postgresql://vl_estoque:S3nh@F0rte@127.0.0.1:5434/vl_estoque',
      '{"password":"Minha-Senha-1","pin":"482915","jwtSecret":"abc123"}',
      'PDV_API_KEY=chave-de-integracao-0123456789 AUDIT_SECRET: xyz',
      'Authorization: Bearer abc.def.ghi  cookie vl_session=s%3Aabc.def',
      'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig-abc',
      'chave ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345-6789',
      'cliente maria.silva@gmail.com CPF 123.456.789-09 e 12345678909, CNPJ 12.345.678/0001-90',
    ].join('\n');
    const clean = redact(text);
    for (const secret of ['S3nh', 'Minha-Senha-1', '482915', 'abc123', 'chave-de-integracao', 'xyz', 'abc.def.ghi', 'eyJhbGci', 'ABCD-EFGH', 'maria.silva', '123.456.789-09', '12345678909', '12.345.678/0001-90']) {
      assert.ok(!clean.includes(secret), `vazou "${secret}" em:\n${clean}`);
    }
    assert.match(clean, /postgresql:\/\/\*\*\*@127\.0\.0\.1:5434/); // o endereço continua útil para o suporte
  });

  it('mantém o que o suporte precisa ler', () => {
    const line = '[2026-11-30T14:00:00.000Z] ERROR [Erro] ERR-7K2Q9F POST /api/sales usuário=3f1c: falha no banco (porta 5434)';
    assert.equal(redact(line), line);
    assert.equal(redact('Produto 7891234567895 (EAN-13) sem estoque'), 'Produto 7891234567895 (EAN-13) sem estoque');
  });
});

describe('rotateLog', () => {
  it('gira acima do limite e guarda só os últimos', () => {
    const file = join(dir, 'app.log');
    for (let i = 1; i <= 5; i++) {
      writeFileSync(file, `rodada ${i} `.repeat(20));
      assert.equal(rotateLog(file, { maxBytes: 100, keep: 3 }), true);
    }
    assert.equal(existsSync(file), false); // o app cria um novo ao abrir
    assert.match(readFileSync(join(dir, 'app.1.log'), 'utf8'), /rodada 5/);
    assert.match(readFileSync(join(dir, 'app.3.log'), 'utf8'), /rodada 3/);
    assert.equal(existsSync(join(dir, 'app.4.log')), false);
  });

  it('abaixo do limite não mexe', () => {
    const file = join(dir, 'pequeno.log');
    writeFileSync(file, 'ok');
    assert.equal(rotateLog(file, { maxBytes: 100 }), false);
    assert.equal(readFileSync(file, 'utf8'), 'ok');
  });
});

describe('arquivo para o suporte', () => {
  it('zip válido com os logs (sem segredos), o resumo e o leia-me', () => {
    const logsDir = mkdtempSync(join(dir, 'logs-'));
    writeFileSync(join(logsDir, 'app.log'), 'Iniciando V&L Estoque 1.4.0\nsenha=Segredo-123\nERR-ABCDEF GET /api/x\n');
    writeFileSync(join(logsDir, 'app.1.log'), 'log antigo\n');
    writeFileSync(join(logsDir, 'postgres.log'), 'database system is ready to accept connections\n');
    const zip = buildSupportPackage({ logsDir, info: { versao: '1.4.0', banco: 'postgresql://u:p@127.0.0.1:5434/db' } });
    const files = readZip(zip);
    assert.deepEqual(Object.keys(files).sort(), ['LEIA-ME.txt', 'logs/app.1.log', 'logs/app.log', 'logs/postgres.log', 'sistema.json']);
    assert.match(files['logs/app.log'], /ERR-ABCDEF/);
    assert.ok(!files['logs/app.log'].includes('Segredo-123'));
    const info = JSON.parse(files['sistema.json']);
    assert.equal(info.versao, '1.4.0');
    assert.equal(info.banco, 'postgresql://***@127.0.0.1:5434/db');
  });

  it('nomes com acento e arquivo vazio', () => {
    const files = readZip(createZip([{ name: 'relatório.txt', data: 'ação' }, { name: 'vazio.txt', data: '' }]));
    assert.equal(files['relatório.txt'], 'ação');
    assert.equal(files['vazio.txt'], '');
  });

  it('de log grande, só o final, começando numa linha inteira', () => {
    const file = join(dir, 'grande.log');
    writeFileSync(file, Array.from({ length: 1000 }, (_, i) => `linha ${i}`).join('\n'));
    const text = tail(file, 200);
    assert.match(text, /^\[\.\.\. início do arquivo omitido \.\.\.\]\nlinha \d+\n/);
    assert.match(text, /linha 999$/);
  });
});
