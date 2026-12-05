/**
 * Confere o relatório da verificação do app instalado ("V&L Estoque.exe" --smoke-test, ver src/smoke.mjs):
 *
 *   --clean               instalação nova: banco criado do zero, sem backup de atualização, admin e formas de pagamento
 *   --expected <arquivo>  atualização de uma loja (loja-1.3.1.mjs ou loja-piloto.mjs): backup conferido feito ANTES
 *                         de mexer no banco (na loja do piloto, novo: não o de antes do piloto), todas as
 *                         atualizações aplicadas e os dados da loja iguais aos de antes
 *   --no-update           abertura seguinte, já atualizada: nada a aplicar e nenhum backup de atualização
 *   --restored <arquivo>  restauração desse backup pelo suporte: dados iguais aos esperados, dados anteriores guardados
 *                         num backup conferido, login do usuário da loja e auditoria íntegra
 *
 *   node apps/desktop/scripts/verificar-atualizacao.mjs --report <relatorio.json> (--clean | --expected <arquivo> [--no-update | --restored <backup>])
 */
import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    report: { type: 'string' },
    expected: { type: 'string' },
    clean: { type: 'boolean' },
    'no-update': { type: 'boolean' },
    restored: { type: 'string' },
  },
});
if (!values.report || (!values.clean && !values.expected)) {
  console.error('Uso: node verificar-atualizacao.mjs --report <relatorio.json> (--clean | --expected <arquivo> [--no-update])');
  process.exit(2);
}

const report = JSON.parse(readFileSync(values.report, 'utf8'));
const problems = [];
const check = (ok, message) => {
  if (!ok) problems.push(message);
};

check(report.ok === true, `a verificação falhou: ${report.error ?? 'sem detalhes'}`);
check(report.api?.status === 200, `a API respondeu ${report.api?.status ?? 'nada'}`);
check(report.api?.web === 200, `a tela inicial respondeu ${report.api?.web ?? 'nada'}`);
check(report.data?.migrations?.unfinished?.length === 0, `atualizações do banco sem terminar: ${report.data?.migrations?.unfinished}`);
check(['CASH', 'PIX'].every((code) => report.data?.paymentMethods?.includes(code)), 'faltam as formas de pagamento de fábrica');

if (values.clean) {
  check(report.isNewDatabase === true, 'esperava um banco novo');
  check(report.preUpdateBackup === null, 'instalação nova não precisa de backup de atualização');
  check(isDeepStrictEqual(report.data?.users, ['admin']), `usuários: ${JSON.stringify(report.data?.users)}`);
} else {
  const expected = JSON.parse(readFileSync(values.expected, 'utf8'));
  check(report.isNewDatabase === false, 'esperava o banco da loja (não um banco novo)');
  if (values.restored) {
    check(report.restored?.file === values.restored, `restaurou ${report.restored?.file ?? 'nada'} em vez de ${values.restored}`);
    check(Boolean(report.restored?.previousData) && existsSync(report.restored.previousData), 'os dados de antes da restauração não foram guardados');
    check(report.login?.status === 200, `login do usuário da loja depois da restauração: ${report.login?.status ?? 'não testado'}`);
    check(report.login?.auditIntegrity?.ok === true, `auditoria depois da restauração: ${JSON.stringify(report.login?.auditIntegrity)}`);
  }
  if (values['no-update'] || values.restored) {
    check(report.pendingMigrations?.length === 0, `já atualizado, mas havia atualizações a aplicar: ${report.pendingMigrations}`);
    check(report.preUpdateBackup === null, 'sem atualização a aplicar, não deveria fazer backup de atualização');
  } else {
    check(report.pendingMigrations?.length > 0, 'esperava atualizações do banco a aplicar');
    const backup = report.preUpdateBackup;
    check(Boolean(backup?.file) && existsSync(backup.file), `backup de antes da atualização não encontrado: ${backup?.file}`);
    check(backup?.tables > 0 && backup?.rows > 0, `backup de antes da atualização vazio: ${JSON.stringify(backup)}`);
    // Loja que já estava numa versão anterior com o mesmo número (piloto): o backup é novo, com os dados de
    // agora, e não o de antes do piloto reaproveitado; os backups que a loja já tinha continuam lá.
    if (expected.pilotBackups) {
      check(backup?.reused !== true && !expected.pilotBackups.includes(backup?.file), `reaproveitou um backup antigo da loja: ${backup?.file}`);
      for (const old of expected.pilotBackups) check(existsSync(old), `backup que a loja já tinha sumiu: ${old}`);
    }
  }
  for (const field of ['users', 'products', 'stockMovements', 'purchaseRequests', 'sales']) {
    check(isDeepStrictEqual(report.data?.[field], expected[field]), `${field}: esperado ${JSON.stringify(expected[field])}, encontrado ${JSON.stringify(report.data?.[field])}`);
  }
}

if (problems.length) {
  console.error(`Verificação do app instalado com problemas (${values.report}):\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log(
  `OK (${values.clean ? 'instalação nova' : values.restored ? 'restauração do backup' : values['no-update'] ? 'abertura já atualizada' : 'atualização da loja'}): ` +
    `versão ${report.version}, ${report.data.migrations.applied} atualizações do banco, ${report.durationMs} ms` +
    (report.preUpdateBackup ? `, backup conferido ${report.preUpdateBackup.file} (${report.preUpdateBackup.rows} registros)` : ''),
);
