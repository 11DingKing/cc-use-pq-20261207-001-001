import { DatabaseSync } from 'node:sqlite';
import { schema,migrations } from './schema.js';
import { requireWhen } from '../protocol/input.js';
import { mac, same } from '../protocol/seals.js';

export function openStore(location, master) {
  const sqlite = new DatabaseSync(location);
  try {
    sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    sqlite.exec('BEGIN IMMEDIATE');
    const { user_version: version } = sqlite.prepare('PRAGMA user_version').get();
    requireWhen(version >= 0 && version <= 2, 500, 'UNKNOWN_SCHEMA_VERSION');
    if (version === 0) {
      sqlite.exec(schema);
      sqlite.prepare('INSERT INTO meta VALUES (?,?)').run('master',mac(master,'master','database'));
    } else {
      for (let step = version; step < 2; step++) migrations[step + 1](sqlite);
    }
    const key = sqlite.prepare("SELECT value FROM meta WHERE name='master'").get();
    requireWhen(key && same(key.value,mac(master,'master','database')),500,'MASTER_KEY_MISMATCH');
    sqlite.exec('COMMIT');
  } catch (error) {
    sqlite.close();
    throw error;
  }
  let active = false;
  return {
    master,
    one(sql, ...values) { return sqlite.prepare(sql).get(...values); },
    all(sql, ...values) { return sqlite.prepare(sql).all(...values); },
    write(sql, ...values) { return sqlite.prepare(sql).run(...values); },
    atomic(operation) {
      requireWhen(!active,500,'NESTED_TRANSACTION');
      sqlite.exec('BEGIN IMMEDIATE');
      active = true;
      try {
        const result = operation();
        requireWhen(typeof result?.then !== 'function',500,'ASYNC_TRANSACTION');
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      } finally {
        active = false;
      }
    },
    close() { sqlite.close(); }
  };
}
