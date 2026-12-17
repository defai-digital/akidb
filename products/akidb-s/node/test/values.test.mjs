import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Database, AkidbSError } from '../index.js';
import { tempDir, dbPath, expectCode, expectInvalidArgument } from './support.mjs';

async function setup(t) {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'values.db'));
  const session = await db.connect();
  await session.execute(
    'CREATE TABLE samples (id INTEGER PRIMARY KEY, v)',
  );
  return { db, session };
}

async function insertAndRead(session, value, options) {
  const changes = await session.execute(
    'INSERT INTO samples (v) VALUES (?)',
    [value],
  );
  assert.equal(changes, 1);
  const row = await session.query(
    'SELECT v FROM samples ORDER BY id DESC LIMIT 1',
    undefined,
    options,
  );
  return row[0].v;
}

test('round trips scalar values through positional and named parameters', async (t) => {
  const { db, session } = await setup(t);
  try {
    assert.equal(await insertAndRead(session, null), null);
    assert.equal(await insertAndRead(session, true), 1);
    assert.equal(await insertAndRead(session, false), 0);
    assert.equal(await insertAndRead(session, 0), 0);
    assert.equal(await insertAndRead(session, -1), -1);
    assert.equal(await insertAndRead(session, 1.5), 1.5);
    assert.equal(
      await insertAndRead(session, Number.MAX_SAFE_INTEGER),
      Number.MAX_SAFE_INTEGER,
    );

    const text = 'héllo 😀 世界';
    assert.equal(await insertAndRead(session, text), text);
    assert.equal(await insertAndRead(session, ''), '');

    const blob = Buffer.from([0, 1, 2, 255]);
    const readBack = await insertAndRead(session, blob);
    assert.ok(Buffer.isBuffer(readBack));
    assert.deepEqual(readBack, blob);

    const bytes = new Uint8Array([4, 5, 6]);
    const readBytes = await insertAndRead(session, bytes);
    assert.ok(Buffer.isBuffer(readBytes));
    assert.deepEqual(readBytes, Buffer.from(bytes));

    await session.execute(
      'INSERT INTO samples (id, v) VALUES (:id, :v)',
      { ':id': 1000, ':v': 'named-colon' },
    );
    assert.deepEqual(
      await session.query(
        'SELECT id, v FROM samples WHERE id = @id AND v = $v',
        { '@id': 1000, '$v': 'named-colon' },
      ),
      [{ id: 1000, v: 'named-colon' }],
    );

    assert.deepEqual(
      await session.query('SELECT ?2 AS b, ?1 AS a', [10, 20]),
      [{ b: 20, a: 10 }],
    );

    await session.execute(
      'INSERT INTO samples (id, v) VALUES (@id, @v)',
      { '@id': 1001, '@v': 'named-at' },
    );
    await session.execute(
      'INSERT INTO samples (id, v) VALUES ($id, $v)',
      { '$id': 1002, '$v': 'named-dollar' },
    );
    assert.deepEqual(
      await session.query(
        'SELECT id, v FROM samples WHERE id IN (1001, 1002) ORDER BY id',
      ),
      [
        { id: 1001, v: 'named-at' },
        { id: 1002, v: 'named-dollar' },
      ],
    );
  } finally {
    await session.close();
    await db.close();
  }
});

test('64-bit integers require bigint:true and reject unsafe results by default', async (t) => {
  const { db, session } = await setup(t);
  try {
    await session.execute(
      'INSERT INTO samples (v) VALUES (?)',
      [9007199254740993n],
    );
    await assert.rejects(
      session.query('SELECT v FROM samples ORDER BY id DESC LIMIT 1'),
      expectCode('AKIDB_S_INTEGER_RANGE'),
    );
    const exact = await session.query(
      'SELECT v FROM samples ORDER BY id DESC LIMIT 1',
      undefined,
      { bigint: true },
    );
    assert.equal(typeof exact[0].v, 'bigint');
    assert.equal(exact[0].v, 9007199254740993n);

    for (const integer of [
      -(1n << 63n),
      (1n << 63n) - 1n,
    ]) {
      await session.execute(
        'INSERT INTO samples (v) VALUES (?)',
        [integer],
      );
      const row = await session.query(
        'SELECT v FROM samples ORDER BY id DESC LIMIT 1',
        undefined,
        { bigint: true },
      );
      assert.equal(row[0].v, integer);
    }

    await session.execute('INSERT INTO samples (v) VALUES (?)', [12]);
    const small = await session.query(
      'SELECT v FROM samples ORDER BY id DESC LIMIT 1',
      undefined,
      { bigint: true },
    );
    assert.equal(small[0].v, 12n);
  } finally {
    await session.close();
    await db.close();
  }
});

