/**
 * Lockfile das dependências que vão no instalador, tirado do package-lock.json da raiz.
 *
 * O instalador instala as dependências de produção numa pasta própria ("stage"). Sem lockfile, cada
 * geração resolveria as faixas de versão (^x.y.z) de novo e poderia levar versões diferentes das que
 * os testes usaram: o instalador não seria reproduzível. Aqui cada dependência do app é resolvida no
 * package-lock.json da raiz como o Node resolveria a partir da API (apps/api), com a mesma versão e o
 * mesmo hash de integridade, e o resultado vira o lockfile da pasta do app (instalado com "npm ci").
 */

/** Pasta que contém o pacote (node_modules/a/node_modules/b → node_modules/a; node_modules/a → raiz). */
function parentOf(path) {
  const i = path.lastIndexOf('/node_modules/');
  return i >= 0 ? path.slice(0, i) : '';
}

/** Resolução do Node dentro do lockfile: node_modules da pasta do pacote, depois das pastas acima. */
function resolve(packages, from, name) {
  for (let base = from; ; base = parentOf(base)) {
    const key = `${base ? `${base}/` : ''}node_modules/${name}`;
    if (packages[key]) return key;
    if (!base) return null;
  }
}

/**
 * @param {{ packages: Record<string, any> }} rootLock package-lock.json da raiz (lockfileVersion 3)
 * @param {{ name: string, version: string, dependencies: Record<string, string>, from?: string }} app
 */
export function stageLockfile(rootLock, { name, version, dependencies, from = 'apps/api' }) {
  const source = rootLock.packages;
  if (rootLock.lockfileVersion !== 3 || !source) throw new Error('package-lock.json da raiz precisa ser lockfileVersion 3');
  const workspace = `${from}/`;
  const packages = { '': { name, version, dependencies } };
  /** Chave no lockfile do app: o que era da API (apps/api/node_modules/x) fica na raiz do app. */
  const target = (key) => (key.startsWith(workspace) ? key.slice(workspace.length) : key);
  const visited = new Set();
  const queue = Object.keys(dependencies).map((dependency) => ({ from, dependency, optional: false }));

  while (queue.length) {
    const { from: origin, dependency, optional } = queue.shift();
    const key = resolve(source, origin, dependency);
    if (!key) {
      if (optional) continue;
      throw new Error(`Dependência "${dependency}" (de ${origin || 'raiz'}) fora do package-lock.json: rode "npm install" e gere de novo`);
    }
    if (visited.has(key)) continue;
    visited.add(key);
    const entry = source[key];
    if (entry.link) throw new Error(`"${dependency}" é um pacote do próprio projeto (link): não vai no instalador`);

    const placed = target(key);
    if (packages[placed] && packages[placed].version !== entry.version) {
      throw new Error(`Conflito de versão de "${dependency}" no instalador (${packages[placed].version} × ${entry.version})`);
    }
    const { dev: _dev, devOptional, ...copy } = entry;
    if (devOptional) copy.optional = true;
    packages[placed] = copy;

    for (const name of Object.keys(entry.dependencies ?? {})) queue.push({ from: key, dependency: name, optional: false });
    for (const name of Object.keys(entry.optionalDependencies ?? {})) queue.push({ from: key, dependency: name, optional: true });
    for (const name of Object.keys(entry.peerDependencies ?? {})) {
      queue.push({ from: key, dependency: name, optional: Boolean(entry.peerDependenciesMeta?.[name]?.optional) });
    }
  }
  return { name, version, lockfileVersion: 3, requires: true, packages };
}
