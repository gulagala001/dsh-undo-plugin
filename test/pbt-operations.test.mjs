import assert from 'node:assert/strict';
import test from 'node:test';
import { Session } from '@deepseek-ai/dsh-session';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { prepareReplay, appendPrepared, validateHistory } from '../src/conversation.mjs';
import { RewindEngine } from '../src/engine.mjs';
import * as display from '../src/client/visibility.mjs';

// 533e5bcf. A task record belongs to the same cutoff as the surface,
// including custom evidence and IDs, even across a cold reconstruction.
test('every native replay cutoff restores the last earlier task record and preserves the event prefix', () => {
  const original = Session.create('history');
  const cuts = [];
  for (let turn = 1; turn <= 5; turn++) {
    original.append('turn/start', { turn });
    cuts.push(original.seq);
    original.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'step ' + turn }] }), {surfaceOp:'append'});
    original.append('step/start', { turn, step: 1 });
    if (turn % 2) original.append('todo/write', { todos: [{ content: 'step ' + turn, status: 'pending' }],
      extension: { turn, evidence: ['E' + turn] }, nextT: turn + 1 });
    original.append('step/end', { turn, step: 1 });
    original.append('turn/end', { turn, reason: { kind: 'completed' } });
  }
  const events = original.snapshotEvents(), tasks = s => s.snapshotEvents().findLast(e => e.type === 'todo/write')?.data;
  for (const atSeq of [...cuts, original.seq]) {
    const session = Session.create('history', events, original.header);
    appendPrepared(session, prepareReplay(session, { atSeq }));
    const cold = Session.create('history', session.snapshotEvents(), original.header);
    assert.deepEqual(tasks(cold), events.findLast(e => e.seq < atSeq && e.type === 'todo/write')?.data ?? { todos: [] });
    appendPrepared(cold, prepareReplay(cold, { atSeq: original.seq }));
    assert.deepEqual(tasks(cold), tasks(original));
    assert.deepEqual(cold.snapshotEvents().slice(0, original.seq), events);
    validateHistory(cold);
  }
});

// 8ec97847, 27de69a2. A claimed marker always gives back queued inputs
// in their original lanes, including when the state read never succeeds.
test('native maintenance cannot consume or reorder an interleaved input batch', async () => {
  for (let lanes = 0; lanes < 16; lanes++) for (let position = 0; position <= 4; position++) {
    const engine = new RewindEngine({}, 'unused');
    const user = Array.from({length:4}, (_, i) => ({ id: String(i), source: { kind: 'user' } }));
    const lane = i => lanes & 1 << i ? 'next-step' : 'next-turn';
    const agent = { id: 'fixture', inbox: { 'next-step': [], 'next-turn': [], prepend(k, m) { this[k].unshift(m); } } };
    const marker = { id: 'owned', source: { kind: 'dsh-rewind-plus' } };
    const messages = user.toSpliced(position, 0, marker, { ...marker, id: 'old' });
    engine.operations.set(agent.id, { agent, marker: marker.id, queue: new Map(user.map((m, i) => [m.id, lane(i)])) });
    engine.store.load = async () => { throw Error('fixture read failed'); };
    assert.equal((await engine.preStep({ agent, turn: 4, messages }, () => assert.fail('unclaimed'))).kind, 'reject');
    for (const key of ['next-step','next-turn']) assert.deepEqual(agent.inbox[key], user.filter((_, i) => lane(i) === key));
  }
});

// 27de69a2, 8ec97847. Failure after a durable native marker may only retry
// publication. A failed sidecar write must keep the in-memory journal too.
test('repeated recovery cannot publish a rollback twice or forget a pending journal', async () => {
  for (const marker of ['commit', 'recovered']) for (const failure of ['flush', 'save']) {
    let ready = false, saves = 0;
    const engine = new RewindEngine({ sessions: { flush: async () => ready || failure !== 'flush' } }, 'unused');
    const event = { type: 'plugin:dsh-rewind-plus/' + marker, seq: 6, data: { id: 'owned' } };
    const s = { snapshotEvents: () => [event] }, st = { id: 's', hiddenRanges: [],
      journal: { id: 'owned', nativeStart: 2, changes: [], after: { id: 's' } } };
    engine.store.save = async value => {
      if (!ready && failure === 'save') throw Error('fixture interrupted');
      assert.equal(value.journal, null);
      saves++;
    };
    await assert.rejects(engine.recover(s, st, false, true));
    assert.equal(st.journal?.id, 'owned');
    ready = true;
    await engine.recover(s, st, false, true);
    await engine.recover(s, st, false, true);
    assert.equal(saves, 1);
    assert.equal(st.journal, null);
  }
});

test('checkpoint ownership is independent of the name of a user message', async () => {
  const engine = new RewindEngine({}, 'unused'), agent = { id: 's', session: { id: 's', header: {} } };
  let value = { checkpoints: {}, changes: [] };
  engine.root = async () => 'workspace';
  engine.store.load = async () => structuredClone(value);
  engine.store.save = async data => { value = JSON.parse(JSON.stringify(data)); };
  const keys = [...Object.getOwnPropertyNames(Object.prototype), 'user-1'];
  const messages = keys.map(id => ({ id, source: { kind: 'user' } }));
  await engine.checkpoint(agent, messages);
  const first = structuredClone(value);
  await engine.checkpoint(agent, messages);
  assert.deepEqual(value, first);
  for (const key of keys) assert.equal(value.checkpoints[key]?.root, 'workspace', key);
});

// 49205957. Undefined is a valid projection before hydration. Partial stats
// must stay partial, including when a hidden turn appears more than once.
test('projection caches preserve absent values and cannot invent invalid turn or step counts', () => {
  const hiddenTurns = [1, 1, 3], hiddenSteps = 8;
  for (const key of ['turnOutline','sessionStats','unknown']) {
    let current;
    const read = display.projectionAdapter(() => current, { hiddenTurns, hiddenSteps });
    for (const input of [undefined,null,{}, {turns:7}, {steps:3}, {turns:6,steps:10}, undefined]) {
      current = key === 'turnOutline' && input?.turns ? Array.from({length:input.turns}, (_, turn) => ({turn})) : input;
      const expected = key === 'turnOutline' && Array.isArray(current) ? current.filter(v => !hiddenTurns.includes(v.turn))
        : key === 'sessionStats' && input ? { ...input, ...(input.turns === undefined ? {} : { turns: input.turns - 2 }),
          ...(input.steps === undefined ? {} : { steps: Math.max(0, input.steps - hiddenSteps) }) } : current;
      const actual = read(key);
      assert.deepEqual(actual, expected);
      assert.equal(actual, read(key));
    }
  }
});
