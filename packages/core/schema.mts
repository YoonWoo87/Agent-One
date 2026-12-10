export const schema = `
  CREATE TABLE IF NOT EXISTS core_goal (
    owner TEXT NOT NULL, project TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL,
    value TEXT NOT NULL, PRIMARY KEY (owner, project, goal, revision)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS core_goal_revision_receipt (
    owner TEXT NOT NULL, project TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL,
    previous_value TEXT NOT NULL, approved_value TEXT NOT NULL, receipt TEXT NOT NULL,
    PRIMARY KEY(owner,project,goal,revision)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS core_candidate (
    sequence INTEGER PRIMARY KEY,
    owner TEXT NOT NULL, project TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL,
    hash TEXT NOT NULL, producer TEXT NOT NULL, environment TEXT NOT NULL,
    UNIQUE (owner, project, goal, revision, hash),
    FOREIGN KEY (owner, project, goal, revision) REFERENCES core_goal (owner, project, goal, revision)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS core_evidence (
    candidate INTEGER NOT NULL REFERENCES core_candidate (sequence),
    id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (candidate, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS core_ot (
    candidate INTEGER PRIMARY KEY REFERENCES core_candidate (sequence), value TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS core_defect_review (
    candidate INTEGER PRIMARY KEY REFERENCES core_candidate (sequence), unresolved INTEGER NOT NULL CHECK (unresolved >= 0)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS core_acceptance (
    candidate INTEGER PRIMARY KEY REFERENCES core_candidate (sequence),
    reference TEXT NOT NULL UNIQUE, proof TEXT NOT NULL, report TEXT NOT NULL, report_hash TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS core_report_outbox (
    candidate INTEGER PRIMARY KEY REFERENCES core_acceptance (candidate),
    operation_ref TEXT NOT NULL UNIQUE,
    route TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending', 'unknown', 'verified')),
    receipt TEXT,
    CHECK (
      (state = 'pending' AND route IS NULL AND receipt IS NULL)
      OR (state = 'unknown' AND route IS NOT NULL AND receipt IS NULL)
      OR (state = 'verified' AND route IS NOT NULL AND receipt IS NOT NULL)
    )
  ) STRICT;
  INSERT OR IGNORE INTO core_report_outbox (candidate, operation_ref, state)
    SELECT candidate, 'report:' || reference, 'pending' FROM core_acceptance;
  CREATE INDEX IF NOT EXISTS core_candidate_revision ON core_candidate (owner, project, goal, revision, sequence);
`;
