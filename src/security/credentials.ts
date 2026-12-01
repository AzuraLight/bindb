/**
 * Secrets for one connection.
 *
 * @remarks Kept apart from the connection config: the config is stored and shown,
 * while secrets come from the OS keychain only at connect time.
 */
export type Credentials = {
  readonly password?: string;
};
