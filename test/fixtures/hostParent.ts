// Middle parent used to check that the driver process ends by itself when its parent is killed.
// Starts the driver process, writes its pid to stdout on one line, and stays alive.
import { join } from 'node:path';
import { DriverHost } from '../../src/connectivity/driverHost';

const host = new DriverHost({
  modulePath: join(import.meta.dirname, 'driverChild.ts'),
  execArgv: ['--import', 'tsx'],
  parentPollMs: Number(process.env.BINDB_TEST_POLL_MS) || 200,
});
void host.start().then(() => {
  process.stdout.write(`${host.pid}\n`);
  setInterval(() => {}, 1000);
});
