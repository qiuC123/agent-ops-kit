import { cardDigest, digest, messageId, refused } from './policy.mjs';

const labels = { progress: '处理中', done: '已完成', failed: '未完成' };
function render(state, text) {
  return { schema: '2.0', config: { update_multi: true }, body: { elements: [
    { tag: 'div', text: { tag: 'plain_text', content: `${labels[state]}\n${text}` } },
  ] } };
}

function matches(body, expected, state) {
  const hash = cardDigest(body);
  if (hash === expected || digest(body) === expected) return true;
  const content = body?.body?.elements?.[0]?.text?.content;
  if (typeof content !== 'string') return false;
  const legacy = render(state, content.slice(content.indexOf('\n') + 1));
  return digest(legacy) === expected && cardDigest(legacy) === hash;
}

async function readBack(transport, pending, binding) {
  const { receipt } = pending;
  try {
    const row = receipt.message_id ? await transport.readMessage(receipt.message_id) : await transport.findCard(receipt.key);
    if (!messageId(row?.message_id) || row.chat_id !== receipt.chat_id || row.sender?.sender_type !== 'app' ||
        !binding.bot_id || row.sender.id !== binding.bot_id || row.app_id && row.app_id !== binding.app_id ||
        (receipt.message_id ? row.message_id !== receipt.message_id : row.key !== receipt.key)) return pending;
    if (row.deleted || row.recalled || row.updatable === false) return { ...pending, state: 'needs_final', error: 'card_unavailable' };
    if (row.msg_type !== 'interactive' || !matches(JSON.parse(row.body.content), receipt.digest, receipt.state)) return pending;
    return { ...pending, state: 'verified', receipt: { ...receipt, message_id: row.message_id } };
  } catch { return pending; }
}

export async function card(action, params, host, { scope, target, binding, tier }) {
  const { journal, transport } = host;
  const { round_id, state = 'progress', text } = params;
  const key = digest(['progress', ...scope, round_id]).slice(0, 48);
  const opening = action === 'card.open';
  const body = render(state, text), hash = cardDigest(body);
  let prior = journal.get(key);
  if (prior?.state === 'unknown') {
    prior = await readBack(transport, prior, binding);
    journal.set(key, prior);
  }
  if (prior && ['unknown', 'needs_final'].includes(prior.state)) return prior;
  const current = prior?.receipt;
  if (opening && current) return matches(body, current.open_digest, state) ? prior : refused('round_conflict');
  if (!opening) {
    if (!current) return refused('card_missing');
    if (current.version === params.version + 1 && matches(body, current.digest, state)) return prior;
    if (current.state !== 'progress') return refused('card_terminal');
    if (current.version !== params.version) return refused('stale_version');
  }
  const receipt = { ...target, round_id, key, message_id: current?.message_id ?? null, version: (current?.version ?? 0) + 1,
    state, digest: hash, open_digest: current?.open_digest ?? hash };
  const pending = { tier, state: 'unknown', receipt };
  journal.set(key, pending);
  let result;
  try {
    const content = JSON.stringify(body);
    if (opening) {
      const sent = await transport.sendCard({ chat_id: target.chat_id, content, key });
      if (!messageId(sent?.message_id)) throw new Error();
      receipt.message_id = sent.message_id;
    } else {
      const ack = await transport.patchCard({ message_id: current.message_id, content });
      if (ack !== undefined && ack?.ok !== true) throw new Error();
    }
    result = { tier, state: 'accepted', receipt };
  } catch { result = await readBack(transport, pending, binding); }
  journal.set(key, result);
  return result;
}
