import { describe, expect, it } from 'vitest';
import { canonicalJson, ChainProblem, chainHash, GENESIS_HASH, StoredRecord, verifyBatch } from './audit-chain';

const key = Buffer.alloc(32, 7);

function buildChain(count: number): StoredRecord[] {
  const records: StoredRecord[] = [];
  let prev = GENESIS_HASH;
  for (let seq = 1; seq <= count; seq++) {
    const base = {
      seq,
      userId: 'u1',
      action: 'sale.create',
      entity: 'sale',
      entityId: `s${seq}`,
      details: { total: seq * 10.5, number: seq, nested: { b: 1, a: [1, 'x'] } },
      createdAt: new Date(Date.UTC(2026, 10, 26, 12, 0, seq)),
    };
    const hash = chainHash(key, prev, base);
    records.push({ ...base, id: `id${seq}`, hash });
    prev = hash;
  }
  return records;
}

const check = (records: StoredRecord[]) => {
  const problems: ChainProblem[] = [];
  const last = verifyBatch(key, records, { seq: 0, hash: GENESIS_HASH }, problems);
  return { problems, last };
};

describe('canonicalJson', () => {
  it('ordena as chaves (o jsonb do PostgreSQL reordena ao gravar)', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 1, e: 0 }] } })).toBe('{"a":{"c":[3,{"e":0,"f":1}],"d":2},"b":1}');
    expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}');
  });
});

describe('cadeia da auditoria', () => {
  it('aceita a cadeia intacta e confere em lotes', () => {
    const records = buildChain(5);
    expect(check(records).problems).toEqual([]);

    const problems: ChainProblem[] = [];
    const middle = verifyBatch(key, records.slice(0, 2), { seq: 0, hash: GENESIS_HASH }, problems);
    verifyBatch(key, records.slice(2), middle, problems);
    expect(problems).toEqual([]);
  });

  it('a ordem das chaves do details não muda o hash', () => {
    const [record] = buildChain(1);
    const reordered = { ...record, details: { nested: { a: [1, 'x'], b: 1 }, number: 1, total: 10.5 } };
    expect(check([reordered]).problems).toEqual([]);
  });

  it('percebe um registro alterado', () => {
    const records = buildChain(4);
    records[1] = { ...records[1], details: { total: 0.01 } };
    expect(check(records).problems.map((p) => [p.kind, p.seq])).toEqual([['altered', 2]]);
  });

  it('percebe troca de usuário ou de data', () => {
    const records = buildChain(3);
    records[2] = { ...records[2], userId: 'outro' };
    records[0] = { ...records[0], createdAt: new Date(0) };
    expect(check(records).problems.map((p) => p.seq)).toEqual([1, 3]);
  });

  it('percebe registro apagado no meio', () => {
    const records = buildChain(5);
    records.splice(2, 1);
    expect(check(records).problems.map((p) => [p.kind, p.seq])).toEqual([['gap', 4]]);
  });

  it('recusa registro forjado sem a chave', () => {
    const records = buildChain(2);
    const fake = { ...records[1], seq: 3, id: 'x', hash: chainHash(Buffer.alloc(32, 1), records[1].hash, { ...records[1], seq: 3 }) };
    expect(check([...records, fake]).problems.map((p) => [p.kind, p.seq])).toEqual([['altered', 3]]);
  });

  it('devolve o último elo conferido', () => {
    const records = buildChain(3);
    expect(check(records).last).toEqual({ seq: 3, hash: records[2].hash });
  });
});
