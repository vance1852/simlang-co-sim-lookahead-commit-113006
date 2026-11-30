// 线路上收到两个 TCP 连接的分片后，按到达顺序投递并核对结论。

import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

import { prepare, execute } from './src/index.mjs';
import { trace, publishedCredentials, status } from './src/runtime.mjs';

const source = `model lift sends reached to load delay >= 2;
model load sends settled to lift delay >= 1;
publish after settled; irreversible publish;
model note independent;
`;

const records = {
  targets: { desk: { rollback: 4, buffer: 4, conservative: true, optimistic: true } },
  clock: { mustReportBy: 11 },
  links: { 'lift-load': 2, 'load-lift': 1 },
  events: [],
};

async function relaySessions(sessions) {
  let index = 0;
  const relay = createServer(socket => {
    const chunks = sessions[index++];
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  relay.listen({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  try {
    const { port } = relay.address();
    for (const chunks of sessions) {
      const observed = [];
      const client = connect({ host: '127.0.0.1', port });
      for await (const buffer of client) observed.push(buffer);
      assert.equal(Buffer.concat(observed).toString('hex'), chunks.join(''));
    }
    assert.equal(index, sessions.length);
  } finally {
    relay.close();
    await once(relay, 'close');
  }
}

function recordsFromWire(sessions) {
  const lines = sessions
    .map(chunks => Buffer.concat(chunks.map(chunk => Buffer.from(chunk, 'hex'))).toString('utf8'))
    .join('')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
  const envelopes = lines.filter(envelope => envelope.channel === 'events');
  return envelopes.map(envelope => ({ session: envelope.session, record: envelope.record }));
}

test('重连时能原样取得两个合成报文流', async () => {
  const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
  await relaySessions(sessions);
});

test('分片边界没有消息含义：按到达顺序投递后能产出正式结果', async () => {
  const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
  const deliveries = recordsFromWire(sessions);
  assert.ok(deliveries.length >= 5);

  const prepared = prepare({
    source,
    records: { ...records, events: deliveries.map(delivery => delivery.record) },
  });
  const { session, outcome } = execute(prepared);
  assert.deepEqual(publishedCredentials(session), ['settled@7']);
  assert.equal(outcome.held.length, 0);

  const found = trace(session, 'settled');
  assert.equal(found.committed, true);
  assert.equal(found.publishedAt, 7);
  assert.equal(found.withinDeadline, true);
  assert.equal(found.run, 'r1');
  const adopted = found.messages.find(message => message.name === 'reached');
  assert.equal(adopted.adopted, true);
  assert.equal(adopted.received, 9);
});

test('同一段投递换个顺序：正式结果先到就压住，等前瞻证明再提交', async () => {
  const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
  const deliveries = recordsFromWire(sessions);
  const reordered = [...deliveries];
  const last = reordered.pop();
  reordered.unshift(last);

  const prepared = prepare({
    source,
    records: { ...records, events: reordered.map(delivery => delivery.record) },
  });
  const { session } = execute(prepared);
  // 被压住的发布在前瞻证明到达时由 settleHeld 正式提交。
  assert.deepEqual(publishedCredentials(session), ['settled@7']);
  const found = trace(session, 'settled');
  assert.equal(found.committed, true);
  assert.equal(publishedCredentials(session).length, 1);
});

test('更晚的正式结果先到时，不因为已算出新状态就结发布', () => {
  const prepared = prepare({
    source,
    records: {
      ...records,
      events: [
        { device: 'load', kind: 'preview', at: 8, dependsThrough: 7, run: 'r1' },
        { device: 'load', kind: 'published', at: 6, received: 9, run: 'r1', payload: 'snapshot' },
        { device: 'load', kind: 'horizon', at: 10, received: 10, run: 'r1' },
      ],
    },
  });
  const { session } = execute(prepared);
  const succeeded = status(session);
  assert.equal(succeeded.external.length, 1);
  assert.equal(succeeded.external[0].payload, 'snapshot');
  // 发布的提交时刻是前瞻到达之后，但正式结果表达的是 6 时刻的状态。
  assert.equal(succeeded.external[0].at, 6);
});
