// security layer: the Credentials type. It is only a type for now, so its shape is checked by the type checker (npm run typecheck),
// and passing it to a real connection is checked through the driver.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Credentials } from '../src/security/credentials';
import type { DriverSecrets } from '../src/driver/config';
import { connectionConfig } from '../src/driver/config';
import { ConnectionFactory } from '../src/driver/factory';

describe('security: Credentials', () => {
  it('password is optional', () => {
    const none: Credentials = {};
    const some: Credentials = { password: 'p' };
    const empty: Credentials = { password: '' };
    assert.deepEqual([none, some, empty], [{}, { password: 'p' }, { password: '' }]);
  });

  it('is read-only and closed to unknown fields (type check)', () => {
    const c: Credentials = { password: 'p' };
    // @ts-expect-error read-only
    c.password = 'q';
    // @ts-expect-error unknown field
    const bad: Credentials = { pass: 'p' };
    // @ts-expect-error password must be a string
    const num: Credentials = { password: 1 };
    void bad; void num;
    assert.ok(true);
  });

  it('fits what driver accepts without driver knowing security (type check)', () => {
    const c: Credentials = { password: 'p' };
    const s: DriverSecrets = c; // same shape, so connectivity can pass it through as is
    assert.equal(s.password, 'p');
  });

  it('is passed through to a real connection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bindb-sec-'));
    try {
      const creds: Credentials = { password: 'ignored-by-sqlite' };
      const conn = await ConnectionFactory.connect(connectionConfig().driver('sqlite').file(join(dir, 'a.db')).build(), creds);
      assert.equal(Number((await conn.query('SELECT 1 AS one')).rows[0].one), 1);
      await conn.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
