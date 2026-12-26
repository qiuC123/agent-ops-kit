import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { partitionManualReviews, reimbursementIndex } from '../packages/reimburse-verify/index.mjs';
import { LeaseLockError, withLeaseLock } from '../packages/reimburse-verify/lease-lock.mjs';

function makeSyntheticScenario({ extraCategory = false, adjustLeg = false, mutatePaymentDigest = false } = {}) {
  const bills = [
    {
      id: 'b_train_out',
      category: '交通费',
      date: '2026-11-10',
      title: '高铁去程',
      cents: 1100,
      materials: [
        { ref: 'pay_train_out', type: '支付截图' },
        { ref: 'inv_train_shared', type: '铁路电子客票', splitCents: 1100 },
      ],
    },
    {
      id: 'b_train_back',
      category: '交通费',
      date: '2026-11-12',
      title: '高铁返程',
      cents: adjustLeg ? 1200 : 1100,
      materials: [
        { ref: 'pay_train_back', type: '支付截图' },
        { ref: 'inv_train_shared', type: '铁路电子客票', splitCents: adjustLeg ? 1200 : 1100 },
      ],
    },
    {
      id: 'b_hotel',
      category: '住宿费',
      date: '2026-11-11',
      title: '酒店住宿',
      cents: 32000,
      materials: [{ ref: 'pay_hotel', type: '支付截图' }],
    },
  ];
  if (extraCategory) {
    bills.push({
      id: 'b_meal',
      category: '餐饮费',
      date: '2026-11-11',
      title: '工作餐',
      cents: 5000,
      materials: [{ ref: 'pay_meal', type: '支付截图' }],
    });
  }

  const totalCents = bills.reduce((sum, b) => sum + b.cents, 0);
  const categorySums = {};
  const categoryIds = {};
  for (const b of bills) {
    categorySums[b.category] = (categorySums[b.category] ?? 0) + b.cents;
    (categoryIds[b.category] ??= []).push(b.id);
  }
  const formItems = Object.entries(categorySums).map(([category, cents], idx) => ({
    category,
    cents,
    ids: categoryIds[category],
    cell: `H${idx + 5}`,
  }));

  // Simulate adding an extra category shifting the hotel voucher from page 3 to page 4.
  const voucherPages = [
    { kind: '凭证页', page: 2, images: [{ ref: 'pay_train_out', index: 0 }, { ref: 'inv_train_shared', index: 0 }] },
    { kind: '凭证页', page: extraCategory ? 4 : 3, images: [{ ref: 'pay_hotel', index: 0 }] },
  ];
  if (extraCategory) {
    voucherPages.splice(1, 0, { kind: '凭证页', page: 3, images: [{ ref: 'pay_meal', index: 0 }] });
  }

  const result = {
    totalCents,
    pages: [{ kind: '统计表', page: 1, items: formItems }, ...voucherPages],
    manual: [
      { key: 'check-hotel', kind: 'payment', ref: 'pay_hotel', sourcePage: 1, page: extraCategory ? 4 : 3, location: '酒店实付', check: '核对实付金额' },
      { key: 'check-train', kind: 'invoice', ref: 'inv_train_shared', sourcePage: 1, page: 2, location: '共享客票', check: '核对分摊' },
    ],
  };

  const digests = {
    template: 'tpl_v1',
    pay_train_out: 'sha_train_out',
    pay_train_back: 'sha_train_back',
    inv_train_shared: 'sha_inv_shared',
    pay_hotel: mutatePaymentDigest ? 'sha_hotel_v2' : 'sha_hotel_v1',
    pay_meal: 'sha_meal_v1',
  };
  const dependencies = {
    scope: 'demo-trip',
    payer: 'owner',
    sources: {
      pay_train_out: 'msg_1',
      pay_train_back: 'msg_2',
      inv_train_shared: 'msg_3',
      pay_hotel: 'msg_4',
      pay_meal: 'msg_5',
    },
    adjustments: adjustLeg ? { pay_train_back: { fromCents: 1100, toCents: 1200 } } : {},
  };
  return { input: { person: 'Alice', bills, totalCents }, result, digests, dependencies };
}

