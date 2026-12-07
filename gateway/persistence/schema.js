export const schema = `
CREATE TABLE meta (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE staff (
  name TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK(role IN ('admin','registrar','operator','worker','auditor')),
  credential TEXT NOT NULL UNIQUE,
  disabled_at INTEGER
) STRICT;
CREATE TABLE events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  opens_at INTEGER NOT NULL,
  closes_at INTEGER NOT NULL,
  capacity INTEGER NOT NULL CHECK(capacity>0),
  pace INTEGER NOT NULL CHECK(pace>0),
  interval_ms INTEGER NOT NULL CHECK(interval_ms>0),
  permit_ms INTEGER NOT NULL CHECK(permit_ms>0),
  solo_advance INTEGER NOT NULL DEFAULT 1 CHECK(solo_advance>=0 AND solo_advance<=100),
  group_max_rounds INTEGER NOT NULL DEFAULT 3 CHECK(group_max_rounds>=1 AND group_max_rounds<=100),
  version INTEGER NOT NULL DEFAULT 1,
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  CHECK(closes_at>opens_at)
) STRICT;
CREATE TABLE attendees (
  event TEXT NOT NULL REFERENCES events(id),
  subject TEXT NOT NULL,
  credential TEXT NOT NULL UNIQUE,
  enrolled_at INTEGER NOT NULL,
  suspended_at INTEGER,
  party_size INTEGER NOT NULL DEFAULT 1 CHECK(party_size BETWEEN 1 AND 100),
  PRIMARY KEY(event,subject)
) STRICT;
CREATE TABLE queue (
  turn INTEGER PRIMARY KEY,
  event TEXT NOT NULL,
  subject TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  party_size INTEGER NOT NULL DEFAULT 1 CHECK(party_size BETWEEN 1 AND 100),
  bypassed_rounds INTEGER NOT NULL DEFAULT 0 CHECK(bypassed_rounds>=0),
  status TEXT NOT NULL CHECK(status IN ('waiting','offered','processing','done','cancelled','expired')),
  exit_reason TEXT,
  UNIQUE(event,subject),
  FOREIGN KEY(event,subject) REFERENCES attendees(event,subject)
) STRICT;
CREATE INDEX event_waiting ON queue(event,turn) WHERE status='waiting';
CREATE TABLE allowances (
  id TEXT PRIMARY KEY,
  turn INTEGER NOT NULL UNIQUE REFERENCES queue(turn),
  event TEXT NOT NULL REFERENCES events(id),
  issued_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  party_size INTEGER NOT NULL DEFAULT 1 CHECK(party_size BETWEEN 1 AND 100),
  kind TEXT NOT NULL CHECK(kind IN ('offered','expired','revoked','used')),
  CHECK(deadline>issued_at)
) STRICT;
CREATE INDEX event_offers ON allowances(event,deadline) WHERE kind='offered';
CREATE INDEX event_pacing ON allowances(event,issued_at);
CREATE TABLE checkouts (
  id TEXT PRIMARY KEY,
  allowance TEXT NOT NULL UNIQUE REFERENCES allowances(id),
  event TEXT NOT NULL REFERENCES events(id),
  request TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','assigned','accepted','declined')),
  worker TEXT REFERENCES staff(name),
  claimed_at INTEGER,
  worker_deadline INTEGER,
  work_token TEXT UNIQUE,
  UNIQUE(event,request)
) STRICT;
CREATE INDEX pending_jobs ON checkouts(event,created_at,id) WHERE status='pending';
CREATE TABLE outcomes (
  checkout TEXT PRIMARY KEY REFERENCES checkouts(id),
  worker TEXT NOT NULL REFERENCES staff(name),
  outcome TEXT NOT NULL CHECK(outcome IN ('accepted','declined')),
  processor_reference TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
) STRICT;
CREATE TABLE reviews (
  checkout TEXT NOT NULL REFERENCES checkouts(id),
  assignment INTEGER NOT NULL,
  severity TEXT NOT NULL,
  detail TEXT NOT NULL,
  reported_at INTEGER NOT NULL,
  actor TEXT NOT NULL REFERENCES staff(name),
  PRIMARY KEY(checkout,assignment)
) STRICT;
CREATE TABLE journal (
  sequence INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  event TEXT,
  target TEXT NOT NULL,
  data TEXT NOT NULL,
  previous TEXT NOT NULL,
  commitment TEXT NOT NULL UNIQUE
) STRICT;
PRAGMA user_version=2;
`;

export const migrations = {
  2(db) {
    db.exec(`
ALTER TABLE events ADD COLUMN solo_advance INTEGER NOT NULL DEFAULT 1;
ALTER TABLE events ADD COLUMN group_max_rounds INTEGER NOT NULL DEFAULT 3;
ALTER TABLE attendees ADD COLUMN party_size INTEGER NOT NULL DEFAULT 1;
ALTER TABLE queue ADD COLUMN party_size INTEGER NOT NULL DEFAULT 1;
ALTER TABLE queue ADD COLUMN bypassed_rounds INTEGER NOT NULL DEFAULT 0;
ALTER TABLE allowances ADD COLUMN party_size INTEGER NOT NULL DEFAULT 1;
PRAGMA user_version=2;
`);
  }
};
