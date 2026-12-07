import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fixture,fails } from './fixture.js';
import { start } from '../gateway/server.js';
import { rateGate } from '../gateway/protocol/rate.js';
import { secret,seal,unseal,decodeKey } from '../gateway/protocol/seals.js';

test('anonymous and wrong role errors differ and bearer and permit never appear in activity logs',async t=>{
  const f=await fixture(t);
  await f.event();
  const a=await f.admit('alice');
  const response=await fetch(f.origin()+'/v1/events/show/turn');
  assert.equal(response.status,401);
  assert.match(response.headers.get('www-authenticate'),/Bearer/);
  assert.equal(response.headers.get('cache-control'),'no-store');
  await fails(f.call('desk','advance','POST',{}),403,'ROLE_FORBIDDEN');
  await fails(f.req('alice','journal'),403,'ROLE_FORBIDDEN');
  await fails(f.call('audit','work'),403,'ROLE_FORBIDDEN');
  await f.begin('alice',a);
  const log=JSON.stringify(await f.history());
  assert.equal(log.includes(a.permit),false);
  assert.equal(log.includes(f.credentials.alice),false);
  assert.equal(log.includes(f.credentials['work-a']),false);
});

test('polling limits an enrolled participant without throttling a different participant',async t=>{
  const f=await fixture(t,{pollLimit:2});
  await f.event();
  await f.enrol('alice');
  await f.enrol('bea');
  await f.joinLine('alice');
  await f.joinLine('bea');
  await f.turn('alice');
  await f.turn('alice');
  const denied=await fetch(f.origin()+'/v1/events/show/turn',{
    headers:{authorization:'Bearer '+f.credentials.alice}
  });
  assert.equal(denied.status,429);
  assert.equal(denied.headers.get('retry-after'),'1');
  assert.equal((await denied.json()).error,'RATE_LIMITED');
  assert.equal((await f.turn('bea')).ahead,1);
  f.advanceClock(1000);
  assert.equal((await f.turn('alice')).ahead,0);
  assert.equal((await f.summary()).turns.waiting,2);
});

test('full limiter cannot grow state unbounded and protects established entries',()=>{
  const gate=rateGate({intervalMs:1000,maximumSubjects:100});
  for(let i=0;i<100;i++)gate.hit('user-'+i,1000,2);
  assert.throws(()=>gate.hit('new-user',1001,2),/LIMITER_FULL/);
  gate.hit('user-0',1002,2);
  assert.throws(()=>gate.hit('user-0',900,2),/RATE_LIMITED/);
  gate.hit('new-user',2000,2);
  gate.hit('new-user',2000,2);
  assert.throws(()=>gate.hit('new-user',2000,2),/RATE_LIMITED/);
});

test('HTTP contract rejects wrong media, body length, method and query',async t=>{
  const f=await fixture(t);
  await f.event();
  const auth={authorization:'Bearer '+f.credentials.op};
  const gate=f.origin()+'/v1/events/show/gate';
  const wrongType=await fetch(gate,{method:'POST',headers:{...auth,'content-type':'text/plain'},body:'{}'});
  assert.equal(wrongType.status,415);
  const large=await fetch(gate,{method:'POST',headers:{...auth,'content-type':'application/json'},body:'x'.repeat(16385)});
  assert.equal(large.status,413);
  const malformed=await fetch(gate,{method:'POST',headers:{...auth,'content-type':'application/json'},body:'{'});
  assert.equal(malformed.status,400);
  assert.equal((await malformed.json()).error,'BAD_JSON');
  const wrong=await fetch(gate,{method:'GET',headers:auth});
  assert.equal(wrong.status,405);
  assert.equal(wrong.headers.get('allow'),'POST');
  await fails(f.req('audit','journal?limit=1&limit=2'),400,'BAD_QUERY');
  await fails(f.req('audit','journal?missing=2'),400,'UNEXPECTED_QUERY');
  await f.enrol('carol');
  await fails(f.call('carol','join','POST',{}),400,'UNEXPECTED_BODY');
  assert.equal((await f.summary()).version,1);
});

test('origin-scoped permit seals do not compare equal across protocol purposes',()=>{
  const material=decodeKey(secret());
  const signed=seal(material,'permit',{zone:'show',count:5});
  assert.deepEqual(unseal(material,'permit',signed),{count:5,zone:'show'});
  assert.throws(()=>unseal(material,'audit',signed),/INVALID_PERMIT/);
  assert.throws(()=>unseal(decodeKey(secret()),'permit',signed),/INVALID_PERMIT/);
  assert.throws(()=>decodeKey('short'),/INVALID_MASTER_KEY/);
});

test('event trace reconciles successful, disabled and waiting attendees across restart',async t=>{
  const f=await fixture(t);
  await f.event();
  const a=await f.admit('alice');
  const b=await f.enrol('bea');
  await f.joinLine('bea');
  await f.advance();
  const cancelled=await f.call('desk','registrations/'+b.subject+'/suspend','POST');
  assert.equal(cancelled.event,'show');
  await f.enrol('cara');
  await f.joinLine('cara');
  const order=await f.begin('alice',a);
  await f.settle(await f.claim(order));
  const stats=await f.req('audit','integrity');
  assert.deepEqual(stats.state,{turns:3,permits:2,checkouts:1,outcomes:1});
  const history=await f.call('audit','history?after=0&limit=2');
  assert.equal(history.entries.length,2);
  assert.equal(history.next,history.entries[1].sequence);
  await f.restart();
  assert.deepEqual(await f.req('audit','integrity'),stats);
  assert.equal((await f.call('op','trace/'+a.turn)).permit.state,'used');
  assert.equal((await f.summary()).turns.cancelled,1);
  assert.equal((await f.turn('cara')).status,'waiting');
  assert.equal((await f.history()).at(-1).commitment,stats.journal.commitment);
});

test('restart detects key mismatch and journal alterations in a disposable local database',async t=>{
  const f=await fixture(t);
  await f.event();
  await f.admit('alice');
  await f.stop();
  await fails(start({location:f.location,master:secret(),admin:f.admin}),500,'MASTER_KEY_MISMATCH');
  const db=new DatabaseSync(f.location);
  try{
    db.prepare("UPDATE journal SET data='{}' WHERE kind='permit.issued'").run();
  }finally{
    db.close();
  }
  await fails(start({location:f.location,master:f.master,admin:f.admin}),500,'JOURNAL_INTEGRITY');
});

test('semantic checks detect checkout corruption even with unchanged audit history',async t=>{
  const f=await fixture(t);
  await f.event();
  const a=await f.admit('alice');
  const order=await f.begin('alice',a);
  await f.settle(await f.claim(order));
  await f.stop();
  const db=new DatabaseSync(f.location);
  try{
    db.prepare("UPDATE outcomes SET processor_reference='inconsistent' WHERE checkout=?").run(order.id);
  }finally{
    db.close();
  }
  await fails(start({location:f.location,master:f.master,admin:f.admin}),500,'STATE_INTEGRITY');
});
