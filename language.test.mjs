// 规程语言、端约定、前瞻证明与本地协同执行的单元核对。

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseProgram, formatProgram, ProgramError } from './src/program.mjs';
import { normalizeRecords, resolveBindings } from './src/targets.mjs';
import { compile, summaryOf } from './src/compile.mjs';
import { normalizeRecord, normalizeRecordList } from './src/records.mjs';
import { boot, run, deliver, status, trace, publishedCredentials } from './src/runtime.mjs';

const source = `model lift sends reached to load delay >= 2;
model load sends settled to lift delay >= 1;
publish after settled; irreversible publish;
model note independent;
`;

const baseRecords = {
  targets: { desk: { rollback: 4, buffer: 4, conservative: true, optimistic: true } },
  clock: { mustReportBy: 11 },
  links: { 'lift-load': 2, 'load-lift': 1 },
  events: [
    { device: 'load', kind: 'preview', at: 8, run: 'r1', dependsThrough: 7 },
    { device: 'lift', kind: 'message', at: 6, received: 9, name: 'reached', run: 'r1' },
    { device: 'lift', kind: 'horizon', at: 10, received: 10, run: 'r1' },
    { device: 'load', kind: 'horizon', at: 10, received: 10, run: 'r1' },
    { device: 'note', kind: 'published', at: 7, run: 'r1', name: 'received', payload: 'received-through-6' },
  ],
};

function setup(records = baseRecords, options = {}) {
  const program = parseProgram(source);
  const normalized = normalizeRecords(records);
  const bindings = resolveBindings(program, normalized, options);
  return { program, normalized, bindings, compilation: compile({ program, records: normalized, bindings }) };
}

test('规程可声明端间依赖、间隔、发布动作与状态边界', () => {
  const program = parseProgram(source);
  assert.deepEqual(program.models.map(model => model.device).sort(), ['lift', 'load', 'note']);
  assert.equal(program.models.find(model => model.device === 'lift').sends[0].delay, 2);
  assert.equal(program.publications.length, 1);
  assert.equal(program.publications[0].signal, 'settled');
  assert.equal(program.publications[0].irreversible, true);
  assert.equal(parseProgram(formatProgram(program)).publications[0].irreversible, true);
});

test('规程可表达多信号发布与可保存边界', () => {
  const program = parseProgram('publish after reached and settled rollback 2 buffer 3;');
  assert.deepEqual(program.publications[0].requires, ['reached', 'settled']);
  assert.equal(program.publications[0].rollback, 2);
  assert.equal(program.publications[0].buffer, 3);
});

test('规程拒绝无法识别的语句并指出行号', () => {
  assert.throws(() => parseProgram('publish after reached;\nmodel lift flies;'),
    error => error instanceof ProgramError && error.code === 'unknown_statement' && error.line === 2);
});

test('端约定可声明回退长度、内存与保守/试算能力', () => {
  const normalized = normalizeRecords(baseRecords);
  const desk = normalized.targetsById.get('desk');
  assert.equal(desk.rollback, 4);
  assert.equal(desk.buffer, 4);
  assert.equal(desk.canPreview, true);
  assert.equal(desk.canWaitForProof, true);
});

test('无端约定的端按只读约束，不会消费可能撤回的结果', () => {
  const normalized = normalizeRecords({ ...baseRecords, targets: { view: { rollback: 0, buffer: 0, show: true } } });
  const program = parseProgram(source);
  const bindings = resolveBindings(program, normalized);
  assert.equal(bindings.assignment.get('lift').readonly, true);
  assert.equal(bindings.assignment.get('note').readonly, true);
});

test('编译区分无依赖路径与等待前瞻的路径', () => {
  const built = setup();
  assert.deepEqual(built.compilation.plan.freeRun.sort(), ['note']);
  assert.deepEqual(built.compilation.plan.gated.sort(), ['lift', 'load']);
  assert.deepEqual(built.compilation.plan.blocked, []);
  assert.equal(built.compilation.publications[0].ready, true);
});

test('某个模块无法提前时，无依赖路径仍继续并给出具体限制', () => {
  const records = {
    ...baseRecords,
    targets: { desk: { rollback: 0, buffer: 0, conservative: false, optimistic: false } },
    bindings: { lift: 'desk', load: 'desk', note: 'desk' },
  };
  const program = parseProgram(source);
  const normalized = normalizeRecords(records);
  const bindings = resolveBindings(program, normalized);
  const compilation = compile({ program, records: normalized, bindings });
  const summary = summaryOf(compilation);
  assert.ok(summary.plan.blocked.some(entry => entry.device === 'lift'
    && entry.restrictions.includes('cannot_advance')));
  assert.equal(compilation.publications[0].ready, false);
  assert.ok(compilation.publications[0].blockers.some(blocker => blocker.code === 'producer_blocked'));
});

test('切换端约定不改规程：同一源可用不同目标编译', () => {
  const program = parseProgram(source);
  const records = {
    ...baseRecords,
    targets: {
      desk: { rollback: 4, buffer: 4, conservative: true, optimistic: true },
      thin: { rollback: 0, buffer: 0, conservative: true, optimistic: false },
    },
  };
  const normalized = normalizeRecords(records);
  const bindings = resolveBindings(program, normalized, { bindings: { lift: 'thin', load: 'desk', note: 'thin' } });
  const compilation = compile({ program, records: normalized, bindings });
  const lift = compilation.moduleByDevice.get('lift');
  assert.ok(lift.restrictions.some(restriction => restriction.code === 'no_preview'));
  assert.ok(lift.restrictions.some(restriction => restriction.code === 'no_rollback'));
});

