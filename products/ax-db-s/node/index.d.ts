export type Value = null | number | bigint | string | Buffer;
export type Param = null | boolean | number | bigint | string | Uint8Array;
export type Params = readonly Param[] | Readonly<Record<string, Param>>;

export interface QueryOptions {
  bigint?: boolean;
}

export interface RowSet {
  columns: string[];
  rows: Value[][];
}

export interface OpenOptions {
  create?: boolean;
  writePolicy?: 'automatic' | 'immediate';
  bigint?: boolean;
}

export interface ImportOptions {
  writePolicy?: 'automatic' | 'immediate';
  bigint?: boolean;
}

export interface ConnectOptions {
  bigint?: boolean;
  busyTimeoutMs?: number;
}

export interface TransactionOptions {
  immediate?: boolean;
  bigint?: boolean;
}

export interface SessionTransactionOptions {
  immediate?: boolean;
  bigint?: boolean;
}

export interface WriteBatchOptions {
  maxRetries?: number;
  bigint?: boolean;
}

export interface WriteBatchStatement {
  sql: string;
  params?: Params;
}

export type WriteBatchInput = string | WriteBatchStatement;

export interface BatchResult {
  changes: number;
  /** A value outside the safe integer range is always a bigint. */
  lastInsertRowid: number | bigint | null;
  columns: string[];
  rows: Value[][];
}

export type AkidbSErrorCode =
  | 'AKIDB_S_CONTENTION'
  | 'AKIDB_S_MISUSE'
  | 'AKIDB_S_CONSTRAINT'
  | 'AKIDB_S_CORRUPT'
  | 'AKIDB_S_IO'
  | 'AKIDB_S_ERROR'
  | 'AKIDB_S_SQLITE'
  | 'AKIDB_S_SNAPSHOT_BUSY'
  | 'AKIDB_S_UNSUPPORTED'
  | 'AKIDB_S_VERIFICATION'
  | 'AKIDB_S_DIRECTORY_SYNC'
  | 'AKIDB_S_ROLLBACK_FAILED'
  | 'AKIDB_S_CLOSED'
  | 'AKIDB_S_INTEGER_RANGE'
  | 'AKIDB_S_DUPLICATE_COLUMNS'
  | 'AKIDB_S_INVALID_ARGUMENT'
  | 'AKIDB_S_PANIC';

export class AkidbSError extends Error {
  code: AkidbSErrorCode;
  statementIndex?: number;
  cause?: unknown;
  constructor(
    code: AkidbSErrorCode,
    message: string,
    statementIndex?: number,
    cause?: unknown,
  );
}

export function isContention(error: unknown): error is AkidbSError;

export interface Transaction {
  execute(sql: string, params?: Params): Promise<number>;
  query<Row = Record<string, Value>>(
    sql: string,
    params?: Params,
    options?: QueryOptions,
  ): Promise<Row[]>;
  queryArrays(
    sql: string,
    params?: Params,
    options?: QueryOptions,
  ): Promise<RowSet>;
  executeBatch(sql: string): Promise<void>;
}

export class Session {
  readonly closed: boolean;
  execute(sql: string, params?: Params): Promise<number>;
  query<Row = Record<string, Value>>(
    sql: string,
    params?: Params,
    options?: QueryOptions,
  ): Promise<Row[]>;
  queryArrays(
    sql: string,
    params?: Params,
    options?: QueryOptions,
  ): Promise<RowSet>;
  executeBatch(sql: string): Promise<void>;
  transaction<T>(
    run: (tx: Transaction) => Promise<T> | T,
    options?: SessionTransactionOptions,
  ): Promise<T>;
  setBusyTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
}

export class Database {
  static open(path: string, options?: OpenOptions): Promise<Database>;
  static importSqlite(
    source: string,
    destination: string,
    options?: ImportOptions,
  ): Promise<Database>;
  static verifyBackup(path: string): Promise<void>;
  static restore(source: string, destination: string): Promise<void>;

  readonly closed: boolean;
  connect(options?: ConnectOptions): Promise<Session>;
  transaction<T>(
    run: (tx: Transaction) => Promise<T> | T,
    options?: TransactionOptions,
  ): Promise<T>;
  writeBatch(
    statements: ReadonlyArray<WriteBatchInput>,
    options?: WriteBatchOptions,
  ): Promise<BatchResult[]>;
  backup(destination: string): Promise<void>;
  exportSqlite(destination: string): Promise<void>;
  close(): Promise<void>;
}
