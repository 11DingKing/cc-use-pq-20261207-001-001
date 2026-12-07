import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fixture,fails } from './fixture.js';
import { openStore } from '../gateway/persistence/store.js';
import { decodeKey,mac,secret } from '../gateway/protocol/seals.js';

test('a verified group occupies its registered seats through one permit and one indivisible checkout',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:6,pace:6});
  const group=await f.enrol('trio',undefined,secret(),3);
  assert.equal(group.partySize,3);
  assert.equal(group.kind,'group');
  const joined=await f.joinLine('trio');
  assert.equal(joined.partySize,3);
  assert.equal(joined.kind,'group');
  const round=await f.advance();
  assert.deepEqual(round.issued,[{turn:joined.turn,deadline:joined.joinedAt+4000,partySize:3}]);
  const permit=await f.turn('trio');
  assert.equal(permit.partySize,3);
  const order=await f.begin('trio',permit,'group-order');
  assert.equal(order.status,'pending');
  await fails(f.begin('trio',permit,'second-order'),409,'PERMIT_ALREADY_USED');
  const summary=await f.summary();
  assert.equal(summary.occupancy.processing,1);
  assert.equal(summary.occupancy.processingSeats,3);
  assert.equal(summary.occupancy.capacityLeft,3);
  assert.equal(summary.turnSeats.processing,3);
  await f.settle(await f.claim(order));
  const done=await f.summary();
  assert.equal(done.turns.done,1);
  assert.equal(done.turnSeats.done,3);
  assert.equal(done.settlementSeats.accepted,3);
  const integrity=await f.req('audit','integrity');
  assert.equal(integrity.state.turns,1);
  assert.equal(integrity.state.checkouts,1);
});

test('group larger than the event capacity is rejected at registration',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:4});
  await fails(f.call('desk','registrations','POST',{registration:secret(),partySize:5}),
    422,'PARTY_LARGER_THAN_CAPACITY');
  const group=await f.enrol('four',undefined,secret(),4);
  assert.equal(group.partySize,4);
});

test('party size must be an integer between 1 and 100 and defaults to a single attendee',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:50});
  await fails(f.call('desk','registrations','POST',{registration:secret(),partySize:0}),
    422,'BAD_INTEGER');
  await fails(f.call('desk','registrations','POST',{registration:secret(),partySize:101}),
    422,'BAD_INTEGER');
  await fails(f.call('desk','registrations','POST',{registration:secret(),partySize:2.5}),
    422,'BAD_INTEGER');
  const solo=await f.call('desk','registrations','POST',{registration:secret()});
  assert.equal(solo.partySize,1);
  assert.equal(solo.kind,'solo');
  const max=await f.call('desk','registrations','POST',{registration:secret(),partySize:50});
  assert.equal(max.partySize,50);
  assert.equal(max.kind,'group');
});

test('a group permit is structurally single-use: one allowance, one queue turn, one checkout only',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:6,pace:6});
  const group=await f.enrol('trio',undefined,secret(),3);
  await f.joinLine('trio');
  await f.advance();
  const permit=await f.turn('trio');
  const first=await f.begin('trio',permit,'only-order');
  const retry=await f.begin('trio',permit,'only-order');
  assert.equal(retry.id,first.id);
  assert.equal(retry.repeated,true);
  await fails(f.begin('trio',permit,'second-order'),409,'PERMIT_ALREADY_USED');
  const summary=await f.summary();
  assert.equal(summary.turns.processing,1);
  assert.equal(summary.settlements.pending,1);
  assert.equal(summary.occupancy.processingSeats,3);
  assert.notEqual(group.subject,undefined);
});

