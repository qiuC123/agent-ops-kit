import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const message = 'im.message.receive_v1', card = 'card.action.trigger';
const keys = { main: [message, 'im.message.reaction.created_v1', card], procurement: [message, 'im.chat.member.bot.added_v1', card] };
const flag = value => typeof value === 'boolean' ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

function localSnapshot() {
  try {
    const snapshot = JSON.parse(readFileSync(path.join(homedir(), '.feishu-connector', 'status.json'), 'utf8'));
    const age = Date.now() - Date.parse(snapshot.observed_at);
    if (age >= 0 && age <= 30000) return snapshot;
  } catch {}
}

export async function status(version, snapshot = localSnapshot) {
  const input = await snapshot() ?? {};
  const apps = {};
  let health = 'healthy';
  for (const [app, events] of Object.entries(keys)) {
    const source = input.apps?.[app];
    const required = source?.required !== false;
    const rows = {};
    for (const key of events) {
      const row = source?.events?.[key];
      const ready = flag(row?.ready), bus = flag(row?.bus), running = flag(row?.running);
      rows[key] = { required: required && row?.required !== false, ready, bus, running, pid: count(row?.pid), created_at: timestamp(row?.created_at) };
      if (rows[key].required && (!ready || !bus || !running)) health = 'degraded';
    }
    apps[app] = { required, events: rows };
  }
  const { generation, durable, oldest_pending_at, in_flight, unknown, last_delivery, orca, hub } = input;
  if (durable !== true || orca !== true || hub !== true || unknown !== 0) health = 'degraded';
  if (!input.apps) health = 'unknown';
  const oldest = timestamp(oldest_pending_at);
  return { version, generation: typeof generation === 'string' && /^[\w-]{1,80}$/.test(generation) ? generation : null,
    health, apps, durable: flag(durable), in_flight: count(in_flight), unknown: count(unknown),
    oldest_pending_ms: oldest ? Math.max(0, Date.now() - Date.parse(oldest)) : oldest_pending_at === null ? 0 : null,
    last_delivery: timestamp(last_delivery), orca: flag(orca), hub: flag(hub) };
}
