import { key,present,requireWhen } from '../protocol/input.js';
import { scopeAttendee,actorName } from '../protocol/identity.js';
import { writeEvent } from '../persistence/journal.js';
import { getEvent,phase } from '../operators/events.js';

export const findTurn = (db,event,subject) =>
  db.one('SELECT * FROM queue WHERE event=? AND subject=?',event,subject);

export function turnView(db,row) {
  const ahead = row.status === 'waiting'
    ? db.one("SELECT count(*) AS n,coalesce(sum(party_size),0) AS seats FROM queue WHERE event=? " +
      "AND status='waiting' AND turn<?",row.event,row.turn)
    : {n:null,seats:null};
  return {
    event:row.event,turn:row.turn,joinedAt:row.joined_at,status:row.status,
    partySize:row.party_size,kind:row.party_size>1?'group':'solo',
    bypassedRounds:row.bypassed_rounds,
    ahead:ahead.n,aheadSeats:ahead.seats,reason:row.exit_reason
  };
}

export function inspectTurn(db,actor,event) {
  scopeAttendee(actor,event);
  return turnView(db,present(findTurn(db,event,actor.subject),'TURN_UNKNOWN'));
}

export function joinLine(db,actor,id,at) {
  scopeAttendee(actor,id);
  const event = getEvent(db,id);
  const previous = findTurn(db,id,actor.subject);
  if (previous) return { ...turnView(db,previous),repeated:true };
  requireWhen(phase(event,at) !== 'closed',409,'EVENT_CLOSED');
  const attendee = present(
    db.one('SELECT party_size FROM attendees WHERE event=? AND subject=?',id,actor.subject),
    'ATTENDEE_UNKNOWN');
  const { lastInsertRowid: turn } = db.write(
    "INSERT INTO queue(event,subject,joined_at,party_size,status) VALUES (?,?,?,?,'waiting')",
    id,actor.subject,at,attendee.party_size);
  writeEvent(db,at,actorName(actor),'line.joined',id,String(turn),{partySize:attendee.party_size});
  return { ...turnView(db,findTurn(db,id,actor.subject)),repeated:false };
}

export function leaveLine(db,actor,id,at) {
  scopeAttendee(actor,id);
  const row = present(findTurn(db,id,actor.subject),'TURN_UNKNOWN');
  if (row.status === 'cancelled' && row.exit_reason === 'attendee_left') {
    return { ...turnView(db,row),repeated:true };
  }
  requireWhen(row.status === 'waiting' || row.status === 'offered',409,'TURN_NO_LONGER_CANCELLABLE');
  cancelTurn(db,row,'attendee_left');
  writeEvent(db,at,actorName(actor),'line.left',id,String(row.turn),{
    partySize:row.party_size,releasedSeats:row.status==='offered'?row.party_size:0});
  return { ...turnView(db,findTurn(db,id,actor.subject)),repeated:false };
}

export function cancelTurn(db,row,reason) {
  db.write("UPDATE allowances SET kind='revoked' WHERE turn=? AND kind='offered'",row.turn);
  db.write("UPDATE queue SET status='cancelled',exit_reason=? WHERE turn=?",reason,row.turn);
}

export function suspendAttendee(db,actor,id,subject,at) {
  const attendee = present(db.one('SELECT * FROM attendees WHERE event=? AND subject=?',id,subject),
    'ATTENDEE_UNKNOWN');
  if (attendee.suspended_at !== null) return { event:id,subject,suspendedAt:attendee.suspended_at,repeated:true };
  const row = findTurn(db,id,subject);
  if (row && (row.status === 'offered' || row.status === 'waiting')) cancelTurn(db,row,'attendee_suspended');
  db.write('UPDATE attendees SET suspended_at=? WHERE event=? AND subject=?',at,id,subject);
  writeEvent(db,at,actor.name,'attendee.suspended',id,subject,{
    partySize:attendee.party_size,
    checkoutContinues:row?.status === 'processing'
  });
  return { event:id,subject,suspendedAt:at,repeated:false };
}

export function candidates(db,id,limit) {
  return db.all(`SELECT q.turn,q.subject,q.party_size,q.bypassed_rounds FROM queue q JOIN attendees a
    ON a.event=q.event AND a.subject=q.subject
    WHERE q.event=? AND q.status='waiting' AND a.suspended_at IS NULL ORDER BY q.turn LIMIT ?`,id,limit);
}
