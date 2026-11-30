// 联调规程语言。
//
// 规程是纯声明，不含运行状态。语句以分号或换行分隔，行号用于报错。
//
//   model lift sends reached to load delay >= 2;
//   model load sends settled to lift delay >= 1;
//   model note independent;
//   publish after settled rollback 2 buffer 3;
//   irreversible publish;
//
// `irreversible publish` 修饰最近一条 publish 声明；若之前没有 publish 声明，
// 则作为默认值作用于所有 publish 声明。

const IDENT = /^[\p{L}\p{N}][\p{L}\p{N}_.:-]*$/u;

export class ProgramError extends Error {
  constructor(code, line, detail) {
    super(`${detail}（第 ${line} 行）`);
    this.name = 'ProgramError';
    this.code = code;
    this.line = line;
  }
}

function fail(code, line, detail) {
  throw new ProgramError(code, line, detail);
}

function expectIdent(token, line, role) {
  if (typeof token !== 'string' || !IDENT.test(token)) {
    fail('bad_identifier', line, `${role}不是合法标识符：${JSON.stringify(token)}`);
  }
  return token;
}

function expectCount(text, line, role) {
  if (!/^\d+$/.test(text)) fail('bad_count', line, `${role}必须是非负整数：${text}`);
  return Number(text);
}

function splitClauses(lineText) {
  // 分号切分；空子句忽略。每个子句保留其所在行。
  return lineText
    .split(';')
    .map(s => s.trim())
    .filter(Boolean);
}

function stripComment(text) {
  // 行首或空白后的 # 开始注释，避免破坏标识符中的字符。
  const index = text.search(/(^|\s)#/);
  return index === -1 ? text : text.slice(0, index);
}

function parseModelClause(clause, line, out) {
  let match = clause.match(/^model\s+(\S+)\s+independent$/u);
  if (match) {
    const device = expectIdent(match[1], line, '端名');
    out.models.push({ device, kind: 'independent', sends: null, to: null, delay: null, line });
    return true;
  }

  match = clause.match(
    /^model\s+(\S+)\s+sends\s+(\S+)\s+to\s+(\S+)\s+delay\s*(?:>=|=)?\s+(\S+)$/u
  );
  if (match) {
    const device = expectIdent(match[1], line, '端名');
    const signal = expectIdent(match[2], line, '信号名');
    const to = expectIdent(match[3], line, '对端名');
    const delay = expectCount(match[4], line, '最早可发间隔');
    if (device === to) fail('self_link', line, `端 ${device} 不能只向自己发送 ${signal}`);
    out.models.push({ device, kind: 'sends', sends: signal, to, delay, line });
    return true;
  }

  return false;
}

function parsePublishClause(clause, line, out) {
  let match = clause.match(/^publish\s+after\s+(\S+?)(?:\s+and\s+(\S+))?((?:\s+(?:rollback|buffer|irreversible)\s*(?:\d+)?)*)$/u);
  if (!match) return false;

  const signals = [expectIdent(match[1], line, '发布信号名')];
  if (match[2]) signals.push(expectIdent(match[2], line, '发布信号名'));
  if (signals[0] === (match[2] ?? null)) fail('duplicate_publish', line, `发布信号 ${signals[0]} 重复`);
  const modifiers = match[3] ?? '';
  let rollback = null;
  let buffer = null;
  let irreversible = false;

  const modifierPattern = /(rollback|buffer|irreversible)\s*(\d*)/gu;
  for (const [whole, name, number] of modifiers.matchAll(modifierPattern)) {
    if (name === 'irreversible') {
      if (number) fail('bad_modifier', line, 'irreversible 不接受数值');
      irreversible = true;
    } else {
      const value = expectCount(number, line, `${name} 边界`);
      if (name === 'rollback') rollback = value;
      else buffer = value;
    }
  }

  const declaration = {
    signal: signals[0],
    requires: signals,
    rollback,
    buffer,
    irreversible,
    line,
    boundary: rollback === null && buffer === null ? null : { rollback, buffer },
  };
  out.publications.push(declaration);
  out.lastPublication = declaration;
  return true;
}

function parseIrreversibleClause(clause, line, out) {
  if (!/^(?:irreversible\s+publish|publish\s+irreversible)$/u.test(clause)) return false;
  if (out.lastPublication) {
    out.lastPublication.irreversible = true;
  } else {
    out.irreversibleDefault = true;
  }
  return true;
}

export function parseProgram(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : input;
  if (typeof text !== 'string') throw new TypeError('规程必须是字符串或 Buffer');

  const out = {
    models: [],
    publications: [],
    lastPublication: null,
    irreversibleDefault: false,
  };

  let statements = 0;
  const rawLines = text.split(/\r?\n/u);
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = index + 1;
    const content = stripComment(rawLines[index]).trim();
    if (!content) continue;

    for (const clause of splitClauses(content)) {
      statements += 1;
      if (parseModelClause(clause, line, out) || parsePublishClause(clause, line, out)
          || parseIrreversibleClause(clause, line, out)) {
        continue;
      }
      fail('unknown_statement', line, `无法识别的规程语句：${clause}`);
    }
  }

  // 同一端要么发送、要么独立，不能两者兼有；同一端的多条发送语句合并。
  const byDevice = new Map();
  for (const model of out.models) {
    if (model.kind === 'independent') {
      if (byDevice.has(model.device)) {
        const prior = byDevice.get(model.device);
        if (prior.kind === 'sends') {
          fail('conflicting_model', model.line, `端 ${model.device} 已声明发送，不能同时声明独立`);
        }
        fail('duplicate_model', model.line, `端 ${model.device} 重复声明`);
      }
      byDevice.set(model.device, { device: model.device, kind: 'independent', sends: [] });
      continue;
    }
    const entry = byDevice.get(model.device) ?? { device: model.device, kind: 'sends', sends: [] };
    if (entry.kind === 'independent') {
      fail('conflicting_model', model.line, `端 ${model.device} 已声明独立，不能同时发送`);
    }
    entry.sends.push({ signal: model.sends, to: model.to, delay: model.delay, line: model.line });
    byDevice.set(model.device, entry);
  }

  for (const pub of out.publications) {
    if (!pub.irreversible && out.irreversibleDefault) pub.irreversible = true;
    if (pub.boundary) {
      // 至少是空边界；数值保持 null 表示未声明。
      pub.boundary = { rollback: pub.rollback, buffer: pub.buffer };
    }
  }

  const publishedSignals = new Map();
  for (const pub of out.publications) {
    for (const signal of new Set(pub.requires)) {
      if (publishedSignals.has(signal)) {
        fail('duplicate_publish', pub.line, `发布信号 ${signal} 重复声明`);
      }
      publishedSignals.set(signal, pub);
    }
  }

  return {
    text,
    models: [...byDevice.values()],
    publications: out.publications,
    statementCount: statements,
  };
}

export function formatProgram(program) {
  const lines = [];
  for (const model of program.models) {
    if (model.kind === 'independent') lines.push(`model ${model.device} independent;`);
    else {
      for (const send of model.sends) {
        lines.push(`model ${model.device} sends ${send.signal} to ${send.to} delay >= ${send.delay};`);
      }
    }
  }
  for (const pub of program.publications) {
    const parts = [`publish after ${pub.requires.join(' and ')}`];
    if (pub.rollback !== null) parts.push(`rollback ${pub.rollback}`);
    if (pub.buffer !== null) parts.push(`buffer ${pub.buffer}`);
    if (pub.irreversible) parts.push('irreversible');
    lines.push(`${parts.join(' ')};`);
  }
  return lines.join('\n');
}
