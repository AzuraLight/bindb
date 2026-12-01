/**
 * Driver process entry point. The extension forks this file once per data source.
 * @packageDocumentation
 */
import { registerConnectionHandlers } from './connections';
import { startDriverServer } from './server';

startDriverServer((conn) => {
  registerConnectionHandlers(conn);
});
