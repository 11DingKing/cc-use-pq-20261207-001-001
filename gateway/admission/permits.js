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
  const { offeredSeats,offered } = db.one(`SELECT coalesce(sum(party_size),0) AS offeredSeats,
    count(*) AS offered FROM allowances WHERE event=? AND kind='offered' AND deadline>?`,event.id,at);
  const { processingSeats,processing } = db.one(`SELECT coalesce(sum(a.party_size),0) AS processingSeats,
    count(*) AS processing FROM checkouts c JOIN allowances a ON a.id=c.allowance
    WHERE c.event=? AND c.status IN ('pending','assigned')`,event.id);
  const { recentSeats,recent } = db.one(`SELECT coalesce(sum(party_size),0) AS recentSeats,
    count(*) AS recent FROM allowances WHERE event=? AND issued_at>?`,event.id,at-event.interval_ms);
  return {
    offered,offeredSeats,processing,processingSeats,recent,recentSeats,
    capacityLeft:Math.max(0,event.capacity-offeredSeats-processingSeats),
    paceLeft:Math.max(0,event.pace-recentSeats)
  };
}

function shortfallReason(row,capacityLeft,paceLeft) {
  const reasons = [];
  if (row.party_size > capacityLeft) {
    reasons.push({reason:'capacity_shortfall',needed:row.party_size,available:capacityLeft,
      shortfall:row.party_size-capacityLeft});
  }
  if (row.party_size > paceLeft) {
    reasons.push({reason:'pace_shortfall',needed:row.party_size,available:paceLeft,
      shortfall:row.party_size-paceLeft});
  }
  return reasons;
}

/**
 * Plan one admission round without writing anything. FIFO by turn. A head group that
 * cannot be fully seated may be bypassed at most solo_advance times per round, and only
 * while it has not already been bypassed group_max_rounds times. Behind a bypassed
 * group, only single-seat waiting entries may use the reserved solo progress.
 */
export function planRound(db,event,at,limit,load) {
  const waiting = candidates(db,event.id,200);
  const plan = {
    decisions:[],issued:[],bypasses:[],blocked:[],
    capacityLeft:load.capacityLeft,paceLeft:load.paceLeft,
    soloReserveLeft:event.solo_advance,soloPassed:0,permitsLeft:limit
  };
  let barrier = null;
  for (const row of waiting) {
    if (plan.permitsLeft === 0) break;
    const isGroup = row.party_size > 1;
    const fits = row.party_size <= plan.capacityLeft && row.party_size <= plan.paceLeft;
    if (barrier !== null) {
      if (!isGroup && fits && plan.soloReserveLeft > 0) {
        plan.decisions.push({turn:row.turn,partySize:row.party_size,issue:true});
        plan.soloReserveLeft--;
        plan.soloPassed++;
        plan.capacityLeft -= row.party_size;
        plan.paceLeft -= row.party_size;
        plan.permitsLeft--;
        continue;
      }
      let detail;
      if (isGroup) {
        detail = {reason:'group_behind_pending_group',blockedBy:barrier.turn};
      } else if (plan.soloReserveLeft === 0) {
        detail = {reason:'solo_reserve_spent',blockedBy:barrier.turn};
      } else {
        detail = {...(shortfallReason(row,plan.capacityLeft,plan.paceLeft)[0]
          ?? {reason:'round_limit'}),blockedBy:barrier.turn};
      }
      plan.decisions.push({turn:row.turn,partySize:row.party_size,issue:false,...detail});
      plan.blocked.push({turn:row.turn,partySize:row.party_size,...detail});
      continue;
    }
    if (fits) {
      plan.decisions.push({turn:row.turn,partySize:row.party_size,issue:true});
      plan.capacityLeft -= row.party_size;
      plan.paceLeft -= row.party_size;
      plan.permitsLeft--;
      continue;
    }
    if (isGroup && event.solo_advance > 0 &&
        row.bypassed_rounds < event.group_max_rounds) {
      plan.decisions.push({turn:row.turn,partySize:row.party_size,issue:false,
        reason:'group_waiting',bypass:true,
        waitedRounds:row.bypassed_rounds,maxRounds:event.group_max_rounds,
        ...shortfallReason(row,plan.capacityLeft,plan.paceLeft)[0]});
      plan.bypasses.push({turn:row.turn,partySize:row.party_size});
      barrier = row;
      continue;
    }
    if (isGroup && event.solo_advance > 0 &&
        row.bypassed_rounds >= event.group_max_rounds) {
      plan.decisions.push({turn:row.turn,partySize:row.party_size,issue:false,
        reason:'group_wait_due',waitedRounds:row.bypassed_rounds,maxRounds:event.group_max_rounds});
      plan.blocked.push({turn:row.turn,partySize:row.party_size,reason:'group_wait_due',
        waitedRounds:row.bypassed_rounds,maxRounds:event.group_max_rounds});
      barrier = row;
      continue;
    }
    const detail = shortfallReason(row,plan.capacityLeft,plan.paceLeft)[0] ?? {reason:'round_limit'};
    plan.decisions.push({turn:row.turn,partySize:row.party_size,issue:false,...detail});
    plan.blocked.push({turn:row.turn,partySize:row.party_size,...detail});
    if (isGroup) break;
  }
  for (const decision of plan.decisions) {
    if (decision.issue) plan.issued.push({turn:decision.turn,partySize:decision.partySize});
  }
  return plan;
}

