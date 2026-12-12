import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectGarbage } from '../src/garbage.mjs';
import { hash } from '../src/store.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(),'retention-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['sessions','blobs','packs']) await mkdir(join(root,name));
  return root;
}
const write = (path, value) => writeFile(path, JSON.stringify(value));
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const bytes = value => Buffer.byteLength(JSON.stringify(value));

// 994e4cb4. Compare retention to an independent, one-record-at-a-time
// model at every byte boundary. Changes can be shared between undo layers.
test('retirement keeps the shortest sufficient prefix of deletions and all pinned references', async t => {
  const root = await setup(t);
  const source = ['old','current','pending'].map((id, i) => {
    const changes = Array.from({length:7},(_,j) => ({hash:hash('file' + (i + j)), path:'文件' + j}));
    const checkpoints = Object.fromEntries(['constructor','__proto__','normal','latest'].map((key,j) =>
      [key, {createdAt: j*9+i,changeIndex:j*2}]));
    const undo = [0,1,2].map(j=>({ createdAt: j*9+3+i, previousChanges:structuredClone(changes), previousCheckpoints:structuredClone(checkpoints) }));
    return {schema:1,id,updatedAt:8e12+i,revision:0,changes,checkpoints,undo,...(i===2?{journal:{id:'pending'}}:{})};
  });
  const file = state => join(root, 'sessions', state.id + '.json');
  const sizes = new Map(Array.from({length:9},(_,i) => [hash('file'+i),45+i]));
  for (const [name,length] of sizes) await writeFile(join(root,'blobs',name),Buffer.alloc(length));
  for (const s of source) await write(file(s),s);
  const states = structuredClone(source), cases = [];
  function save() {
    const refs = new Set(JSON.stringify(states).match(/[0-9a-f]{64}/g));
    cases.push({ states: structuredClone(states), refs: refs.size,
      used: states.reduce((n,s)=>n+bytes(s),0) + [...refs].reduce((n,key)=>n+sizes.get(key),0) });
  }
  function trim(checkpoints, changes) {
    const drop = Math.min(changes.length, ...Object.values(checkpoints).map(c=>c.changeIndex));
    for (const c of Object.values(checkpoints)) c.changeIndex -= drop;
    return changes.slice(drop);
  }
  const candidates = states.slice(0,2).flatMap(s => [
    ...Object.entries(s.checkpoints).map(([key,c]) => ({s, key, at:c.createdAt})),
    ...s.undo.map(undo => ({s,undo,at:undo.createdAt})),
  ]).sort((a,b)=>a.at-b.at);
  save();
  for (const {s,key,undo} of candidates) {
    if (key) delete s.checkpoints[key]; else s.undo.splice(s.undo.indexOf(undo),1);
    s.changes = trim(s.checkpoints,s.changes);
    for (const u of s.undo) {
      for (const k of Object.keys(u.previousCheckpoints)) if (!Object.hasOwn(s.checkpoints,k)) delete u.previousCheckpoints[k];
      u.previousChanges = trim(u.previousCheckpoints,u.previousChanges);
    }
    save();
  }
  for (const targetBytes of new Set(cases.flatMap(v=>[v.used,v.used-1,v.used+1]))) {
    const expected = cases.find(v=>v.used<=targetBytes) ?? cases.at(-1);
    const result = await collectGarbage(root,{ targetBytes,locked:true });
    assert.equal(result.liveBytes,expected.used, String(targetBytes));
    assert.equal(result.referencedBlobs,expected.refs);
    assert.equal(result.retiredCheckpoints+result.retiredUndo,cases.indexOf(expected));
    assert.equal(result.aboveTarget,expected.used>targetBytes);
  }
  for (const s of source) assert.deepEqual(await read(file(s)),s);
  const middle = cases[8];
  await collectGarbage(root,{targetBytes:middle.used,apply:true});
  for (const s of middle.states) assert.deepEqual(await read(file(s)),{...s,revision:s.journal?0:1});
});

// 994e4cb4. Cleanup reports must describe what this invocation actually
// released, including legacy loose data and a finite rewrite allowance.
test('dry collection never claims released bytes and counts loose data in the reclaimable total', async t => {
  for (const count of [1,4]) {
    const root = await setup(t);
    let size = 0;
    for (let i=0; i<count; i++) {
      const length = 17+i;
      await writeFile(join(root,'blobs',hash(String(i))),Buffer.alloc(length));
      size += length;
    }
    const dry = await collectGarbage(root);
    assert.equal(dry.reclaimedBytes,0);
    assert.equal(dry.reclaimableBytes,size);
    assert.equal((await readdir(join(root,'blobs'))).length,count);
    const result = await collectGarbage(root,{apply:true});
    assert.equal(result.reclaimedBytes,size);
    assert.equal(result.reclaimableBytes,size);
    assert.equal((await collectGarbage(root,{apply:true})).reclaimedBytes,0);
  }
});

test('a per-sweep rewrite budget covers all packs and never discards referenced bytes', async t => {
  for (const limit of [0,9,10,15,20]) {
    const root = await setup(t), index = {}, values = [];
    for (let i=0;i<2;i++) {
      const pack = i + '.pack', key = hash('payload-'+i);
      const data = Buffer.concat([Buffer.of(0), Buffer.from('payload-'+i)]);
      await writeFile(join(root,'packs',pack), Buffer.concat([data,Buffer.alloc(600000)]));
      index[key]={pack,offset:0,length:data.length};
      values.push({key,data});
    }
    await write(join(root,'blob-index.json'),index);
    await write(join(root,'sessions','s.json'),{schema:1,id:'s',undo:[{refs:Object.keys(index)}]});
    const result = await collectGarbage(root,{apply:true,maxRewriteBytes:limit});
    const after = await read(join(root,'blob-index.json'));
    let rewritten = 0;
    for (const {key,data} of values) {
      const {pack,offset,length} = after[key];
      if (pack !== index[key].pack) rewritten += length;
      assert.deepEqual((await readFile(join(root,'packs',pack))).subarray(offset,offset+length),data);
    }
    assert.equal(rewritten,Math.floor(limit/10)*10);
    assert.equal(result.reclaimedBytes,rewritten/10*600000);
  }
});
