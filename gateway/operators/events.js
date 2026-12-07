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
    permitMs:event.permit_ms,version:event.version
  };
}

function admitWindow(input) {
  serial(input.capacity,'capacity',1,10000);
  serial(input.pace,'pace',1,10000);
  serial(input.intervalMs,'intervalMs',1000,60000);
}

export function createEvent(db,actor,input,at) {
  record(input,['event','title','opensAt','closesAt','capacity','pace','intervalMs','permitMs']);
  const id = key(input.event,'event');
  const title = label(input.title,'title');
  const opens = serial(input.opensAt,'opensAt');
  const closes = serial(input.closesAt,'closesAt');
  requireWhen(closes > opens && closes > at,422,'INVALID_EVENT_WINDOW');
  admitWindow(input);
  const permit = serial(input.permitMs,'permitMs',1000,300000);
  requireWhen(!db.one('SELECT 1 FROM events WHERE id=?',id),409,'EVENT_EXISTS');
  db.write(`INSERT INTO events(id,title,opens_at,closes_at,capacity,pace,interval_ms,permit_ms)
    VALUES (?,?,?,?,?,?,?,?)`,id,title,opens,closes,input.capacity,input.pace,input.intervalMs,permit);
  writeEvent(db,at,actor.name,'event.created',id,id,{opens,closes,capacity:input.capacity,pace:input.pace});
  return eventView(getEvent(db,id),at);
}

function expectVersion(event,input,at) {
  serial(input.expectedVersion,'expectedVersion',1);
  requireWhen(event.version === input.expectedVersion,409,'EVENT_VERSION_CHANGED',{version:event.version});
  requireWhen(phase(event,at) !== 'closed',409,'EVENT_CLOSED');
}

export function changeLimits(db,actor,id,input,at) {
  record(input,['expectedVersion','capacity','pace','intervalMs']);
  const event = getEvent(db,id);
  expectVersion(event,input,at);
  admitWindow(input);
  db.write('UPDATE events SET capacity=?,pace=?,interval_ms=?,version=version+1 WHERE id=?',
    input.capacity,input.pace,input.intervalMs,id);
  writeEvent(db,at,actor.name,'event.limits_changed',id,id,{
    previous:{capacity:event.capacity,pace:event.pace,intervalMs:event.interval_ms},
    next:{capacity:input.capacity,pace:input.pace,intervalMs:input.intervalMs}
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
