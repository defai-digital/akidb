import test from 'node:test';
import assert from 'node:assert/strict';
import { Database, isContention } from '../index.js';
import { tempDir, dbPath, expectCode, expectInvalidArgument } from './support.mjs';

async function setup(t) {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'transactions.db'));
  const session = await db.connect();
  await session.execute(
    'CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER NOT NULL)',
  );
  return { db, session };
}

test('transaction commits on resolve and returns the callback value', async (t) => {
  const { db, session } = await setup(t);
  try {
    const value = await session.transaction(async (tx) => {
      await tx.execute('INSERT INTO t (v) VALUES (?)', [1]);
      const rows = await tx.query('SELECT v FROM t');
      assert.deepEqual(rows, [{ v: 1 }]);
      return 'committed';
    });
    assert.equal(value, 'committed');
    assert.deepEqual(await session.query('SELECT v FROM t ORDER BY id'), [
      { v: 1 },
    ]);
  } finally {
    await session.close();
    await db.close();
  }
});

test('transaction rolls back on throw and rethrows the original error', async (t) => {
  const { db, session } = await setup(t);
  try {
    const original = new Error('callback failed');
    await assert.rejects(
      session.transaction(async (tx) => {
        await tx.execute('INSERT INTO t (v) VALUES (?)', [2]);
        throw original;
      }),
      (error) => error === original,
    );
    assert.deepEqual(await session.query('SELECT count(*) AS n FROM t'), [
      { n: 0 },
    ]);
  } finally {
    await session.close();
    await db.close();
  }
});

test('transaction rejects nested calls and direct session use while active', async (t) => {
  const { db, session } = await setup(t);
  try {
    let finishedTx;
    await session.transaction(async (tx) => {
      finishedTx = tx;
      await tx.execute('INSERT INTO t (v) VALUES (?)', [3]);

      await assert.rejects(
        session.transaction(async () => {}),
        expectCode('AKIDB_S_MISUSE'),
      );
      await assert.rejects(
        session.execute('SELECT 1'),
        expectCode('AKIDB_S_MISUSE'),
      );
      await assert.rejects(
        session.query('SELECT 1'),
        expectCode('AKIDB_S_MISUSE'),
      );
      await assert.rejects(
        session.queryArrays('SELECT 1'),
        expectCode('AKIDB_S_MISUSE'),
      );
      await assert.rejects(
        session.executeBatch('INSERT INTO t (v) VALUES (4)'),
        expectCode('AKIDB_S_MISUSE'),
      );
      await assert.rejects(
        session.setBusyTimeout(0),
        expectCode('AKIDB_S_MISUSE'),
      );
    });

    await assert.rejects(
      finishedTx.execute('SELECT 1'),
      expectCode('AKIDB_S_MISUSE'),
    );
    await assert.rejects(
      finishedTx.query('SELECT 1'),
      expectCode('AKIDB_S_MISUSE'),
    );
    await assert.rejects(
      finishedTx.queryArrays('SELECT 1'),
      expectCode('AKIDB_S_MISUSE'),
    );
    await assert.rejects(
      finishedTx.executeBatch('INSERT INTO t (v) VALUES (5)'),
      expectCode('AKIDB_S_MISUSE'),
    );
  } finally {
    await session.close();
    await db.close();
  }
});

test('immediate transactions commit normally', async (t) => {
  const { db, session } = await setup(t);
  try {
    await session.transaction(
      async (tx) => {
        await tx.execute('INSERT INTO t (v) VALUES (?)', [6]);
      },
      { immediate: true },
    );
    assert.deepEqual(await session.query('SELECT v FROM t'), [{ v: 6 }]);
    await assert.rejects(
      session.transaction(() => {}, { immediate: 'yes' }),
      expectInvalidArgument,
    );
  } finally {
    await session.close();
    await db.close();
  }
});

test('foreign keys are enforced for orphan inserts and referenced deletes', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'foreign.db'));
  const session = await db.connect();
  try {
    await session.execute('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
    await session.execute(
      'CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id))',
    );
    await session.execute('INSERT INTO parent (id) VALUES (1)');

    await assert.rejects(
      session.execute('INSERT INTO child (parent_id) VALUES (2)'),
      expectCode('AKIDB_S_CONSTRAINT'),
    );
    assert.deepEqual(await session.query('SELECT count(*) AS n FROM child'), [
      { n: 0 },
    ]);

    await session.execute('INSERT INTO child (parent_id) VALUES (1)');
    await assert.rejects(
      session.execute('DELETE FROM parent WHERE id = 1'),
      expectCode('AKIDB_S_CONSTRAINT'),
    );
    assert.deepEqual(await session.query('SELECT id FROM parent'), [{ id: 1 }]);
  } finally {
    await session.close();
    await db.close();
  }
});

