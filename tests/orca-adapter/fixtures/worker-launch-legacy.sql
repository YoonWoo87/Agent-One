-- SQLite schema and unresolved reservation exported after start() on
-- 988862ba943fc9c92704d216aef1ca65e8e6d7a9, using workspace //fixture/share.
CREATE TABLE orca_launch (
  owner TEXT NOT NULL, project TEXT NOT NULL, operation TEXT NOT NULL, fingerprint TEXT NOT NULL,
  run TEXT NOT NULL, task TEXT NOT NULL, dispatch TEXT, model TEXT, effort TEXT,
  PRIMARY KEY(owner, project, operation), UNIQUE(run, task)
) STRICT;
INSERT INTO orca_launch VALUES (
  'owner:synthetic', 'fixture:i01', 'fixture:execution:1',
  'd07216c798f2a452ad51e3cfa41439c6e0965f7970fa318f2dde3ab1ecef0226',
  'run_1', 'task_1', NULL, NULL, NULL
);
