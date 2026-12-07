import { advanceLine,expireOffers,occupancy } from './permits.js';
import { getEvent,phase } from '../operators/events.js';
import { serial } from '../protocol/input.js';
import { writeEvent } from '../persistence/journal.js';

export function sweepClosedLine(db,event,at,limit=200) {
  if (phase(event,at)!=='closed') return 0;
  const rows = db.all("SELECT turn FROM queue WHERE event=? AND status='waiting' ORDER BY turn LIMIT ?",
    event.id,limit);
  for (const row of rows) {
    db.write("UPDATE queue SET status='expired',exit_reason='event_closed' WHERE turn=?",row.turn);
    writeEvent(db,at,'system','line.closed',event.id,String(row.turn));
  }
  return rows.length;
}

export function pollClosedTurn(db,id,subject,at) {
  const event = getEvent(db,id);
  if (phase(event,at)!=='closed') return;
  const row = db.one("SELECT turn FROM queue WHERE event=? AND subject=? AND status='waiting'",id,subject);
  if (!row) return;
  db.write("UPDATE queue SET status='expired',exit_reason='event_closed' WHERE turn=?",row.turn);
  writeEvent(db,at,'system','line.closed',id,String(row.turn));
}

function sweepCandidates(db,after,limit,at) {
  return db.all(`SELECT e.* FROM events e WHERE e.id>? AND (
    (e.opens_at<=? AND e.closes_at>? AND e.paused=0 AND EXISTS(
      SELECT 1 FROM queue q WHERE q.event=e.id AND q.status='waiting'
    )) OR EXISTS(
      SELECT 1 FROM allowances a WHERE a.event=e.id AND a.kind='offered' AND a.deadline<=?
    ) OR (e.closes_at<=? AND EXISTS(
      SELECT 1 FROM queue q WHERE q.event=e.id AND q.status='waiting'
    ))
  ) ORDER BY e.id LIMIT ?`,after,at,at,at,at,limit);
}

export function scheduler(db,{eventsPerTick=12,permitsPerTick=40}={}) {
  serial(eventsPerTick,'eventsPerTick',1,100);
  serial(permitsPerTick,'permitsPerTick',1,100);
  let marker = '';
  return {
    tick(at) {
      return db.atomic(()=>{
        const page = sweepCandidates(db,marker,eventsPerTick,at);
        if (page.length < eventsPerTick && marker!=='') {
          page.push(...sweepCandidates(db,'',eventsPerTick-page.length,at).filter(row=>row.id<=marker));
        }
        const changes = [];
        for (const row of page) {
          if (phase(row,at)==='open') {
            const report = advanceLine(db,{name:'scheduler'},row.id,at,permitsPerTick);
            if (report.issued.length || report.expired) changes.push(report);
          } else {
            const permits = expireOffers(db,row.id,at);
            const turns = sweepClosedLine(db,row,at);
            if (permits || turns) changes.push({event:row.id,expired:permits,closed:turns});
          }
        }
        marker = page.at(-1)?.id ?? '';
        return changes;
      });
    }
  };
}

export function admissionPreview(db,id,at) {
  const event = getEvent(db,id);
  const state = phase(event,at);
  const load = occupancy(db,event,at);
  const { count: waiting } = db.one("SELECT count(*) AS count FROM queue WHERE event=? AND status='waiting'",id);
  const { deadline } = db.one(`SELECT min(deadline) AS deadline FROM allowances
    WHERE event=? AND kind='offered' AND deadline>?`,id,at);
  const { issued } = db.one(`SELECT min(issued_at) AS issued FROM allowances
    WHERE event=? AND issued_at>?`,id,at-event.interval_ms);
  const permittedNow = state==='open'?Math.min(waiting,load.capacityLeft,load.paceLeft,100):0;
  const reasons = [];
  if (state!=='open') reasons.push(state);
  if (load.capacityLeft===0) reasons.push('capacity');
  if (load.paceLeft===0) reasons.push('pace');
  if (waiting===0) reasons.push('empty');
  return {
    event:id,state,observedAt:at,waiting,permittedNow,reasons,occupancy:load,
    nextPossiblePermitExpiry:deadline,oldestRecentIssueLeavesAt:issued===null?null:issued+event.interval_ms
  };
}
