// Licensed under the Apache License, Version 2.0.

// Make the CLI's local owner throw a programming error without editing product code.
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/src/local.mjs')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `export const limits = Object.freeze({});
export async function withLocalRead() {
  throw new TypeError('injected local owner failure');
}
`,
      };
    }
    return nextLoad(url, context);
  },
});
