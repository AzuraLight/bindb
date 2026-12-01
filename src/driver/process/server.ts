import { createMessageConnection, IPCMessageReader, IPCMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node';
import { DEFAULT_PARENT_POLL_MS, PARENT_PID_ARG, PARENT_POLL_ARG, PingRequest, ReadyNotification, ShutdownNotification } from './protocol';

function argValue(prefix: string): string | undefined {
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

/**
 * Starts the driver-process side: opens a vscode-jsonrpc connection to the parent over IPC and serves requests.
 *
 * The process exits by itself when the parent goes away: when the IPC channel closes, or when the parent pid
 * no longer exists. A pid that exists but belongs to another user (`EPERM`) counts as alive; only `ESRCH` exits.
 *
 * @param register - Registers driver request handlers. Called before the connection starts listening.
 * @returns The connection to the parent.
 * @throws If the process was not started with an IPC channel.
 */
export function startDriverServer(register?: (conn: MessageConnection) => void): MessageConnection {
  if (!process.send) throw new Error('driver process must be started with an IPC channel');

  const conn = createMessageConnection(new IPCMessageReader(process), new IPCMessageWriter(process));
  const exit = (code: number) => {
    conn.dispose();
    process.exit(code);
  };

  conn.onRequest(PingRequest, (p) => ({ pid: process.pid, echo: p.echo }));
  conn.onNotification(ShutdownNotification, () => exit(0));
  register?.(conn);

  process.on('disconnect', () => exit(0));
  const parentPid = Number(argValue(PARENT_PID_ARG));
  if (Number.isInteger(parentPid) && parentPid > 0) {
    const pollMs = Number(argValue(PARENT_POLL_ARG)) || DEFAULT_PARENT_POLL_MS;
    setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ESRCH') exit(0);
      }
    }, pollMs).unref();
  }

  conn.listen();
  void conn.sendNotification(ReadyNotification, { pid: process.pid });
  return conn;
}
