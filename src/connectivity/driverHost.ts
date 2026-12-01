import { fork, type ChildProcess } from 'node:child_process';
import {
  ConnectionError,
  createMessageConnection,
  IPCMessageReader,
  IPCMessageWriter,
  type CancellationToken,
  type MessageConnection,
  type RequestParam,
  type RequestType,
} from 'vscode-jsonrpc/node';
import { PARENT_PID_ARG, PARENT_POLL_ARG, ReadyNotification, ShutdownNotification } from '../driver/process/protocol';

/** Options for {@link DriverHost}. */
export type DriverHostOptions = {
  /** Entry module of the child (the built driver process file). */
  modulePath: string;
  /**
   * Executable to run the child with. Defaults to the current executable; inside VS Code that is the
   * Electron binary, which runs as plain Node because `ELECTRON_RUN_AS_NODE=1` is set.
   */
  execPath?: string;
  /** Extra runtime arguments for the child. */
  execArgv?: string[];
  /** How long to wait for the child's ready notification. Defaults to 10000 ms. */
  startTimeoutMs?: number;
  /** How long {@link DriverHost.stop} waits before force-killing. Defaults to 2000 ms. */
  stopTimeoutMs?: number;
  /** How often the child checks that this process is still alive. Defaults to the child's own default. */
  parentPollMs?: number;
  /** Environment for the child. Defaults to this process's environment. */
  env?: NodeJS.ProcessEnv;
};

/** Lifecycle state of a {@link DriverHost}. */
export type DriverHostState = 'idle' | 'starting' | 'running' | 'stopping' | 'exited';

/** Why and how the driver process ended. */
export type DriverExitInfo = {
  /** True if the exit was requested through `stop()`, `kill()` or a start timeout. */
  expected: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Last part of the child's stderr (up to 4 KB), plus the spawn error if the process never started. */
  stderr: string;
};

/** Rejects requests that were pending, or a start that was in progress, when the driver process ended. */
export class DriverProcessExitedError extends Error {
  constructor(readonly info: DriverExitInfo) {
    super(`driver process exited (code ${info.code}, signal ${info.signal})${info.stderr ? `: ${info.stderr.trim().split('\n').pop()}` : ''}`);
  }
}

/** Rejects a request whose cancellation token was already cancelled; the request is never sent. */
export class DriverRequestCancelledError extends Error {
  constructor() { super('driver request was cancelled before it was sent'); }
}

/** Rejects requests made while the driver process is not running. */
export class DriverHostNotRunningError extends Error {
  constructor(state: DriverHostState) { super(`driver process is not running (${state})`); }
}

const STDERR_KEEP = 4096;
const DEFAULT_START_TIMEOUT_MS = 10000;
const DEFAULT_STOP_TIMEOUT_MS = 2000;

/**
 * Supervises one driver process. There is one per data source.
 *
 * @remarks Plays the role of DataGrip's separate JVM for JDBC drivers: a driver crash, leak or blocking call
 * cannot take the extension host down, and a blocked synchronous query can be ended by killing the process.
 *
 * - {@link DriverHost.start} forks the child and waits for its ready notification. Concurrent calls share one process.
 * - {@link DriverHost.request} sends a vscode-jsonrpc request, with cancellation. If the child dies, pending requests
 *   reject with {@link DriverProcessExitedError}.
 * - {@link DriverHost.stop} asks for a clean shutdown and force-kills after a timeout; {@link DriverHost.kill} kills at once.
 * - {@link DriverHost.onExit} reports why the process ended.
 */
export class DriverHost {
  private _state: DriverHostState = 'idle';
  private child?: ChildProcess;
  private conn?: MessageConnection;
  private starting?: Promise<void>;
  private expectedExit = false;
  private stderrTail = '';
  private exited?: Promise<DriverExitInfo>;
  private readonly pending = new Set<(e: Error) => void>();
  private readonly exitListeners = new Set<(info: DriverExitInfo) => void>();

  constructor(private readonly opts: DriverHostOptions) {}

  /** Current lifecycle state. */
  get state(): DriverHostState { return this._state; }
  /** Pid of the live child, or `undefined` when there is none. */
  get pid(): number | undefined { return this.child?.pid; }