export function advanceLine(db,actor,id,at,limit = 100) {
  serial(limit,'limit',1,100);
  const event = getEvent(db,id);
  const expired = expireOffers(db,id,at);
  const current = occupancy(db,event,at);
  const state = phase(event,at);
  if (state !== 'open') return {event:id,state,issued:[],bypassed:[],blocked:[],expired,occupancy:current};
  const plan = planRound(db,event,at,limit,current);
  const bypassed = [];
  for (const turn of plan.bypasses.map(item=>item.turn)) {
    db.write('UPDATE queue SET bypassed_rounds=bypassed_rounds+1 WHERE turn=?',turn);
    const row = db.one('SELECT subject,party_size,bypassed_rounds FROM queue WHERE turn=?',turn);
    writeEvent(db,at,actor.name,'group.bypassed',id,String(turn),{
      partySize:row.party_size,waitedRounds:row.bypassed_rounds,maxRounds:event.group_max_rounds});
    bypassed.push({turn,partySize:row.party_size,waitedRounds:row.bypassed_rounds,
      maxRounds:event.group_max_rounds});
  }
  const issued = [];
  for (const item of plan.issued) {
    const row = present(db.one('SELECT turn FROM queue WHERE turn=?',item.turn),'TURN_UNKNOWN');
    const permit = reference();
    const expires = Math.min(at+event.permit_ms,event.closes_at);
    db.write(`INSERT INTO allowances(id,turn,event,issued_at,deadline,generation,party_size,kind)
      VALUES (?,?,?,?,?,?,?,'offered')`,permit,row.turn,id,at,expires,event.version,item.partySize);
    db.write("UPDATE queue SET status='offered',bypassed_rounds=0 WHERE turn=?",row.turn);
    writeEvent(db,at,actor.name,'permit.issued',id,permit,
      {turn:row.turn,deadline:expires,generation:event.version,partySize:item.partySize});
    issued.push({turn:row.turn,deadline:expires,partySize:item.partySize});
  }
  return {event:id,state,issued,bypassed,blocked:plan.blocked,soloPassed:plan.soloPassed,
    expired,occupancy:occupancy(db,event,at)};
}

function body(db,permit,subject) {
  return {
    event:permit.event,id:permit.id,turn:permit.turn,deadline:permit.deadline,
    partySize:permit.party_size,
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