test('head group shortfall keeps its place while the solo reserve lets one later solo through',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:5,pace:50,intervalMs:1000,soloAdvance:1,groupMaxRounds:2});
  const hold=await f.enrol('hold',undefined,secret(),3);
  await f.joinLine('hold');
  await f.advance();
  await f.begin('hold',await f.turn('hold'),'hold-order');
  await f.enrol('trio',undefined,secret(),3);
  await f.enrol('sam');
  await f.enrol('sal');
  const g=await f.joinLine('trio');
  const s1=await f.joinLine('sam');
  const s2=await f.joinLine('sal');
  const first=await f.advance();
  assert.deepEqual(first.bypassed,[{turn:g.turn,partySize:3,waitedRounds:1,maxRounds:2}]);
  assert.deepEqual(first.issued.map(x=>x.turn),[s1.turn]);
  assert.equal(first.soloPassed,1);
  assert.deepEqual(first.blocked,[{turn:s2.turn,partySize:1,reason:'solo_reserve_spent',blockedBy:g.turn}]);
  const preview=await f.preview();
  assert.equal(preview.permittedNow,1);
  assert.equal(preview.waitingSeats,4);
  assert.deepEqual(preview.groups,[{
    turn:g.turn,partySize:3,waitedRounds:1,maxRounds:2,willIssue:false,willBypass:true,
    reason:'group_waiting',shortfall:{needed:3,available:1,shortfall:2}
  }]);
  const waiting=await f.turn('trio');
  assert.equal(waiting.status,'waiting');
  assert.equal(waiting.bypassedRounds,1);
  assert.equal(waiting.ahead,0);
  const second=await f.advance();
  assert.deepEqual(second.issued.map(x=>x.turn),[s2.turn]);
  assert.equal(second.bypassed[0].waitedRounds,2);
  assert.deepEqual(second.blocked,[]);
  const third=await f.advance();
  assert.deepEqual(third.issued,[]);
  assert.deepEqual(third.bypassed,[]);
  assert.deepEqual(third.blocked,[{turn:g.turn,partySize:3,reason:'group_wait_due',
    waitedRounds:2,maxRounds:2}]);
  const overdue=await f.preview();
  assert.equal(overdue.permittedNow,0);
  assert.deepEqual(overdue.blocked,[{turn:g.turn,partySize:3,reason:'group_wait_due',
    waitedRounds:2,maxRounds:2}]);
  assert.deepEqual(overdue.reasons,['capacity']);
  assert.equal((await f.turn('trio')).bypassedRounds,2);
});

test('a group that reaches its wait limit gets one whole-group chance as soon as capacity returns',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:4,pace:4,intervalMs:1000,soloAdvance:1,groupMaxRounds:2});
  const hold=await f.enrol('hold',undefined,secret(),2);
  await f.joinLine('hold');
  await f.advance();
  const holdOrder=await f.begin('hold',await f.turn('hold'),'hold-order');
  await f.enrol('trio',undefined,secret(),3);
  await f.enrol('sam');
  const g=await f.joinLine('trio');
  const solo=await f.joinLine('sam');
  await f.advance();
  await f.advance();
  assert.equal((await f.turn('trio')).bypassedRounds,2);
  f.advanceClock(1000);
  await f.settle(await f.claim(holdOrder));
  await f.call('sam','turn','DELETE');
  const summary=await f.summary();
  assert.equal(summary.occupancy.capacityLeft,4);
  const round=await f.advance();
  assert.deepEqual(round.issued.map(x=>x.turn),[g.turn]);
  assert.equal(round.issued[0].partySize,3);
  assert.deepEqual(round.bypassed,[]);
  const permit=await f.turn('trio');
  assert.equal(permit.status,'offered');
  assert.equal(permit.bypassedRounds,0);
  const trace=await f.call('op','trace/'+g.turn);
  assert.equal(trace.partySize,3);
  assert.equal(trace.permit.partySize,3);
  assert.equal(trace.permit.state,'offered');
  assert.equal(solo.turn!==g.turn,true);
  const integrity=await f.req('audit','integrity');
  assert.equal(integrity.state.permits,3);
});