  /**
   * Subscribes to process exits. A listener that throws does not affect other listeners.
   *
   * @returns A function that unsubscribes.
   */
  onExit(listener: (info: DriverExitInfo) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /**
   * Starts the driver process if it is not running.
   *
   * @throws {@link DriverProcessExitedError} If the child exits before it is ready.
   * @throws Error If the child is not ready within `startTimeoutMs`; the child is then killed.
   * @throws {@link DriverHostNotRunningError} If called while stopping.
   */
  start(): Promise<void> {
    if (this._state === 'running') return Promise.resolve();
    if (this._state === 'starting' && this.starting) return this.starting;
    if (this._state === 'stopping') return Promise.reject(new DriverHostNotRunningError(this._state));
    this.starting = this.spawn().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private spawn(): Promise<void> {
    this._state = 'starting';
    this.expectedExit = false;
    this.stderrTail = '';
    const o = this.opts;
    const startTimeoutMs = o.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const args = [`${PARENT_PID_ARG}${process.pid}`];
    if (o.parentPollMs) args.push(`${PARENT_POLL_ARG}${o.parentPollMs}`);

    const child = fork(o.modulePath, args, {
      execPath: o.execPath ?? process.execPath,
      execArgv: o.execArgv ?? [],
      env: { ...(o.env ?? process.env), ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      // The default 'json' serialization cannot carry BigInt; 'advanced' keeps bigint, Date and binary values intact.
      serialization: 'advanced',
    });
    this.child = child;
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (s: string) => { this.stderrTail = (this.stderrTail + s).slice(-STDERR_KEEP); });

    const conn = createMessageConnection(new IPCMessageReader(child), new IPCMessageWriter(child));
    this.conn = conn;

    let spawnError: Error | undefined;
    this.exited = new Promise<DriverExitInfo>((resolve) => {
      let finished = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (finished) return;
        finished = true;
        resolve(this.onChildExit(child, code, signal, spawnError));
      };
      // 'close' comes after the process ended and its stderr closed, so the stderr tail is complete.
      child.once('close', finish);
      // An 'error' event with no listener would crash the extension host, so always listen.
      // If the process never started (no pid), 'close' may never come, so finish here.
      child.on('error', (e) => {
        if (child.pid === undefined) {
          spawnError = e;
          finish(null, null);
        }
      });
    });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => {
        done(new Error(`driver process did not become ready within ${startTimeoutMs} ms`));
        this.expectedExit = true;
        child.kill('SIGKILL');
      }, startTimeoutMs);

      conn.onNotification(ReadyNotification, () => {
        if (this.child !== child || this._state !== 'starting') return;
        this._state = 'running';
        done();
      });
      void this.exited!.then((info) => done(new DriverProcessExitedError(info)));
      conn.listen();
    });
  }

  private onChildExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null, spawnError?: Error): DriverExitInfo {
    const stderr = spawnError ? `${this.stderrTail}${spawnError.message}\n` : this.stderrTail;
    const info: DriverExitInfo = { expected: this.expectedExit, code, signal, stderr };
    if (this.child === child) {
      this.conn?.dispose();
      this.conn = undefined;
      this.child = undefined;
      this._state = 'exited';
      const err = new DriverProcessExitedError(info);
      for (const reject of [...this.pending]) reject(err);
      this.pending.clear();
    }
    for (const l of [...this.exitListeners]) {
      try { l(info); } catch (e) { console.error('[bindb] driver exit listener failed', e); }
    }
    return info;
  }

  /**
   * Sends a request to the driver process.
   *
   * @param type - Request type from the driver protocol.
   * @param params - Request parameters.
   * @param token - Cancellation token, forwarded to the child's handler.
   * @throws {@link DriverHostNotRunningError} If the process is not running.
   * @throws {@link DriverRequestCancelledError} If the token is already cancelled. vscode-jsonrpc does not forward
   * a cancellation that happened before sending (measured), so the request is not sent at all.
   * @throws {@link DriverProcessExitedError} If the process ends before answering. A connection error raised because
   * IPC closed before the exit was seen is turned into this error too.
   */
  request<P, R>(type: RequestType<P, R, void>, params: NoInfer<RequestParam<P>>, token?: CancellationToken): Promise<R> {
    const conn = this.conn;
    const exited = this.exited;
    if (this._state !== 'running' || !conn || !exited) return Promise.reject(new DriverHostNotRunningError(this._state));
    if (token?.isCancellationRequested) return Promise.reject(new DriverRequestCancelledError());
    return new Promise<R>((resolve, reject) => {
      const fail = (e: Error) => { this.pending.delete(fail); reject(e); };
      this.pending.add(fail);
      conn.sendRequest(type, params, token).then(
        (r) => { this.pending.delete(fail); resolve(r); },
        (e: Error) => {
          if (e instanceof ConnectionError) void exited.then((info) => fail(new DriverProcessExitedError(info)));
          else fail(e);
        },
      );
    });
  }

  /**
   * Asks the driver process to shut down cleanly, and force-kills it if it has not exited within `stopTimeoutMs`.
   * If a start is in progress, waits for it first.
   *
   * @returns Exit info, or `undefined` if no process was running.
   */
  async stop(): Promise<DriverExitInfo | undefined> {
    if (this._state === 'starting' && this.starting) await this.starting.catch(() => {});
    const child = this.child;
    if (!child || (this._state !== 'running' && this._state !== 'stopping')) return undefined;
    const exited = this.exited!;
    if (this._state === 'running') {
      this._state = 'stopping';
      this.expectedExit = true;
      void this.conn?.sendNotification(ShutdownNotification).catch(() => {});
      const timer = setTimeout(() => child.kill('SIGKILL'), this.opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
      void exited.finally(() => clearTimeout(timer));
    }
    return exited;
  }

  /**
   * Kills the driver process at once. Use it to end a synchronous query that cannot answer a cancellation.
   *
   * @returns Exit info, or `undefined` if no process was running.
   */
  kill(): Promise<DriverExitInfo | undefined> {
    const child = this.child;
    if (!child) return Promise.resolve(undefined);
    this.expectedExit = true;
    if (this._state === 'running') this._state = 'stopping';
    child.kill('SIGKILL');
    return this.exited!;
  }
}
