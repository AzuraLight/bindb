// Test driver process: the real server (startDriverServer) plus test-only requests.
// With BINDB_TEST_NO_READY=1 it never starts the server and just stays alive (for the start timeout test).
import { startDriverServer } from '../../src/driver/process/server';
import { CancelCount, Exit, SleepSync, Throw, Unserializable, Wait } from './driverChildProtocol';

if (process.env.BINDB_TEST_NO_READY === '1') {
  setInterval(() => {}, 1000);
} else {
  let cancelled = 0;
  startDriverServer((conn) => {
    conn.onRequest(SleepSync, ({ ms }) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      return null;
    });
    conn.onRequest(Wait, ({ ms }, token) => new Promise((resolve) => {
      const t = setTimeout(() => resolve({ cancelled: false }), ms);
      token.onCancellationRequested(() => {
        clearTimeout(t);
        cancelled++;
        resolve({ cancelled: true });
      });
    }));
    conn.onRequest(CancelCount, () => cancelled);
    conn.onRequest(Exit, ({ code, stderr }) => {
      if (stderr) process.stderr.write(stderr);
      process.exit(code);
    });
    conn.onRequest(Throw, ({ message }) => { throw new Error(message); });
    conn.onRequest(Unserializable, () => ({ f: () => 1 }));
  });
}
