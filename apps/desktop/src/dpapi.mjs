/**
 * Proteção de dados pelo Windows (DPAPI, escopo do usuário).
 *
 * O texto protegido só pode ser lido pelo mesmo usuário do Windows neste computador: copiar o
 * arquivo para outra máquina, ou abri-lo com outro usuário, não revela nada. Sem depender da
 * pasta de dados do Electron: o segredo sobrevive a uma reinstalação do app.
 */
import { spawnSync } from 'node:child_process';

const ENTROPY = 'vl-estoque-config-v1';

const script = (operation) => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$data = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$entropy = [Text.Encoding]::UTF8.GetBytes('${ENTROPY}')
$result = [System.Security.Cryptography.ProtectedData]::${operation}($data, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($result))
`;

function run(operation, inputBase64) {
  const encoded = Buffer.from(script(operation), 'utf16le').toString('base64');
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { input: inputBase64, encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`DPAPI ${operation} falhou: ${(result.stderr || '').trim().slice(0, 300)}`);
  return result.stdout.trim();
}

export const dpapiAvailable = () => process.platform === 'win32';

export function protect(text) {
  return run('Protect', Buffer.from(text, 'utf8').toString('base64'));
}

export function unprotect(blob) {
  return Buffer.from(run('Unprotect', blob), 'base64').toString('utf8');
}