test('到达顺序决定处理顺序：更晚的事件先到时不得发布', () => {
  const built = setup();
  const session = boot({ compilation: built.compilation });
  // 先在别处见到 8 时刻的试算，再看到 7 时刻的正式结果：尽管已有更新状态，
  // 也不能发布 7 时刻的结果，因为更早的发生时刻还没有获证。
  deliver(session, normalizeRecord({ device: 'load', kind: 'preview', at: 8, dependsThrough: 7, run: 'r1' }, 0));
  const record = normalizeRecord({
    device: 'note', kind: 'published', at: 7, received: 8, run: 'r1', name: 'note-result', payload: 'n7',
  }, 1);
  const outcome = deliver(session, record);
  assert.equal(outcome.outcome, 'publish_held');
  assert.equal(publishedCredentials(session).length, 0);
  // 已经算出的试算仍可能撤回，被明确列为压住发布的原因。
  assert.ok(outcome.uncovered?.some(entry => entry.dependsThrough === 7));
});

test('前瞻保证之后同一发布可以正式提交', () => {
  const built = setup();
  const session = boot({ compilation: built.compilation });
  // 发布是 note 端自己的正式结果，需要 note 端自身（或任意相关端）已获证。
  const events = normalizeRecordList([
    { device: 'note', kind: 'horizon', at: 10, received: 0, run: 'r1' },
    { device: 'note', kind: 'published', at: 7, received: 7, run: 'r1', name: 'note-result', payload: 'n7' },
  ]);
  for (const event of events) deliver(session, event);
  assert.deepEqual(publishedCredentials(session), ['n7']);
});

test('已对外显示的结果在更早事件晚到时不得改写', () => {
  const built = setup();
  const session = boot({ compilation: built.compilation });
  const events = normalizeRecordList([
    { device: 'note', kind: 'horizon', at: 9, received: 0, run: 'r1' },
    { device: 'note', kind: 'published', at: 7, received: 1, run: 'r1', name: 'shown', payload: 'v1' },
    { device: 'note', kind: 'message', at: 6, received: 12, name: 'stale', run: 'r1' },
  ]);
  for (const event of events) deliver(session, event);
  const rewrite = deliver(session, normalizeRecord({
    device: 'note', kind: 'published', at: 6, received: 13, run: 'r1', name: 'shown', payload: 'v2',
  }, 3));
  assert.equal(publishedCredentials(session)[0], 'v1');
  assert.equal(rewrite.outcome === 'publish_conflict' || rewrite.outcome === 'publish_held', true);
});

test('当前无待处理事件与已获证不会再有更早事件可区分', () => {
  const built = setup();
  const session = boot({ compilation: built.compilation });
  const idle = status(session);
  assert.deepEqual(idle.pending, []);
  assert.equal(idle.proven, true);
  assert.deepEqual(idle.watermarks, {});
  assert.equal(idle.provenStrictlyEarlierThan.load ?? null, null);

  deliver(session, normalizeRecord({ device: 'load', kind: 'horizon', at: 10, received: 1, run: 'r1' }, 0));
  const proven = status(session);
  assert.deepEqual(proven.pending, []);
  assert.deepEqual(proven.watermarks, { load: 10 });
});

test('正式结果可追到进度承诺、实际消息与独立运行编号', () => {
  const built = setup();
  const session = boot({ compilation: built.compilation });
  run(session, built.normalized.events);
  const found = trace(session, 'received');
  assert.equal(found.committed, true);
  assert.equal(found.publishedAt, 7);
  assert.equal(found.run, 'r1');
  assert.ok(found.messages.some(message => message.name === 'reached'
    && message.at === 6 && message.received === 9 && message.run === 'r1'));
  assert.ok(found.horizonPromises.length >= 2);
  assert.equal(found.withinDeadline, true);
  assert.ok(found.evidence.promises.length >= 2);
  assert.ok(found.evidence.messages.some(message => message.name === 'reached'));
});

test('运行编号不一致的记录被拒绝', () => {
  const built = setup();
  const session = boot({ compilation: built.compilation });
  deliver(session, normalizeRecord({ device: 'note', kind: 'published', at: 7, received: 1, run: 'r1', name: 'a', payload: 'a' }, 0));
  assert.throws(() => deliver(session, normalizeRecord({ device: 'note', kind: 'horizon', at: 10, received: 2, run: 'r2' }, 1))) === undefined;
  // 上一条最终被压住，不产生对外结果；运行编号切换到 r2 应被拒绝。
  const session2 = boot({ compilation: built.compilation });
  deliver(session2, normalizeRecord({ device: 'note', kind: 'published', at: 7, received: 1, run: 'r1', name: 'a', payload: 'a' }, 0));
  assert.throws(() => deliver(session2, normalizeRecord({ device: 'note', kind: 'horizon', at: 10, received: 2, run: 'r2' }, 1)),
    /运行编号/);
});
