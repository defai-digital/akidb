// Licensed under the Apache License, Version 2.0.

if (!(Number(process.versions.node.split('.')[0]) >= 26)) {
  throw new Error(`AX DB requires Node.js 26 or later (running ${process.version})`);
}
