import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, unlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { Files, difference } from '../src/files.mjs';
import { hash } from '../src/store.mjs';

async function setup(t, options) {
  const dir = await mkdtemp(join(tmpdir(), 'rewind-snapshots-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'project');
  await mkdir(cwd);
  return { cwd, files: new Files(join(dir, 'data'), options) };
}

// 833d2290. Capture followed by a durable round trip is reversible for
// ordinary names, Unicode names and names also present on Object.prototype.
test('capture and recovery keep the caller and each cached file independent', async t => {
  const names = ['constructor','__proto__','toString','README','空 格.txt'];
  const { cwd, files } = await setup(t, { chunkBytes: 8 });
  for (const name of names) await writeFile(join(cwd, name), name);
  const first = await files.capture(cwd);
  const durable = JSON.parse(JSON.stringify(first.manifest));
  for (const entry of Object.values(first.manifest)) {
    entry.hash = 'invalid';
    if (entry.chunks) entry.chunks.splice(0);
  }
  const next = await files.capture(cwd);
  assert.deepEqual(next.manifest, durable);
  assert.equal(files.stats.cacheHits, names.length);
  for (const [i, name] of names.entries()) {
    if (i % 2) await unlink(join(cwd, name)); else await writeFile(join(cwd, name), name + '!');
  }
  const after = await files.capture(cwd), changes = difference(durable, after.manifest);
  assert.deepEqual(changes.map(item => item.path), [...names].sort());
  for (const direction of ['before', 'after']) {
    await files.recover(after.root, changes, direction);
    await files.recover(after.root, changes, direction);
    assert.deepEqual((await files.capture(cwd)).manifest, direction === 'before' ? durable : after.manifest);
  }
});

// 6d659307. A newly read value for an existing path must be just as recent
// as a hit. A cache reset or FIFO update loses that file on overflow.
test('both hits and changed entries survive incremental oldest-first eviction', async t => {
  for (const changed of [false, true]) {
    const { cwd, files } = await setup(t);
    await writeFile(join(cwd, 'first'), 'a');
    const { root } = await files.capture(cwd);
    for (let i = 0; i < 99999; i++) files.cache.set(i, null);
    if (changed) await writeFile(join(cwd, 'first'), 'longer');
    await writeFile(join(cwd, 'second'), 'b');
    await files.capture(cwd);
    assert.equal(files.cache.size, 100000);
    assert(files.cache.has(join(root, 'first')));
    assert(!files.cache.has(0));
    const reads = files.stats.filesRead;
    await files.capture(cwd);
    assert.equal(files.stats.filesRead, reads);
  }
});

// 655cca4c. A cancellation during capture cannot install a signature that
// refers to an unpublished pack, even when some blobs are already present.
test('a cancelled snapshot leaves no premature cache entry and a retry reads durable data', async t => {
  for (const hook of ['path','saveBlob','flushBlobs']) for (const phase of ['before','after']) {
    const { cwd, files } = await setup(t);
    await writeFile(join(cwd, 'first'), hook);
    const ac = new AbortController();
    const original = files[hook];
    files[hook] = async function (...args) {
      if (phase === 'before') ac.abort();
      const value = await original.apply(this, args);
      if (phase === 'after') ac.abort();
      return value;
    };
    await assert.rejects(files.capture(cwd, { signal: ac.signal }), { name: 'AbortError' });
    assert.equal(files.cache.size, 0);
    files[hook] = original;
    const { manifest } = await files.capture(cwd);
    assert.equal(manifest.first.hash, hash(hook));
    assert.equal(String(await new Files(files.root).readBlob(hash(hook))), hook);
  }
});

// 10798d93, 833d2290. The external writer can win after preflight. Treat
// a destination deleted by another writer as its change, never ours to undo.
test('external deletions between final inspection and unlink do not generate undo evidence', async t => {
  const { cwd, files } = await setup(t);
  const names = ['own', 'removed-by-user', 'changed-by-user'];
  for (const name of names) await writeFile(join(cwd, name), name);
  const { root, manifest } = await files.capture(cwd);
  await writeFile(join(cwd, names[2]), 'external edit');
  const check = files.check.bind(files);
  files.check = async (root, path, expected) => {
    await check(root, path, expected);
    if (path === names[1]) await unlink(join(root, path));
  };
  const result = await files.restoreAvailable(root, difference({}, manifest));
  assert.deepEqual(result.changes.map(item => item.path), ['own']);
  assert.deepEqual(result.skipped.map(item => item.path).sort(), names.slice(1).sort());
  assert.equal(await readFile(join(cwd, names[2]), 'utf8'), 'external edit');
});
