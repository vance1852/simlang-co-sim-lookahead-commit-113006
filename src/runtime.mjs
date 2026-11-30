// 本地协同执行：按实到顺序处理记录，生成可追查的模拟状态。
//
// 关键规则：
//   1. 记录数组顺序就是到达顺序。更晚发生的事件先到时，不得结发布：
//      即使已经算出了更新的状态，也先压住，等到前瞻保证把更早的事件
//      证明完备后再正式提交。
//   2. 已对外显示的正式结果永不改写；之后到达的记录只能记为冲突。
//   3. 试算（preview）只依赖到 dependsThrough 为止的状态；依赖区间尚未
//      获证时先隔离，获证后再采用；超出回退长度则明确标为撤销。
//   4. “当前没有待处理事件”（pending 为空）与“已获证不会再有更早事件”
//      （watermark 的具体数值）分开报告，二者不等价。
//   5. 无回看能力的端（rollback=0）不得消费尚可能撤回的试算；它只接收
//      并核对已对外显示的凭据。

import { normalizeRecordList } from './records.mjs';
import { targetForDevice } from './targets.mjs';

export class ExecuteError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'ExecuteError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new ExecuteError(code, detail);
}

const MAX_STEPS = 1_000_000;

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

// boot 的可选字段：
//   credentials   已对外显示的凭据（{name, payload}），开演前先登记，之后只核对
//   startAt       本端开始处理的时刻，默认 0
export function boot({ compilation, targetId = null, credentials = [], startAt = 0 }) {
  if (!compilation) throw new TypeError('boot 需要一次编译结果');
  const clock = compilation.clock ?? compilation.records?.mustReportBy;
  if (!isCount(clock)) fail('bad_clock', '记录缺少合法的 clock.mustReportBy');
  if (!isCount(startAt)) fail('bad_start', 'startAt 必须是非负整数');

  const session = new SessionState(compilation, targetId, startAt);
  for (const credential of credentials) {
    const entry = normalizeCredential(credential);
    session.external.set(entry.name, entry);
    session.log.push({
      seq: session.nextSeq(),
      at: entry.at,
      kind: 'credential',
      name: entry.name,
      payload: entry.payload,
      detail: '开演前已对外显示的凭据，按原样核对',
    });
  }
  return session;
}

function normalizeCredential(credential) {
  if (!credential || typeof credential !== 'object') throw new TypeError('凭据必须是对象');
  const { name, payload } = credential;
  if (typeof name !== 'string' || !name) throw new TypeError('凭据缺少 name');
  if (typeof payload !== 'string') throw new TypeError('凭据缺少 payload');
  return {
    name,
    payload,
    at: isCount(credential.at) ? credential.at : 0,
    received: isCount(credential.received) ? credential.received : 0,
  };
}

class SessionState {
  constructor(compilation, targetId, startAt) {
    this.compilation = compilation;
    this.targetId = targetId;
    this.clock = startAt;
    this.run = null;

    this.delivered = [];
    this.arrival = [];
    this.horizons = new Map();    // device -> [{at, received, index}]
    this.messages = new Map();    // device -> Map(name -> {record, adopted})
    this.previews = new Map();    // name -> {record, boundary, proven, revoked}
    this.boundaries = [];
    this.external = new Map();    // name -> 已对外显示的凭据
    this.publicationLog = [];
    this.held = new Map();        // name -> 因缺少前瞻证明而压住的发布
    this.decidedHorizons = [];    // 已处理完的进度承诺
    this.decidedMessages = new Map(); // name -> 已处理完的实际消息
    this.log = [];
    this.seq = 0;
    this.steps = 0;
  }

  nextSeq() {
    this.seq += 1;
    return this.seq;
  }

  note(kind, fields) {
    this.log.push({ seq: this.nextSeq(), at: this.clock, kind, ...fields });
  }

  watermarkFor(device) {
    let watermark = null;
    for (const entry of this.horizons.get(device) ?? []) {
      if (watermark === null || entry.at > watermark) watermark = entry.at;
    }
    return watermark;
  }
}

