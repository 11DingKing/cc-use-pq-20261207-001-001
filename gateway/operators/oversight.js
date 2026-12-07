import { expireOffers,occupancy } from '../admission/permits.js';
import { eventView,getEvent } from './events.js';
import { requireWhen,serial } from '../protocol/input.js';
import { reviewInfo } from './review.js';
import { mac,same } from '../protocol/seals.js';

export function eventSummary(db,id,at) {
  const event = getEvent(db,id);
  expireOffers(db,id,at);
  const turns = db.all('SELECT status,count(*) AS count,coalesce(sum(party_size),0) AS seats FROM queue WHERE event=? GROUP BY status',id);
  const attention = db.one(`SELECT count(*) AS count FROM checkouts WHERE event=?
    AND status='assigned' AND worker_deadline<=?`,id,at).count;
  const results = db.all(`SELECT c.status,count(*) AS count,coalesce(sum(a.party_size),0) AS seats
    FROM checkouts c JOIN allowances a ON a.id=c.allowance
    WHERE c.event=? GROUP BY c.status`,id);
  const waiting = db.all(`SELECT turn,party_size,bypassed_rounds FROM queue
    WHERE event=? AND status='waiting' ORDER BY turn`,id);
  const waitingGroups = waiting.filter(row=>row.party_size>1).map(row=>({
    turn:row.turn,partySize:row.party_size,waitedRounds:row.bypassed_rounds,
    maxRounds:event.group_max_rounds
  }));
  return {...eventView(event,at),occupancy:occupancy(db,event,at),
    turns:Object.fromEntries(turns.map(row=>[row.status,row.count])),
    turnSeats:Object.fromEntries(turns.map(row=>[row.status,row.seats])),
    waitingGroups,
    waitingSolo:waiting.filter(row=>row.party_size===1).length,
    settlements:Object.fromEntries(results.map(row=>[row.status,row.count])),
    settlementSeats:Object.fromEntries(results.map(row=>[row.status,row.seats])),
    reviewRequired:attention};
}

export function settlementReview(db,id,at,limit) {
  getEvent(db,id);
  serial(limit,'limit',1,100);
  return db.all(`SELECT id,request,status,worker,created_at,claimed_at,worker_deadline FROM checkouts
    WHERE event=? AND status='assigned' AND worker_deadline<=? ORDER BY worker_deadline,id LIMIT ?`,
    id,at,limit).map(row=>({
    id:row.id,request:row.request,worker:row.worker,createdAt:row.created_at,
    claimedAt:row.claimed_at,reviewAfter:row.worker_deadline,review:reviewInfo(db,row.id,row.claimed_at)
  }));
}

function consistent(condition,kind,id) {
  requireWhen(condition,500,'STATE_INTEGRITY',{kind,id});
}

function verifyTurn(row) {
  consistent(row.queue_party === row.attendee_party,'party_size',row.turn);
  consistent(Number.isInteger(row.bypassed_rounds) && row.bypassed_rounds >= 0,
    'bypassed_rounds',row.turn);
  if (row.status === 'waiting') {
    consistent(row.allowance === null && row.exit_reason === null,'waiting',row.turn);
  } else if (row.status === 'offered' || row.status === 'expired') {
    consistent((row.status==='expired' && row.exit_reason==='event_closed' && row.allowance===null ||
      row.allowance !== null && row.kind === row.status) && row.order === null,
      'permit_state',row.turn);
    if (row.allowance !== null) consistent(row.allowance_party === row.queue_party,'permit_party',row.turn);
  } else if (row.status === 'processing' || row.status === 'done') {
    const rightState = row.status === 'processing' ? ['pending','assigned'] : ['accepted','declined'];
    consistent(row.kind === 'used' && rightState.includes(row.order_state),'checkout_state',row.turn);
    consistent(row.allowance_party === row.queue_party,'checkout_party',row.turn);
  } else {
    consistent((row.allowance === null || row.kind === 'revoked') && row.order === null,
      'cancelled',row.turn);
  }
  if (row.allowance !== null) {
    consistent(row.event === row.permit_event && row.issued_at >= row.joined_at &&
      row.generation <= row.version && row.deadline <= row.closes_at,'permit_scope',row.turn);
  }
  if (row.order !== null) {
    consistent(row.order_event === row.event && row.order_at >= row.issued_at &&
      row.order_at < row.deadline,'order_scope',row.turn);
  }
}

function verifyOrder(db,row) {
  if (row.status === 'pending') {
    consistent(row.worker === null && row.work_token === null && row.outcome === null,
      'pending_assignment',row.id);
    return;
  }
  consistent(Boolean(row.worker && row.work_token) && row.claimed_at >= row.created_at &&
    row.worker_deadline > row.claimed_at,'assignment',row.id);
  if (row.status === 'assigned') {
    consistent(row.outcome === null,'unconfirmed',row.id);
    return;
  }
  const expected = mac(db.master,'completion',{
    id:row.id,worker:row.worker,result:row.outcome,referenceId:row.processor_reference
  });
  consistent(row.outcome === row.status && row.verified_worker === row.worker &&
    row.recorded_at >= row.claimed_at && same(expected,row.request_hash),'outcome',row.id);
}

export function inspectState(db,at=Date.now()) {
  consistent(db.all('PRAGMA foreign_key_check').length === 0,'foreign_keys','store');
  let turns = 0;
  let permits = 0;
  let checkouts = 0;
  let outcomes = 0;
  let afterTurn = 0;
  for (;;) {
    const rows = db.all(`SELECT q.*,q.party_size AS queue_party,e.version,e.closes_at,e.capacity,
      att.party_size AS attendee_party,
      a.id AS allowance,a.kind,a.issued_at,a.deadline,a.party_size AS allowance_party,
      a.event AS permit_event,a.generation,c.id AS "order",c.status AS order_state,c.created_at AS order_at,
      c.event AS order_event FROM queue q JOIN events e ON e.id=q.event
      JOIN attendees att ON att.event=q.event AND att.subject=q.subject
      LEFT JOIN allowances a ON a.turn=q.turn LEFT JOIN checkouts c ON c.allowance=a.id
      WHERE q.turn>? ORDER BY q.turn LIMIT 200`,afterTurn);
    for (const row of rows) {
      verifyTurn(row);
      afterTurn = row.turn;
      turns++;
      if (row.allowance) permits++;
    }
    if (rows.length < 200) break;
  }
  const committed = db.all(`SELECT e.id,e.capacity,coalesce(sum(a.party_size),0) AS seats
    FROM events e LEFT JOIN allowances a ON a.event=e.id AND (
      a.kind='offered' OR EXISTS(
        SELECT 1 FROM checkouts c WHERE c.allowance=a.id AND c.status IN ('pending','assigned')))
    GROUP BY e.id`);
  for (const row of committed) {
    consistent(row.seats <= row.capacity,'capacity_commitment',row.id);
  }
  let afterOrder = '';
  for (;;) {
    const rows = db.all(`SELECT c.*,o.outcome,o.processor_reference,o.request_hash,o.recorded_at,
      o.worker AS verified_worker FROM checkouts c LEFT JOIN outcomes o ON o.checkout=c.id
      WHERE c.id>? ORDER BY c.id LIMIT 200`,afterOrder);
    for (const row of rows) {
      verifyOrder(db,row);
      afterOrder = row.id;
      checkouts++;
      if (row.outcome) outcomes++;
    }
    if (rows.length < 200) return {turns,permits,checkouts,outcomes};
  }
}
