import { chmodSync, cpSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

// Bundle the exact audited dependency tree: npm ignores a dependency's overrides
// when installing it in a different project. No postinstall or native binaries.
const { metafile } = await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22.18',
  metafile: true,
  minify: true,
  legalComments: 'eof',
  banner: {
    js: `import {createRequire as __createRequire} from 'node:module';const require=__createRequire(import.meta.url);`,
  },
});
const packages = new Set();
for (const file of Object.keys(metafile.inputs)) {
  const dir = file.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1];
  if (dir) packages.add(dir);
}
const notices = [...packages].sort().map((dir) => {
  const { name, version, license } = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'));
  const files = readdirSync(dir).filter((f) => /^(licen[sc]e|copying|notice)([.\-_]|$)/i.test(f));
  if (!files.length && name === 'boolbase' && license === 'ISC') {
    return `boolbase@${version} (ISC) — Felix Boehm <me@feedic.com>
Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.
THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`;
  }
  if (!files.length) throw new Error(`Missing third party notice for ${name}`);
  return [`${name}@${version} (${license})`, ...files.map((f) => readFileSync(`${dir}/${f}`, 'utf8'))].join(
    '\n',
  );
});
writeFileSync('dist/NOTICES.txt', notices.join('\n\n'));
cpSync('src/article/themes', 'dist/themes', { recursive: true });
chmodSync('dist/index.js', 0o755);