// 单步投递一条记录（原始对象或已规范化的记录）。返回本次的处理结论。
export function deliver(session, rawOrRecord) {
  session.steps += 1;
  if (session.steps > MAX_STEPS) fail('too_many_steps', '投递步数超出上限');

  let record = rawOrRecord?.raw && isCount(rawOrRecord.index)
    ? rawOrRecord
    : normalizeRecordList([rawOrRecord])[0];

  // 发布记录只引用信号；记录里没写 name 时，若规程只有一条发布就用它。
  // 没写 payload 时，按合成约定由记录本身确定凭据，之后不许改。
  if (record.kind === 'published') {
    const publications = session.compilation.publications;
    const name = record.name ?? (publications.length === 1
      ? publications[0].signal
      : `${record.device}@${record.at}`);
    const payload = record.payload ?? `${name}@${record.at}`;
    if (name !== record.name || payload !== record.payload) {
      record = { ...record, name, payload };
    }
  }

  if (session.run === null && record.run !== null) session.run = record.run;
  if (record.run !== null && session.run !== null && record.run !== session.run) {
    fail('run_mismatch', `记录运行编号 ${record.run} 与本次协同运行 ${session.run} 不一致`);
  }

  const target = targetForDevice(session.compilation.bindings, record.device);
  session.clock = Math.max(session.clock, record.received);

  switch (record.kind) {
    case 'horizon':
      return onHorizon(session, record);
    case 'message':
      return onMessage(session, record, target);
    case 'preview':
      return onPreview(session, record, target);
    case 'withdraw':
      return onWithdraw(session, record);
    case 'published':
      return onPublished(session, record);
    default:
      fail('bad_kind', `不支持的记录种类：${record.kind}`);
  }
}

function registerArrival(session, record) {
  session.arrival.push({ at: record.at, device: record.device, index: record.index, kind: record.kind });
  session.arrival.sort((a, b) => a.at - b.at || a.index - b.index);
}

// 已获证完备：horizon h 保证“不会再有严格早于 h 的消息”，
// 因此 t < h 的 t 是完备的。
function provenBy(t, watermark) {
  return watermark !== null && t < watermark;
}

function onHorizon(session, record) {
  registerArrival(session, record);
  const list = session.horizons.get(record.device) ?? [];
  list.push({ at: record.at, received: record.received, index: record.index });
  session.horizons.set(record.device, list);
  session.delivered.push(record);

  const watermark = session.watermarkFor(record.device);
  // 先记下这次承诺，再回头采用隔离中的消息、试算并重试压住的发布。
  session.decidedHorizons.push({
    device: record.device,
    at: record.at,
    received: record.received,
    index: record.index,
  });
  const adopted = adoptLateMessages(session, record.device);
  const provenPreviews = settlePreviews(session);
  const settled = settleHeld(session);

  session.note('horizon', {
    device: record.device,
    horizon: record.at,
    watermark,
    provenAtMost: watermark === null ? null : watermark - 1,
    adoptedLate: adopted.map(item => item.name),
    provenPreviews: provenPreviews.map(item => item.name),
    settled: settled.map(item => item.name),
  });
  return {
    outcome: 'horizon',
    device: record.device,
    watermark,
    provenStrictlyEarlierThan: watermark,
    adoptedLate: adopted,
    provenPreviews,
    settled,
    clock: session.clock,
  };
}

// 前瞻到达后，之前被隔离的消息若已获证完备，即可采用。
function adoptLateMessages(session, device) {
  const watermark = session.watermarkFor(device);
  const adopted = [];
  const map = session.messages.get(device);
  if (!map) return adopted;
  for (const [name, state] of map) {
    if (state.adopted) continue;
    if (!provenBy(state.record.at, watermark)) continue;
    if (!dependenciesProven(session, state.record)) continue;
    state.adopted = true;
    adopted.push({ name, at: state.record.at, received: state.record.received });
    session.decidedMessages.set(name, decidedMessageOf(state.record));
    session.note('message_adopted_late', {
      device,
      name,
      at: state.record.at,
      received: state.record.received,
      watermark,
    });
  }
  return adopted;
}

function dependenciesProven(session, record) {
  for (const dep of record.dependencies) {
    const preview = session.previews.get(dep);
    if (!preview || !preview.proven) return false;
  }
  return true;
}

// 实际消息的索引条目：到提交那一刻已经处理完的记录。
function decidedMessageOf(record) {
  return {
    name: record.name,
    device: record.device,
    at: record.at,
    received: record.received,
    run: record.run,
    record: record.index,
  };
}

