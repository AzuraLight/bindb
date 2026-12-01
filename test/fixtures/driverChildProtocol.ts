// Test-only requests (not in the real driver process)
import { RequestType } from 'vscode-jsonrpc';

export const SleepSync = new RequestType<{ ms: number }, null, void>('test/sleepSync');
export const Wait = new RequestType<{ ms: number }, { cancelled: boolean }, void>('test/wait');
export const CancelCount = new RequestType<null, number, void>('test/cancelCount');
export const Exit = new RequestType<{ code: number; stderr?: string }, null, void>('test/exit');
export const Throw = new RequestType<{ message: string }, null, void>('test/throw');
export const Unserializable = new RequestType<null, unknown, void>('test/unserializable');
