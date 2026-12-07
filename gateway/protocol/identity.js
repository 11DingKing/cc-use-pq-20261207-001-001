import { choice,key,present,record,requireWhen,serial } from './input.js';
import { mac,same,secret,sha } from './seals.js';
import { getEvent } from '../operators/events.js';
import { writeEvent } from '../persistence/journal.js';

const isCredential = value => typeof value === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(value);

export const actorName = actor => actor.role === 'attendee' ? 'attendee:' + actor.subject : actor.name;

export function initializeAdmin(db, credential, at) {
  requireWhen(isCredential(credential),500,'INVALID_ADMIN_CREDENTIAL');
  const saved = db.one("SELECT credential FROM staff WHERE name='admin'");
  const hash = sha(credential);
  if (saved) {
    requireWhen(same(saved.credential,hash),500,'ADMIN_CREDENTIAL_MISMATCH');
    return;
  }
  db.write("INSERT INTO staff(name,role,credential) VALUES ('admin','admin',?)",hash);
  writeEvent(db,at,'admin','admin.initialized',null,'admin');
}

export function authenticate(db, credential, roles) {
  requireWhen(isCredential(credential),401,'CREDENTIAL_REQUIRED');
  const hashed = sha(credential);
  const attendee = db.one('SELECT * FROM attendees WHERE credential=?',hashed);
  if (attendee) {
    requireWhen(attendee.suspended_at === null,401,'CREDENTIAL_INACTIVE');
    requireWhen(roles.includes('attendee'),403,'ROLE_FORBIDDEN');
    return { role:'attendee', event:attendee.event, subject:attendee.subject };
  }
  const staff = db.one('SELECT name,role,disabled_at FROM staff WHERE credential=?',hashed);
  requireWhen(staff && staff.disabled_at === null,401,'CREDENTIAL_INACTIVE');
  requireWhen(roles.includes(staff.role),403,'ROLE_FORBIDDEN');
  return staff;
}

export function addStaff(db, actor, input, at) {
  record(input,['name','role']);
  const name = key(input.name,'name');
  const role = choice(input.role,['registrar','operator','worker','auditor'],'role');
  requireWhen(!db.one('SELECT 1 FROM staff WHERE name=?',name),409,'STAFF_EXISTS');
  const credential = secret();
  db.write('INSERT INTO staff(name,role,credential) VALUES (?,?,?)',name,role,sha(credential));
  writeEvent(db,at,actor.name,'staff.registered',null,name,{role});
  return { name,role,credential };
}

export function disableStaff(db, actor, name, at) {
  key(name,'staff');
  requireWhen(name !== 'admin',409,'ADMIN_DISABLE_FORBIDDEN');
  const staff = present(db.one('SELECT * FROM staff WHERE name=?',name),'STAFF_UNKNOWN');
  if (staff.disabled_at !== null) return { name,disabledAt:staff.disabled_at,repeated:true };
  const held = db.one("SELECT count(*) AS count FROM checkouts WHERE worker=? AND status='assigned'", name);
  requireWhen(held.count === 0,409,'WORKER_HAS_ASSIGNMENTS',{count:held.count});
  db.write('UPDATE staff SET disabled_at=? WHERE name=?',at,name);
  writeEvent(db,at,actor.name,'staff.disabled',null,name);
  return { name,disabledAt:at,repeated:false };
}

export function addAttendee(db, actor, event, input, at) {
  record(input,['registration'],['partySize']);
  requireWhen(isCredential(input.registration),422,'INVALID_REGISTRATION_REFERENCE');
  const partySize = Object.hasOwn(input,'partySize')
    ? serial(input.partySize,'partySize',1,100) : 1;
  const rule = getEvent(db,event);
  requireWhen(partySize <= rule.capacity,422,'PARTY_LARGER_THAN_CAPACITY',
    {partySize,capacity:rule.capacity});
  const subject = mac(db.master,'attendee',{event,registration:input.registration});
  requireWhen(!db.one('SELECT 1 FROM attendees WHERE event=? AND subject=?',event,subject),
    409,'REGISTRATION_EXISTS');
  const credential = secret();
  db.write('INSERT INTO attendees(event,subject,credential,enrolled_at,party_size) VALUES (?,?,?,?,?)',
    event,subject,sha(credential),at,partySize);
  writeEvent(db,at,actor.name,'attendee.registered',event,subject,
    partySize>1 ? {partySize,kind:'group'} : {partySize:1,kind:'solo'});
  return { event,subject,credential,partySize,kind:partySize>1?'group':'solo' };
}

export function scopeAttendee(actor, event) {
  requireWhen(actor.event === event,404,'EVENT_UNKNOWN');
}