test('soloAdvance zero enforces strict FIFO: nobody passes a head group that cannot fit',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:4,pace:4,soloAdvance:0,groupMaxRounds:3});
  const hold=await f.enrol('hold',undefined,secret(),3);
  await f.joinLine('hold');
  await f.advance();
  await f.begin('hold',await f.turn('hold'),'hold-order');
  await f.enrol('trio',undefined,secret(),3);
  await f.enrol('sam');
  const g=await f.joinLine('trio');
  const solo=await f.joinLine('sam');
  const round=await f.advance();
  assert.deepEqual(round.issued,[]);
  assert.deepEqual(round.bypassed,[]);
  assert.deepEqual(round.blocked,[{turn:g.turn,partySize:3,reason:'capacity_shortfall',
    needed:3,available:1,shortfall:2}]);
  assert.equal((await f.turn('sam')).status,'waiting');
  assert.equal((await f.preview()).permittedNow,0);
  assert.equal(solo.turn>g.turn,true);
});

test('a fully exhausted venue reports every later waiting entry truthfully instead of silently halting',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:4,pace:40,intervalMs:1000,soloAdvance:2,groupMaxRounds:3});
  const hold=await f.enrol('hold',undefined,secret(),4);
  await f.joinLine('hold');
  await f.advance();
  await f.begin('hold',await f.turn('hold'),'hold-order');
  await f.enrol('s1');
  await f.enrol('s2');
  const first=await f.joinLine('s1');
  const second=await f.joinLine('s2');
  const round=await f.advance();
  assert.deepEqual(round.issued,[]);
  assert.deepEqual(round.bypassed,[]);
  assert.deepEqual(round.blocked.map(x=>x.turn),[first.turn,second.turn]);
  assert.deepEqual(round.blocked.map(x=>x.reason),['capacity_shortfall','capacity_shortfall']);
  assert.deepEqual(round.blocked.map(x=>x.shortfall),[1,1]);
  assert.deepEqual(round.blocked.map(x=>x.available),[0,0]);
  const preview=await f.preview();
  assert.equal(preview.permittedNow,0);
  assert.deepEqual(preview.reasons,['capacity']);
});

test('rolling pace can block a whole group while a later solo still uses the reserve',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:10,pace:2,intervalMs:5000,soloAdvance:1,groupMaxRounds:2});
  await f.enrol('trio',undefined,secret(),3);
  await f.enrol('sam');
  const g=await f.joinLine('trio');
  const solo=await f.joinLine('sam');
  const round=await f.advance();
  assert.deepEqual(round.bypassed.map(x=>x.turn),[g.turn]);
  assert.deepEqual(round.issued.map(x=>x.turn),[solo.turn]);
  const preview=await f.preview();
  assert.deepEqual(preview.groups[0].shortfall,{needed:3,available:1,shortfall:2});
  assert.equal(preview.groups[0].reason,'group_waiting');
  assert.equal(preview.occupancy.paceLeft,1);
});

test('offered permits and started checkouts keep their committed seats after limits change',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:6,pace:6,soloAdvance:1,groupMaxRounds:2});
  const group=await f.enrol('four',undefined,secret(),4);
  await f.joinLine('four');
  await f.advance();
  const offer=await f.turn('four');
  const order=await f.begin('four',offer,'group-order');
  await f.call('op','limits','POST',{expectedVersion:1,capacity:3,pace:3,intervalMs:1000,
    soloAdvance:0,groupMaxRounds:4});
  const summary=await f.summary();
  assert.equal(summary.occupancy.processingSeats,4);
  assert.equal(summary.occupancy.capacityLeft,0);
  assert.equal(summary.soloAdvance,0);
  assert.equal(summary.groupMaxRounds,4);
  assert.equal((await f.advance()).issued.length,0);
  await f.settle(await f.claim(order));
  const after=await f.summary();
  assert.equal(after.occupancy.capacityLeft,3);
  assert.equal(after.settlementSeats.accepted,4);
});

test('group leave and suspension release exactly the registered seats',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:6,pace:6});
  const group=await f.enrol('trio',undefined,secret(),3);
  await f.joinLine('trio');
  await f.advance();
  assert.equal((await f.summary()).occupancy.offeredSeats,3);
  await f.call('trio','turn','DELETE');
  assert.equal((await f.summary()).occupancy.offeredSeats,0);
  const again=await f.enrol('other',undefined,secret(),3);
  await f.joinLine('other');
  await f.advance();
  assert.equal((await f.summary()).occupancy.offeredSeats,3);
  await f.call('desk','registrations/'+again.subject+'/suspend','POST');
  assert.equal((await f.summary()).occupancy.offeredSeats,0);
  assert.equal((await f.summary()).turns.cancelled,2);
});