test('page shift from adding an unrelated category preserves localKey for untouched signed-off items', () => {
  const v1 = makeSyntheticScenario();
  const idx1 = reimbursementIndex(v1.input, v1.result, v1.digests, v1.dependencies, [], 'tool-v1');
  const signedKeys = v1.result.manual.map(m => m.localKey);

  const v2 = makeSyntheticScenario({ extraCategory: true });
  const idx2 = reimbursementIndex(v2.input, v2.result, v2.digests, v2.dependencies, [], 'tool-v1', idx1);

  assert.equal(idx2.totals.totalCents, 39200);
  assert.equal(idx2.refs.pay_hotel.pages[0].page, 4);
  const { inherited, pending } = partitionManualReviews(v2.result.manual, signedKeys);
  assert.equal(inherited.length, 2);
  assert.equal(pending.length, 0);
});

test('mutating one leg of a shared invoice emits linked review items for the whole connected component while untouched bills inherit sign-off', () => {
  const v1 = makeSyntheticScenario();
  const idx1 = reimbursementIndex(v1.input, v1.result, v1.digests, v1.dependencies, [], 'tool-v1');
  const signedKeys = v1.result.manual.map(m => m.localKey);

  const v2 = makeSyntheticScenario({ adjustLeg: true });
  reimbursementIndex(v2.input, v2.result, v2.digests, v2.dependencies, [], 'tool-v1', idx1);

  const { inherited, pending } = partitionManualReviews(v2.result.manual, signedKeys);
  assert.deepEqual(inherited.map(m => m.key), ['check-hotel']);
  assert.ok(pending.some(m => m.key === 'amount-pay_train_back'));
  assert.ok(pending.some(m => m.key === 'linked-pay_train_out'));
  assert.ok(pending.some(m => m.key === 'check-train'));
});

test('changing original evidence bytes invalidates localKey even when amount and layout stay identical', () => {
  const v1 = makeSyntheticScenario();
  reimbursementIndex(v1.input, v1.result, v1.digests, v1.dependencies, [], 'tool-v1');
  const hotelKeyV1 = v1.result.manual.find(m => m.key === 'check-hotel').localKey;

  const v2 = makeSyntheticScenario({ mutatePaymentDigest: true });
  reimbursementIndex(v2.input, v2.result, v2.digests, v2.dependencies, [], 'tool-v1');
  const hotelKeyV2 = v2.result.manual.find(m => m.key === 'check-hotel').localKey;

  assert.notEqual(hotelKeyV1, hotelKeyV2);
});

test('rejects mismatched totals between bills and summary sheet', () => {
  const s = makeSyntheticScenario();
  s.result.totalCents += 100;
  assert.throws(() => reimbursementIndex(s.input, s.result, s.digests, s.dependencies, [], 'tool-v1'), /R01/);
});

test('renewable lease lock prevents stale worker writes after timeout and takeover', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-ops-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'batch-1');

  let clock = 1_000_000;
  const now = () => clock;

  const held = Promise.withResolvers();
  const resumeStale = Promise.withResolvers();

  const workerA = withLeaseLock(stateFile, 1000, async assertHeld => {
    assertHeld();
    // Advance past half-life: renewal extends lease cleanly while still owner.
    clock += 600;
    assertHeld();
    held.resolve();
    await resumeStale.promise;
    // Worker B has now taken over after expiry; stale write must be fenced.
    assert.throws(() => assertHeld(), err => err instanceof LeaseLockError && err.code === 'sync_locked');
    return 'fenced';
  }, { renew: true, now });

  await held.promise;
  // Before expiry, a second worker is rejected.
  await assert.rejects(
    () => withLeaseLock(stateFile, 1000, () => 'nope', { renew: false, now }),
    err => err instanceof LeaseLockError && err.code === 'sync_locked',
  );

  // Advance past lease expiry so Worker B legitimately takes over.
  clock += 2000;
  const workerBResult = await withLeaseLock(stateFile, 1000, async assertHeld => {
    assertHeld();
    return 'worker-b-committed';
  }, { renew: true, now });
  assert.equal(workerBResult, 'worker-b-committed');

  resumeStale.resolve();
  assert.equal(await workerA, 'fenced');
});
