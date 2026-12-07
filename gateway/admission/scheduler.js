import { advanceLine,expireOffers,occupancy,planRound } from './permits.js';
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
            if (report.issued.length || report.expired || report.bypassed.length) changes.push(report);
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
  const waitingRows = db.all(
    "SELECT turn,subject,party_size,bypassed_rounds FROM queue WHERE event=? AND status='waiting' ORDER BY turn",id);
  const waiting = waitingRows.length;
  const waitingSeats = waitingRows.reduce((sum,row)=>sum+row.party_size,0);
  const { deadline } = db.one(`SELECT min(deadline) AS deadline FROM allowances
    WHERE event=? AND kind='offered' AND deadline>?`,id,at);
  const { issued } = db.one(`SELECT min(issued_at) AS issued FROM allowances
    WHERE event=? AND issued_at>?`,id,at-event.interval_ms);
  const plan = state==='open' ? planRound(db,event,at,100,load) : null;
  const issuedSeatsNow = plan ? plan.issued.reduce((sum,item)=>sum+item.partySize,0) : 0;
  const groups = waitingRows.filter(row=>row.party_size>1).map(row=>{
    const decision = plan?.decisions.find(item=>item.turn===row.turn);
    const reason = decision && !decision.issue
      ? (decision.bypass ? 'group_waiting' : decision.reason)
      : null;
    return {
      turn:row.turn,partySize:row.party_size,waitedRounds:row.bypassed_rounds,
      maxRounds:event.group_max_rounds,
      willIssue:decision?.issue === true,
      willBypass:decision?.bypass === true,
      reason,
      shortfall:decision && !decision.issue && decision.shortfall!==undefined ?
        {needed:decision.needed,available:decision.available,shortfall:decision.shortfall} : null
    };
  });
  const reasons = [];
  if (state!=='open') reasons.push(state);
  if (load.capacityLeft===0) reasons.push('capacity');
  if (load.paceLeft===0) reasons.push('pace');
  if (waiting===0) reasons.push('empty');
  const blocked = (plan?.blocked ?? []).map(item=>{
    const detail = {turn:item.turn,partySize:item.partySize,reason:item.reason};
    if (item.shortfall!==undefined) detail.shortfall={
      needed:item.needed,available:item.available,shortfall:item.shortfall};
    if (item.blockedBy!==undefined) detail.blockedBy=item.blockedBy;
    if (item.waitedRounds!==undefined) detail.waitedRounds=item.waitedRounds;
    if (item.maxRounds!==undefined) detail.maxRounds=item.maxRounds;
    return detail;
  });
  return {
    event:id,state,observedAt:at,waiting,waitingSeats,
    permittedNow:plan?plan.issued.length:0,permittedSeatsNow:issuedSeatsNow,
    soloAdvance:event.solo_advance,groupMaxRounds:event.group_max_rounds,
    soloReservePass:plan?plan.soloPassed:0,
    reasons:[...new Set(reasons)],blocked,
    groups,
    nextPossiblePermitExpiry:deadline,oldestRecentIssueLeavesAt:issued===null?null:issued+event.interval_ms,
    occupancy:load
  };
}
