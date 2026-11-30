import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("较早发生的消息，到得比试算晚。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.ok(records.events[1].at<records.events[0].at && records.events[1].received>records.events[0].at);
  assert.ok(records.events[2].received<records.clock.mustReportBy);
});