test('an open immediate transaction causes contention on another session', async (t) => {
  const { db, session: first } = await setup(t);
  const second = await db.connect();
  try {
    await second.setBusyTimeout(0);

    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });

    const firstTx = first.transaction(
      async (tx) => {
        await tx.execute('INSERT INTO t (v) VALUES (?)', [1]);
        signalStarted();
        await gate;
        await tx.execute('INSERT INTO t (v) VALUES (?)', [2]);
      },
      { immediate: true },
    );

    await started;
    await assert.rejects(
      second.execute('INSERT INTO t (v) VALUES (?)', [99]),
      (error) => {
        assert.equal(error.code, 'AKIDB_S_CONTENTION');
        assert.equal(isContention(error), true);
        return true;
      },
    );
    assert.equal(isContention(new Error('nope')), false);

    release();
    await firstTx;

    await second.execute('INSERT INTO t (v) VALUES (?)', [3]);
    assert.deepEqual(
      await second.query('SELECT v FROM t ORDER BY v'),
      [{ v: 1 }, { v: 2 }, { v: 3 }],
    );
  } finally {
    await second.close();
    await first.close();
    await db.close();
  }
});

test('arguments are validated before the session guards so getters cannot re-enter', async (t) => {
  const { db, session } = await setup(t);
  try {
    const abort = new Error('abort');
    let started;
    const executing = session.execute('INSERT INTO t (v) VALUES (:v)', {
      get ':v'() {
        started = session.transaction(async () => {
          throw abort;
        });
        return 1;
      },
    });
    const startCheck = assert.rejects(started, (error) => error === abort);
    await assert.rejects(executing, expectCode('AKIDB_S_MISUSE'));
    await startCheck;

    assert.deepEqual(await session.query('SELECT count(*) AS n FROM t'), [
      { n: 0 },
    ]);
    await session.execute('INSERT INTO t (v) VALUES (?)', [1]);
    assert.deepEqual(await session.query('SELECT v FROM t'), [{ v: 1 }]);
  } finally {
    await session.close();
    await db.close();
  }
});

