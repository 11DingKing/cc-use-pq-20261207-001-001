import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture,fails } from './fixture.js';
import { secret } from '../gateway/protocol/seals.js';

test('scheduled waits are ordered by durable arrival and repeated joins do not advance position',async t=>{
  const f=await fixture(t);
  await f.event('show',{opensAt:f.base+1000});
  const first=await f.enrol('alice');
  await f.enrol('bea');
  const a=await f.joinLine('alice');
  const b=await f.joinLine('bea');
  const repeat=await f.joinLine('alice');
  assert.equal(a.ahead,0);
  assert.equal(b.ahead,1);
  assert.equal(repeat.turn,a.turn);
  assert.equal(repeat.repeated,true);
  await fails(f.call('desk','registrations','POST',{registration:first.registration}),409,'REGISTRATION_EXISTS');
  assert.equal((await f.advance()).state,'scheduled');
  assert.equal((await f.turn('bea')).permit,undefined);
  f.advanceClock(1000);
  const next=await f.advance();
  assert.deepEqual(next.issued.map(p=>p.turn),[a.turn,b.turn]);
  assert.equal((await f.turn('alice')).status,'offered');
  assert.equal((await f.summary()).occupancy.offered,2);
});

test('pacing is a rolling window and revoked or expired offers count for its full duration',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:10,pace:1,intervalMs:5000,permitMs:1000});
  for(const name of ['al','bob','cat']){
    await f.enrol(name);
    await f.joinLine(name);
  }
  const a=await f.advance();
  assert.equal(a.issued.length,1);
  assert.equal((await f.preview()).occupancy.paceLeft,0);
  f.advanceClock(1000);
  assert.equal((await f.advance()).expired,1);
  assert.equal((await f.turn('al')).status,'expired');
  assert.deepEqual((await f.preview()).reasons,['pace']);
  f.advanceClock(3999);
  assert.equal((await f.advance()).issued.length,0);
  f.advanceClock(1);
  assert.equal((await f.advance()).issued.length,1);
  const b=await f.turn('bob');
  assert.equal(b.status,'offered');
  assert.equal((await f.call('bob','turn','DELETE')).reason,'attendee_left');
  assert.equal((await f.call('bob','turn','DELETE')).repeated,true);
  assert.equal((await f.advance()).issued.length,0);
  f.advanceClock(5000);
  assert.equal((await f.advance()).issued.length,1);
  assert.equal((await f.turn('cat')).status,'offered');
});

test('limits fence concurrent updates without cancelling already offered capacity',async t=>{
  const f=await fixture(t);
  await f.event();
  for(const name of ['alice','bob','cara']){
    await f.enrol(name);
    await f.joinLine(name);
  }
  await f.advance();
  const update=capacity=>f.call('op','limits','POST',{expectedVersion:1,capacity,pace:2,intervalMs:1000});
  const results=await Promise.allSettled([update(1),update(1)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.message,'EVENT_VERSION_CHANGED');
  const summary=await f.summary();
  assert.equal(summary.occupancy.offered,2);
  assert.equal(summary.occupancy.capacityLeft,0);
  const offer=await f.turn('alice');
  const order=await f.begin('alice',offer);
  assert.equal(order.status,'pending');
  await f.call('bob','turn','DELETE');
  f.advanceClock(1000);
  assert.equal((await f.advance()).issued.length,0);
  const settle=await f.claim(order);
  await f.settle(settle);
  assert.equal((await f.advance()).issued.length,1);
  assert.equal((await f.turn('cara')).status,'offered');
});

test('pause preserves an issued permit and close stops new offers while existing checkout finishes',async t=>{
  const f=await fixture(t);
  await f.event('show',{closesAt:f.base+4000,permitMs:9000});
  const a=await f.admit('alice');
  assert.equal(a.deadline,f.base+4000);
  await f.enrol('bea');
  await f.joinLine('bea');
  const paused=await f.call('op','gate','POST',{expectedVersion:1,action:'pause',reason:'Queue pressure'});
  assert.equal(paused.phase,'paused');
  assert.equal((await f.advance()).issued.length,0);
  const order=await f.begin('alice',a);
  f.advanceClock(4000);
  assert.equal((await f.advance()).state,'closed');
  assert.equal((await f.turn('bea')).reason,'event_closed');
  await fails(f.call('op','gate','POST',{expectedVersion:2,action:'resume',reason:'Recovered'}),409,'EVENT_CLOSED');
  await f.settle(await f.claim(order));
  assert.equal((await f.summary()).settlements.accepted,1);
  await f.restart();
  assert.equal((await f.summary()).turns.expired,1);
});

test('same registration is scoped by event and does not let a credential cross events',async t=>{
  const f=await fixture(t);
  await f.event();
  await f.event('second');
  const registration=secret();
  const a=await f.enrol('alice','show',registration);
  const b=await f.enrol('bea','second',registration);
  assert.notEqual(a.subject,b.subject);
  await f.joinLine('alice');
  await fails(f.joinLine('alice','second'),404,'EVENT_UNKNOWN');
  await fails(f.turn('bea'),404,'EVENT_UNKNOWN');
  await f.joinLine('bea','second');
  assert.equal((await f.advance('second')).issued.length,1);
  assert.equal((await f.turn('alice')).status,'waiting');
  assert.equal((await f.summary('second')).occupancy.offered,1);
});

test('attendee suspension clears only its own permit and leaves a processing order accountable',async t=>{
  const f=await fixture(t);
  await f.event();
  const a=await f.enrol('alice');
  const b=await f.enrol('bea');
  await f.joinLine('alice');
  await f.joinLine('bea');
  await f.advance();
  const turn=await f.turn('alice');
  const order=await f.begin('alice',turn);
  const suspend=person=>f.call('desk','registrations/'+person.subject+'/suspend','POST');
  assert.equal((await suspend(a)).repeated,false);
  assert.equal((await suspend(b)).repeated,false);
  assert.equal((await suspend(a)).repeated,true);
  await fails(f.turn('alice'),401,'CREDENTIAL_INACTIVE');
  await fails(f.turn('bea'),401,'CREDENTIAL_INACTIVE');
  const summary=await f.summary();
  assert.equal(summary.occupancy.offered,0);
  assert.equal(summary.occupancy.processing,1);
  assert.equal(summary.turns.cancelled,1);
  await f.settle(await f.claim(order));
  assert.equal((await f.summary()).occupancy.processing,0);
});

test('scheduler advances due activities and expires only event-local commitments',async t=>{
  const f=await fixture(t);
  await f.event('show',{opensAt:f.base+1200,closesAt:f.base+3200});
  await f.event('late',{opensAt:f.base+3500,closesAt:f.base+8500});
  await f.enrol('alice');
  await f.enrol('bea','late');
  await f.joinLine('alice');
  await f.joinLine('bea','late');
  assert.deepEqual(f.tick(),[]);
  f.advanceClock(1200);
  const first=f.tick();
  assert.equal(first[0].event,'show');
  assert.equal(first[0].issued.length,1);
  assert.equal((await f.turn('bea','late')).status,'waiting');
  f.advanceClock(2300);
  const later=f.tick();
  assert.equal(later.some(item=>item.event==='show' && item.expired===1),true);
  assert.equal(later.some(item=>item.event==='late' && item.issued.length===1),true);
  assert.equal((await f.turn('alice')).status,'expired');
  assert.equal((await f.turn('bea','late')).status,'offered');
});
