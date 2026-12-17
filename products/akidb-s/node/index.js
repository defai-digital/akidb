'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { types } = require('node:util');

const ADDON_FILE = `akidb-s.${process.platform}-${process.arch}.node`;
const ADDON_PATH = path.join(__dirname, ADDON_FILE);

if (!fs.existsSync(ADDON_PATH)) {
  throw new Error(
    `AkiDB-S native addon is missing: ${ADDON_FILE} was not found in ${__dirname}. ` +
      'Run "npm run build" in the package directory to build it.',
  );
}

const addon = require(ADDON_PATH);

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const ERROR_PATTERN = /^(AKIDB_S_[A-Z_]+)(?:#(\d+))?:\s?([\s\S]*)$/;
const MAX_TRANSACTION_SCOPE = 0x7fffffff;
let nextTransactionScope = 1;

function allocateTransactionScope() {
  const scope = nextTransactionScope;
  nextTransactionScope =
    nextTransactionScope >= MAX_TRANSACTION_SCOPE
      ? 1
      : nextTransactionScope + 1;
  return scope;
}

class AkidbSError extends Error {
  constructor(code, message, statementIndex, cause) {
    super(message);
    this.name = 'AkidbSError';
    this.code = code;
    if (statementIndex !== undefined) {
      this.statementIndex = statementIndex;
    }
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

function safeToString(value) {
  try {
    if (typeof value === 'symbol') {
      return value.toString();
    }
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return '[unprintable value]';
    }
  }
}

function toAkidbSError(error) {
  if (error instanceof AkidbSError) {
    return error;
  }
  let message;
  try {
    if (
      error !== null &&
      typeof error === 'object' &&
      typeof error.message === 'string'
    ) {
      message = error.message;
    }
  } catch {
    // A failing message getter falls back to safe string conversion.
  }
  if (message === undefined) {
    message = safeToString(error);
  }
  const match = ERROR_PATTERN.exec(message);
  if (match) {
    const statementIndex =
      match[2] === undefined ? undefined : Number(match[2]);
    return new AkidbSError(match[1], match[3], statementIndex, error);
  }
  return new AkidbSError('AKIDB_S_ERROR', message, undefined, error);
}

function isContention(error) {
  return error instanceof AkidbSError && error.code === 'AKIDB_S_CONTENTION';
}

function invalidArgument(message) {
  const error = new TypeError(message);
  error.code = 'AKIDB_S_INVALID_ARGUMENT';
  return error;
}

function closedError(message) {
  return new AkidbSError('AKIDB_S_CLOSED', message);
}

function misuseError(message) {
  return new AkidbSError('AKIDB_S_MISUSE', message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return (
    prototype === null ||
    (prototype !== null && Object.getPrototypeOf(prototype) === null)
  );
}

function ownOption(options, key) {
  return Object.hasOwn(options, key) ? options[key] : undefined;
}

function normalizeOptions(options) {
  if (options === undefined) {
    return {};
  }
  if (!isPlainObject(options)) {
    throw invalidArgument('options must be a plain object');
  }
  return options;
}

function requireString(value, name) {
  if (typeof value !== 'string') {
    throw invalidArgument(`${name} must be a string`);
  }
  return value;
}

function parseOptionalBoolean(options, key, fallback) {
  const value = ownOption(options, key);
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'boolean') {
    throw invalidArgument(`${key} must be a boolean`);
  }
  return value;
}

function parseImmediate(options) {
  const writePolicy = ownOption(options, 'writePolicy');
  const policy = writePolicy === undefined ? 'automatic' : writePolicy;
  if (policy !== 'automatic' && policy !== 'immediate') {
    throw invalidArgument("writePolicy must be 'automatic' or 'immediate'");
  }
  return policy === 'immediate';
}

function parseMaxRetries(options) {
  const raw = ownOption(options, 'maxRetries');
  const value = raw === undefined ? 0 : raw;
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw invalidArgument('maxRetries must be an integer between 0 and 255');
  }
  return value;
}

function validateBusyTimeout(ms) {
  if (
    typeof ms !== 'number' ||
    !Number.isFinite(ms) ||
    ms < 0 ||
    !Number.isInteger(ms) ||
    ms > 0xffffffff
  ) {
    throw invalidArgument(
      'the busy timeout must be an integer from 0 to 4294967295 milliseconds',
    );
  }
  return ms;
}

function convertParam(value, label) {
  if (value === null) {
    return null;
  }
  switch (typeof value) {
    case 'boolean':
      return value ? 1 : 0;
    case 'number':
      if (!Number.isFinite(value)) {
        throw invalidArgument(`${label} must be a finite number`);
      }
      return value;
    case 'bigint':
      if (value < I64_MIN || value > I64_MAX) {
        throw invalidArgument(
          `${label} is outside the signed 64-bit integer range`,
        );
      }
      return value;
    case 'string':
      return value;
    case 'object':
      // The native layer copies these bytes after this call returns to it.
      // Hand it a private copy: the source may be shared with a worker
      // thread, resizable, or from another realm.
      if (types.isUint8Array(value)) {
        try {
          return new Uint8Array(value);
        } catch (error) {
          if (error instanceof TypeError) {
            throw invalidArgument(`${label} must have an attached, in-bounds byte buffer`);
          }
          throw error;
        }
      }
      throw invalidArgument(`${label} has an unsupported type`);
    default:
      throw invalidArgument(`${label} has an unsupported type`);
  }
}

function normalizeParams(params) {
  if (params === undefined) {
    return { names: null, values: [] };
  }
  if (Array.isArray(params)) {
    const values = new Array(params.length);
    for (let index = 0; index < params.length; index += 1) {
      values[index] = convertParam(params[index], `params[${index}]`);
    }
    return { names: null, values };
  }
  if (isPlainObject(params)) {
    const names = Object.keys(params);
    if (names.length === 0) {
      return { names: null, values: [] };
    }
    const values = new Array(names.length);
    for (let index = 0; index < names.length; index += 1) {
      const name = names[index];
      values[index] = convertParam(params[name], `params[${name}]`);
    }
    return { names, values };
  }
  throw invalidArgument('params must be an array or a plain object');
}

async function callNative(operation) {
  try {
    return await operation();
  } catch (error) {
    throw toAkidbSError(error);
  }
}

function rowsToObjects(columns, rows) {
  if (new Set(columns).size !== columns.length) {
    throw new AkidbSError(
      'AKIDB_S_DUPLICATE_COLUMNS',
      'the result has duplicate column names; alias the columns or use queryArrays. A statement that wrote data outside a transaction has already been committed.',
    );
  }
  const entries = columns.map((column) => [column, undefined]);
  return rows.map((row) => {
    for (let index = 0; index < entries.length; index += 1) {
      entries[index][1] = row[index];
    }
    return Object.fromEntries(entries);
  });
}

class Session {
  constructor(nativeSession, bigint, onClose) {
    this._native = nativeSession;
    this._bigint = bigint;
    this._closed = false;
    this._transaction = null;
    this._startingTransaction = false;
    this._onClose = onClose;
  }

  get closed() {
    return this._closed;
  }

  _ensureOpen() {
    if (this._closed) {
      throw closedError('session is closed');
    }
  }

  _ensureNoTransaction() {
    if (this._transaction !== null || this._startingTransaction) {
      throw misuseError('a transaction is active on this session');
    }
  }

  async execute(sql, params) {
    const text = requireString(sql, 'sql');
    const { names, values } = normalizeParams(params);
    this._ensureOpen();
    this._ensureNoTransaction();
    return callNative(() =>
      this._native.execute(text, names, values, 0),
    );
  }

  async query(sql, params, options) {
    const text = requireString(sql, 'sql');
    const { names, values } = normalizeParams(params);
    const opts = normalizeOptions(options);
    const bigint = parseOptionalBoolean(opts, 'bigint', this._bigint);
    this._ensureOpen();
    this._ensureNoTransaction();
    const result = await callNative(() =>
      this._native.query(text, names, values, bigint, 0),
    );
    return rowsToObjects(result.columns, result.rows);
  }

  async queryArrays(sql, params, options) {
    const text = requireString(sql, 'sql');
    const { names, values } = normalizeParams(params);
    const opts = normalizeOptions(options);
    const bigint = parseOptionalBoolean(opts, 'bigint', this._bigint);
    this._ensureOpen();
    this._ensureNoTransaction();
    const result = await callNative(() =>
      this._native.query(text, names, values, bigint, 0),
    );
    return { columns: result.columns, rows: result.rows };
  }

  async executeBatch(sql) {
    const text = requireString(sql, 'sql');
    this._ensureOpen();
    this._ensureNoTransaction();
    await callNative(() => this._native.executeBatch(text, 0));
  }

  async setBusyTimeout(ms) {
    const timeout = validateBusyTimeout(ms);
    this._ensureOpen();
    this._ensureNoTransaction();
    await callNative(() => this._native.setBusyTimeout(timeout));
  }

  async transaction(run, options) {
    if (typeof run !== 'function') {
      throw invalidArgument('run must be a function');
    }
    const opts = normalizeOptions(options);
    const immediate = parseOptionalBoolean(opts, 'immediate', false);
    const bigint = parseOptionalBoolean(opts, 'bigint', this._bigint);
    this._ensureOpen();
    this._ensureNoTransaction();

    const scope = allocateTransactionScope();
    this._startingTransaction = true;
    try {
      await callNative(() => this._native.begin(immediate, scope));
    } catch (error) {
      this._startingTransaction = false;
      throw error;
    }
    this._startingTransaction = false;
    if (this._closed) {
      throw closedError('session is closed');
    }

    const tx = new Transaction(this, bigint, scope);
    this._transaction = tx;

    let result;
    let failed = false;
    let failure;
    try {
      result = await run(tx);
    } catch (error) {
      failed = true;
      failure = error;
    }
    tx._finished = true;

    const unobserved = await tx._unobservedFailure();
    if (!failed && unobserved !== undefined) {
      failed = true;
      failure = unobserved.error;
    }

    if (failed) {
      if (!this._closed) {
        try {
          await callNative(() => this._native.rollback(scope));
        } catch (rollbackFailure) {
          this._transaction = null;
          const rollbackError = toAkidbSError(rollbackFailure);
          throw new AkidbSError(
            'AKIDB_S_ROLLBACK_FAILED',
            rollbackError.message,
            undefined,
            failure,
          );
        }
      }
      this._transaction = null;
      throw failure;
    }

    if (this._closed) {
      this._transaction = null;
      throw closedError('session is closed');
    }

    try {
      await callNative(() => this._native.commit(scope));
    } finally {
      this._transaction = null;
    }
    return result;
  }

  // Every caller waits for the same close, including one that arrives late.
  close() {
    if (this._closing === undefined) {
      this._closed = true;
      this._startingTransaction = false;
      if (this._transaction !== null) {
        this._transaction._finished = true;
        this._transaction = null;
      }
      const onClose = this._onClose;
      this._onClose = null;
      this._closing = callNative(() => this._native.close());
      if (onClose) {
        const remove = () => onClose(this);
        this._closing.then(remove, remove);
      }
    }
    return this._closing;
  }
}

// The promise of one transaction statement. It records whether the caller
// ever looked at it, by await, then, catch or finally.
class StatementPromise extends Promise {
  static get [Symbol.species]() {
    return Promise;
  }

  then(onFulfilled, onRejected) {
    this._observed = true;
    return super.then(onFulfilled, onRejected);
  }
}

// Watch a statement without marking it as observed.
function watch(promise, onFulfilled, onRejected) {
  Promise.prototype.then.call(promise, onFulfilled, onRejected);
}

class Transaction {
  constructor(session, bigint, scope) {
    this._session = session;
    this._native = session._native;
    this._bigint = bigint;
    this._scope = scope;
    this._finished = false;
    this._pending = new Set();
    this._failed = [];
  }

  // Wait for statements the callback left running. Return the first failure
  // that the caller's code never looked at, which must not be committed over.
  async _unobservedFailure() {
    await Promise.all(
      Array.from(
        this._pending,
        (promise) =>
          new Promise((resolve) => {
            watch(promise, resolve, resolve);
          }),
      ),
    );
    return this._failed.find(({ promise }) => promise._observed !== true);
  }

  _ensureActive() {
    if (this._session._closed) {
      throw closedError('session is closed');
    }
    if (this._finished) {
      throw misuseError('transaction has finished');
    }
  }

  _call(operation) {
    if (this._session._closed || this._finished) {
      // Not part of the transaction, so an ordinary rejection.
      return callNative(async () => {
        this._ensureActive();
      });
    }
    const promise = new StatementPromise((resolve, reject) => {
      try {
        Promise.resolve(operation()).then(resolve, reject);
      } catch (error) {
        reject(error);
      }
    });
    this._pending.add(promise);
    watch(
      promise,
      () => {
        this._pending.delete(promise);
      },
      (error) => {
        this._pending.delete(promise);
        this._failed.push({ promise, error });
      },
    );
    return promise;
  }

  execute(sql, params) {
    return this._call(() => {
      const text = requireString(sql, 'sql');
      const { names, values } = normalizeParams(params);
      this._ensureActive();
      return callNative(() =>
        this._native.execute(text, names, values, this._scope),
      );
    });
  }

  query(sql, params, options) {
    return this._call(() => {
      const text = requireString(sql, 'sql');
      const { names, values } = normalizeParams(params);
      const opts = normalizeOptions(options);
      const bigint = parseOptionalBoolean(opts, 'bigint', this._bigint);
      this._ensureActive();
      return callNative(() =>
        this._native.query(text, names, values, bigint, this._scope),
      ).then((result) => rowsToObjects(result.columns, result.rows));
    });
  }

  queryArrays(sql, params, options) {
    return this._call(() => {
      const text = requireString(sql, 'sql');
      const { names, values } = normalizeParams(params);
      const opts = normalizeOptions(options);
      const bigint = parseOptionalBoolean(opts, 'bigint', this._bigint);
      this._ensureActive();
      return callNative(() =>
        this._native.query(text, names, values, bigint, this._scope),
      ).then((result) => ({ columns: result.columns, rows: result.rows }));
    });
  }

  executeBatch(sql) {
    return this._call(() => {
      const text = requireString(sql, 'sql');
      this._ensureActive();
      return callNative(() =>
        this._native.executeBatch(text, this._scope),
      );
    });
  }
}

class Database {
  constructor(nativeDatabase, bigint) {
    this._native = nativeDatabase;
    this._bigint = bigint;
    this._closed = false;
    this._sessions = new Set();
    this._pending = new Set();
  }

  get closed() {
    return this._closed;
  }

  _ensureOpen() {
    if (this._closed) {
      throw closedError('database is closed');
    }
  }

  _runOperation(operation) {
    this._ensureOpen();
    const pending = callNative(operation);
    this._pending.add(pending);
    const finished = () => this._pending.delete(pending);
    pending.then(finished, finished);
    return pending;
  }

  static async open(filePath, options) {
    const filename = requireString(filePath, 'path');
    const opts = normalizeOptions(options);
    const create = parseOptionalBoolean(opts, 'create', true);
    const immediate = parseImmediate(opts);
    const bigint = parseOptionalBoolean(opts, 'bigint', false);
    const nativeDatabase = await callNative(() =>
      addon.openDatabase(filename, create, immediate),
    );
    return new Database(nativeDatabase, bigint);
  }

  static async importSqlite(source, destination, options) {
    const sourcePath = requireString(source, 'source');
    const destinationPath = requireString(destination, 'destination');
    const opts = normalizeOptions(options);
    const immediate = parseImmediate(opts);
    const bigint = parseOptionalBoolean(opts, 'bigint', false);
    const nativeDatabase = await callNative(() =>
      addon.importSqlite(sourcePath, destinationPath, immediate),
    );
    return new Database(nativeDatabase, bigint);
  }

  static async verifyBackup(filePath) {
    const filename = requireString(filePath, 'path');
    await callNative(() => addon.verifyBackup(filename));
  }

  static async restore(source, destination) {
    const sourcePath = requireString(source, 'source');
    const destinationPath = requireString(destination, 'destination');
    await callNative(() => addon.restore(sourcePath, destinationPath));
  }

  async connect(options) {
    const opts = normalizeOptions(options);
    const bigint = parseOptionalBoolean(opts, 'bigint', this._bigint);
    const busyTimeoutRaw = ownOption(opts, 'busyTimeoutMs');
    const busyTimeoutMs =
      busyTimeoutRaw === undefined
        ? undefined
        : validateBusyTimeout(busyTimeoutRaw);
    const session = await this._runOperation(async () => {
      const nativeSession = await this._native.connect();
      if (this._closed) {
        try {
          await nativeSession.close();
        } catch {
          // The database is already closed.
        }
        throw closedError('database is closed');
      }
      const session = new Session(nativeSession, bigint, (closed) => {
        this._sessions.delete(closed);
      });
      this._sessions.add(session);
      return session;
    });
    if (busyTimeoutMs !== undefined) {
      try {
        await session.setBusyTimeout(busyTimeoutMs);
      } catch (error) {
        try {
          await session.close();
        } catch {
          // Preserve the timeout error.
        }
        throw error;
      }
    }
    this._ensureOpen();
    return session;
  }

  async transaction(run, options) {
    if (typeof run !== 'function') {
      throw invalidArgument('run must be a function');
    }
    const opts = normalizeOptions(options);
    const immediate = parseOptionalBoolean(opts, 'immediate', false);
    const bigint = parseOptionalBoolean(opts, 'bigint', this._bigint);
    this._ensureOpen();
    const session = await this.connect({ bigint });
    let result;
    let failed = false;
    let failure;
    try {
      result = await session.transaction(run, { immediate });
    } catch (error) {
      failed = true;
      failure = error;
    }
    try {
      await session.close();
    } catch (closeError) {
      if (!failed) {
        failed = true;
        failure = closeError;
      }
    }
    if (failed) {
      throw failure;
    }
    return result;
  }

  async writeBatch(statements, options) {
    if (!Array.isArray(statements)) {
      throw invalidArgument('statements must be an array');
    }
    const nativeStatements = new Array(statements.length);
    for (let index = 0; index < statements.length; index += 1) {
      const entry = statements[index];
      let sql;
      let params;
      if (typeof entry === 'string') {
        sql = entry;
      } else if (isPlainObject(entry)) {
        sql = requireString(entry.sql, `statements[${index}].sql`);
        params = entry.params;
      } else {
        throw invalidArgument(
          `statements[${index}] must be a SQL string or an object with sql and params`,
        );
      }
      const { names, values } = normalizeParams(params);
      nativeStatements[index] = { sql, names, values };
    }
    const opts = normalizeOptions(options);
    const maxRetries = parseMaxRetries(opts);
    const bigint = parseOptionalBoolean(opts, 'bigint', this._bigint);
    const results = await this._runOperation(() =>
      this._native.writeBatch(nativeStatements, maxRetries, bigint),
    );
    return results.map((item) => ({
      changes: item.changes,
      lastInsertRowid: item.lastInsertRowid,
      columns: item.columns,
      rows: item.rows,
    }));
  }

  async backup(destination) {
    const destinationPath = requireString(destination, 'destination');
    await this._runOperation(() => this._native.backup(destinationPath));
  }

  async exportSqlite(destination) {
    const destinationPath = requireString(destination, 'destination');
    await this._runOperation(() => this._native.exportSqlite(destinationPath));
  }

  // Every caller waits for the same close, including one that arrives late.
  close() {
    if (this._closing === undefined) {
      this._closing = this._close();
    }
    return this._closing;
  }

  async _close() {
    this._closed = true;
    // Release transactions before waiting for database operations that may
    // need their writer locks. Start closing every session immediately.
    const sessions = await Promise.allSettled(
      Array.from(this._sessions, async (session) => session.close()),
    );
    await Promise.allSettled(this._pending);
    const failure = sessions.find((result) => result.status === 'rejected');
    try {
      await callNative(() => this._native.close());
    } catch (error) {
      if (failure === undefined) {
        throw error;
      }
    }
    if (failure !== undefined) {
      throw failure.reason;
    }
  }
}

module.exports = { Database, Session, AkidbSError, isContention };
