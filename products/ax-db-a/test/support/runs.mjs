// Licensed under the Apache License, Version 2.0.

export const request = {
  dataset: 'agent_runs',
  metrics: ['success_rate', 'run_count'],
  group_by: ['model_id'],
  period: { start: '2026-11-01', end_exclusive: '2026-12-01', timezone: 'UTC' },
  mode: 'exact',
  budget: { timeout_ms: 30_000, max_rows: 1000 },
};

export const snapshot = {
  id: 'runs-2026-12-01', cutoff_revision: 8n, complete: true,
  observed_at: '2026-12-01T01:00:00Z',
};

export function host(read, overrides = {}) {
  return {
    authorize: () => ({
      workspace_id: 'cedar', metrics: ['run_count', 'success_rate'],
      dimensions: ['model_id', 'agent_id', 'day'],
      budget: { max_rows: 1000, timeout_ms: 30_000, max_bytes: 1024 * 1024 },
      snapshot, read, ...overrides,
    }),
  };
}

export const table = `CREATE TABLE agent_runs(
  workspace_id VARCHAR COLLATE NOCASE, run_id VARCHAR COLLATE NOCASE, revision BIGINT,
  agent_id VARCHAR, model_id VARCHAR COLLATE NOCASE, completed_at TIMESTAMP, outcome VARCHAR COLLATE NOCASE
);`;

export const seed = table + `
INSERT INTO agent_runs
  SELECT 'cedar', i, 1, 'ops', 'B', '2026-11-02', 'failed' FROM range(2,11) AS r(i);
INSERT INTO agent_runs VALUES
  ('cedar','1',1,'ops','A','2026-11-01','succeeded'),
  ('cedar','2',2,'ops','B','2026-11-30 23:59:59.999999','succeeded'),
  ('cedar','2',2,'ops','B','2026-11-30 23:59:59.999999','succeeded'),
  ('cedar','3',9,'ops','A','2026-11-02','succeeded'),
  ('cedar','4',9,'ops','B','2026-11-02','succeeded'),
  ('cedar','4',9,'ops','B','2026-11-02','failed'),
  ('cedar','11',1,'ops','B','2026-11-02','succeeded'),
  ('cedar','11',2,'ops','B',NULL,'running'),
  ('cedar','12',2,'ops','B','2026-12-01','failed'),
  ('cedar','12',1,'ops','B','2026-11-02','succeeded'),
  ('cedar','13',1,'ops','B','2026-10-31 23:59:59.999999','succeeded'),
  ('cedar','14',1,'ops','B','2026-11-02','SUCCEEDED'),
  ('cedar','15',1,'ops',NULL,NULL,NULL),
  ('CEDAR','1',3,'private','foreign','2026-11-02','failed'),
  ('other','1',2,'ops','B','2026-11-02','failed'),
  ('other','1',2,'ops','A','2026-11-02','failed'),
  ('other','1',3,'ops','B','2026-11-02','succeeded'),
  ('conflict','r',2,'x',NULL,'2026-09-01','failed'),
  ('conflict','r',2,'x','A','2026-09-01','failed'),
  ('conflict','r',3,'x','A',NULL,'running'),
  ('empty','1',1,'ops','A',NULL,'running'),
  ('missing-time','1',1,'ops','A',NULL,'failed'),
  ('missing-revision','1',NULL,'ops','A',NULL,'running'),
  ('missing-run',NULL,1,'ops','A',NULL,'running'),
  ('nulls','a',1,NULL,NULL,'2026-11-02','succeeded'),
  ('nulls','A',1,NULL,'a','2026-11-02','failed'),
  ('nulls','b',1,'ops','A','2026-11-02','failed'),
  ('large','1',9007199254740992,'ops','B','2026-11-02','failed'),
  ('large','1',9007199254740993,'ops','A','2026-11-02','succeeded'),
  ('large','1',9007199254740994,'ops','B','2026-11-02','failed');
CREATE TABLE evidence(workspace_id VARCHAR, run_id VARCHAR, reference VARCHAR);
INSERT INTO evidence VALUES ('cedar','1','first'),('cedar','1','second'),('CEDAR','1','private');
`;

export const expected = [
  { model_id: 'A', success_rate: '1.00000000', run_count: '1' },
  { model_id: 'B', success_rate: '0.11111111', run_count: '9' },
];
