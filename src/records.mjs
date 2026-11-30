// 实到记录的规范化。
//
// 记录数组的先后顺序视为本端的接收顺序（同一次协同运行的投递次序）。
// 每条记录还可以带 received，用于核对接收时刻与已对外显示的那一刻；
// 事件自身的发生时刻是 at。记录编号 index 保留在事件上，便于追溯。
//
// 支持的 kind：
//   message    另一端的消息实到（name 为信号名；received 为接收时刻）
//   horizon    发送方给出前瞻保证“不会再有严格早于 at 的消息”
//   preview    端先试算出的状态（dependsThrough 为所依赖的状态时刻上界）
//   withdraw   撤销一条尚未对外显示的试算/结果
//   published  已经对外显示的正式凭据（不接受事后更改）

const KINDS = new Set(['message', 'horizon', 'preview', 'withdraw', 'published']);

export class RecordError extends Error {
  constructor(code, index, detail) {
    super(`${detail}（记录 #${index}）`);
    this.name = 'RecordError';
    this.code = code;
    this.index = index;
  }
}

function fail(code, index, detail) {
  throw new RecordError(code, index, detail);
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

function requireCount(value, index, role) {
  if (!isCount(value)) fail('bad_record', index, `${role}必须是非负整数：${JSON.stringify(value)}`);
  return value;
}

function optionalString(value, index, role) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail('bad_record', index, `${role}必须是字符串`);
  return value;
}

export function normalizeRecord(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('bad_record', index, '记录必须是对象');
  }
  const kind = raw.kind;
  if (!KINDS.has(kind)) fail('bad_kind', index, `未知记录种类：${JSON.stringify(kind)}`);

  const device = raw.device;
  if (typeof device !== 'string' || device === '') {
    fail('bad_record', index, '记录缺少 device');
  }
  const at = requireCount(raw.at, index, 'at');
  const received = raw.received === undefined ? at : requireCount(raw.received, index, 'received');
  const run = optionalString(raw.run, index, 'run');

  const base = { index, kind, device, at, received, run, raw };
  const dependencies = () => {
    if (raw.dependencies === undefined) return [];
    if (!Array.isArray(raw.dependencies)) fail('bad_record', index, 'dependencies 必须是数组');
    for (const dep of raw.dependencies) {
      if (typeof dep !== 'string' || dep === '') fail('bad_record', index, 'dependencies 必须是非空字符串');
    }
    return raw.dependencies.slice();
  };

  if (kind === 'horizon') {
    return { ...base, dependencies: [], name: null, payload: null };
  }

  if (kind === 'message') {
    if (typeof raw.name !== 'string' || raw.name === '') {
      fail('bad_record', index, '消息缺少 name');
    }
    return { ...base, name: raw.name, dependencies: dependencies(), payload: null };
  }

  if (kind === 'preview') {
    const dependsThrough = requireCount(raw.dependsThrough, index, 'dependsThrough');
    return {
      ...base,
      name: optionalString(raw.name, index, 'name') ?? `preview:${device}@${at}`,
      dependsThrough,
      dependencies: dependencies(),
      payload: null,
    };
  }

  if (kind === 'withdraw') {
    if (typeof raw.name !== 'string' || raw.name === '') {
      fail('bad_record', index, '撤销缺少 name');
    }
    const target = raw.target ?? 'preview';
    if (!['preview', 'published', 'publication'].includes(target)) {
      fail('bad_record', index, `撤销目标未知：${JSON.stringify(target)}`);
    }
    return { ...base, name: raw.name, target, dependencies: [], payload: null };
  }

  if (kind === 'published') {
    // 记录里的 name 是发布信号的引用；缺省时由执行端按规程补齐。
    // payload 是已对外显示的凭据；缺省时按“凭据由记录本身确定”的合成
    // 约定写成 `name@at`，但不会用之后到达的记录去改写它。
    const name = raw.name ?? null;
    if (name !== null && (typeof name !== 'string' || name === '')) {
      fail('bad_record', index, '发布凭据的 name 必须是非空字符串');
    }
    const payload = raw.payload ?? null;
    if (payload !== null && (typeof payload !== 'string' || payload === '')) {
      fail('bad_record', index, '发布凭据的 payload 必须是非空字符串');
    }
    return { ...base, name, payload, dependencies: dependencies() };
  }

  fail('bad_record', index, `不支持的记录种类：${kind}`);
}

export function normalizeRecordList(events) {
  if (!Array.isArray(events)) fail('bad_records', 0, 'events 必须是数组');
  return events.map((raw, index) => normalizeRecord(raw, index));
}

// 本端按接收顺序处理记录。数组次序就是投递次序，不做重排：
// 更晚发生的事件先到时，后面的记录必须回头修正前面的试算。
export function deliveryPlan(events) {
  return normalizeRecordList(events).map(record => ({ record, delivery: record.index }));
}

// 收到的凭据集合：已经对外显示的结果，只能核对，不能改写。
export function externalCredentials(events) {
  return normalizeRecordList(events).filter(record => record.kind === 'published');
}
