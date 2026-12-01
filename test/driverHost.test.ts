// connectivity: DriverHost (driver process supervisor). Tested by starting real child processes.
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { CancellationTokenSource, ResponseError } from 'vscode-jsonrpc';
import { DriverHost, DriverHostNotRunningError, DriverProcessExitedError, DriverRequestCancelledError, type DriverHostOptions } from '../src/connectivity/driverHost';
import { PingRequest } from '../src/driver/process/protocol';
import { CancelCount, Exit, SleepSync, Throw, Unserializable, Wait } from './fixtures/driverChildProtocol';

const CHILD = join(import.meta.dirname, 'fixtures', 'driverChild.ts');
const hosts: DriverHost[] = [];
const make = (o: Partial<DriverHostOptions> = {}) => {
  const h = new DriverHost({ modulePath: CHILD, execArgv: ['--import', 'tsx'], ...o });
  hosts.push(h);
  return h;
};
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(25); }
  return cond();
}

afterEach(async () => {
  for (const h of hosts.splice(0)) await h.kill();
});

describe('DriverHost: start', () => {
  it('starts lazily, becomes running and answers ping', async () => {
    const h = make();
    assert.equal(h.state, 'idle');
    assert.equal(h.pid, undefined);
    await h.start();
    assert.equal(h.state, 'running');
    assert.ok(h.pid && h.pid !== process.pid && alive(h.pid));
    const r = await h.request(PingRequest, { echo: 'hi' });
    assert.deepEqual(r, { pid: h.pid, echo: 'hi' });
  });

  it('concurrent start calls share one process', async () => {
    const h = make();
    await Promise.all([h.start(), h.start(), h.start()]);
    const pid = h.pid;
    await h.start(); // already running: no new process
    assert.equal(h.pid, pid);
  });

  it('rejects requests before start', async () => {
    await assert.rejects(make().request(PingRequest, {}), DriverHostNotRunningError);
  });

  it('fails start when the module does not exist', async () => {
    const h = make({ modulePath: join(import.meta.dirname, 'fixtures', 'no-such-child.ts') });
    await assert.rejects(h.start(), DriverProcessExitedError);
    assert.equal(h.state, 'exited');
    assert.equal(h.pid, undefined);
  });

  it('times out and kills a child that never becomes ready', async () => {
    const h = make({ startTimeoutMs: 1500, env: { ...process.env, BINDB_TEST_NO_READY: '1' } });
    let exitInfo: unknown;
    h.onExit((i) => { exitInfo = i; });
    const t = Date.now();
    await assert.rejects(h.start(), /did not become ready within 1500 ms/);
    assert.ok(Date.now() - t < 4000);
    assert.ok(await waitFor(() => h.state === 'exited', 3000));
    assert.equal((exitInfo as { expected: boolean }).expected, true);
  });
});

describe('DriverHost: requests', () => {
  it('carries bigint, Date, Uint8Array and nested values (advanced serialization)', async () => {
    const h = make();
    await h.start();
    const echo = { big: 2n ** 70n, neg: -(2n ** 63n), when: new Date('2026-12-01T00:00:00.000Z'), bytes: new Uint8Array([0, 1, 255]), nested: [{ n: null, s: 'é한' }] };
    const r = await h.request(PingRequest, { echo });
    assert.deepEqual(r.echo, echo);
  });

  it('passes handler errors back without killing the process', async () => {
    const h = make();
    await h.start();
    await assert.rejects(h.request(Throw, { message: 'boom' }), (e: unknown) => e instanceof ResponseError && /boom/.test(e.message));
    assert.equal(h.state, 'running');
    assert.equal((await h.request(PingRequest, {})).pid, h.pid);
  });

  it('propagates cancellation to the child', async () => {
    const h = make();
    await h.start();
    const src = new CancellationTokenSource();
    const p = h.request(Wait, { ms: 10000 }, src.token);
    setTimeout(() => src.cancel(), 50);
    const t = Date.now();
    const outcome = await p;
    assert.ok(Date.now() - t < 3000, 'cancel must not wait for the 10 s handler');
    // vscode-jsonrpc only sends a cancel notification and still waits: the result comes from the handler that saw the token
    assert.deepEqual(outcome, { cancelled: true });
    assert.equal(await h.request(CancelCount, null), 1);
  });
});

