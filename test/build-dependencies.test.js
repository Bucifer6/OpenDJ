import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
const fromPackage = (name) => createRequire(require.resolve(name + '/package.json'));

test('desktop and mobile build tools can create, stream and extract archives', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'opendj-build-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  const extracted = path.join(dir, 'extracted');
  await mkdir(source);
  await mkdir(extracted);
  await writeFile(path.join(source, 'sample.h'), 'OpenDJ');

  const archive = path.join(dir, 'headers.tgz');
  const builderTar = fromPackage('app-builder-lib')('tar');
  await builderTar.create({ cwd: dir, file: archive, gzip: true }, ['source']);
  const gypTar = fromPackage('node-gyp')('tar');
  await pipeline(createReadStream(archive), gypTar.extract({ cwd: extracted, strip: 1 }));
  assert.equal(await readFile(path.join(extracted, 'sample.h'), 'utf8'), 'OpenDJ');

  const cliTar = fromPackage('@capacitor/cli')('tar');
  await cliTar.extract({ file: archive, cwd: extracted });
  assert.equal(await readFile(path.join(extracted, 'source', 'sample.h'), 'utf8'), 'OpenDJ');

  const asar = fromPackage('app-builder-lib')('@electron/asar');
  const app = path.join(dir, 'app.asar');
  await asar.createPackage(source, app);
  assert.equal(asar.extractFile(app, 'sample.h').toString(), 'OpenDJ');
});

test('legacy temp cleanup can expand patterns through the patched glob', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'opendj-cleanup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rimraf = fromPackage('temp')('rimraf');
  await writeFile(path.join(dir, 'one.tmp'), '');
  await writeFile(path.join(dir, 'two.tmp'), '');
  await writeFile(path.join(dir, 'keep.txt'), 'keep');
  const pattern = path.join(dir, '*.tmp').split(path.sep).join('/');
  await promisify(rimraf)(pattern);
  await assert.rejects(readFile(path.join(dir, 'one.tmp')), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(dir, 'two.tmp')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(dir, 'keep.txt'), 'utf8'), 'keep');
});
