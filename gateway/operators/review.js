import { choice,hex,label,record,requireWhen } from '../protocol/input.js';
import { loadOrder } from '../checkout/orders.js';
import { writeEvent } from '../persistence/journal.js';

export function flagReview(db,actor,event,id,input,at) {
  record(input,['severity','detail']);
  const order=loadOrder(db,hex(id,'checkout'));
  requireWhen(order.event===event,404,'CHECKOUT_UNKNOWN');
  requireWhen(order.status==='assigned' && order.worker_deadline<=at,409,'REVIEW_NOT_REQUIRED');
  const severity=choice(input.severity,['waiting_worker','pending_processor'],'severity');
  const detail=label(input.detail,'detail');
  const previous=db.one('SELECT * FROM reviews WHERE checkout=? AND assignment=?',id,order.claimed_at);
  if(previous && previous.severity===severity && previous.detail===detail) {
    return {checkout:id,severity,reportedAt:previous.reported_at,repeated:true};
  }
  db.write(`INSERT INTO reviews(checkout,assignment,severity,detail,reported_at,actor)
    VALUES (?,?,?,?,?,?) ON CONFLICT(checkout,assignment) DO UPDATE SET severity=excluded.severity,
    detail=excluded.detail,reported_at=excluded.reported_at,actor=excluded.actor`,
  id,order.claimed_at,severity,detail,at,actor.name);
  writeEvent(db,at,actor.name,'checkout.reviewed',event,id,{severity,assignment:order.claimed_at});
  return {checkout:id,severity,reportedAt:at,repeated:false};
}

export function reviewInfo(db,checkout,assignment) {
  const row=db.one('SELECT * FROM reviews WHERE checkout=? AND assignment=?',checkout,assignment);
  return row?{severity:row.severity,detail:row.detail,reportedAt:row.reported_at,by:row.actor}:null;
}
