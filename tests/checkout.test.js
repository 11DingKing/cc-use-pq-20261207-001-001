import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { fixture,fails } from './fixture.js';
import { worker } from '../gateway/client/worker.js';
import { settlementStore,localProcessor } from '../gateway/client/settlement-store.js';

test('permit authentication binds both account and event, and no other attendee sees the order',async t=>{
  const f=await fixture(t);
  await f.event();
  await f.event('matinee');
  const a=await f.admit('alice');
  await f.enrol('bea');
  await f.enrol('cy','matinee');
  const tampered=a.permit.slice(0,-1)+(a.permit.endsWith('a')?'b':'a');
  await fails(f.begin('alice',{...a,permit:tampered}),403,'INVALID_PERMIT');
  await fails(f.begin('bea',a),403,'PERMIT_SCOPE_MISMATCH');
  await fails(f.begin('cy',a,'order-a','matinee'),403,'PERMIT_SCOPE_MISMATCH');
  const order=await f.begin('alice',a);
  await fails(f.call('bea','checkouts/'+order.id),404,'CHECKOUT_UNKNOWN');
  assert.equal((await f.call('alice','checkouts/'+order.id)).request,'order-a');
  assert.equal((await f.summary()).occupancy.processing,1);
});

test('two concurrent checkout retries consume a permit once and return one stable checkout',async t=>{
  const f=await fixture(t);
  await f.event();
  const a=await f.admit('alice');
  const [one,two]=await Promise.all([f.begin('alice',a),f.begin('alice',a)]);
  assert.equal(one.id,two.id);
  assert.notEqual(one.repeated,two.repeated);
  await fails(f.begin('alice',a,'other-order'),409,'PERMIT_ALREADY_USED');
  const b=await f.admit('bea');
  await fails(f.begin('bea',b),409,'REQUEST_ALREADY_USED');
  assert.equal((await f.turn('bea')).status,'offered');
  assert.equal((await f.summary()).occupancy.offered,1);
  await f.restart();
  assert.equal((await f.begin('alice',a)).id,one.id);
  assert.equal((await f.history()).filter(e=>e.kind==='checkout.started').length,1);
});

test('late status is reviewable but an uncertain assignment still occupies checkout capacity',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:1});
  const a=await f.admit('alice');
  const order=await f.begin('alice',a);
  const assignment=await f.claim(order);
  await f.enrol('bea');
  await f.joinLine('bea');
  f.advanceClock(29999);
  assert.equal((await f.call('op','review')).length,0);
  f.advanceClock(1);
  const review=await f.call('op','review');
  assert.equal(review[0].id,order.id);
  assert.equal(review[0].review,null);
  const change=await f.call('op','review/'+order.id,'POST',{
    severity:'waiting_worker',detail:'The venue will check the result'
  });
  assert.equal(change.repeated,false);
  assert.equal((await f.call('op','review'))[0].review.severity,'waiting_worker');
  await fails(f.claim(order,'work-b'),409,'CHECKOUT_NOT_PENDING');
  assert.equal((await f.advance()).issued.length,0);
  assert.equal((await f.preview()).occupancy.processing,1);
  await f.settle(assignment);
  assert.equal((await f.call('op','review')).length,0);
  assert.equal((await f.advance()).issued.length,1);
  assert.equal((await f.turn('bea')).status,'offered');
});

