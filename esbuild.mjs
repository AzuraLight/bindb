import * as esbuild from 'esbuild';
import { rmSync } from 'node:fs';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');

// 개발 빌드가 남긴 소스맵이 VSIX에 섞이지 않게 비운다.
if (production) rmSync('out', { recursive: true, force: true });

const common = {
  bundle: true,
  minify: production,
  sourcemap: !production,
  logLevel: 'info',
};

const contexts = await Promise.all([
  esbuild.context({
    ...common,
    entryPoints: ['src/driver/process/main.ts'],
    outfile: 'out/driver.js',
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['vscode', 'pg-native'],
  }),
]);

if (watch) {
  await Promise.all(contexts.map((c) => c.watch()));
} else {
  await Promise.all(contexts.map((c) => c.rebuild()));
  await Promise.all(contexts.map((c) => c.dispose()));
}
