// Licensed under the Apache License, Version 2.0.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const executable = fileURLToPath(new URL('../../bin/akidb-a.mjs', import.meta.url));

/** Start the packaged server and exchange raw protocol messages with it. */
export async function withServer(database, policy, run) {
  const child = spawn(process.execPath, [executable, 'mcp', '--database', database, '--policy', policy]);
  const waiting = new Map();
  const transcript = [];
  let stderr = '';
  let last = 0;
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  createInterface({ input: child.stdout }).on('line', line => {
    transcript.push(line);
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const closed = new Promise(resolve => child.once('close', (status, signal) => resolve({ status, signal, stderr })));
  const send = text => child.stdin.write(text);
  function request(method, params) {
    const id = ++last;
    const response = new Promise((resolve, reject) => {
      waiting.set(id, resolve);
      closed.then(end => reject(new Error('server closed: ' + JSON.stringify(end))));
    });
    response.catch(() => {});
    send(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return Object.assign(response, { id });
  }
  const call = async (name, args = {}) => (await request('tools/call', { name, arguments: args })).result;
  try {
    return await run({ request, call, send, child, closed, transcript });
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    await closed;
    clearTimeout(timer);
  }
}
