/**
 * Certificados para o HTTPS da rede local, gerados aqui mesmo (sem OpenSSL nem dependências).
 *
 * - Autoridade local (CA): instalada uma vez no celular para o navegador confiar no sistema. Ela tem
 *   "restrição de nomes": só vale para localhost, o nome deste computador e IPs de rede privada. Mesmo
 *   que a chave dela vazasse, não serviria para se passar por sites da internet.
 * - Certificado do servidor: assinado pela CA, com os IPs atuais do computador. Se o IP mudar, só ele
 *   é refeito e o celular continua confiando.
 *
 * Chaves ECDSA P-256 e assinatura SHA-256. Os certificados são montados em DER (X.509 v3).
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';

// ─── DER (subconjunto usado aqui) ────────────────────────────────────────────

function length(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
};
const seq = (...parts) => tlv(0x30, ...parts);
const set = (...parts) => tlv(0x31, ...parts);
const explicit = (n, ...parts) => tlv(0xa0 + n, ...parts);
const octets = (buffer) => tlv(0x04, buffer);
const bitString = (buffer) => tlv(0x03, Buffer.from([0]), buffer);
const utf8 = (text) => tlv(0x0c, Buffer.from(text, 'utf8'));
const bool = (value) => tlv(0x01, Buffer.from([value ? 0xff : 0]));

function integer(buffer) {
  let bytes = Buffer.from(buffer);
  while (bytes.length > 1 && bytes[0] === 0 && !(bytes[1] & 0x80)) bytes = bytes.subarray(1);
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return tlv(0x02, bytes);
}

function oid(text) {
  const [a, b, ...rest] = text.split('.').map(Number);
  const bytes = [40 * a + b];
  for (const value of rest) {
    const chunk = [value & 0x7f];
    for (let v = value >> 7; v > 0; v >>= 7) chunk.unshift(0x80 | (v & 0x7f));
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function time(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const text =
    `${date.getUTCFullYear()}`.slice(date.getUTCFullYear() < 2050 ? 2 : 0) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return tlv(date.getUTCFullYear() < 2050 ? 0x17 : 0x18, Buffer.from(text, 'ascii'));
}

/** Nome distinto: O=V&L Estoque, CN=<nome>. */
function distinguishedName(commonName) {
  return seq(set(seq(oid('2.5.4.10'), utf8('V&L Estoque'))), set(seq(oid('2.5.4.3'), utf8(commonName))));
}

function ipBytes(ip) {
  if (isIP(ip) === 4) return Buffer.from(ip.split('.').map(Number));
  throw new Error(`Só IPv4 no certificado: ${ip}`);
}

const extension = (id, critical, value) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));

// ─── Montagem ────────────────────────────────────────────────────────────────

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));
const DAY = 24 * 60 * 60 * 1000;

function spkiOf(publicKey) {
  const key = publicKey.type === 'public' ? publicKey : createPublicKey(publicKey);
  return key.export({ type: 'spki', format: 'der' });
}

/** Identificador da chave (SHA-1 do BIT STRING da chave pública, como no RFC 5280). */
function keyIdentifier(spki) {
  // Para P-256 o BIT STRING é sempre o final de 65 bytes (0x04 || X || Y).
  return createHash('sha1').update(spki.subarray(spki.length - 65)).digest();
}

function buildCertificate({ subject, issuer, spki, issuerKeyId, signingKey, notBefore, notAfter, extensions }) {
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  serial[0] |= 0x01;
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    ECDSA_SHA256,
    distinguishedName(issuer),
    seq(time(notBefore), time(notAfter)),
    distinguishedName(subject),
    spki,
    explicit(
      3,
      seq(
        ...extensions,
        extension('2.5.29.14', false, octets(keyIdentifier(spki))),
        extension('2.5.29.35', false, seq(tlv(0x80, issuerKeyId))),
      ),
    ),
  );
  const signature = sign('sha256', tbs, signingKey);
  const der = seq(tbs, ECDSA_SHA256, bitString(signature));
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
}

const newKeyPair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pemKey = (key) => key.export({ type: 'pkcs8', format: 'pem' });

/** Nome do computador num formato aceito em certificado (letras, números e hífen). */
export const safeHostName = (host) =>
  String(host ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 63);

