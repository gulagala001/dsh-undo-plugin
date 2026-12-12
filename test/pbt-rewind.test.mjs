import test from 'node:test';
import assert from 'node:assert/strict';
import { expandedRanges, inputBoundaries, rangeMembership } from '../src/boundary.mjs';
import { hidden, mergeRanges } from '../src/conversation.mjs';
import { createConfirmation } from '../src/client/confirmation.mjs';
import { hiddenNode, visibleGroup, visibilityIndex } from '../src/client/visibility.mjs';
import { readNativeSession } from '../src/session-read.mjs';
import { tracksWorkspaceTool } from '../src/tool-tracking.mjs';

// 85b0f256, 775885ac. Durable event IDs are integers. An anchor can lie
// between two adjacent integer ranges and must not be rounded into either.
test('hidden history, lookup indexes and rendered members agree for overlapping and unsorted intervals', () => {
  const intervals = [];
  for (let start = 0; start <= 6; start++) for (let end = start; end <= 6; end++) intervals.push({ start, end });
  for (const a of intervals) for (const b of intervals) {
    const ranges = [a, b, { start: 4, end: 4 }], before = structuredClone(ranges);
    const contains = rangeMembership(ranges), merged = mergeRanges(ranges);
    assert.deepEqual(mergeRanges(merged), merged);
    const state = { hiddenRanges: ranges, hiddenTurns: [9] }, index = visibilityIndex(state);
    const nodes = new Map(), expected = [];
    for (let value = -1; value <= 7; value += .5) {
      const match = hidden(ranges, value);
      assert.equal(contains(value), match);
      if (Number.isInteger(value)) assert.equal(hidden(merged, value), match);
      const node = { anchorSeq: value };
      nodes.set(value, node);
      if (!match) expected.push(value);
      assert.equal(hiddenNode(node, state, index), match);
    }
    assert(hiddenNode({ location: { kind: 'turn', turn: { turn: 9 } } }, state, index));
    assert(hiddenNode({ location: { kind: 'step', step: { start: { seq: a.end } } } }, state, index));
    const group = { members: [...nodes.keys()].map(key => ({ key })) };
    const view = visibleGroup(group, nodes, state, index);
    assert.deepEqual(view?.members.map(item => item.key) ?? [], expected);
    assert.deepEqual(ranges, before);
  }
});

// 775885ac. A delayed first-step marker must not drag previously emitted
// output into the selected input's prologue.
test('old history ranges expand to the admission but never across a prior reply or human message', () => {
  for (const type of [null, 'assistant/message', 'assistant/live-chunk', 'tool/call', 'tool/result', 'step/end', 'turn/end']) {
    for (let count = 0; count <= 9; count++) {
      const events = [], add = (type, data = {}) => events.push({ type, seq: events.length, data });
      add('turn/start');
      if (type) add(type);
      const step = events.length;
      add('step/start', { step: 1 });
      for (let i = 0; i < count; i++) add('user/message', { source: { kind: 'plugin:state' } });
      const first = events.length;
      add('user/message', { source: { kind: 'user' } });
      add('user/message', { source: { kind: 'user' } });
      const cuts = inputBoundaries(events), ranges = [{ start: first, end: first + 1 }];
      assert.equal(cuts.get(first), type ? step : 0);
      assert.equal(cuts.get(first + 1), first + 1);
      const expanded = expandedRanges(events, ranges);
      assert.equal(expanded[0].start, cuts.get(first));
      assert.equal(ranges[0].start, first);
      assert.deepEqual(expandedRanges(events, expanded), expanded);
    }
  }
});

// 10798d93, ffa6bc5b. Synchronous subscribers may switch a conversation
// before the original preview call has even returned its attempt token.
test('only the current attempt accepts a preview or commit under all late receipt orders', () => {
  for (const reenter of [false, true]) for (const canApply of [false, true]) for (const late of ['close', 'fail', 'reviewed']) {
    const control = createConfirmation();
    let current;
    const switchTarget = () => { unsubscribe(); current = control.preview({ seq: 2 }); };
    const unsubscribe = control.subscribe(() => { if (reenter) switchTarget(); });
    const old = control.preview({ seq: 1 });
    if (!reenter) switchTarget();
    control[late](old, { canApply: true });
    assert.equal(control.read(), current);
    control.reviewed(current, { canApply });
    const accepted = control.apply();
    assert.equal(Boolean(accepted), canApply);
    assert.equal(control.apply(), undefined);
    if (accepted) assert.equal(accepted.target.seq, 2);
    control.reset(); control.fail(accepted, 'late');
    assert.equal(control.read().phase, 'closed');
  }
});

// 4af9e053. Cancellation, invalid observations, and successful cold reads
// all release exactly the one acquired native lease.
test('a native observation is released once for every validation and cancellation path', async () => {
  for (let mask = 0; mask < 16; mask++) {
    let reads = 0, disposed = 0;
    const ac = new AbortController();
    if (mask & 1) ac.abort();
    const ctx = { sessionQuery: { async observeSession() {
      reads++;
      if (mask & 2) ac.abort();
      return { header: { id: mask & 4 ? 'other' : 's' }, events: mask & 8 ? null : [], [Symbol.dispose]() { disposed++; } };
    } } };
    const result = readNativeSession(ctx, 's', ac.signal);
    if (mask) await assert.rejects(result);
    else assert.deepEqual((await result).events, []);
    assert.equal(reads, mask & 1 ? 0 : 1);
    assert.equal(disposed, reads);
  }
});

// ef48a9ff, 416ab4fb. Backup admission depends on the active declaration,
// not just the apparent tool name or a previous REPL cell.
test('workspace independence is restricted to the resolved tool and a single literal call', () => {
  for (const programFormat of ['function-body', 'repl']) for (const independent of [true, false]) {
    const agent = { ctx: { get: () => ({ programFormat }) } };
    const tools = { get: name => ({ name, [Symbol.for('dsh-rewind-plus.workspace-independent')]: independent }) };
    for (const key of ['team_task_create', 'team_task_update', 'read']) {
      assert.equal(tracksWorkspaceTool({ agent, name: key }, tools), !independent);
      for (const code of ['await tools.' + key + '({a:"b"})', 'console.log(await tools.' + key + '({}))']) {
        const exec = { agent, name: 'run_code', arguments: { code } };
        assert.equal(tracksWorkspaceTool(exec, tools), !independent || programFormat === 'repl');
        assert.equal(tracksWorkspaceTool({ ...exec, arguments: { code: code + '; second()' } }, tools), true);
      }
    }
  }
});