test('a failing statement left running when the callback returns rolls back', async (t) => {
  const { db, session } = await setup(t);
  try {
    let unhandled = false;
    const onUnhandled = () => {
      unhandled = true;
    };
    process.once('unhandledRejection', onUnhandled);
    try {
      await assert.rejects(
        session.transaction(async (tx) => {
          await tx.execute('INSERT INTO t (v) VALUES (?)', [1]);
          tx.execute('INSERT INTO t (v) VALUES (?)', [null]);
        }),
        expectCode('AKIDB_S_CONSTRAINT'),
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(unhandled, false);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
    assert.deepEqual(await session.query('SELECT count(*) AS n FROM t'), [
      { n: 0 },
    ]);
  } finally {
    await session.close();
    await db.close();
  }
});

test('a handled failing statement still commits the earlier insert', async (t) => {
  const { db, session } = await setup(t);
  try {
    await session.transaction(async (tx) => {
      await tx.execute('INSERT INTO t (v) VALUES (?)', [4]);
      await assert.rejects(
        tx.execute('INSERT INTO t (v) VALUES (?)', [null]),
        expectCode('AKIDB_S_CONSTRAINT'),
      );
    });
    assert.deepEqual(await session.query('SELECT v FROM t'), [{ v: 4 }]);
  } finally {
    await session.close();
    await db.close();
  }
});

test('session.transaction bigint option reads integers as bigint', async (t) => {
  const { db, session } = await setup(t);
  try {
    await session.transaction(
      async (tx) => {
        await tx.execute('INSERT INTO t (v) VALUES (?)', [7]);
        const rows = await tx.query('SELECT v FROM t');
        assert.equal(typeof rows[0].v, 'bigint');
        assert.equal(rows[0].v, 7n);
      },
      { bigint: true },
    );
    const rows = await session.query('SELECT v FROM t');
    assert.equal(typeof rows[0].v, 'number');
    assert.equal(rows[0].v, 7);
  } finally {
    await session.close();
    await db.close();
  }
});

test('inherited option properties are ignored', async (t) => {
  const { db, session } = await setup(t);
  try {
    Object.prototype.immediate = true;
    Object.prototype.bigint = true;
    try {
      await session.transaction(async (tx) => {
        await tx.execute('INSERT INTO t (v) VALUES (?)', [8]);
        const rows = await tx.query('SELECT v FROM t');
        assert.equal(typeof rows[0].v, 'number');
        assert.equal(rows[0].v, 8);
      });
      const rows = await session.query('SELECT v FROM t');
      assert.equal(typeof rows[0].v, 'number');
      assert.equal(rows[0].v, 8);
    } finally {
      delete Object.prototype.immediate;
      delete Object.prototype.bigint;
    }
  } finally {
    await session.close();
    await db.close();
  }
});

test('db.transaction succeeds after a contention failure once the writer commits', async (t) => {
  const { db, session: first } = await setup(t);
  const second = await db.connect();
  try {
    await second.setBusyTimeout(0);
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const firstTx = first.transaction(
      async (tx) => {
        await tx.execute('INSERT INTO t (v) VALUES (?)', [1]);
        signalStarted();
        await gate;
      },
      { immediate: true },
    );
    await started;
    await assert.rejects(
      second.transaction(async (tx) => {
        await tx.execute('INSERT INTO t (v) VALUES (?)', [2]);
      }),
      (error) => {
        assert.equal(error.code, 'AKIDB_S_CONTENTION');
        assert.equal(isContention(error), true);
        return true;
      },
    );
    release();
    await firstTx;

    const value = await db.transaction(async (tx) => {
      await tx.execute('INSERT INTO t (v) VALUES (?)', [3]);
      return 'retried';
    });
    assert.equal(value, 'retried');
    const reader = await db.connect();
    try {
      assert.deepEqual(
        await reader.query('SELECT v FROM t ORDER BY v'),
        [{ v: 1 }, { v: 3 }],
      );
    } finally {
      await reader.close();
    }
  } finally {
    await second.close();
    await first.close();
    await db.close();
  }
});

test('only a statement failure that nobody looked at rolls the transaction back', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'unobserved.db'));
  const session = await db.connect();
  const unhandled = [];
  const listener = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  const bad = 'INSERT INTO t (v) VALUES (NULL)';
  const values = async () =>
    (await session.queryArrays('SELECT v FROM t ORDER BY v')).rows.flat();
  try {
    await session.execute('CREATE TABLE t (v INTEGER NOT NULL)');

    // It fails, and settles, well before the callback returns.
    await assert.rejects(
      session.transaction(async (tx) => {
        tx.execute(bad);
        await tx.execute('INSERT INTO t (v) VALUES (1)');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }),
      expectCode('AKIDB_S_CONSTRAINT'),
    );
    assert.deepEqual(await values(), []);

    // Never awaited, but its failure is handled. This one commits.
    const seen = [];
    await session.transaction(async (tx) => {
      tx.execute(bad).catch((error) => seen.push(error.code));
      await tx.execute('INSERT INTO t (v) VALUES (2)');
    });
    assert.deepEqual(seen, ['AKIDB_S_CONSTRAINT']);
    assert.deepEqual(await values(), [2]);

    // Awaited later than it failed, and caught.
    await session.transaction(async (tx) => {
      const early = tx.execute(bad);
      await tx.execute('INSERT INTO t (v) VALUES (3)');
      await assert.rejects(early, expectCode('AKIDB_S_CONSTRAINT'));
    });
    assert.deepEqual(await values(), [2, 3]);

    // A bad argument nobody looked at counts as a failed statement.
    await assert.rejects(
      session.transaction(async (tx) => {
        await tx.execute('INSERT INTO t (v) VALUES (4)');
        tx.execute('INSERT INTO t (v) VALUES (?)', [undefined]);
      }),
      expectInvalidArgument,
    );
    assert.deepEqual(await values(), [2, 3]);

    // A successful statement that was not awaited still commits.
    await session.transaction((tx) => {
      tx.execute('INSERT INTO t (v) VALUES (5)');
    });
    assert.deepEqual(await values(), [2, 3, 5]);

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', listener);
    await db.close();
  }
});
