import test from 'node:test';
import assert from 'node:assert/strict';
import {
  gridPoints,
  subscriptionWindow,
  subscriptionBeats,
  gridsCompatible,
  sameGrid,
  commonFinerGrid,
  parseShortToken,
  shortToken,
  validateSubscription,
  contains,
} from './domain.mjs';

test('网格点按半开窗口枚举，负相位也正确', () => {
  assert.deepEqual(gridPoints(2, 0, 0, 8), [0, 2, 4, 6]);
  assert.deepEqual(gridPoints(2, 1, 1, 7), [1, 3, 5]); // 端点 7 排除
  assert.deepEqual(gridPoints(4, 0, 0, 10), [0, 4, 8]);
  assert.deepEqual(gridPoints(2, -1, -5, 1), [-5, -3, -1]);
});

test('夹具三条订阅的保留窗与拍点和资料数字精确对齐', () => {
  const a = { id: 'a', period: 2, offset: 0, horizon: 8, raw: true };
  const b = { id: 'b', period: 2, offset: 1, horizon: 6, raw: true };
  const c = { id: 'c', period: 4, offset: 0, horizon: 10, raw: false };
  assert.deepEqual(subscriptionWindow(a), [0, 8]); // == G1 aggregate span
  assert.deepEqual(subscriptionWindow(b), [1, 7]); // == G2 available span
  assert.deepEqual(subscriptionBeats(a), [0, 2, 4, 6]);
  assert.deepEqual(subscriptionBeats(b), [1, 3, 5]);
  assert.deepEqual(subscriptionBeats(c), [0, 4, 8]);
});

test('相容性：细源可降采样，粗源不能逆推', () => {
  assert.equal(gridsCompatible(2, 0, 2, 0), true); // 同网格
  assert.equal(gridsCompatible(2, 1, 2, 0), false); // 同周期不同原点：a/b 不可共用 G1 实配
  assert.equal(gridsCompatible(2, 1, 2, 1), true); // b 与 G2 覆盖精确一致
  assert.equal(gridsCompatible(2, 0, 1, 0), true); // p1 高精度源可降采样出 p2o0
  assert.equal(gridsCompatible(2, 1, 1, 0), true); // p1o0 包含奇拍 1,3,5
  assert.equal(gridsCompatible(4, 0, 2, 0), true); // p2 源降采样出 p4
  assert.equal(gridsCompatible(1, 0, 2, 0), false); // 想从 p2 取 p1：不可能
  assert.equal(sameGrid(2, 0, 2, 2), true); // 相位差一个周期即同一网格
  assert.equal(sameGrid(2, 0, 2, 1), false);
});

test('公共细网格能合并奇偶两条相位网格', () => {
  const fine = commonFinerGrid([{ period: 2, offset: 0 }, { period: 2, offset: 1 }]);
  assert.deepEqual(fine, { period: 1, offset: 0 });
  assert.equal(gridsCompatible(2, 0, fine.period, fine.offset), true);
  assert.equal(gridsCompatible(2, 1, fine.period, fine.offset), true);
});

test('短令牌编解码与 consumers.issued 词表一致', () => {
  assert.equal(shortToken(2, 4), 'rev2:4');
  assert.deepEqual(parseShortToken('rev2:4'), { rev: 2, at: 4 });
  assert.deepEqual(parseShortToken('rev1:3'), { rev: 1, at: 3 });
  assert.equal(parseShortToken('nope'), null);
});

test('半开区间包含语义', () => {
  assert.equal(contains([0, 4], 0), true);
  assert.equal(contains([0, 4], 3), true);
  assert.equal(contains([0, 4], 4), false); // 删除范围 [0,4) 不覆盖边界帧 @4
});

test('订阅校验拒绝缺字段与非法精度', () => {
  assert.doesNotThrow(() => validateSubscription({ id: 'x', point: 'T', period: 2, offset: 0, horizon: 6, raw: true }));
  assert.throws(() => validateSubscription({ id: 'x', point: 'T', period: 0, offset: 0, horizon: 6, raw: true }), /period/);
  assert.throws(() => validateSubscription({ id: 'x', point: 'T', period: 2, offset: 0, horizon: -1, raw: true }), /horizon/);
  assert.throws(() => validateSubscription({ id: 'x', point: 'T', period: 2, offset: 0, horizon: 6, raw: 'yes' }), /raw/);
  assert.throws(() => validateSubscription({ id: 'x', point: 'T', period: 2, offset: 0, horizon: 6, raw: true, delay: 0 }), /delay/);
});