function onMessage(session, record, target) {
  registerArrival(session, record);
  const map = session.messages.get(record.device) ?? new Map();
  const prior = map.get(record.name);
  if (prior) {
    session.delivered.push(record);
    session.note('duplicate_message', {
      device: record.device, name: record.name, at: record.at, received: record.received,
    });
    return {
      outcome: 'duplicate_message',
      device: record.device,
      name: record.name,
      at: record.at,
      received: record.received,
      keptAt: prior.record.at,
      clock: session.clock,
    };
  }
  const state = { record, adopted: false };
  map.set(record.name, state);
  session.messages.set(record.device, map);
  session.delivered.push(record);
  session.decidedMessages.set(record.name, decidedMessageOf(record));

  const watermark = session.watermarkFor(record.device);
  const proven = provenBy(record.at, watermark) && dependenciesProven(session, record);

  if (!proven) {
    const pending = unprovenEarlierThan(session, record.at);
    session.note('message_quarantined', {
      device: record.device, name: record.name, at: record.at,
      received: record.received, pending, watermark,
    });
    return {
      outcome: 'message_quarantined',
      device: record.device,
      name: record.name,
      at: record.at,
      received: record.received,
      pending,
      watermark,
      proven: false,
      target: target.id,
      clock: session.clock,
    };
  }

  state.adopted = true;
  session.note('message_adopted', {
    device: record.device, name: record.name, at: record.at, received: record.received, watermark,
  });
  return {
    outcome: 'message_adopted',
    device: record.device,
    name: record.name,
    at: record.at,
    received: record.received,
    watermark,
    proven: true,
    target: target.id,
    clock: session.clock,
  };
}