test('worker handback requires exact ownership and changes the authentication of the next assignment',async t=>{
  const f=await fixture(t);
  await f.event();
  const a=await f.admit('alice');
  const order=await f.begin('alice',a);
  const current=await f.claim(order);
  const release=who=>f.req(who,'work/'+order.id+'/release','POST',{
    token:current.token,reason:'not_started'
  });
  await fails(release('work-b'),404,'ASSIGNMENT_UNKNOWN');
  await fails(f.req('admin','staff/work-a/disable','POST'),409,'WORKER_HAS_ASSIGNMENTS');
  assert.equal((await release('work-a')).status,'pending');
  const next=await f.claim(order,'work-b');
  assert.notEqual(next.token,current.token);
  await fails(f.settle(current),404,'ASSIGNMENT_UNKNOWN');
  assert.equal((await f.settle(next,'processor-b','work-b')).result,'accepted');
  assert.equal((await f.req('admin','staff/work-a/disable','POST')).repeated,false);
  const trace=await f.call('op','trace/'+a.turn);
  assert.equal(trace.checkout.assignedTo,'work-b');
  assert.equal(trace.checkout.completion.outcome,'accepted');
  assert.equal(Object.hasOwn(trace.checkout,'token'),false);
});

test('completion reference is single-use and exact repetitions preserve original outcome and time',async t=>{
  const f=await fixture(t);
  await f.event();
  const a=await f.admit('alice');
  const b=await f.admit('bea');
  const first=await f.claim(await f.begin('alice',a));
  const second=await f.claim(await f.begin('bea',b,'order-b'));
  const orig=await f.settle(first,'reference-one');
  f.advanceClock(500);
  const again=await f.settle(first,'reference-one');
  assert.equal(again.repeated,true);
  assert.equal(again.completedAt,orig.completedAt);
  await fails(f.settle(first,'reference-new'),409,'CHECKOUT_RESULT_CONFLICT');
  await fails(f.settle(second,'reference-one'),409,'PROCESSOR_REFERENCE_USED');
  assert.equal((await f.summary()).occupancy.processing,1);
  await f.settle(second,'reference-two','work-a','declined');
  assert.deepEqual((await f.summary()).settlements,{accepted:1,declined:1});
});

test('durable local worker resumes after provider effect and lost gateway acknowledgement',async t=>{
  const f=await fixture(t);
  await f.event();
  const offer=await f.admit('al');
  const order=await f.begin('al',offer);
  const path=join(f.root,'worker.sqlite');
  const providerPath=join(f.root,'processor.sqlite');
  const store=settlementStore(path);
  const processor=localProcessor(providerPath);
  t.after(()=>{store.close();processor.close();});
  const real=f.link('work-a');
  const glitch={
    async send(path,method,body) {
      const result=await real.send(path,method,body);
      if(path.endsWith('/outcome')) throw new Error('Lost confirmation');
      return result;
    }
  };
  const first=await worker({client:glitch,store,processor}).drain('show');
  assert.deepEqual(first.completed,[]);
  assert.equal(first.errors[0].code,'Lost confirmation');
  assert.equal(store.outstanding('show',5)[0].status,'resolved');
  await f.restart();
  const second=await worker({client:f.link('work-a'),store,processor:{
    settle(){throw new Error('Must not call processor again');}
  }}).drain('show');
  assert.equal(second.errors.length,0);
  assert.equal(second.completed[0].checkout,order.id);
  assert.equal(second.completed[0].outcome,'accepted');
  assert.deepEqual(store.outstanding('show',5),[]);
  assert.equal((await f.history()).filter(e=>e.kind==='checkout.completed').length,1);
});

test('assignment whose response disappeared is discoverable only by previous claimant',async t=>{
  const f=await fixture(t);
  await f.event();
  const a=await f.admit('al');
  const order=await f.begin('al',a,'decline-no-payment');
  const prior=await f.claim(order);
  const listed=await f.call('work-a','work');
  assert.equal(listed[0].id,order.id);
  assert.deepEqual(await f.call('work-b','work'),[]);
  assert.equal((await f.claim(order)).token,prior.token);
  const store=settlementStore(join(f.root,'work.sqlite'));
  const processor=localProcessor(join(f.root,'processor.sqlite'));
  t.after(()=>{store.close();processor.close();});
  const result=await worker({client:f.link('work-a'),store,processor}).drain('show');
  assert.equal(result.completed[0].outcome,'declined');
  assert.equal((await f.summary()).settlements.declined,1);
});