test('bigint outside i64 and bad parameter types reject with INVALID_ARGUMENT', async (t) => {
  const { db, session } = await setup(t);
  try {
    await assert.rejects(
      session.execute('INSERT INTO samples (v) VALUES (?)', [1n << 63n]),
      expectInvalidArgument,
    );
    await assert.rejects(
      session.execute('INSERT INTO samples (v) VALUES (?)', [-(1n << 63n) - 1n]),
      expectInvalidArgument,
    );

    const badValues = [
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      new Date(),
      {},
      [],
      Symbol('x'),
      () => {},
    ];
    for (const value of badValues) {
      await assert.rejects(
        session.execute('INSERT INTO samples (v) VALUES (?)', [value]),
        expectInvalidArgument,
      );
    }

    await assert.rejects(
      session.execute('INSERT INTO samples (v) VALUES (?)', { ':v': undefined }),
      expectInvalidArgument,
    );
    await assert.rejects(
      session.execute('INSERT INTO samples (v) VALUES (?)', new Date()),
      expectInvalidArgument,
    );
    await assert.rejects(
      session.execute('INSERT INTO samples (v) VALUES (?)', 'not-params'),
      expectInvalidArgument,
    );
  } finally {
    await session.close();
    await db.close();
  }
});

test('detached and out-of-bounds byte views reject as invalid parameters', async (t) => {
  const { db, session } = await setup(t);
  const detached = new Uint8Array([1, 2, 3]);
  structuredClone(detached.buffer, { transfer: [detached.buffer] });
  const resizable = new ArrayBuffer(8, { maxByteLength: 16 });
  const outOfBounds = new Uint8Array(resizable, 2, 4);
  resizable.resize(1);

  try {
    for (const bytes of [detached, outOfBounds]) {
      await assert.rejects(
        session.execute('INSERT INTO samples (v) VALUES (?)', [bytes]),
        expectInvalidArgument,
      );
    }
    assert.deepEqual(await session.query('SELECT count(*) AS count FROM samples'), [
      { count: 0 },
    ]);
  } finally {
    await db.close();
  }
});

test('parameter count and name mismatches reject with AKIDB_S_MISUSE', async (t) => {
  const { db, session } = await setup(t);
  try {
    await assert.rejects(
      session.execute('INSERT INTO samples (v) VALUES (?, ?)', [1]),
      expectCode('AKIDB_S_MISUSE'),
    );
    await assert.rejects(
      session.execute('INSERT INTO samples (v) VALUES (?)', [1, 2]),
      expectCode('AKIDB_S_MISUSE'),
    );
    await assert.rejects(
      session.execute(
        'INSERT INTO samples (v) VALUES (:a)',
        { ':b': 1 },
      ),
      expectCode('AKIDB_S_MISUSE'),
    );
    await assert.rejects(
      session.execute(
        'INSERT INTO samples (v) VALUES (:a)',
        { ':a': 1, ':b': 2 },
      ),
      expectCode('AKIDB_S_MISUSE'),
    );
    await assert.rejects(
      session.execute(
        'INSERT INTO samples (v) VALUES (:a, :b)',
        { ':a': 1 },
      ),
      expectCode('AKIDB_S_MISUSE'),
    );
  } finally {
    await session.close();
    await db.close();
  }
});

test('duplicate result columns reject in query but are kept by queryArrays', async (t) => {
  const { db, session } = await setup(t);
  try {
    await assert.rejects(
      session.query('SELECT 1 AS x, 2 AS x'),
      (error) => {
        assert.ok(error instanceof AkidbSError);
        assert.equal(error.code, 'AKIDB_S_DUPLICATE_COLUMNS');
        return true;
      },
    );
    assert.deepEqual(await session.queryArrays('SELECT 1 AS x, 2 AS x'), {
      columns: ['x', 'x'],
      rows: [[1, 2]],
    });

    await assert.rejects(
      session.query('SELECT 1 AS x, 2 AS x WHERE 0'),
      expectCode('AKIDB_S_DUPLICATE_COLUMNS'),
    );
    assert.deepEqual(await session.query('SELECT 1 AS x, 2 AS y WHERE 0'), []);
  } finally {
    await session.close();
    await db.close();
  }
});

