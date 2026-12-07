import { choice,key,label,present,record,requireWhen,serial } from '../protocol/input.js';
import { writeEvent } from '../persistence/journal.js';

export function getEvent(db,id) {
  return present(db.one('SELECT * FROM events WHERE id=?',key(id,'event')),'EVENT_UNKNOWN');
}

export function phase(event,at) {
  if (at >= event.closes_at) return 'closed';
  if (at < event.opens_at) return 'scheduled';
  return event.paused ? 'paused' : 'open';
}

export function eventView(event,at) {
  return {
    event:event.id,title:event.title,opensAt:event.opens_at,closesAt:event.closes_at,
    phase:phase(event,at),capacity:event.capacity,pace:event.pace,intervalMs:event.interval_ms,
    permitMs:event.permit_ms,soloAdvance:event.solo_advance,groupMaxRounds:event.group_max_rounds,
    version:event.version
  };
}

function admitWindow(input) {
  serial(input.capacity,'capacity',1,10000);
  serial(input.pace,'pace',1,10000);
}

export function mixedQueueRule(input,{partial=false}={}) {
  const soloAdvance = Object.hasOwn(input,'soloAdvance')
    ? serial(input.soloAdvance,'soloAdvance',0,100) : (partial ? undefined : 1);
  const groupMaxRounds = Object.hasOwn(input,'groupMaxRounds')
    ? serial(input.groupMaxRounds,'groupMaxRounds',1,100) : (partial ? undefined : 3);
  return {soloAdvance,groupMaxRounds};
}

export function createEvent(db,actor,input,at) {
  record(input,['event','title','opensAt','closesAt','capacity','pace','intervalMs','permitMs'],
    ['soloAdvance','groupMaxRounds']);
  const id = key(input.event,'event');
  const title = label(input.title,'title');
  const opens = serial(input.opensAt,'opensAt');
  const closes = serial(input.closesAt,'closesAt');
  requireWhen(closes > opens && closes > at,422,'INVALID_EVENT_WINDOW');
  admitWindow(input);
  const interval = serial(input.intervalMs,'intervalMs',1000,60000);
  const permit = serial(input.permitMs,'permitMs',1000,300000);
  const { soloAdvance,groupMaxRounds } = mixedQueueRule(input);
  requireWhen(!db.one('SELECT 1 FROM events WHERE id=?',id),409,'EVENT_EXISTS');
  db.write(
    'INSERT INTO events(id,title,opens_at,closes_at,capacity,pace,interval_ms,permit_ms,' +
    'solo_advance,group_max_rounds) VALUES (?,?,?,?,?,?,?,?,?,?)',
    id,title,opens,closes,input.capacity,input.pace,interval,permit,soloAdvance,groupMaxRounds);
  writeEvent(db,at,actor.name,'event.created',id,id,{
    opens,closes,capacity:input.capacity,pace:input.pace,soloAdvance,groupMaxRounds
  });
  return eventView(getEvent(db,id),at);
}

function expectVersion(event,input,at) {
  serial(input.expectedVersion,'expectedVersion',1);
  requireWhen(event.version === input.expectedVersion,409,'EVENT_VERSION_CHANGED',{version:event.version});
  requireWhen(phase(event,at) !== 'closed',409,'EVENT_CLOSED');
}

export function changeLimits(db,actor,id,input,at) {
  record(input,['expectedVersion','capacity','pace','intervalMs'],
    ['soloAdvance','groupMaxRounds']);
  const event = getEvent(db,id);
  expectVersion(event,input,at);
  admitWindow(input);
  const interval = serial(input.intervalMs,"intervalMs",1000,60000);
  const rule = mixedQueueRule(input,{partial:true});
  const soloAdvance = rule.soloAdvance ?? event.solo_advance;
  const groupMaxRounds = rule.groupMaxRounds ?? event.group_max_rounds;
  db.write(
    'UPDATE events SET capacity=?,pace=?,interval_ms=?,solo_advance=?,group_max_rounds=?,' +
    'version=version+1 WHERE id=?',
    input.capacity,input.pace,interval,soloAdvance,groupMaxRounds,id);
  writeEvent(db,at,actor.name,'event.limits_changed',id,id,{
    previous:{capacity:event.capacity,pace:event.pace,intervalMs:event.interval_ms,
      soloAdvance:event.solo_advance,groupMaxRounds:event.group_max_rounds},
    next:{capacity:input.capacity,pace:input.pace,intervalMs:input.intervalMs,
      soloAdvance,groupMaxRounds}
  });
  return eventView(getEvent(db,id),at);
}

export function setGate(db,actor,id,input,at) {
  record(input,['expectedVersion','action','reason']);
  const event = getEvent(db,id);
  expectVersion(event,input,at);
  const action = choice(input.action,['pause','resume'],'action');
  const reason = label(input.reason,'reason');
  const paused = action === 'pause' ? 1 : 0;
  if (paused === event.paused) return { ...eventView(event,at),repeated:true };
  db.write('UPDATE events SET paused=?,version=version+1 WHERE id=?',paused,id);
  writeEvent(db,at,actor.name,'event.'+action,id,id,{reason});
  return { ...eventView(getEvent(db,id),at),repeated:false };
}