describe('DriverHost: stop and kill', () => {
  it('stop() is a no-op before start', async () => {
    assert.equal(await make().stop(), undefined);
  });

  it('stops gracefully', async () => {
    const h = make();
    await h.start();
    const pid = h.pid!;
    const info = await h.stop();
    assert.deepEqual({ ...info, stderr: undefined }, { expected: true, code: 0, signal: null, stderr: undefined });
    assert.equal(h.state, 'exited');
    assert.ok(await waitFor(() => !alive(pid), 2000));
    await assert.rejects(h.request(PingRequest, {}), DriverHostNotRunningError);
  });

  it('force-kills a child blocked in a synchronous call after the stop timeout', async () => {
    const h = make({ stopTimeoutMs: 500 });
    await h.start();
    const blocked = h.request(SleepSync, { ms: 20000 });
    await sleep(100);
    const t = Date.now();
    const info = await h.stop();
    assert.ok(Date.now() - t < 3000);
    assert.equal(info?.expected, true);
    assert.equal(info?.signal, 'SIGKILL');
    await assert.rejects(blocked, DriverProcessExitedError);
  });

  it('kill() ends a blocked call at once', async () => {
    const h = make();
    await h.start();
    const blocked = h.request(SleepSync, { ms: 20000 });
    await sleep(100);
    const t = Date.now();
    const info = await h.kill();
    assert.ok(Date.now() - t < 1000);
    assert.equal(info?.expected, true);
    await assert.rejects(blocked, DriverProcessExitedError);
  });

  it('can start again after it exited', async () => {
    const h = make();
    await h.start();
    const first = h.pid;
    await h.stop();
    await h.start();
    assert.notEqual(h.pid, first);
    assert.equal((await h.request(PingRequest, {})).pid, h.pid);
  });
});

describe('DriverHost: unexpected exit', () => {
  it('reports a crash and rejects pending requests', async () => {
    const h = make();
    await h.start();
    const exits: unknown[] = [];
    h.onExit((i) => exits.push(i));
    const pending = h.request(Wait, { ms: 10000 });
    process.kill(h.pid!, 'SIGKILL'); // killed from outside
    await assert.rejects(pending, (e: unknown) => e instanceof DriverProcessExitedError && e.info.expected === false);
    assert.equal(h.state, 'exited');
    assert.equal(exits.length, 1);
    assert.equal((exits[0] as { expected: boolean; signal: string }).signal, 'SIGKILL');
    await assert.rejects(h.request(PingRequest, {}), DriverHostNotRunningError);
  });

  it('keeps the exit code and the tail of stderr', async () => {
    const h = make();
    await h.start();
    const exit = new Promise((r) => h.onExit(r));
    await assert.rejects(h.request(Exit, { code: 3, stderr: 'fatal: driver broke\n' }), DriverProcessExitedError);
    const info = (await exit) as { expected: boolean; code: number; stderr: string };
    assert.equal(info.expected, false);
    assert.equal(info.code, 3);
    assert.match(info.stderr, /fatal: driver broke/);
  });
});

describe('DriverHost: parent death', () => {
  it('child exits by itself when its parent is killed', async () => {
    const parent = spawn(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'fixtures', 'hostParent.ts')], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, BINDB_TEST_POLL_MS: '200' },
    });
    const childPid = await new Promise<number>((resolve, reject) => {
      let out = '';
      parent.stdout!.on('data', (d) => { out += d; const m = /^(\d+)\n/.exec(out); if (m) resolve(Number(m[1])); });
      parent.once('exit', () => reject(new Error('parent exited early')));
    });
    try {
      assert.ok(alive(childPid));
      parent.kill('SIGKILL');
      assert.ok(await waitFor(() => !alive(childPid), 3000), 'driver process must exit after its parent dies');
    } finally {
      if (alive(childPid)) process.kill(childPid, 'SIGKILL');
    }
  });
});

