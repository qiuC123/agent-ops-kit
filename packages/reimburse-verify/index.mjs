import { createHash } from 'node:crypto';

export const sha256 = value => createHash('sha256').update(value).digest('hex');

/**
 * Canonical SHA-256 digest that recursively sorts object keys while preserving array order.
 */
export const localDigest = value => sha256(JSON.stringify(value, (_, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item));

function check(ok, message = 'R01 报销依赖目录与明细、分类或分月合计不符') {
  if (!ok) throw new Error(message);
}

/**
 * Incrementally reconciles category, month, page, and grand totals against an optional prior index.
 */
function totals(bills, prior) {
  const sums = structuredClone(prior?.totals ?? { category: {}, month: {}, page: {}, totalCents: 0 });
  const apply = (bill, sign) => {
    if (!bill) return;
    const delta = bill.cents * sign;
    for (const field of ['category', 'month', 'page']) {
      const target = sums[field];
      const key = bill[field];
      target[key] = (target[key] ?? 0) + delta;
      if (!target[key]) delete target[key];
    }
    sums.totalCents += delta;
  };
  for (const id of new Set([...Object.keys(prior?.bills ?? {}), ...Object.keys(bills)])) {
    const old = prior?.bills[id];
    const next = bills[id];
    if (old && next && ['category', 'month', 'page', 'cents'].every(field => old[field] === next[field])) continue;
    apply(old, -1);
    apply(next, 1);
  }
  for (const field of ['category', 'month', 'page']) {
    check(Object.values(sums[field]).reduce((a, b) => a + b, 0) === sums.totalCents);
  }
  return Object.fromEntries(Object.entries(sums).map(([key, value]) => [key,
    typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value]));
}

/**
 * Builds an incremental verification index over reimbursement bills and supporting evidence:
 * - Maps every bill to its sheet/cell position and reconciles category, month, and page totals.
 * - Computes connected components across shared evidence (e.g., multi-leg shared invoices):
 *   any adjustment to one leg automatically emits review items for all linked legs in the component.
 * - Stamps each manual review item with a page-number-agnostic `localKey` so unrelated page shifts
 *   do not invalidate previously signed-off items, while any byte, split, attribution, or group
 *   mutation invalidates `localKey` and forces re-verification.
 */
export function reimbursementIndex(input, result, digests, dependencies, invoiceChecks, tool, prior) {
  const { scope, sources, adjustments = {} } = dependencies;
  const refs = {};
  const bills = {};
  const forms = result.pages.filter(page => page.kind === '统计表');
  const positions = new Map();

  for (const { page, items } of forms) {
    for (const { category, ids, cell } of items) {
      for (const id of ids) {
        check(!positions.has(id));
        positions.set(id, { category, page, cell });
      }
    }
  }

  for (const { id, materials, ...fields } of input.bills) {
    const { cents, category, date } = fields;
    const position = positions.get(id);
    check(position?.category === category && !bills[id] && Number.isSafeInteger(cents) && cents > 0);
    const payment = materials[0].ref;
    const evidence = materials.map(({ expenseIds, ...m }) => {
      const { ref, type } = m;
      const item = refs[ref] ??= { digest: digests[ref], type, billIds: [], pages: [], manual: [] };
      check(item.type === type && item.digest && sources[ref]);
      item.billIds.push(id);
      return { ...m, digest: item.digest, basis: sources[ref] };
    });
    bills[id] = {
      ...position,
      sheet: '统计表' + position.page,
      subtotal: 'H35',
      month: date.slice(0, 7),
      cents,
      payment,
      refs: materials.map(m => m.ref),
      digest: localDigest([fields, payment, evidence, adjustments[payment]]),
    };
  }

  check(positions.size === input.bills.length);
  const sums = totals(bills, prior);
  check(sums.totalCents === result.totalCents && sums.totalCents === input.totalCents);
  for (const { items } of forms) {
    for (const item of items) check(sums.category[item.category] === item.cents);
  }
  for (const { page, images } of result.pages) {
    for (const { ref, index } of images ?? []) {
      refs[ref].pages.push({ page, sourcePage: (index ?? 0) + 1 });
    }
  }

  const groups = {};
  const version = 1;
  for (const start of Object.keys(refs)) {
    if (refs[start].group) continue;
    const connected = new Set([start]);
    const ids = new Set();
    for (const ref of connected) {
      for (const id of refs[ref].billIds) {
        ids.add(id);
        for (const other of bills[id].refs) connected.add(other);
      }
    }
    const billIds = [...ids].sort();
    const members = [...connected].sort();
    const group = localDigest(billIds.map(id => [id, bills[id].digest]));
    groups[group] = members;
    for (const ref of members) refs[ref].group = group;
    const payments = new Set(billIds.map(id => bills[id].payment));
    if ([...payments].some(ref => adjustments[ref])) {
      for (const ref of payments) {
        const change = adjustments[ref];
        const kind = change ? 'amount' : 'linked';
        result.manual.push({
          key: kind + '-' + ref,
          kind,
          ref,
          sourcePage: 1,
          location: '实付原件 ' + ref,
          check: change
            ? `对照更正依据与原件，核实 ${change.fromCents} 分改为 ${change.toCents} 分及关联分摊`
            : '复核关联付款、行程和票面分摊',
        });
      }
    }
  }

  const policy = localDigest([version, scope, dependencies.payer, input.person, digests.template, tool]);
  for (const item of result.manual) {
    const { key, location, page, check: prompt, ...fields } = item;
    const ref = refs[item.ref];
    check(ref && item.kind && item.sourcePage);
    ref.manual.push(key);
    item.localKey = localDigest([policy, fields, ref.digest, ref.group]);
  }

  return {
    version,
    scope,
    inputs: localDigest([dependencies, invoiceChecks]),
    refs,
    bills,
    groups,
    totals: sums,
    totalCell: '统计表1!H35',
  };
}

/**
 * Classifies manual verification items into `inherited` (matching an already signed-off `localKey`)
 * and `pending` (new or mutated items requiring human sign-off).
 */
export function partitionManualReviews(currentManual, signedLocalKeys) {
  const signed = new Set(signedLocalKeys);
  const inherited = [];
  const pending = [];
  for (const item of currentManual) {
    if (item.localKey && signed.has(item.localKey)) inherited.push(item);
    else pending.push(item);
  }
  return { inherited, pending };
}
