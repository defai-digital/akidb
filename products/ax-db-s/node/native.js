'use strict';

require('./node-version.js');

const fs = require('node:fs');
const path = require('node:path');

const ADDON_FILE = `ax-db-s.${process.platform}-${process.arch}.node`;
const ADDON_PATH = path.join(__dirname, ADDON_FILE);

if (!fs.existsSync(ADDON_PATH)) {
  throw new Error(
    `AX DB-S native addon is missing: ${ADDON_FILE} was not found in ${__dirname}. ` +
      'Run "npm run build" in the package directory to build it.',
  );
}

const addon = require(ADDON_PATH);
if (typeof addon.database?.connect !== 'function' || typeof addon.session?.close !== 'function') {
  throw new Error('Incompatible AX DB-S native addon. Run "npm run build" in the package directory.');
}

// Bind each operation to its own opaque handle. A detached method keeps
// that handle alive and cannot be redirected by changing its JS receiver.
function bindSession(handle) {
  const { session } = addon;
  return {
    execute: session.execute.bind(null, handle),
    query: session.query.bind(null, handle),
    executeBatch: session.executeBatch.bind(null, handle),
    setBusyTimeout: session.setBusyTimeout.bind(null, handle),
    begin: session.begin.bind(null, handle),
    commit: session.commit.bind(null, handle),
    rollback: session.rollback.bind(null, handle),
    close: session.close.bind(null, handle),
  };
}

function bindDatabase(handle) {
  const { database } = addon;
  return {
    connect: () => database.connect(handle).then(bindSession),
    writeBatch: database.writeBatch.bind(null, handle),
    backup: database.backup.bind(null, handle),
    exportSqlite: database.exportSqlite.bind(null, handle),
    close: database.close.bind(null, handle),
  };
}

module.exports = {
  openDatabase: (...args) => addon.openDatabase(...args).then(bindDatabase),
  importSqlite: (...args) => addon.importSqlite(...args).then(bindDatabase),
  verifyBackup: addon.verifyBackup,
  restore: addon.restore,
};