test('the full mixed sale shows waiting groups, released solos and truthful shortfalls end to end',async t=>{
  const f=await fixture(t);
  await f.event('show',{capacity:9,pace:9,intervalMs:1000,soloAdvance:2,groupMaxRounds:2,permitMs:10000});
  await f.enrol('hold',undefined,secret(),8);
  await f.joinLine('hold');
  await f.advance();
  const holdOrder=await f.begin('hold',await f.turn('hold'),'hold-order');
  await f.enrol('pair',undefined,secret(),2);
  await f.enrol('s1');
  await f.enrol('s2');
  const pair=await f.joinLine('pair');
  const w1=await f.joinLine('s1');
  const w2=await f.joinLine('s2');
  const round=await f.advance();
  assert.deepEqual(round.bypassed.map(x=>x.turn),[pair.turn]);
  assert.deepEqual(round.issued.map(x=>x.turn),[w1.turn]);
  assert.equal(round.soloPassed,1);
  assert.deepEqual(round.blocked,[{turn:w2.turn,partySize:1,reason:'capacity_shortfall',
    needed:1,available:0,shortfall:1,blockedBy:pair.turn}]);
  const preview=await f.preview();
  assert.equal(preview.soloReservePass,0);
  assert.equal(preview.permittedNow,0);
  assert.equal(preview.groups[0].willBypass,true);
  assert.equal(preview.blocked[0].reason,'capacity_shortfall');
  assert.equal((await f.turn('s2')).status,'waiting');
  f.advanceClock(1000);
  await f.settle(await f.claim(holdOrder));
  const freed=await f.advance();
  assert.deepEqual(freed.issued.map(x=>x.turn),[pair.turn,w2.turn]);
  const permit=await f.turn('pair');
  const order=await f.begin('pair',permit,'pair-order');
  const assignment=await f.claim(order);
  const mid=await f.summary();
  assert.equal(mid.occupancy.offeredSeats,2);
  assert.equal(mid.occupancy.processingSeats,2);
  assert.equal(mid.occupancy.capacityLeft,5);
  f.advanceClock(1000);
  await f.settle(assignment,'processor-pair');
  const finalSummary=await f.summary();
  assert.equal(finalSummary.settlementSeats.accepted,10);
  assert.equal(finalSummary.occupancy.capacityLeft,7);
  assert.equal(finalSummary.turns.done,2);
  assert.equal(finalSummary.turns.offered,2);
  const integrity=await f.req('audit','integrity');
  assert.equal(integrity.state.turns,4);
  assert.equal(integrity.state.checkouts,2);
});

