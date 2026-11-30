// 端约定：每个模拟端/展示端能承担的工作，以及目标与端之间的绑定。
//
// targets.<id>：
//   rollback     可回退的合成模型状态长度（0 表示不能回看）
//   buffer       可保存的状态边界条数（0 表示不能保存边界）
//   conservative 能否在获得前瞻保证后按已证状态推进
//   optimistic   能否先试算并把尚可能变的动作隔离起来
//   show         该目标只是展示端（不驱动模拟模型）
//
// 没有匹配到任何端约定的独立端，按最保守的只读约定处理：
// 不回退、不存边界、不试算，只接收已对外显示的凭据。

export class TargetError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'TargetError';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new TargetError(code, detail);
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

function readonlyTarget(id) {
  return {
    id,
    readonly: true,
    rollback: 0,
    buffer: 0,
    conservative: false,
    optimistic: false,
    show: true,
    canPreview: false,
    canRevise: false,
    canSaveBoundary: false,
    canWaitForProof: false,
  };
}

function makeTarget(id, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('bad_target', `目标 ${id} 必须是对象`);
  }
  const rollback = raw.rollback ?? 0;
  const buffer = raw.buffer ?? 0;
  if (!isCount(rollback)) fail('bad_target', `目标 ${id} 的 rollback 必须是非负整数`);
  if (!isCount(buffer)) fail('bad_target', `目标 ${id} 的 buffer 必须是非负整数`);
  for (const flag of ['conservative', 'optimistic', 'show']) {
    if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') {
      fail('bad_target', `目标 ${id} 的 ${flag} 必须是布尔值`);
    }
  }
  return {
    id,
    readonly: false,
    rollback,
    buffer,
    conservative: Boolean(raw.conservative),
    optimistic: Boolean(raw.optimistic),
    show: Boolean(raw.show),
    canPreview: Boolean(raw.optimistic) && rollback > 0,
    canRevise: rollback > 0,
    canSaveBoundary: buffer > 0,
    canWaitForProof: Boolean(raw.conservative),
  };
}

export function normalizeRecords(records) {
  if (!records || typeof records !== 'object' || Array.isArray(records)) {
    fail('bad_records', '记录必须是对象');
  }
  const rawTargets = records.targets;
  if (!rawTargets || typeof rawTargets !== 'object' || Array.isArray(rawTargets)) {
    fail('bad_targets', '记录缺少 targets 对象');
  }
  if (Object.keys(rawTargets).length === 0) fail('bad_targets', 'targets 不能为空');

  const targets = [];
  for (const [id, raw] of Object.entries(rawTargets)) {
    if (typeof id !== 'string' || !id) fail('bad_target', '目标名必须是非空字符串');
    targets.push(makeTarget(id, raw));
  }
  if (targets.some(target => target.readonly)) {
    fail('bad_target', 'targets 中的目标不能声明 readonly');
  }

  const mustReportBy = records.clock?.mustReportBy;
  if (!isCount(mustReportBy)) fail('bad_clock', 'clock.mustReportBy 必须是非负整数');

  const links = records.links ?? {};
  if (typeof links !== 'object' || Array.isArray(links)) fail('bad_links', 'links 必须是对象');
  for (const [key, value] of Object.entries(links)) {
    if (!isCount(value)) fail('bad_links', `links.${key} 必须是非负整数`);
  }

  if (records.bindings !== undefined) {
    if (!records.bindings || typeof records.bindings !== 'object' || Array.isArray(records.bindings)) {
      fail('bad_bindings', 'bindings 必须是对象');
    }
    for (const [device, targetId] of Object.entries(records.bindings)) {
      if (typeof targetId !== 'string' || !rawTargets[targetId]) {
        fail('bad_bindings', `bindings.${device} 指向不存在的目标 ${JSON.stringify(targetId)}`);
      }
    }
  }

  if (!Array.isArray(records.events)) fail('bad_events', 'events 必须是数组');

  return {
    targets,
    targetsById: new Map(targets.map(target => [target.id, target])),
    bindings: records.bindings ?? null,
    mustReportBy,
    links,
    events: records.events,
  };
}

export function resolveBindings(program, normalized, options = {}) {
  const { targets, targetsById } = normalized;
  const overrides = options.bindings ?? normalized.bindings;
  const assignment = new Map();
  const warnings = [];

  const acting = targets.filter(target => !target.show && (target.conservative || target.optimistic));

  for (const model of program.models) {
    const device = model.device;

    if (overrides && Object.prototype.hasOwnProperty.call(overrides, device)) {
      const target = targetsById.get(overrides[device]);
      if (!target) fail('bad_bindings', `端 ${device} 绑定了不存在的目标 ${overrides[device]}`);
      assignment.set(device, target);
      continue;
    }

    const exact = targets.find(target => !target.show && target.id === device);
    if (exact) {
      assignment.set(device, exact);
      continue;
    }

    if (model.kind === 'sends' || model.kind === 'independent') {
      if (acting.length === 1) {
        assignment.set(device, acting[0]);
        continue;
      }
      if (acting.length > 1) {
        assignment.set(device, acting[0]);
        warnings.push({
          code: 'ambiguous_target',
          device,
          detail: `端 ${device} 未显式绑定，且有 ${acting.length} 个可驱动目标；暂按 ${acting[0].id} 处理`,
        });
        continue;
      }
    }

    const fallback = readonlyTarget(device);
    assignment.set(device, fallback);
    warnings.push({
      code: 'readonly_fallback',
      device,
      detail: `端 ${device} 没有可驱动目标，按只读约定处理：不回退、不存边界、不试算`,
    });
  }

  // 绑定到不存在模型的设备：只用于执行日志中的未知端，按只读处理，不阻止其余端。
  const known = new Set(program.models.map(model => model.device));
  for (const device of Object.keys(overrides ?? {})) {
    if (!known.has(device)) {
      warnings.push({
        code: 'unbound_device',
        device,
        detail: `绑定中的端 ${device} 不属于规程的任何模型`,
      });
    }
  }

  return { assignment, warnings, acting };
}

// 执行期按设备取约定；日志里出现规程之外的端时，沿用只读约定。
export function targetForDevice(bindings, device) {
  const target = bindings.assignment.get(device);
  if (target) return target;
  return readonlyTarget(device);
}
