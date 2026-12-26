#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const catalog = JSON.parse(readFileSync(new URL('./actions.json', import.meta.url), 'utf8'));
const find = name => catalog.actions.find(item => item.name === name);
const types = {
  action: find,
  id: value => typeof value === 'string' && /^[a-zA-Z0-9_][\w-]{0,127}$/.test(value),
  text: value => typeof value === 'string' && value.trim() && !value.includes('\0') && Buffer.byteLength(value) <= 32000,
  state: value => ['progress', 'done', 'failed'].includes(value),
  version: value => Number.isSafeInteger(value) && value >= 1,
};

export async function execute(action, params = {}, host = {}) {
  const spec = find(action);
  const app = ['main', 'procurement'].includes(host.app) ? host.app : null;
  const base = { schema: 1, trace_id: randomUUID(), app, action: spec?.name ?? null, retryable: false };
  const reject = error => ({ ...base, state: 'rejected', error });
  const ok = data => ({ ...base, state: 'verified', data });
  if (!spec) return reject('unknown_action');
  if (!params || Object.getPrototypeOf(params) !== Object.prototype || Object.keys(params).length !== Object.keys(spec.params).length ||
      !Object.entries(spec.params).every(([key, type]) => Object.hasOwn(params, key) && types[type](params[key]))) return reject('invalid_params');
  if (action === 'list') return ok(structuredClone(catalog));
  if (action === 'describe') return ok(structuredClone(find(params.name)));
  try {
    if (action === 'status' && !host.event) {
      const { status } = await import('./status.mjs');
      return ok(await status(catalog.version, host.snapshot));
    }
    if (!app || !host.event || !host.binding) return reject('binding_required');
    const { event } = host;
    const run = async () => {
      const { authorize } = await import('./policy.mjs');
      const decision = await authorize(spec, params, host);
      if (decision.state) return decision;
      if (action === 'status') {
        const { status } = await import('./status.mjs');
        return { state: 'verified', data: await status(catalog.version, host.snapshot) };
      }
      if (action === 'session.control') {
        const { control } = await import('./commands.mjs');
        return control(host, decision, catalog.version);
      }
      if (action.startsWith('card.')) {
        const { card } = await import('./cards.mjs');
        return card(action, params, host, decision);
      }
      const { message } = await import('./messages.mjs');
      return message(action, params, host, decision);
    };
    const result = host.journal ? await host.journal.serial([app, event.chat_id], run) : await run();
    return { ...base, ...result };
  } catch { return { ...base, state: 'failed', error: 'adapter_failure', retryable: spec.tier === 'green' && action !== 'session.control' }; }
}

export function runCli(argv, host) {
  const [name, ...args] = argv;
  if (args.at(-1) === '--json') args.pop();
  let params = null;
  if (!args.length) params = {};
  else if (args.length === 1) {
    if (name === 'describe' && find(args[0])) params = { name: args[0] };
    else try { params = JSON.parse(args[0]); } catch {}
  }
  return execute(name, params, host);
}

if (import.meta.main) {
  const result = await runCli(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!['verified', 'accepted', 'queued'].includes(result.state)) process.exitCode = 1;
}
