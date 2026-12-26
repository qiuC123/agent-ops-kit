import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

export function journalFor(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS connector_log (key TEXT PRIMARY KEY, value TEXT NOT NULL, changed INTEGER NOT NULL)`);
  const read = db.prepare('SELECT value FROM connector_log WHERE key=?');
  const save = db.prepare(`INSERT INTO connector_log(key,value,changed) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,changed=excluded.changed WHERE value<>excluded.value`);
  const metrics = db.prepare(`SELECT count(*) FILTER (WHERE state='unknown') AS unknown,
    min(changed) FILTER (WHERE state IN ('queued','unknown')) AS oldest,
    max(changed) FILTER (WHERE state IN ('accepted','verified') AND delivered IS NOT NULL AND key NOT LIKE 'reset:%') AS last
    FROM (SELECT key,changed,json_extract(value,'$.state') state,
      coalesce(json_extract(value,'$.receipt.external_id'),json_extract(value,'$.receipt.message_id')) delivered
      FROM connector_log)`);
  const consume = db.prepare(`DELETE FROM connector_log WHERE key=? AND json_extract(value,'$.decision_key')=?
    AND json_extract(value,'$.expires_at')>? RETURNING value`);
  const tasks = new Map();
  return {
    get(key) { const row = read.get(key); return row && JSON.parse(row.value); },
    set(key, value) { save.run(key, JSON.stringify(value), Date.now()); },
    metrics(current) {
      const { unknown, oldest, last } = metrics.get();
      const in_flight = tasks.size - Number(tasks.has(JSON.stringify(current)));
      return { unknown, in_flight, oldest_pending_at: oldest && new Date(oldest).toISOString(),
        last_delivery: last && new Date(last).toISOString() };
    },
    takeDecision(hash, decisionKey) {
      const row = consume.get('approval:' + hash, decisionKey, Date.now());
      return row && JSON.parse(row.value);
    },
    serial(scope, work) {
      const key = JSON.stringify(scope);
      const task = Promise.resolve(tasks.get(key)).catch(() => {}).then(work).finally(() => {
        if (tasks.get(key) === task) tasks.delete(key);
      });
      tasks.set(key, task);
      return task;
    },
    async idle() { while (tasks.size) await Promise.allSettled(tasks.values()); },
  };
}

export function connector(adapter) {
  const { app, journal } = adapter;
  const modules = Promise.all([import('./cli.mjs'), import('./policy.mjs'), import('./commands.mjs')]);
  function context(event) {
    const snapshot = async () => ({ ...journal.metrics(event && [app, event.chat_id]), ...await adapter.snapshot?.() });
    return { ...adapter, event, snapshot };
  }
  async function dispatch(event, action, params) {
    const [{ execute }] = await modules;
    return execute(action, params, context(event));
  }
  async function receive(event) {
    const [{ execute }, { actorFor, digest, messageKey }, { isCommand }] = await modules;
    if (isCommand(event.content)) return execute('session.control', {}, context(event));
    const base = { schema: 1, trace_id: randomUUID(), app, action: 'message.receive', retryable: false };
    return journal.serial([app, event.chat_id], async () => {
      const binding = await adapter.binding(event);
      const actor = actorFor(event, binding);
      if (!actor || binding.app !== app || binding.exclusive !== true || event.type !== 'im.message.receive_v1' ||
          !event.event_id || !event.content_ref || !Number.isFinite(Date.parse(event.occurred_at)))
        return { ...base, state: 'rejected', error: 'invalid_event' };
      const key = messageKey(app, event);
      const envelope = { event_id: event.event_id, message_id: event.message_id, actor, tenant: event.tenant_key,
        open_id: event.sender_id, chat: event.chat_id, thread: event.thread_id, occurred_at: event.occurred_at,
        content_ref: event.content_ref, attachments: (event.attachments ?? []).map(item => item.ref),
        binding: { session_id: binding.session_id, generation: binding.generation } };
      const hash = digest([envelope, event.content]);
      const prior = journal.get(key);
      if (prior) {
        if (prior.receipt?.digest !== hash || prior.state === 'control') return { ...base, state: 'rejected', error: 'event_conflict' };
        if (prior.state !== 'queued') return prior;
      }
      const queued = prior ?? { ...base, state: 'queued', data: envelope, receipt: { key, digest: hash } };
      journal.set(key, queued);
      if (!adapter.deliver) return queued;
      const pending = { ...queued, state: 'unknown' };
      journal.set(key, pending);
      try {
        const ack = await adapter.deliver(structuredClone(queued));
        if (ack?.key !== key || typeof ack.id !== 'string' || !/^[\w-]{1,128}$/.test(ack.id)) return pending;
        const accepted = { ...base, trace_id: queued.trace_id, state: 'accepted', receipt: { ...queued.receipt, external_id: ack.id } };
        journal.set(key, accepted);
        return accepted;
      } catch { return pending; }
    }).catch(() => ({ ...base, state: 'failed', error: 'ingress_failure' }));
  }
  return { dispatch, receive, status: () => dispatch(null, 'status', {}) };
}

export function serve({ subscriptions, processQueue, signal }) {
  const intake = new AbortController(), processing = new AbortController();
  const stopIntake = () => intake.abort(), drain = () => processing.abort();
  const stop = () => { stopIntake(); drain(); };
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });
  const run = async (start, controller) => start(controller.signal);
  const readers = subscriptions.map(start => run(start, intake));
  const worker = run(processQueue, processing);
  const jobs = [...readers, worker];
  const closed = Promise.all(jobs).finally(async () => {
    stop();
    await Promise.allSettled(jobs);
    signal?.removeEventListener('abort', stop);
  });
  return { closed, stopIntake() { stopIntake(); return Promise.all(readers); }, drain() { drain(); return worker; } };
}

export async function consume({ key, app, signal, start, handshake, backoff, log, receive, rejected }) {
  let retry = 1000;
  while (!signal.aborted) {
    const child = start(key);
    const closed = new Promise(resolve => {
      child.on('error', resolve);
      child.on('close', resolve);
    });
    const source = handshake && new Promise(resolve => {
      child.once('message', profile => resolve(profile === app));
      child.once('disconnect', () => resolve(false));
      closed.then(() => resolve(false));
    });
    child.stdin.on('error', () => {});
    const stop = () => child.stdin.end();
    signal.addEventListener('abort', stop, { once: true });
    createInterface({ input: child.stderr }).on('line', line => {
      if (line === `[event] ready event_key=${key}`) {
        retry = 1000;
        log(`${key}: ready`);
      }
    });
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        try {
          const value = JSON.parse(line);
          if (source && !await source || [value?.app_id, value?.header?.app_id].some(id => id !== undefined && id !== app)) continue;
          await receive(value);
        } catch (error) { rejected(error); }
      }
    } finally {
      stop();
      await closed;
      signal.removeEventListener('abort', stop);
    }
    if (!signal.aborted) {
      log(`${key}: reconnect`);
      await delay(retry, undefined, { signal }).catch(() => {});
      if (backoff) retry = Math.min(retry * 2, 60_000);
    }
  }
}
