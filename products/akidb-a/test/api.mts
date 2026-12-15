// Licensed under the Apache License, Version 2.0.

import { compileCountRollup, type CountRollupOptions } from 'akidb-a';

const plan = {
  sourceSql: 'SELECT outcome FROM runs WHERE workspace_id = ?',
  dimensions: ['outcome'],
  groupingSets: [['outcome'], []],
} as const satisfies CountRollupOptions;

const sql: string = compileCountRollup(plan);
// @ts-expect-error groupingSets is a list of lists
compileCountRollup({ ...plan, groupingSets: ['outcome'] });