/**
 * Autoridade local, válida por 10 anos, restrita a localhost, ao nome do computador e às redes privadas.
 */
export function createLocalCa(hostName) {
  const { privateKey, publicKey } = newKeyPair();
  const spki = spkiOf(publicKey);
  const host = safeHostName(hostName);
  const now = Date.now();
  const privateRanges = [
    ['10.0.0.0', '255.0.0.0'],
    ['172.16.0.0', '255.240.0.0'],
    ['192.168.0.0', '255.255.0.0'],
    ['169.254.0.0', '255.255.0.0'],
    ['127.0.0.0', '255.0.0.0'],
  ];
  const permitted = [
    tlv(0x82, Buffer.from('localhost', 'ascii')),
    ...(host ? [tlv(0x82, Buffer.from(host, 'ascii'))] : []),
    ...privateRanges.map(([ip, mask]) => tlv(0x87, Buffer.concat([ipBytes(ip), ipBytes(mask)]))),
  ];
  const cert = buildCertificate({
    subject: 'Autoridade local',
    issuer: 'Autoridade local',
    spki,
    issuerKeyId: keyIdentifier(spki),
    signingKey: privateKey,
    notBefore: new Date(now - DAY),
    notAfter: new Date(now + 3650 * DAY),
    extensions: [
      extension('2.5.29.19', true, seq(bool(true), integer(Buffer.from([0])))), // CA, sem intermediárias
      extension('2.5.29.15', true, tlv(0x03, Buffer.from([0x01, 0x06]))), // keyCertSign + cRLSign
      extension('2.5.29.30', true, seq(explicit(0, ...permitted.map((general) => seq(general))))),
    ],
  });
  return { certPem: cert, keyPem: pemKey(privateKey), host };
}

/**
 * Certificado do servidor (até 800 dias: limite aceito pelo iPhone), para localhost,
 * o nome do computador e os IPs informados.
 */
export function createServerCert(ca, hostName, ips) {
  const caKey = createPrivateKey(ca.keyPem);
  const caSpki = spkiOf(createPublicKey(caKey));
  const { privateKey, publicKey } = newKeyPair();
  const host = safeHostName(hostName);
  const now = Date.now();
  const altNames = [
    tlv(0x82, Buffer.from('localhost', 'ascii')),
    ...(host ? [tlv(0x82, Buffer.from(host, 'ascii'))] : []),
    tlv(0x87, ipBytes('127.0.0.1')),
    ...ips.filter((ip) => isIP(ip) === 4 && ip !== '127.0.0.1').map((ip) => tlv(0x87, ipBytes(ip))),
  ];
  const cert = buildCertificate({
    subject: host || 'localhost',
    issuer: 'Autoridade local',
    spki: spkiOf(publicKey),
    issuerKeyId: keyIdentifier(caSpki),
    signingKey: caKey,
    notBefore: new Date(now - DAY),
    notAfter: new Date(now + 800 * DAY),
    extensions: [
      extension('2.5.29.19', true, seq()), // não é CA
      extension('2.5.29.15', true, tlv(0x03, Buffer.from([0x07, 0x80]))), // digitalSignature
      extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))), // serverAuth
      extension('2.5.29.17', false, seq(...altNames)),
    ],
  });
  return { certPem: cert, keyPem: pemKey(privateKey) };
}

/** O certificado do servidor ainda serve? (mesma CA, mesmos IPs e pelo menos 30 dias de validade). */
export function serverCertCovers(certPem, caPem, ips) {
  try {
    const cert = new X509Certificate(certPem);
    const ca = new X509Certificate(caPem);
    if (!cert.checkIssued(ca) || !cert.verify(ca.publicKey)) return false;
    if (new Date(cert.validTo).getTime() - Date.now() < 30 * DAY) return false;
    return ips.every((ip) => cert.checkIP(ip) !== undefined);
  } catch {
    return false;
  }
}

/** Versão DER (.cer) da CA, o formato que Android e iPhone instalam com um toque. */
export const caDer = (caPem) => new X509Certificate(caPem).raw;

export const caFingerprint = (caPem) => new X509Certificate(caPem).fingerprint256;
