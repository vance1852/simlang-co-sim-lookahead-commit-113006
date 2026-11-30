// 跨端编译：把规程 + 端约定编译成每端可独立推进的执行计划。
//
// 编译不执行模拟，只决定：
//   - 哪些端没有依赖，可以先跑（freeRun）
//   - 哪些端必须等到足够的前瞻保证（gated）
//   - 哪些端连试算都做不了（blocked），以及具体的限制
//   - 每条发布动作需要哪些信号、哪些生产者端、哪些前瞻保证
//
// 一个端被限制，只拦截依赖它的那部分发布；无依赖路径继续编译。

function diag(level, code, detail, extra = {}) {
  return { level, code, detail, ...extra };
}

function producersOf(program) {
  const map = new Map();
  for (const model of program.models) {
    if (model.kind !== 'sends') continue;
    for (const send of model.sends) {
      const list = map.get(send.signal) ?? [];
      list.push({ device: model.device, to: send.to, delay: send.delay, line: send.line });
      map.set(send.signal, list);
    }
  }
  return map;
}

export function compile({ program, records, bindings }) {
  const producersOfSignal = producersOf(program);
  const devices = program.models.map(model => model.device);
  const diagnostics = [];
  const modules = [];
  const moduleByDevice = new Map();

  for (const model of program.models) {
    const target = bindings.assignment.get(model.device) ?? null;
    const outbound = model.kind === 'sends' ? model.sends : [];
    const inbound = [];
    for (const other of program.models) {
      if (other.device === model.device || other.kind !== 'sends') continue;
      for (const send of other.sends) {
        if (send.to === model.device) {
          inbound.push({ from: other.device, signal: send.signal, delay: send.delay, line: send.line });
        }
      }
    }

    const restrictions = [];
    let layer;

    if (!target) {
      layer = 'blocked';
      restrictions.push({
        code: 'no_target',
        detail: `端 ${model.device} 没有绑定任何端约定，不能推进`,
      });
    } else if (target.readonly) {
      if (model.kind === 'independent') {
        layer = 'none';
      } else {
        layer = 'blocked';
        restrictions.push({
          code: 'readonly_endpoint',
          detail: `端 ${model.device} 只有只读约定，不能推进受依赖约束的路径`,
        });
      }
    } else if (model.kind === 'independent' || inbound.length === 0) {
      // 没有端间依赖：不需要前瞻保证即可推进。
      layer = 'none';
    } else if (!target.conservative && !target.optimistic) {
      layer = 'blocked';
      restrictions.push({
        code: 'cannot_advance',
        detail: `端 ${model.device} 既不接受前瞻等待，也不能试算，不能越过依赖推进`,
      });
    } else {
      layer = 'full';
      if (!target.canWaitForProof && !target.canPreview) {
        layer = 'blocked';
        restrictions.push({
          code: 'no_proof_path',
          detail: `端 ${model.device} 无法等待前瞻证明，也没有可隔离的试算`,
        });
      }
      if (!target.canRevise) {
        // 能推进，但任何尚可能变的中间结果都不能被它采用。
        restrictions.push({
          code: 'no_rollback',
          detail: `端 ${model.device} 不能回看；只能采用已获证完备的结果，试算不得对外显示`,
        });
      }
    }

    // 出站间隔与记录中链路表的交叉核对。
    for (const send of outbound) {
      if (!devices.includes(send.to)) {
        restrictions.push({
          code: 'unknown_recipient',
          detail: `端 ${model.device} 向规程中不存在的端 ${send.to} 发送 ${send.signal}`,
        });
      }
      const recorded = records.links?.[`${model.device}-${send.to}`];
      if (recorded !== undefined && send.delay > recorded) {
        diagnostics.push(diag('warning', 'link_conflict',
          `规程声明 ${model.device}->${send.to} 最早间隔 ${send.delay}，记录链路为 ${recorded}；编译以规程为准`,
          { device: model.device }));
      }
    }

    // 入站依赖的生产者自身必须能推进；否则该端的前瞻永远等不到。
    for (const dep of inbound) {
      const producerModel = program.models.find(m => m.device === dep.from);
      const producerTarget = producerModel ? bindings.assignment.get(producerModel.device) : null;
      const producerBlocked = !producerTarget || producerTarget.readonly
        || (!producerTarget.conservative && !producerTarget.optimistic);
      if (producerBlocked) {
        restrictions.push({
          code: 'dependency_blocked',
          detail: `端 ${model.device} 依赖 ${dep.from} 的 ${dep.signal}，但 ${dep.from} 无法给出前瞻保证`,
        });
        if (layer === 'full') layer = 'blocked';
      }
    }

    // 端本身能推进时，再看内部试算是否被端约定允许。
    if (layer === 'full' && !target.canPreview) {
      restrictions.push({
        code: 'no_preview',
        detail: `端 ${model.device} 不能先试算，必须等到依赖获证后才推进`,
      });
    }

    const module = {
      device: model.device,
      kind: model.kind,
      target,
      layer,
      inbound,
      outbound: outbound.map(send => ({ ...send })),
      publications: [],
      restrictions,
    };
    modules.push(module);
    moduleByDevice.set(model.device, module);
  }

  // 发布动作编译：每条发布只受它实际需要的生产者影响。
  const publications = program.publications.map(pub => {
    const required = pub.requires.map(signal => {
      const list = producersOfSignal.get(signal) ?? [];
      return {
        signal,
        producers: list.map(entry => entry.device),
        missing: list.length === 0,
      };
    });

    const blockers = [];
    for (const entry of required) {
      if (entry.missing) {
        blockers.push({
          code: 'no_producer',
          detail: `发布 ${pub.signal} 需要信号 ${entry.signal}，但没有端发送它`,
        });
        continue;
      }
      for (const device of entry.producers) {
        const module = moduleByDevice.get(device);
        if (module && module.layer === 'blocked') {
          blockers.push({
            code: 'producer_blocked',
            detail: `发布 ${pub.signal} 需要 ${device} 的 ${entry.signal}，但 ${device} 被限制`,
          });
        }
      }
    }
    if (pub.rollback !== null) {
      for (const module of modules) {
        if (!module.target) continue;
        if (pub.rollback > module.target.rollback) {
          blockers.push({
            code: 'rollback_exceeds_target',
            detail: `发布 ${pub.signal} 声明回退 ${pub.rollback}，超过端 ${module.device} 可回退长度 ${module.target.rollback}`,
          });
        }
      }
    }
    if (pub.buffer !== null) {
      for (const module of modules) {
        if (!module.target) continue;
        if (pub.buffer > module.target.buffer) {
          blockers.push({
            code: 'buffer_exceeds_target',
            detail: `发布 ${pub.signal} 声明保存边界 ${pub.buffer}，超过端 ${module.device} 可保存条数 ${module.target.buffer}`,
          });
        }
      }
    }

    const ready = blockers.length === 0;
    for (const entry of required) {
      for (const device of entry.producers) {
        moduleByDevice.get(device)?.publications.push(pub.signal);
      }
    }

    return {
      signal: pub.signal,
      requires: pub.requires,
      irreversible: pub.irreversible,
      rollback: pub.rollback,
      buffer: pub.buffer,
      producers: required,
      ready,
      blockers,
      line: pub.line,
    };
  });

  for (const pub of publications) {
    if (!pub.ready) {
      for (const blocker of pub.blockers) {
        diagnostics.push(diag('error', blocker.code, blocker.detail, { signal: pub.signal }));
      }
    }
  }
  for (const module of modules) {
    for (const restriction of module.restrictions) {
      diagnostics.push(diag('warning', restriction.code, restriction.detail, {
        device: module.device,
      }));
    }
  }

  const plan = {
    freeRun: modules.filter(module => module.layer === 'none').map(module => module.device),
    gated: modules.filter(module => module.layer === 'full').map(module => module.device),
    blocked: modules
      .filter(module => module.layer === 'blocked')
      .map(module => ({
        device: module.device,
        restrictions: module.restrictions.map(restriction => restriction.code),
      })),
    publications: publications.map(pub => ({
      signal: pub.signal,
      ready: pub.ready,
      requires: pub.requires,
      producers: pub.producers,
    })),
  };

  // 端被限制时，其他端仍会推进；把具体限制和受影响的发布单独列出。
  const blockedSummary = modules
    .filter(module => module.layer === 'blocked')
    .map(module => ({
      device: module.device,
      target: module.target?.id ?? null,
      restrictions: module.restrictions.map(restriction => ({
        code: restriction.code,
        detail: restriction.detail,
      })),
    }));
  const blockedPublications = publications
    .filter(pub => !pub.ready)
    .map(pub => ({ signal: pub.signal, blockers: pub.blockers }));

  return {
    program,
    records,
    bindings,
    modules,
    moduleByDevice,
    publications,
    plan,
    blockedSummary,
    blockedPublications,
    diagnostics,
    clock: records.mustReportBy,
  };
}

// 编译摘要：便于 node script 查看，也便于测试断言。
export function summaryOf(compilation) {
  return {
    devices: compilation.modules.map(module => ({
      device: module.device,
      layer: module.layer,
      target: module.target?.id ?? null,
      restrictions: module.restrictions.map(restriction => restriction.code),
      publications: module.publications,
    })),
    plan: compilation.plan,
    blockedSummary: compilation.blockedSummary,
    blockedPublications: compilation.blockedPublications,
    diagnostics: compilation.diagnostics,
  };
}