test('object rows have ordinary own properties even when aliases match prototype keys', async (t) => {
  const { db, session } = await setup(t);
  try {
    const sql = `SELECT 7 AS "__proto__", 8 AS "constructor", 9 AS "toString", 10 AS "0"
                 UNION ALL SELECT 11, 12, 13, 14`;
    const { columns, rows } = await session.queryArrays(sql);
    const objects = await session.query(sql);
    assert.equal(objects.length, 2);
    assert.notEqual(objects[0], objects[1]);
    for (const [index, row] of objects.entries()) {
      assert.equal(Object.getPrototypeOf(row), Object.prototype);
      assert.deepEqual(Object.keys(row), ['0', '__proto__', 'constructor', 'toString']);
      for (const [columnIndex, key] of columns.entries()) {
        assert.deepEqual(Object.getOwnPropertyDescriptor(row, key), {
          value: rows[index][columnIndex],
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  } finally {
    await db.close();
  }
});

test('duplicate result columns are raised after the statement has run', async (t) => {
  const { db, session } = await setup(t);
  try {
    await assert.rejects(
      session.query('INSERT INTO samples (v) VALUES (1) RETURNING v, v'),
      (error) => {
        assert.ok(error instanceof AkidbSError);
        assert.equal(error.code, 'AKIDB_S_DUPLICATE_COLUMNS');
        assert.equal(
          error.message,
          'the result has duplicate column names; alias the columns or use queryArrays. A statement that wrote data outside a transaction has already been committed.',
        );
        return true;
      },
    );
    assert.deepEqual(await session.query('SELECT count(*) AS n FROM samples'), [
      { n: 1 },
    ]);

    await assert.rejects(
      session.transaction(async (tx) => {
        await tx.query('INSERT INTO samples (v) VALUES (2) RETURNING v, v');
      }),
      expectCode('AKIDB_S_DUPLICATE_COLUMNS'),
    );
    assert.deepEqual(await session.query('SELECT count(*) AS n FROM samples'), [
      { n: 1 },
    ]);
  } finally {
    await session.close();
    await db.close();
  }
});

test('params and blobs from another realm are accepted', async (t) => {
  const { db, session } = await setup(t);
  try {
    const context = vm.createContext({});
    const paramsArray = vm.runInContext('[10, 20]', context);
    assert.deepEqual(
      await session.query('SELECT ?1 AS a, ?2 AS b', paramsArray),
      [{ a: 10, b: 20 }],
    );

    const namedParams = vm.runInContext(
      '({ ":id": 5, ":v": "realm" })',
      context,
    );
    await session.execute(
      'INSERT INTO samples (id, v) VALUES (:id, :v)',
      namedParams,
    );

    const blob = vm.runInContext('new Uint8Array([9, 8, 7])', context);
    await session.execute('INSERT INTO samples (v) VALUES (?)', [blob]);

    assert.deepEqual(
      await session.query('SELECT id, v FROM samples WHERE id = 5'),
      [{ id: 5, v: 'realm' }],
    );
    const rows = await session.query(
      'SELECT v FROM samples ORDER BY id DESC LIMIT 1',
    );
    assert.ok(Buffer.isBuffer(rows[0].v));
    assert.deepEqual(rows[0].v, Buffer.from([9, 8, 7]));
  } finally {
    await session.close();
    await db.close();
  }
});

test('blobs over SharedArrayBuffer and resizable ArrayBuffer round-trip', async (t) => {
  const { db, session } = await setup(t);
  try {
    const sharedBuffer = new SharedArrayBuffer(3);
    const sharedBytes = new Uint8Array(sharedBuffer);
    sharedBytes.set([1, 2, 3]);
    const readShared = await insertAndRead(session, sharedBytes);
    assert.ok(Buffer.isBuffer(readShared));
    assert.deepEqual(readShared, Buffer.from([1, 2, 3]));

    const resizableBuffer = new ArrayBuffer(4, { maxByteLength: 8 });
    const resizableBytes = new Uint8Array(resizableBuffer);
    resizableBytes.set([4, 5, 6, 7]);
    const readResizable = await insertAndRead(session, resizableBytes);
    assert.ok(Buffer.isBuffer(readResizable));
    assert.deepEqual(readResizable, Buffer.from([4, 5, 6, 7]));
  } finally {
    await session.close();
    await db.close();
  }
});

test('number edge cases bind with the expected SQLite storage classes', async (t) => {
  const { db, session } = await setup(t);
  try {
    const negativeZero = await insertAndRead(session, -0);
    assert.equal(typeof negativeZero, 'number');
    assert.equal(negativeZero, 0);
    assert.deepEqual(await session.query('SELECT typeof(?) AS t', [-0]), [
      { t: 'integer' },
    ]);
    assert.deepEqual(
      await session.query('SELECT typeof(?) AS t', [2 ** 53]),
      [{ t: 'real' }],
    );
    assert.equal(await insertAndRead(session, 2 ** 53), 2 ** 53);
    assert.deepEqual(
      await session.query('SELECT typeof(?) AS t', [Number.MAX_SAFE_INTEGER]),
      [{ t: 'integer' }],
    );
  } finally {
    await session.close();
    await db.close();
  }
});

test('a blob is read from the real buffer and is not changed by later writes', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'blob-copy.db'));
  const session = await db.connect();
  try {
    const shared = new Uint8Array(new SharedArrayBuffer(3));
    shared.set([1, 2, 3]);
    // An own property must not hide the shared memory behind the view.
    Object.defineProperty(shared, 'buffer', { value: new ArrayBuffer(3) });
    const plain = Uint8Array.of(4, 5, 6);
    const pending = session.queryArrays('SELECT ?, ?', [shared, plain]);
    shared.fill(9);
    plain.fill(9);
    const { rows } = await pending;
    assert.deepEqual(
      rows[0].map((cell) => Array.from(cell)),
      [
        [1, 2, 3],
        [4, 5, 6],
      ],
    );
    const fake = { [Symbol.toStringTag]: 'Uint8Array', buffer: new ArrayBuffer(1), length: 1 };
    await assert.rejects(session.execute('SELECT ?', [fake]), expectInvalidArgument);
  } finally {
    await db.close();
  }
});