// 尚未获证、且严格早于 limit 的发生时刻（horizon 本身不是事件）。
function unprovenEarlierThan(session, limit) {
  const result = [];
  const seen = new Set();
  for (const entry of session.arrival) {
    if (entry.kind === 'horizon') continue;
    if (entry.at >= limit) continue;
    if (provenBy(entry.at, session.watermarkFor(entry.device))) continue;
    const key = `${entry.device}#${entry.at}#${entry.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ at: entry.at, device: entry.device, index: entry.index, kind: entry.kind });
  }
  return result;
}

function onPreview(session, record, target) {
  registerArrival(session, record);
  const watermark = session.watermarkFor(record.device);

  // 无回看、无隔离能力的端不得消费试算；它只核对已对外显示的凭据。
  if (!target.canPreview && !target.canRevise) {
    session.delivered.push(record);
    session.note('preview_forbidden', {
      device: record.device, name: record.name, target: target.id,
      reason: '端没有回看能力，不能消费可能撤回的试算',
    });
    return {
      outcome: 'preview_forbidden',
      device: record.device,
      name: record.name,
      target: target.id,
      detail: `端 ${target.id} 不能回看，只接收已对外显示的凭据`,
      clock: session.clock,
    };
  }

  if (!target.optimistic && !target.canPreview && target.canRevise) {
    // 有回看但明确不允许试算：只能等证明，不能先算。
    if (!provenBy(record.dependsThrough, watermark)) {
      session.delivered.push(record);
      session.note('preview_forbidden', {
        device: record.device, name: record.name, target: target.id,
        reason: '端约定不允许试算，且依赖区间尚未获证',
      });
      return {
        outcome: 'preview_forbidden',
        device: record.device,
        name: record.name,
        target: target.id,
        detail: `端 ${target.id} 不试算，且依赖区间尚未获证`,
        clock: session.clock,
      };
    }
  }

  const proven = provenBy(record.dependsThrough, watermark);
  const pending = unprovenEarlierThan(session, record.dependsThrough + 1);

  if (!proven) {
    // 依赖区间尚未获证。能保存状态边界的端可隔离，回头再改；
    // 不能保存边界的端必须拒绝，绝不把可能撤回的结果泄漏出去。
    if (!target.canSaveBoundary) {
      session.delivered.push(record);
      session.note('preview_rejected', {
        device: record.device, name: record.name, dependsThrough: record.dependsThrough,
        watermark, pending, target: target.id,
        reason: '端不能保存状态边界，且依赖区间尚未获证',
      });
      return {
        outcome: 'preview_rejected',
        device: record.device,
        name: record.name,
        dependsThrough: record.dependsThrough,
        watermark,
        pending,
        target: target.id,
        replayBound: 0,
        clock: session.clock,
      };
    }
    const boundary = {
      key: record.name,
      at: record.dependsThrough,
      device: record.device,
      preserved: Math.min(target.buffer, record.dependsThrough + 1),
      index: record.index,
    };
    session.boundaries.push(boundary);
    session.previews.set(record.name, { record, boundary, proven: false, revoked: false });
    session.delivered.push(record);
    session.note('preview_isolated', {
      device: record.device, name: record.name, dependsThrough: record.dependsThrough,
      watermark, pending, boundary: boundary.key, target: target.id,
    });
    return {
      outcome: 'preview_isolated',
      device: record.device,
      name: record.name,
      dependsThrough: record.dependsThrough,
      watermark,
      pending,
      boundary,
      target: target.id,
      clock: session.clock,
    };
  }

  const boundary = {
    key: record.name,
    at: record.dependsThrough,
    device: record.device,
    preserved: record.dependsThrough + 1,
    index: record.index,
  };
  session.boundaries.push(boundary);
  session.previews.set(record.name, { record, boundary, proven: true, revoked: false });
  session.delivered.push(record);
  session.note('preview_proven', {
    device: record.device, name: record.name, dependsThrough: record.dependsThrough,
    watermark, target: target.id,
  });
  return {
    outcome: 'preview_proven',
    device: record.device,
    name: record.name,
    dependsThrough: record.dependsThrough,
    watermark,
    boundary,
    target: target.id,
    clock: session.clock,
  };
}

function onWithdraw(session, record) {
  registerArrival(session, record);
  session.delivered.push(record);

  if (record.target === 'published' || record.target === 'publication') {
    session.note('withdraw_refused', {
      device: record.device, name: record.name, reason: '已对外显示的结果不能撤回',
    });
    return {
      outcome: 'withdraw_refused',
      device: record.device,
      name: record.name,
      detail: '对外显示过的结果不接受撤销',
      clock: session.clock,
    };
  }

  const preview = session.previews.get(record.name);
  if (!preview) {
    session.note('withdraw_noop', { device: record.device, name: record.name });
    return {
      outcome: 'withdraw_noop',
      device: record.device,
      name: record.name,
      detail: '没有对应的未显示试算',
      clock: session.clock,
    };
  }
  preview.revoked = true;
  preview.proven = false;
  session.note(preview.boundary.provenBefore ? 'withdraw_proven' : 'withdraw', {
    device: record.device, name: record.name, boundary: preview.boundary.key,
  });
  return {
    outcome: 'withdraw',
    device: record.device,
    name: record.name,
    boundary: preview.boundary.key,
    clock: session.clock,
  };
}

// 发布动作需要哪些端的前瞻证明。
function publicationRequirements(session, record) {
  const { program, publications } = session.compilation;
  const known = record.name === null ? null : publications.find(pub => pub.signal === record.name);
  const onlyPublication = publications.length === 1 ? publications[0] : null;
  const publication = known ?? (record.name === null ? onlyPublication : null);

  if (publication) {
    const devices = publication.producers
      .filter(entry => !entry.missing)
      .map(entry => entry.producers)
      .flat();
    const missing = publication.producers.filter(entry => entry.missing).map(entry => entry.signal);
    return {
      signal: publication.signal,
      devices: [...new Set(devices)],
      missingSignals: missing,
      source: 'program',
    };
  }

  // 未对应到规程发布：独立端可在自身前瞻下提交；有依赖的端需要依赖方
  // 的前瞻保证。
  const model = program.models.find(item => item.device === record.device);
  const extendsDependency = model?.kind === 'sends';
  return {
    signal: null,
    devices: extendsDependency ? [record.device] : [],
    missingSignals: [],
    source: extendsDependency ? 'device' : 'independent',
  };
}

function coverOf(session, record) {
  const requirement = publicationRequirements(session, record);
  const watermarks = {};
  let covered = requirement.missingSignals.length === 0;
  for (const device of requirement.devices) {
    const watermark = session.watermarkFor(device);
    watermarks[device] = watermark;
    if (!provenBy(record.at, watermark)) covered = false;
  }

  // 已经算出的试算若仍可能撤回，说明这段状态尚不完整：不能凭它结发布。
  const uncoveredPreviews = [];
  for (const [name, preview] of session.previews) {
    if (preview.proven || preview.revoked) continue;
    uncoveredPreviews.push({ name, dependsThrough: preview.record.dependsThrough });
  }
  if (uncoveredPreviews.length > 0) covered = false;

  return {
    covered,
    requirement,
    watermarks,
    missingSignals: requirement.missingSignals,
    uncoveredPreviews,
    pending: unprovenEarlierThan(session, record.at + 1),
  };
}

function onPublished(session, record) {
  registerArrival(session, record);

  // 永远不能改写已对外显示的结果：先核对凭据，再看是否具备结发布的条件。
  const existing = session.external.get(record.name);
  if (existing) {
    session.delivered.push(record);
    return commitPublication(session, record, { late: false });
  }

  // 更晚发生的记录先到时，即使已算出更新的状态，也不结发布；
  // 先把这条发布压住，等前瞻证明到达后再由 settleHeld 提交。
  const cover = coverOf(session, record);
  if (!cover.covered) {
    session.held.set(record.name, { record });
    session.note('publish_held', {
      device: record.device,
      name: record.name,
      at: record.at,
      received: record.received,
      watermarks: cover.watermarks,
      missingSignals: cover.missingSignals,
      uncovered: cover.uncoveredPreviews,
      pending: cover.pending,
    });
    return {
      outcome: 'publish_held',
      device: record.device,
      name: record.name,
      at: record.at,
      received: record.received,
      watermarks: cover.watermarks,
      missingSignals: cover.missingSignals,
      uncovered: cover.uncoveredPreviews,
      requirement: cover.requirement,
      pending: cover.pending,
      clock: session.clock,
    };
  }

  session.delivered.push(record);
  return commitPublication(session, record, { late: false });
}

function commitPublication(session, record, { late }) {
  const existing = session.external.get(record.name);
  if (existing) {
    if (existing.payload !== record.payload) {
      session.note('publish_conflict', {
        device: record.device, name: record.name,
        kept: existing.payload, ignored: record.payload, late,
      });
      return {
        outcome: 'publish_conflict',
        device: record.device,
        name: record.name,
        kept: existing.payload,
        ignored: record.payload,
        clock: session.clock,
      };
    }
    session.note('publish_confirm', {
      device: record.device, name: record.name, payload: record.payload, late,
    });
    return {
      outcome: 'publish_confirm',
      device: record.device,
      name: record.name,
      payload: record.payload,
      late,
      clock: session.clock,
    };
  }

  const evidence = provenanceFor(session, record);
  const entry = {
    name: record.name,
    payload: record.payload,
    at: record.at,
    received: record.received,
    late,
    evidence,
  };
  session.external.set(record.name, { ...entry, ...record });
  session.publicationLog.push(entry);
  session.held.delete(record.name);
  session.note('publish', {
    device: record.device, name: record.name, payload: record.payload,
    at: record.at, received: record.received, late,
  });
  return {
    outcome: 'publish',
    device: record.device,
    name: record.name,
    payload: record.payload,
    at: record.at,
    received: record.received,
    late,
    evidence,
    clock: session.clock,
  };
}

// 前瞻证明到达后，隔离中的试算若依赖区间已获证，即可转为可复用的状态。
function settlePreviews(session) {
  const proven = [];
  for (const [name, preview] of session.previews) {
    if (preview.proven || preview.revoked) continue;
    const watermark = session.watermarkFor(preview.record.device);
    if (!provenBy(preview.record.dependsThrough, watermark)) continue;
    preview.proven = true;
    proven.push({ name, dependsThrough: preview.record.dependsThrough });
    session.note('preview_proven_late', {
      device: preview.record.device,
      name,
      dependsThrough: preview.record.dependsThrough,
      watermark,
    });
  }
  return proven;
}

// 前瞻证明到达后，重试被压住的发布。
function settleHeld(session) {
  const settled = [];
  for (const [name, held] of session.held) {
    const cover = coverOf(session, held.record);
    if (!cover.covered) continue;
    session.delivered.push(held.record);
    session.held.delete(name);
    const outcome = commitPublication(session, held.record, { late: true });
    settled.push({ name, outcome: outcome.outcome, at: held.record.at });
  }
  return settled;
}

// 一条正式结果实际用到的记录：提交时已经处理完的进度承诺、实际消息
// 与独立运行编号。更晚才到达的记录即使回头改写了状态，也不属于这条结果。
function provenanceFor(session, record) {
  return {
    run: record.run ?? session.run,
    promises: session.decidedHorizons.map(entry => ({
      device: entry.device,
      horizon: entry.at,
      received: entry.received,
      record: entry.index,
    })),
    messages: [...session.decidedMessages.values()].map(entry => ({
      name: entry.name,
      device: entry.device,
      at: entry.at,
      received: entry.received,
      run: entry.run,
      record: entry.record,
    })),
    commit: { record: record.index, at: record.at, received: record.received },
  };
}

// 对照：当前状态、未决事项与已对外显示的凭据。
//   pending    -> “当前没有待处理事件”
//   watermark  -> “已获证不会再有更早事件”的具体数值
export function status(session) {
  const pending = session.arrival.filter(entry =>
    entry.kind !== 'horizon'
    && !provenBy(entry.at, session.watermarkFor(entry.device)));

  const watermarks = {};
  for (const [device] of session.horizons) watermarks[device] = session.watermarkFor(device);

  return {
    clock: session.clock,
    mustReportBy: session.compilation.clock,
    pending: pending.map(entry => ({ at: entry.at, device: entry.device, kind: entry.kind })),
    proven: pending.length === 0,
    watermarks,
    provenStrictlyEarlierThan: watermarks,
    held: [...session.held.values()].map(held => ({ name: held.record.name, at: held.record.at })),
    external: [...session.external.values()].map(entry => ({
      name: entry.name,
      payload: entry.payload,
      at: entry.at,
      received: entry.received,
    })),
    previews: [...session.previews.values()].map(preview => ({
      name: preview.boundary.key,
      proven: preview.proven,
      revoked: preview.revoked,
      dependsThrough: preview.record.dependsThrough,
      boundary: preview.boundary.key,
    })),
    messages: [...session.messages.values()].flatMap(map =>
      [...map.values()].map(state => ({
        name: state.record.name,
        device: state.record.device,
        at: state.record.at,
        received: state.record.received,
        adopted: state.adopted,
      }))),
    publishedAt: session.publicationLog.at(-1)?.at ?? null,
  };
}

// 已对外显示的凭据：只读，顺序按对外显示先后。
export function publishedCredentials(session) {
  return session.publicationLog.map(entry => entry.payload);
}

// 追查：一条正式结果 -> 进度承诺、实际消息与独立运行编号。
export function trace(session, signal) {
  const commit = session.publicationLog.find(entry => entry.name === signal) ?? null;
  const heldBack = session.held.get(signal);
  const existing = commit ?? (heldBack?.record ?? null);

  const messages = [];
  for (const [device, map] of session.messages) {
    for (const [name, state] of map) {
      messages.push({
        name,
        device,
        at: state.record.at,
        received: state.record.received,
        run: state.record.run,
        adopted: state.adopted,
        record: state.record.index,
      });
    }
  }

  const promises = [];
  for (const [device, list] of session.horizons) {
    for (const entry of list) {
      promises.push({
        device,
        promises: entry.at,
        completesStrictlyBefore: entry.at,
        received: entry.received,
        record: entry.index,
      });
    }
  }

  const run = existing?.run ?? session.run;
  const publishedAt = commit?.at ?? null;
  return {
    result: signal,
    committed: commit !== null,
    publishedAt,
    mustReportBy: session.compilation.clock,
    withinDeadline: publishedAt === null ? null : publishedAt <= session.compilation.clock,
    run,
    horizonPromises: promises,
    messages,
    evidence: commit?.evidence ?? null,
    timeline: session.log.map(item => ({
      seq: item.seq, at: item.at, kind: item.kind, name: item.name ?? null,
    })),
  };
}

// 执行完整份记录。压住的发布不视为中止：后续前瞻到达会把它提交。
export function run(session, events) {
  const plan = normalizeRecordList(events);
  const outcomes = [];
  for (const record of plan) {
    outcomes.push(deliver(session, record));
  }
  return {
    outcomes,
    held: [...session.held.values()].map(held => ({
      name: held.record.name, at: held.record.at,
    })),
    status: status(session),
  };
}

export function createSession(compilation, options) {
  return boot({ compilation, ...options });
}

// 便于测试：一条记录对应的一次投递结论。
export function lastOutcome(result) {
  return result.outcomes?.at(-1) ?? null;
}