test('a v1 database migrates, keeps every prior commitment and then accepts groups',async t=>{
  const root=await mkdtemp(join(tmpdir(),'venue-migrate-'));
  const location=join(root,'old.sqlite');
  const master=decodeKey(secret());
  const admin=secret();
  const legacy=new DatabaseSync(location);
  const legacyStatements=[
`CREATE TABLE meta(name TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT`,
`CREATE TABLE staff(name TEXT PRIMARY KEY,role TEXT NOT NULL,credential TEXT NOT NULL UNIQUE,disabled_at INTEGER) STRICT`,
`CREATE TABLE events(id TEXT PRIMARY KEY,title TEXT NOT NULL,opens_at INTEGER NOT NULL,closes_at INTEGER NOT NULL,
  capacity INTEGER NOT NULL CHECK(capacity>0),pace INTEGER NOT NULL CHECK(pace>0),
  interval_ms INTEGER NOT NULL CHECK(interval_ms>0),permit_ms INTEGER NOT NULL CHECK(permit_ms>0),
  version INTEGER NOT NULL DEFAULT 1,paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  CHECK(closes_at>opens_at)) STRICT`,
`CREATE TABLE attendees(event TEXT NOT NULL REFERENCES events(id),subject TEXT NOT NULL,
  credential TEXT NOT NULL UNIQUE,enrolled_at INTEGER NOT NULL,suspended_at INTEGER,
  PRIMARY KEY(event,subject)) STRICT`,
`CREATE TABLE queue(turn INTEGER PRIMARY KEY,event TEXT NOT NULL,subject TEXT NOT NULL,joined_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('waiting','offered','processing','done','cancelled','expired')),
  exit_reason TEXT,UNIQUE(event,subject),
  FOREIGN KEY(event,subject) REFERENCES attendees(event,subject)) STRICT`,
`CREATE INDEX event_waiting ON queue(event,turn) WHERE status='waiting'`,
`CREATE TABLE allowances(id TEXT PRIMARY KEY,turn INTEGER NOT NULL UNIQUE REFERENCES queue(turn),
  event TEXT NOT NULL REFERENCES events(id),issued_at INTEGER NOT NULL,deadline INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('offered','expired','revoked','used')),CHECK(deadline>issued_at)) STRICT`,
`CREATE INDEX event_offers ON allowances(event,deadline) WHERE kind='offered'`,
`CREATE INDEX event_pacing ON allowances(event,issued_at)`,
`CREATE TABLE checkouts(id TEXT PRIMARY KEY,allowance TEXT NOT NULL UNIQUE REFERENCES allowances(id),
  event TEXT NOT NULL REFERENCES events(id),request TEXT NOT NULL,created_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','assigned','accepted','declined')),
  worker TEXT REFERENCES staff(name),claimed_at INTEGER,worker_deadline INTEGER,work_token TEXT UNIQUE,
  UNIQUE(event,request)) STRICT`,
`CREATE TABLE outcomes(checkout TEXT PRIMARY KEY REFERENCES checkouts(id),worker TEXT NOT NULL REFERENCES staff(name),
  outcome TEXT NOT NULL CHECK(outcome IN ('accepted','declined')),processor_reference TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,recorded_at INTEGER NOT NULL) STRICT`,
`CREATE TABLE reviews(checkout TEXT NOT NULL REFERENCES checkouts(id),assignment INTEGER NOT NULL,
  severity TEXT NOT NULL,detail TEXT NOT NULL,reported_at INTEGER NOT NULL,
  actor TEXT NOT NULL REFERENCES staff(name),PRIMARY KEY(checkout,assignment)) STRICT`,
`CREATE TABLE journal(sequence INTEGER PRIMARY KEY,at INTEGER NOT NULL,actor TEXT NOT NULL,kind TEXT NOT NULL,
  event TEXT,target TEXT NOT NULL,data TEXT NOT NULL,previous TEXT NOT NULL,commitment TEXT NOT NULL UNIQUE) STRICT`,
`PRAGMA user_version=1`
  ];
  try{
    for(const statement of legacyStatements) legacy.exec(statement);
    legacy.prepare("INSERT INTO meta VALUES ('master',?)").run(mac(master,'master','database'));
    legacy.prepare(
      'INSERT INTO events(id,title,opens_at,closes_at,capacity,pace,interval_ms,permit_ms) VALUES (?,?,?,?,?,?,?,?)'
    ).run('legacy','Old',0,90000,4,4,1000,4000);
    legacy.prepare(
      'INSERT INTO attendees(event,subject,credential,enrolled_at) VALUES (?,?,?,?)'
    ).run('legacy','old-subject','x'.repeat(64),0);
    legacy.prepare(
      "INSERT INTO queue(turn,event,subject,joined_at,status) VALUES (1,'legacy','old-subject',0,'waiting')"
    ).run();
  }finally{
    legacy.close();
  }
  const db=openStore(location,master);
  try{
    const event=db.one('SELECT * FROM events WHERE id=?','legacy');
    assert.equal(event.solo_advance,1);
    assert.equal(event.group_max_rounds,3);
    assert.equal(db.one('PRAGMA user_version').user_version,2);
    assert.equal(db.one('SELECT party_size AS p FROM queue WHERE turn=1').p,1);
    assert.equal(db.one('SELECT party_size AS p FROM attendees WHERE subject=?','old-subject').p,1);
    db.close();
  }finally{
    await rm(root,{recursive:true,force:true});
  }
  assert.notEqual(admin.length,0);
});
