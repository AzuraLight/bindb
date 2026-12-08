/**
 * Driver process entry point. The extension forks this file once per data source.
 * @packageDocumentation
 */
import { registerConnectionHandlers } from './connections';
import { registerQueryHandlers } from './queries';
import { startDriverServer } from './server';

startDriverServer((conn) => {
  let forgetConnection: ((connectionId: string) => void) | undefined;
  const open = registerConnectionHandlers(conn, (connectionId) => forgetConnection?.(connectionId));
  forgetConnection = registerQueryHandlers(conn, open);
});
