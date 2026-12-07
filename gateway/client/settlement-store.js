import { DatabaseSync } from 'node:sqlite';
import { choice,hex,key,present,requireWhen } from '../protocol/input.js';

const schema = `
  CREATE TABLE IF NOT EXISTS work (
    checkout TEXT PRIMARY KEY,
    request TEXT NOT NULL,
    event TEXT NOT NULL,
    token TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('assigned','resolved','reported')),
    outcome TEXT CHECK(outcome IN ('accepted','declined')),
    provider_reference TEXT UNIQUE,
    reported_at INTEGER,
    CHECK((status='assigned')=(outcome IS NULL)),
    CHECK((status='reported')=(reported_at IS NOT NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS incomplete_work ON work(event,checkout) WHERE status!='reported';
`;

export function settlementStore(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;');
    db.exec(schema);
  } catch (error) {
    db.close();
    throw error;
  }
  const load = (id)=>db.prepare('SELECT * FROM work WHERE checkout=?').get(id);
  const bound = (id,token)=>{
    const row = present(load(id),'LOCAL_WORK_UNKNOWN');
    requireWhen(row.token===token,409,'LOCAL_ASSIGNMENT_CHANGED');
    return row;
  };
  const atomic = (fn)=>{
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  return {
    prepare(assignment) {
      const id = hex(assignment.id,'checkout');
      const token = hex(assignment.token,'token');
      const event = key(assignment.event,'event');
      const request = key(assignment.request,'request');
      return atomic(()=>{
        db.prepare(`INSERT INTO work(checkout,request,event,token,status)
          VALUES (?,?,?,?,'assigned') ON CONFLICT(checkout) DO NOTHING`).run(id,request,event,token);
        const row = bound(id,token);
        requireWhen(row.event===event && row.request===request,409,'LOCAL_ASSIGNMENT_CHANGED');
        return row;
      });
    },
    resolved(id,token,result) {
      choice(result.outcome,['accepted','declined'],'outcome');
      key(result.reference,'reference');
      return atomic(()=>{
        const current = bound(id,token);
        if (current.status==='assigned') {
          const reference = db.prepare('SELECT checkout FROM work WHERE provider_reference=?').get(result.reference);
          requireWhen(!reference,409,'LOCAL_REFERENCE_USED');
          db.prepare(`UPDATE work SET status='resolved',outcome=?,provider_reference=?
            WHERE checkout=?`).run(result.outcome,result.reference,id);
        } else {
          requireWhen(current.outcome===result.outcome && current.provider_reference===result.reference,
            409,'LOCAL_OUTCOME_CHANGED');
        }
        return bound(id,token);
      });
    },
    reported(id,token,result) {
      return atomic(()=>{
        const current = bound(id,token);
        requireWhen(current.status!=='assigned' && result.id===id && result.result===current.outcome,
          409,'LOCAL_CONFIRMATION_MISMATCH');
        if (current.status==='reported') {
          requireWhen(current.reported_at===result.completedAt,409,'LOCAL_CONFIRMATION_CHANGED');
        } else {
          db.prepare("UPDATE work SET status='reported',reported_at=? WHERE checkout=?")
            .run(result.completedAt,id);
        }
        return bound(id,token);
      });
    },
    outstanding(event,limit) {
      return db.prepare(`SELECT * FROM work WHERE event=? AND status!='reported'
         ORDER BY checkout LIMIT ?`).all(event,limit);
    },
    close() { db.close(); }
  };
}

export function localProcessor(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS results (
        checkout TEXT PRIMARY KEY,
        request TEXT NOT NULL,
        event TEXT NOT NULL,
        outcome TEXT NOT NULL,
        reference TEXT NOT NULL UNIQUE
      ) STRICT;`);
  } catch (error) {
    db.close();
    throw error;
  }
  const resolve = db.prepare('SELECT * FROM results WHERE checkout=?');
  const create = db.prepare(`INSERT INTO results VALUES (?,?,?,?,?)
    ON CONFLICT(checkout) DO NOTHING`);
  return {
    settle(work) {
      const outcome = work.request.startsWith('decline-')?'declined':'accepted';
      const reference = 'p-'+hex(work.checkout,'checkout').slice(0,40);
      create.run(work.checkout,work.request,work.event,outcome,reference);
      const row = resolve.get(work.checkout);
      requireWhen(row.event===work.event && row.request===work.request,409,'PROVIDER_REQUEST_CHANGED');
      return {outcome:row.outcome,reference:row.reference};
    },
    close() { db.close(); }
  };
}
