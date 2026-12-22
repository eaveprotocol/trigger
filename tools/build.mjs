import { build, transform } from 'esbuild';
import { zipSync } from 'fflate';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const kit = root;

export async function buildProvider(out = 'dist') {
  const output = resolve(root, out);
  mkdirSync(output, { recursive: true });
  // Ship only the package manifest's explicit files. An operator may have
  // local strategy files, logs and credentials alongside the CLI.
  const { files } = JSON.parse(readFileSync(join(kit, 'package.json'), 'utf8'));
  const archive = {};
  for (const name of [...files, 'package.json', 'package-lock.json', 'README.md', '.gitignore'].sort()) {
    const file = join(kit, name);
    if (!/^[\w./-]+$/.test(name) || name.split('/').some(part => !part || part === '..' || part === '.') ||
        !lstatSync(file).isFile() || realpathSync(file) !== file)
      throw Error('Invalid provider kit file ' + name);
    const mode = name === 'eavefi-trigger.mjs' ? 0o100755 : 0o100644;
    let bytes = readFileSync(file);
    if (name.endsWith('.mjs')) {
      const result = await transform(bytes, { target: 'node24', charset: 'utf8', legalComments: 'none' });
      bytes = Buffer.from(result.code);
    }
    if (name === 'package.json') {
      const manifest = JSON.parse(bytes);
      delete manifest.scripts.build;
      bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    }
    archive['eavefi-provider-kit/' + name] = [bytes, { os: 3, attrs: mode << 16 }];
  }
  // ZIP timestamps are local. A fixed date keeps identical builds byte-for-byte reproducible.
  const zip = zipSync(archive, { level: 9, mtime: new Date(2020, 0, 1) });
  writeFileSync(join(output, 'eavefi-provider-kit.zip'), zip);

  await build({
    absWorkingDir: root,
    entryPoints: ['eavefi-trigger.mjs'],
    bundle: true,
    platform: 'node',
    target: 'node24',
    charset: 'utf8',
    format: 'esm',
    outfile: join(output, 'eavefi-trigger.mjs'),
  });
}

if (import.meta.main) await buildProvider();
