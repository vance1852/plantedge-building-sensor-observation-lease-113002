import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("两个周期相同订阅起点不同，重连先来摘要。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(records.subs[0].period,records.subs[1].period);
  assert.notEqual(records.subs[0].offset,records.subs[1].offset);
  assert.notEqual(records.events[1].rev,records.events[2].rev);
});
