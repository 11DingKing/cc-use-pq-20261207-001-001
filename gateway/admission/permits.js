import { findTurn,candidates,turnView } from './line.js';
import { getEvent,phase } from '../operators/events.js';
import { present,requireWhen,serial } from '../protocol/input.js';
import { canonical,mac,reference,seal,unseal } from '../protocol/seals.js';
import { scopeAttendee } from '../protocol/identity.js';
import { writeEvent } from '../persistence/journal.js';

export function expireOffers(db,id,at) {
  const expired = db.all(`SELECT id,turn FROM allowances WHERE event=? AND kind='offered'
     AND deadline<=? ORDER BY deadline,turn`,id,at);
  for (const item of expired) {
    db.write("UPDATE allowances SET kind='expired' WHERE id=?",item.id);
    db.write("UPDATE queue SET status='expired',exit_reason='permit_expired' WHERE turn=?",item.turn);
    writeEvent(db,at,'system','permit.expired',id,item.id,{turn:item.turn});
  }
  return expired.length;
}

export function occupancy(db,event,at) {
  const { count: offered } = db.one(`SELECT count(*) AS count FROM allowances
    WHERE event=? AND kind='offered' AND deadline>?`,event.id,at);
  const { count: processing } = db.one(`SELECT count(*) AS count FROM checkouts WHERE event=?
    AND status IN ('pending','assigned')`,event.id);
  const { count: recent } = db.one(`SELECT count(*) AS count FROM allowances WHERE event=? AND issued_at>?`,
    event.id,at-event.interval_ms);
  return {
    offered,processing,recent,
    capacityLeft:Math.max(0,event.capacity-offered-processing),
    paceLeft:Math.max(0,event.pace-recent)
  };
}

export function advanceLine(db,actor,id,at,limit = 100) {
  serial(limit,'limit',1,100);
  const event = getEvent(db,id);
  const expired = expireOffers(db,id,at);
  const current = occupancy(db,event,at);
  const state = phase(event,at);
  if (state !== 'open') return {event:id,state,issued:[],expired,occupancy:current};
  const budget = Math.min(current.capacityLeft,current.paceLeft,limit);
  const eligible = candidates(db,id,budget);
  const issued = [];
  for (const row of eligible) {
    const permit = reference();
    const expires = Math.min(at+event.permit_ms,event.closes_at);
    db.write(`INSERT INTO allowances(id,turn,event,issued_at,deadline,generation,kind)
      VALUES (?,?,?,?,?,?,'offered')`,permit,row.turn,id,at,expires,event.version);
    db.write("UPDATE queue SET status='offered' WHERE turn=?",row.turn);
    writeEvent(db,at,actor.name,'permit.issued',id,permit,{turn:row.turn,deadline:expires,generation:event.version});
    issued.push({turn:row.turn,deadline:expires});
  }
  return {event:id,state,issued,expired,occupancy:occupancy(db,event,at)};
}

function body(db,permit,subject) {
  return {
    event:permit.event,id:permit.id,turn:permit.turn,deadline:permit.deadline,
    generation:permit.generation, audience:mac(db.master,'audience',{event:permit.event,subject})
  };
}

export function attendeePermit(db,actor,id,at) {
  scopeAttendee(actor,id);
  const row = present(findTurn(db,id,actor.subject),'TURN_UNKNOWN');
  const view = turnView(db,row);
  if (row.status !== 'offered') return view;
  const permit = present(db.one("SELECT * FROM allowances WHERE turn=? AND kind='offered'",row.turn),'PERMIT_UNKNOWN');
  requireWhen(at < permit.deadline,410,'PERMIT_EXPIRED');
  return { ...view,deadline:permit.deadline,permit:seal(db.master,'permit',body(db,permit,actor.subject)) };
}

export function bindPermit(db,actor,event,signed) {
  scopeAttendee(actor,event);
  const claims = unseal(db.master,'permit',signed);
  requireWhen(claims.event === event,403,'PERMIT_SCOPE_MISMATCH');
  const permit = present(db.one('SELECT * FROM allowances WHERE event=? AND id=?',event,claims.id),'PERMIT_UNKNOWN');
  const turn = db.one('SELECT * FROM queue WHERE turn=?',permit.turn);
  requireWhen(turn.subject === actor.subject &&
    canonical(body(db,permit,actor.subject)) === canonical(claims),
  403,'PERMIT_SCOPE_MISMATCH');
  return permit;
}
