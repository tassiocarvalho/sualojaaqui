/**
 * Logs e arquivo para o suporte.
 *
 * - Os logs giram ao abrir o sistema: passou de 5 MB, vira app.1.log (guardando os 3 últimos), e o disco
 *   da loja nunca enche de log.
 * - O arquivo para o suporte (.zip) junta os logs e um resumo do computador e do sistema. Antes de entrar
 *   no arquivo, tudo passa por `redact`: senhas, chaves, tokens, e-mails e CPF/CNPJ viram "***".
 *   A loja vê o arquivo na Área de Trabalho e decide para quem mandar: nada sai do computador sozinho.
 */
import { existsSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const KEEP_ROTATED = 3;
/** De cada log, só o final (o que interessa para o suporte e mantém o arquivo pequeno para o WhatsApp). */
const TAIL_BYTES = 2 * 1024 * 1024;

/** app.log → app.1.log → app.2.log ... (o mais antigo sai). Chamado antes de abrir o log para escrita. */
export function rotateLog(file, { maxBytes = MAX_LOG_BYTES, keep = KEEP_ROTATED } = {}) {
  if (!existsSync(file) || statSync(file).size < maxBytes) return false;
  const rotated = (n) => file.replace(/\.log$/, `.${n}.log`);
  rmSync(rotated(keep), { force: true });
  for (let n = keep - 1; n >= 1; n--) {
    if (existsSync(rotated(n))) renameSync(rotated(n), rotated(n + 1));
  }
  renameSync(file, rotated(1));
  return true;
}

/** Logs do sistema (atuais e girados), do mais novo para o mais antigo. */
export function logFiles(logsDir) {
  const names = ['app', 'postgres'].flatMap((base) => [`${base}.log`, ...Array.from({ length: KEEP_ROTATED }, (_, i) => `${base}.${i + 1}.log`)]);
  return names.map((name) => join(logsDir, name)).filter((path) => existsSync(path));
}

const SECRET_KEYS = 'password|passphrase|senha|secret|token|pin|api[_-]?key|recovery[_-]?key|jwt|authorization|cookie|dbPassword|adminPassword';

/** Tira do texto o que não pode ir para o suporte. Na dúvida, esconde. */
export function redact(text) {
  return (
    text
      // Endereço do banco com usuário e senha (até o último "@": a senha pode conter "@").
      .replace(/(postgres(?:ql)?:\/\/)[^\s/]*@/gi, '$1***@')
      // Cabeçalho de autorização e cookie de sessão (antes da regra de chave=valor, que pararia no "Bearer").
      .replace(/(Bearer\s+)[\w.~+/=-]+/gi, '$1***')
      .replace(/(vl_session=)[^;\s]+/gi, '$1***')
      // chave=valor, "chave": "valor", chave: valor (senhas, tokens, PIN, chaves de API...).
      .replace(new RegExp(`((?:${SECRET_KEYS})\\w*["']?\\s*[:=]\\s*)(["']?)[^"'\\s,;&}]+\\2`, 'gi'), '$1$2***$2')
      // Tokens JWT soltos.
      .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '***')
      // Chave de recuperação (8 grupos de 4).
      .replace(/\b[A-Z2-9]{4}(?:-[A-Z2-9]{4}){7}\b/g, '***')
      // Dados pessoais: e-mail, CPF e CNPJ.
      .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '***@***')
      .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, '***.***.***-**')
      .replace(/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g, '**.***.***/****-**')
  );
}

/** Final do arquivo, começando numa linha inteira. */
export function tail(file, bytes = TAIL_BYTES) {
  const buffer = readFileSync(file);
  if (buffer.length <= bytes) return buffer.toString('utf8');
  const text = buffer.subarray(buffer.length - bytes).toString('utf8');
  return `[... início do arquivo omitido ...]\n${text.slice(text.indexOf('\n') + 1)}`;
}

/** Data e hora no formato do .zip (MS-DOS). */
function dosDateTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

/** .zip comum (abre com dois cliques no Windows), com compressão "deflate". Nomes em UTF-8. */
export function createZip(entries, now = new Date()) {
  const { time, day } = dosDateTime(now);
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const content = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const compressed = deflateRawSync(content);
    const checksum = crc32(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // versão necessária
    header.writeUInt16LE(0x0800, 6); // nome em UTF-8
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(day, 12);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(content.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    locals.push(header, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += header.length + nameBytes.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * Monta o arquivo para o suporte: os logs (só o final de cada um) e o resumo `sistema.json`,
 * tudo sem dados sensíveis. `info` vem de quem chama (versão, Windows, disco, backups...).
 */
export function buildSupportPackage({ logsDir, info, now = new Date() }) {
  const entries = [{ name: 'sistema.json', data: redact(JSON.stringify({ geradoEm: now.toISOString(), ...info }, null, 2)) }];
  for (const file of logFiles(logsDir)) {
    entries.push({ name: `logs/${basename(file)}`, data: redact(tail(file)) });
  }
  entries.push({
    name: 'LEIA-ME.txt',
    data:
      'Arquivo gerado pelo V&L Estoque para o suporte técnico.\r\n' +
      'Contém os registros de funcionamento do sistema e um resumo do computador.\r\n' +
      'Senhas, chaves, e-mails e CPF/CNPJ foram retirados antes de gerar o arquivo.\r\n',
  });
  return createZip(entries, now);
}
