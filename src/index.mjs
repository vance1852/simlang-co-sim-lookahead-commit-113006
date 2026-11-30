// 一份规程 + 业务记录的完整入口：读取、编译、执行、追查。
//
// 资料目录必须与 fixtures 相同结构：manifest.json 的 SHA-256 对应
// program.txt 与 records.json 的原始字节。records.json 可被换模型或换端约定，
// 所以这里只校验清单，不绑定某一份固定的业务记录。

import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseProgram } from './program.mjs';
import { normalizeRecords, resolveBindings } from './targets.mjs';
import { normalizeRecordList } from './records.mjs';
import { compile, summaryOf } from './compile.mjs';
import { boot, run, status, trace, publishedCredentials, deliver } from './runtime.mjs';

export async function readInput(folder = 'fixtures') {
  const manifest = JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8'));
  const contents = {};
  for (const name of ['program.txt', 'records.json']) {
    const bytes = await readFile(join(folder, name));
    if (createHash('sha256').update(bytes).digest('hex') !== manifest[name]) {
      throw new Error('资料原始字节与清单不符 ' + name);
    }
    contents[name] = bytes;
  }
  return { source: contents['program.txt'], records: JSON.parse(contents['records.json']) };
}

// 纯函数版本：不读盘，便于测试换模型与换端约定。
export function prepare({ source, records, bindings, targetId = null, credentials = [] }) {
  const program = parseProgram(source);
  const normalized = normalizeRecords(records);
  const resolved = resolveBindings(program, normalized, { bindings });
  const compilation = compile({ program, records: normalized, bindings: resolved });
  const warnings = resolved.warnings.map(warning => ({ level: 'warning', ...warning }));
  return {
    program,
    normalized,
    bindings: resolved,
    compilation,
    targetId,
    credentials,
    warnings,
    summary: summaryOf(compilation),
  };
}

// 执行入口：把业务记录按到达顺序投递给本次协同运行。
export function execute(prepared, options = {}) {
  const session = boot({
    compilation: prepared.compilation,
    targetId: prepared.targetId,
    credentials: options.credentials ?? prepared.credentials,
    startAt: options.startAt ?? 0,
  });
  const events = options.events ?? prepared.normalized.events;
  const outcome = run(session, events);
  return { session, outcome };
}

export async function loadAndPrepare(folder = 'fixtures', options = {}) {
  const { source, records } = await readInput(folder);
  return prepare({ source, records, ...options });
}

export { parseProgram, normalizeRecords, resolveBindings, compile, summaryOf };
export { boot, run, status, trace, publishedCredentials, normalizeRecordList, deliver };

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const input = await readInput(process.argv[2]);
  const prepared = prepare(input);
  const { session, outcome } = execute(prepared);
  const last = session.publicationLog.at(-1);
  console.log(JSON.stringify({
    bytes: input.source.length,
    fields: Object.keys(input.records).sort(),
    plan: prepared.summary.plan,
    halted: outcome.halted,
    reported: last ? { name: last.name, at: last.at } : null,
    external: publishedCredentials(session),
  }, null, 2));
}