// ---- edge cases ----
describe('DriverHost edge: start failures', () => {
  it('a missing executable fails start, ends in exited, and stop/kill do not hang', async () => {
    const h = make({ execPath: '/nonexistent/bindb-no-such-node' });
    await assert.rejects(h.start());
    assert.equal(h.state, 'exited');
    const t = Date.now();
    assert.equal(await h.stop(), undefined);
    assert.equal(await h.kill(), undefined);
    assert.ok(Date.now() - t < 500);
  });

  it('kill() during start rejects the start and leaves no process', async () => {
    const h = make();
    const s = h.start();
    await sleep(20);
    const pid = h.pid;
    await h.kill();
    await assert.rejects(s, DriverProcessExitedError);
    assert.equal(h.state, 'exited');
    if (pid) assert.ok(await waitFor(() => !alive(pid), 2000));
  });

  it('stop() during start waits for the start, then stops', async () => {
    const h = make();
    const s = h.start();
    const info = await h.stop();
    await s;
    assert.equal(info?.expected, true);
    assert.equal(h.state, 'exited');
  });
});

describe('DriverHost edge: listeners and repeated calls', () => {
  it('a throwing exit listener does not break other listeners or the process', async () => {
    const h = make();
    await h.start();
    let second = 0;
    h.onExit(() => { throw new Error('listener bug'); });
    h.onExit(() => { second++; });
    const off = h.onExit(() => { second += 100; });
    off(); // an unsubscribed listener is not called
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      await h.stop();
      await sleep(50);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    assert.equal(second, 1);
    assert.deepEqual(uncaught, []);
  });

  it('concurrent stop() calls resolve to the same exit', async () => {
    const h = make();
    await h.start();
    const [a, b] = await Promise.all([h.stop(), h.stop()]);
    assert.deepEqual(a, b);
    assert.equal(a?.expected, true);
  });

  it('kill() before start is a no-op', async () => {
    assert.equal(await make().kill(), undefined);
  });
});

describe('DriverHost edge: requests', () => {
  it('an already-cancelled token still settles quickly', async () => {
    const h = make();
    await h.start();
    const src = new CancellationTokenSource();
    src.cancel();
    const t = Date.now();
    await assert.rejects(h.request(Wait, { ms: 10000 }, src.token), DriverRequestCancelledError);
    assert.ok(Date.now() - t < 500);
    assert.equal(await h.request(CancelCount, null), 0); // never reached the child
    assert.equal(h.state, 'running');
  });

  it('carries a 5 MB payload both ways', async () => {
    const h = make();
    await h.start();
    const big = new Uint8Array(5 * 1024 * 1024).map((_, i) => i % 251);
    const r = await h.request(PingRequest, { echo: big });
    assert.deepEqual(r.echo, big);
  });

  it('an unserializable response fails instead of hanging', async () => {
    const h = make();
    await h.start();
    const t = Date.now();
    const out = await Promise.race([
      h.request(Unserializable, null).then(() => 'resolved', (e: unknown) => e),
      sleep(3000).then(() => 'hang'),
    ]);
    assert.notEqual(out, 'hang', 'request must settle');
    assert.ok(out instanceof Error, String(out));
    assert.ok(Date.now() - t < 3000);
    // one response failing to serialize must not take down the whole data source (process)
    assert.equal(h.state, 'running', `${(out as Error).constructor.name}: ${(out as Error).message}`);
    assert.equal((await h.request(PingRequest, {})).pid, h.pid);
  });

  it('pending requests always end with DriverProcessExitedError when the child dies', async () => {
    for (let i = 0; i < 5; i++) {
      const h = make();
      await h.start();
      const pend = [h.request(Wait, { ms: 10000 }), h.request(SleepSync, { ms: 10000 })];
      process.kill(h.pid!, 'SIGKILL');
      for (const p of pend) await assert.rejects(p, DriverProcessExitedError);
    }
  });
});

describe('DriverHost edge: parent watch', () => {
  it('does not exit when the parent pid exists but belongs to another user (EPERM)', async () => {
    // pid 1 (launchd/init) belongs to another user, so kill(1, 0) gives EPERM
    let eperm = false;
    try { process.kill(1, 0); } catch (e) { eperm = (e as NodeJS.ErrnoException).code === 'EPERM'; }
    if (!eperm) return; // meaningless when running as root or where EPERM does not occur
    const { fork } = await import('node:child_process');
    const child = fork(CHILD, ['--bindb-parent-pid=1', '--bindb-parent-poll-ms=100'], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' });
    try {
      await new Promise((r) => child.once('message', r)); // ready notification
      await sleep(600); // several watch intervals
      assert.equal(child.exitCode, null, 'child exited although its parent pid exists');
    } finally {
      child.kill('SIGKILL');
    }
  });
});
