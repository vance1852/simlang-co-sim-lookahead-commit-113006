// 边界语义：前瞻严格不等、边界保存、撤销、无可回看端、截止时刻。

import test from 'node:test';
import assert from 'node:assert/strict';

import { prepare, execute } from './src/index.mjs';
import { boot, deliver, status, publishedCredentials, trace } from './src/runtime.mjs';
import { normalizeRecord } from './src/records.mjs';

const source = `model lift sends reached to load delay >= 2;
model load sends settled to lift delay >= 1;
publish after settled; irreversible publish;
model note independent;
`;

const base = {
  clock: { mustReportBy: 11 },
  links: { 'lift-load': 2, 'load-lift': 1 },
  events: [],
};

function built(targets, events, options = {}) {
  return prepare({ source, records: { ...base, targets, events }, ...options });
}

test('horizon 是“严格早于”：相等时刻仍可能有更早事件', () => {
  const prepared = built({ desk: { rollback: 1, buffer: 1, conservative: true, optimistic: true } }, [
    { device: 'note', kind: 'horizon', at: 7, received: 7, run: 'r1' },
    { device: 'note', kind: 'published', at: 7, received: 8, run: 'r1', name: 'settled', payload: 'r7' },
  ]);
  const { session } = execute(prepared);
  // at == horizon 的时刻不被证明完备，因此发布被压住。
  assert.equal(publishedCredentials(session).length, 0);
  const found = trace(session, 'settled');
  assert.equal(found.committed, false);
});

test('同等数值的多次 horizon 不合并，各自可追查', () => {
  const prepared = built({ desk: { rollback: 1, buffer: 1, conservative: true, optimistic: true } }, [
    { device: 'load', kind: 'horizon', at: 10, received: 9, run: 'r1' },
    { device: 'load', kind: 'horizon', at: 10, received: 10, run: 'r1' },
  ]);
  const { session } = execute(prepared);
  const found = trace(session, 'unused');
  assert.equal(found.horizonPromises.length, 2);
  assert.deepEqual(found.horizonPromises.map(item => item.promises), [10, 10]);
});

test('依赖区间获证后，隔离中的试算转为可复用状态', () => {
  const prepared = built({ desk: { rollback: 2, buffer: 2, conservative: true, optimistic: true } }, [
    { device: 'load', kind: 'preview', at: 8, dependsThrough: 7, run: 'r1' },
    { device: 'load', kind: 'horizon', at: 10, received: 10, run: 'r1' },
  ]);
  const { session } = execute(prepared);
  const preview = status(session).previews[0];
  assert.equal(preview.proven, true);
  assert.equal(preview.revoked, false);
});

test('无回看能力的端不得消费试算，只核对已对外显示的凭据', () => {
  const prepared = built({
    desk: { rollback: 0, buffer: 0, conservative: true, optimistic: false },
  }, [
    { device: 'load', kind: 'preview', at: 8, dependsThrough: 7, run: 'r1' },
  ], { bindings: { load: 'desk', lift: 'desk', note: 'desk' } });
  const { session } = execute(prepared);
  const outcome = session.log.find(item => item.kind === 'preview_forbidden');
  assert.ok(outcome);
  assert.equal(status(session).previews.length, 0);
});

test('撤销未显示的试算会收回其状态边界；撤销已显示结果被拒绝', () => {
  const prepared = built({ desk: { rollback: 2, buffer: 2, conservative: true, optimistic: true } }, [
    { device: 'load', kind: 'preview', at: 8, dependsThrough: 7, run: 'r1' },
    { device: 'load', kind: 'withdraw', at: 8, received: 9, name: 'preview:load@8', run: 'r1', target: 'preview' },
    { device: 'load', kind: 'horizon', at: 10, received: 10, run: 'r1' },
    { device: 'load', kind: 'withdraw', at: 6, received: 11, name: 'settled', run: 'r1', target: 'published' },
  ]);
  const { session } = execute(prepared);
  const found = session.log.filter(item => item.kind.startsWith('withdraw'));
  assert.ok(found.some(item => item.kind === 'withdraw'));
  assert.ok(found.some(item => item.kind === 'withdraw_refused'));
  // 试算撤回后，即便前瞻到达也不再转为已证。
  const preview = status(session).previews[0];
  assert.equal(preview.revoked, true);
  assert.equal(preview.proven, false);
});

test('被压住的发布在截止时刻前由前瞻证明提交，可追查是否按时', () => {
  const prepared = built({ desk: { rollback: 4, buffer: 4, conservative: true, optimistic: true } }, [
    { device: 'load', kind: 'published', at: 4, received: 5, run: 'r1', name: 'settled', payload: 'settled@4' },
    { device: 'load', kind: 'horizon', at: 8, received: 9, run: 'r1' },
  ]);
  const { session } = execute(prepared);
  assert.deepEqual(publishedCredentials(session), ['settled@4']);
  const found = trace(session, 'settled');
  assert.equal(found.committed, true);
  assert.equal(found.publishedAt, 4);
  assert.equal(found.withinDeadline, true);
  assert.equal(found.run, 'r1');
});

test('换一份业务记录不会沿用旧凭据', () => {
  const first = built({ desk: { rollback: 4, buffer: 4, conservative: true, optimistic: true } }, [
    { device: 'note', kind: 'published', at: 3, received: 3, run: 'a1', name: 'note-result', payload: 'a3' },
  ]);
  const second = built({ desk: { rollback: 2, buffer: 2, conservative: true, optimistic: false } }, [
    { device: 'note', kind: 'published', at: 5, received: 5, run: 'a2', name: 'note-result', payload: 'a5' },
  ]);
  const a = execute(first).session;
  const b = execute(second).session;
  assert.deepEqual(publishedCredentials(a), ['a3']);
  assert.deepEqual(publishedCredentials(b), ['a5']);
  assert.equal(trace(a, 'note-result').run, 'a1');
  assert.equal(trace(b, 'note-result').run, 'a2');
});

test('开演前已有的对外凭据只核对，不被新的发布改写', () => {
  const prepared = built({ desk: { rollback: 4, buffer: 4, conservative: true, optimistic: true } }, [
    { device: 'note', kind: 'horizon', at: 10, received: 4, run: 'r1' },
    { device: 'note', kind: 'published', at: 4, received: 5, run: 'r1', name: 'settled', payload: 'other' },
  ]);
  const session = boot({
    compilation: prepared.compilation,
    credentials: [{ name: 'settled', payload: 'settled@2', at: 2 }],
  });
  deliver(session, normalizeRecord(prepared.normalized.events[0], 0));
  const outcome = deliver(session, normalizeRecord(prepared.normalized.events[1], 1));
  assert.equal(outcome.outcome, 'publish_conflict');
  // 开演前的凭据既不在本端发布日志里，也不会被改写。
  assert.deepEqual(publishedCredentials(session), []);
  assert.equal(status(session).external.length, 1);
  assert.equal(status(session).external[0].payload, 'settled@2');
});
