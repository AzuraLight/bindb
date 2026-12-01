// Layer dependency rules (DataGrip style): calls go downward only.
//   ui → connectivity, language, security
//   connectivity → driver, security, language
//   language, security, driver → call no other layer
// Every import/export-from/import()/require target of every .ts file under src is resolved to a layer and checked.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, relative, sep } from 'node:path';

const SRC = resolve(import.meta.dirname, '../src');
const LAYERS = ['ui', 'connectivity', 'language', 'security', 'driver'] as const;
type Layer = (typeof LAYERS)[number];

const ALLOWED: Record<Layer, Layer[]> = {
  ui: ['connectivity', 'language', 'security'],
  connectivity: ['driver', 'security', 'language'],
  language: [],
  security: [],
  driver: [],
};

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

const layerOf = (root: string, abs: string): Layer | undefined => {
  const rel = relative(root, abs);
  if (rel.startsWith('..')) return undefined;
  const top = rel.split(sep)[0] as Layer;
  return LAYERS.includes(top) ? top : undefined;
};

const SPEC = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/gm;

function violations(srcRoot = SRC): string[] {
  const out: string[] = [];
  for (const f of files(srcRoot)) {
    const from = layerOf(srcRoot, f);
    if (!from) { out.push(`${relative(srcRoot, f)}: 계층 폴더 밖의 파일`); continue; }
    for (const m of readFileSync(f, 'utf8').matchAll(SPEC)) {
      const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
      if (!spec.startsWith('.')) continue; // external package
      const to = layerOf(srcRoot, resolve(dirname(f), spec));
      if (!to) { out.push(`${relative(srcRoot, f)} → ${spec}: src 밖을 부름`); continue; }
      if (to !== from && !ALLOWED[from].includes(to)) out.push(`${relative(srcRoot, f)} (${from}) → ${spec} (${to})`);
    }
  }
  return out;
}

describe('layer folders', () => {
  for (const l of LAYERS) {
    it(`src/${l} exists`, () => assert.ok(existsSync(join(SRC, l)) && statSync(join(SRC, l)).isDirectory()));
  }
});

describe('layer dependency rules', () => {
  it('src has no forbidden imports', () => {
    assert.deepEqual(violations(), []);
  });

  for (const l of LAYERS) {
    it(`${l} imports only ${ALLOWED[l].join(', ') || 'itself'}`, () => {
      assert.deepEqual(violations().filter((v) => v.includes(`(${l}) →`)), []);
    });
  }
});

// The checker itself must catch violations: verified with a fake src tree
describe('layer checker catches violations', () => {
  const root = mkdtempSync(join(tmpdir(), 'bindb-layers-'));
  const put = (rel: string, body: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  };
  put('driver/a.ts', "import type { Credentials } from '../security/credentials';\n");
  put('driver/sub/b.ts', "export { x } from '../../language/x';\n");
  put('security/c.ts', "const m = await import('../connectivity/m');\n");
  put('language/d.ts', "const r = require('../ui/r');\n");
  put('language/e.ts', "import '../driver/side-effect';\n");
  put('ui/ok.ts', "import { s } from '../connectivity/s';\nimport { l } from '../language/l';\nimport pg from 'pg';\n");
  put('ui/bad.ts', "import { d } from '../driver/d';\n");
  put('connectivity/ok.ts', "import { d } from '../driver/d';\nimport { c } from '../security/c';\nimport { own } from './own';\n");
  put('connectivity/bad.ts', "import { u } from '../ui/u';\n");
  put('stray.ts', "export const x = 1;\n");
  put('driver/out.ts', "import { y } from '../../outside';\n");
  const found = violations(root);
  rmSync(root, { recursive: true, force: true });

  const expect = [
    'driver/a.ts (driver) → ../security/credentials (security)',
    'driver/sub/b.ts (driver) → ../../language/x (language)',
    'security/c.ts (security) → ../connectivity/m (connectivity)',
    'language/d.ts (language) → ../ui/r (ui)',
    'language/e.ts (language) → ../driver/side-effect (driver)',
    'ui/bad.ts (ui) → ../driver/d (driver)',
    'connectivity/bad.ts (connectivity) → ../ui/u (ui)',
    'stray.ts: 계층 폴더 밖의 파일',
    'driver/out.ts → ../../outside: src 밖을 부름',
  ];
  for (const e of expect) it(`flags ${e}`, () => assert.ok(found.includes(e), found.join('\n')));
  it('flags nothing else (allowed imports pass)', () => assert.equal(found.length, expect.length, found.join('\n')));
});
