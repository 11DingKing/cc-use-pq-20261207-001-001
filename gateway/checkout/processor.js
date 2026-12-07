import { choice,hex,key,record,requireWhen,serial } from '../protocol/input.js';
import { mac,reference,same } from '../protocol/seals.js';
import { getEvent } from '../operators/events.js';
import { loadOrder } from './orders.js';
import { writeEvent } from '../persistence/journal.js';

function assignment(row,repeated) {
  return {
    id:row.id,event:row.event,request:row.request,token:row.work_token,
    claimedAt:row.claimed_at,reviewAfter:row.worker_deadline,repeated
  };
}

export function claimOrder(db,worker,event,input,at) {
  const rule = getEvent(db,event);
  record(input,['checkout']);
  const id = hex(input.checkout,'checkout');
  const order = loadOrder(db,id);
  requireWhen(order.event === rule.id,404,'CHECKOUT_UNKNOWN');
  if (order.status === 'assigned' && order.worker === worker.name) return assignment(order,true);
  requireWhen(order.status === 'pending',409,'CHECKOUT_NOT_PENDING');
  const token = reference();
  const deadline = at + 30_000;
  db.write(`UPDATE checkouts SET status='assigned',worker=?,claimed_at=?,worker_deadline=?,
    work_token=? WHERE id=?`,worker.name,at,deadline,token,id);
  writeEvent(db,at,worker.name,'checkout.assigned',event,id,{reviewAfter:deadline});
  return assignment(loadOrder(db,id),false);
}

export function pendingOrders(db,event,worker,limit) {
  getEvent(db,event);
  serial(limit,'limit',1,100);
  return db.all(`SELECT id,request,created_at FROM checkouts WHERE event=? AND (status='pending' OR (status='assigned' AND worker=?))
    ORDER BY CASE status WHEN 'assigned' THEN 0 ELSE 1 END,created_at,id LIMIT ?`,event,worker.name,limit).map(row=>({
    id:row.id,request:row.request,createdAt:row.created_at
  }));
}

function owned(order,worker,token) {
  requireWhen(order.worker === worker.name && same(order.work_token,hex(token,'token')),
    404,'ASSIGNMENT_UNKNOWN');
}

export function releaseOrder(db,worker,id,input,at) {
  record(input,['token','reason']);
  const reason = choice(input.reason,['not_started','processor_unavailable'],'reason');
  const order = loadOrder(db,hex(id,'checkout'));
  owned(order,worker,input.token);
  requireWhen(order.status === 'assigned',409,'CHECKOUT_NOT_ASSIGNED');
  db.write(`UPDATE checkouts SET status='pending',worker=NULL,claimed_at=NULL,
    worker_deadline=NULL,work_token=NULL WHERE id=?`,order.id);
  writeEvent(db,at,worker.name,'checkout.released',order.event,order.id,{reason});
  return {id:order.id,status:'pending'};
}

export function completeOrder(db,worker,id,input,at) {
  record(input,['token','outcome','reference']);
  const result = choice(input.outcome,['accepted','declined'],'outcome');
  const referenceId = key(input.reference,'reference');
  const order = loadOrder(db,hex(id,'checkout'));
  owned(order,worker,input.token);
  const fingerprint = mac(db.master,'completion',{id,worker:worker.name,result,referenceId});
  const previous = db.one('SELECT * FROM outcomes WHERE checkout=?',id);
  if (previous) {
    requireWhen(same(previous.request_hash,fingerprint),409,'CHECKOUT_RESULT_CONFLICT');
    return {id,result,completedAt:previous.recorded_at,repeated:true};
  }
  requireWhen(order.status === 'assigned',409,'CHECKOUT_NOT_ASSIGNED');
  requireWhen(!db.one('SELECT 1 FROM outcomes WHERE processor_reference=?',referenceId),
    409,'PROCESSOR_REFERENCE_USED');
  db.write('INSERT INTO outcomes VALUES (?,?,?,?,?,?)',id,worker.name,result,referenceId,fingerprint,at);
  db.write('UPDATE checkouts SET status=? WHERE id=?',result,id);
  const permit = db.one('SELECT turn FROM allowances WHERE id=?',order.allowance);
  db.write("UPDATE queue SET status='done',exit_reason=? WHERE turn=?",result,permit.turn);
  writeEvent(db,at,worker.name,'checkout.completed',order.event,id,{result});
  return {id,result,completedAt:at,repeated:false};
}
