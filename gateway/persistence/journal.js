import { canonical,mac,same } from '../protocol/seals.js';
import { requireWhen,serial } from '../protocol/input.js';

const first = '0'.repeat(64);

export function writeEvent(db,at,actor,kind,event,target,data = {}) {
  const last = db.one('SELECT sequence,commitment FROM journal ORDER BY sequence DESC LIMIT 1');
  const frame = {
    sequence:(last?.sequence ?? 0)+1,at,actor,kind,event,target,
    data:canonical(data),previous:last?.commitment ?? first
  };
  const commitment = mac(db.master,'journal',frame);
  db.write('INSERT INTO journal VALUES (?,?,?,?,?,?,?,?,?)',
    frame.sequence,at,actor,kind,event,target,frame.data,frame.previous,commitment);
  return commitment;
}

export function verifyJournal(db) {
  let sequence = 0;
  let commitment = first;
  for (;;) {
    const entries = db.all('SELECT * FROM journal WHERE sequence>? ORDER BY sequence LIMIT 256',sequence);
    for (const { commitment: digest,...frame } of entries) {
      requireWhen(frame.sequence === sequence+1 && frame.previous === commitment &&
        same(digest,mac(db.master,'journal',frame)),500,'JOURNAL_INTEGRITY',{sequence:frame.sequence});
      sequence = frame.sequence;
      commitment = digest;
    }
    if (entries.length < 256) return { sequence, commitment };
  }
}

export function journalPage(db,after,limit) {
  serial(after,'after');
  serial(limit,'limit',1,100);
  const rows = db.all('SELECT * FROM journal WHERE sequence>? ORDER BY sequence LIMIT ?',after,limit+1);
  const entries = rows.slice(0,limit).map(row=>({...row,data:JSON.parse(row.data)}));
  return { entries, next:rows.length>limit?entries.at(-1).sequence:null };
}
