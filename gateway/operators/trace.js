import { getEvent } from './events.js';
import { present,serial } from '../protocol/input.js';

function orderView(db,row) {
  const result = db.one('SELECT outcome,recorded_at FROM outcomes WHERE checkout=?',row.id);
  const allowance = db.one('SELECT party_size FROM allowances WHERE id=?',row.allowance);
  return {
    id:row.id,status:row.status,request:row.request,partySize:allowance.party_size,
    createdAt:row.created_at,assignedTo:row.worker,assignedAt:row.claimed_at,
    completion:result?{outcome:result.outcome,recordedAt:result.recorded_at}:null
  };
}

export function turnTrace(db,id,turn) {
  getEvent(db,id);
  serial(turn,'turn',1);
  const row = present(db.one('SELECT * FROM queue WHERE event=? AND turn=?',id,turn),'TURN_UNKNOWN');
  const allowance = db.one('SELECT * FROM allowances WHERE turn=?',turn);
  const order = allowance&&db.one('SELECT * FROM checkouts WHERE allowance=?',allowance.id);
  return {
    event:id,turn,status:row.status,reason:row.exit_reason,joinedAt:row.joined_at,
    partySize:row.party_size,kind:row.party_size>1?'group':'solo',bypassedRounds:row.bypassed_rounds,
    permit:allowance?{state:allowance.kind,issuedAt:allowance.issued_at,
      deadline:allowance.deadline,partySize:allowance.party_size,
      issuedDuringVersion:allowance.generation}:null,
    checkout:order?orderView(db,order):null
  };
}

export function history(db,id,after,limit) {
  getEvent(db,id);
  serial(after,'after');
  serial(limit,'limit',1,100);
  const page = db.all(`SELECT sequence,at,actor,kind,target,data FROM journal
    WHERE event=? AND sequence>? ORDER BY sequence LIMIT ?`,id,after,limit+1);
  const entries = page.slice(0,limit).map(row=>({
    sequence:row.sequence,at:row.at,actor:row.actor,kind:row.kind,target:row.target,data:JSON.parse(row.data)
  }));
  return {event:id,entries,next:page.length>limit?entries.at(-1).sequence:null};
}
