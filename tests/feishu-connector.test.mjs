import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { cardDigest, digest } from '../packages/feishu-connector/policy.mjs';
import { execute, runCli } from '../packages/feishu-connector/cli.mjs';
import { childEnvironment, initializeAccount } from '../packages/feishu-connector/credentials.mjs';
import { connector, journalFor, serve } from '../packages/feishu-connector/serve.mjs';

const execFileAsync = promisify(execFile);
const pkgDir = path.resolve(import.meta.dirname, '../packages/feishu-connector');
const receive = 'im.message.receive_v1';
const click = 'card.action.trigger';
const required = ['list', 'describe', 'status', 'message.read', 'message.reply', 'file.get', 'file.reply', 'card.open', 'card.update', 'reaction', 'session.control'];
const reply = { key: 'one', text: '处理完成' };
const first = { round_id: 'r1', text: '正在核实' };
const update = (version, state = 'progress') => ({ round_id: 'r1', text: '第' + version + '步', state, version });

function scratch(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-ops-kit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-ops-kit-'));
  const db = new DatabaseSync(path.join(dir, 'connector.sqlite'));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const identity = { app_id: 'cli_a', chat_id: 'oc_group', tenant_key: 'tenant_a', chat_type: 'group', generation: 'g1' };
  const event = {
    ...identity,
    type: receive,
    event_id: 'e1',
    sender_type: 'user',
    sender_id: 'ou_owner',
    message_id: 'om_request',
    message_type: 'text',
    content: '请核实',
    occurred_at: new Date().toISOString(),
    content_ref: 'request',
  };
  const binding = {
    ...identity,
    app: 'main',
    open_id: event.sender_id,
    owner_id: event.sender_id,
    actor: 'owner',
    active: true,
    exclusive: true,
    kind: 'conversation',
    session_id: 'session',
    bot_id: 'bot',
    files: ['report'],
  };
  const calls = [];
  const transport = {
    async replyMessage(args) { calls.push(args); return { message_id: 'om_reply', secret: 'hidden' }; },
    async replyFile(args) { await args.beforeSend(); calls.push(args); Object.assign(args.delivery, { message_id: 'om_file', verified: true }); args.save(); },
    async download() { return { size_bytes: 18, path: 'hidden' }; },
    async react(args) { calls.push(args); return 'reaction1'; },
    async sendCard(args) { calls.push(args); return { message_id: 'om_card' }; },
    async patchCard(args) { calls.push(args); },
    async readMessage(message_id) {
      return {
        message_id,
        chat_id: event.chat_id,
        sender: { id: event.sender_id, id_type: 'open_id', sender_type: 'user' },
        body: { content: event.content },
        token: 'hidden',
      };
    },
  };
  const host = {
    app: 'main',
    event,
    binding: async () => binding,
    journal: journalFor(db),
    transport,
    resolveFile: () => ({ folder: dir, file: path.join(dir, 'report'), digest: 'f'.repeat(64), confirm() {} }),
  };
  const act = (action, params) => execute(action, params, host);
  return { host, binding, event, calls, act, transport, db };
}

test('connector package is self-contained with only Node built-ins and relative imports', async t => {
  const home = scratch(t);
  const cli = path.join(home, 'cli.mjs');
  const install = name => copyFileSync(path.join(pkgDir, name), path.join(home, name));
  for (const name of readdirSync(pkgDir).filter(name => name.endsWith('.mjs'))) {
    const code = readFileSync(path.join(pkgDir, name), 'utf8');
    assert.doesNotMatch(code, /\.\.\//);
    for (const [, source] of code.matchAll(/(?:from |import\()['"]([^'"]+)/g)) {
      assert.match(source, /^(?:node:|\.\/)/);
    }
  }
  for (const name of ['actions.json', 'cli.mjs']) install(name);
  const { stdout: listOut } = await execFileAsync(process.execPath, [cli, 'list', '--json']);
  const list = JSON.parse(listOut);
  assert.equal(list.schema, 1);
  assert.deepEqual(list.data.actions.map(a => a.name), required);
  for (const a of list.data.actions) {
    assert.ok(a.description && a.actors.length && ['green', 'yellow', 'red'].includes(a.tier) && typeof a.idempotent === 'boolean' && a.params);
  }
  const { stdout: descOut } = await execFileAsync(process.execPath, [cli, 'describe', 'file.get']);
  assert.equal(JSON.parse(descOut).data.name, 'file.get');
  install('status.mjs');
  const { stdout: statusOut } = await execFileAsync(process.execPath, [cli, 'status', '--json'], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  const status = JSON.parse(statusOut);
  assert.equal(status.data.health, 'unknown');
  assert.equal(status.retryable, false);
});

test('CLI rejects reserved parameters, path traversal, nested objects, and hostless sends', async t => {
  const { host, calls } = fixture(t);
  for (const key of ['as', 'profile', 'env', 'credentialPath', 'command', 'actor', 'chat_id', 'message_id', 'file', 'app', 'tier']) {
    const output = await runCli(['message.reply', JSON.stringify({ ...reply, [key]: 'hidden' })], host);
    assert.equal(output.state, 'rejected');
    assert.doesNotMatch(JSON.stringify(output), /hidden/);
  }
  for (const argv of [['list', '--profile', 'a'], ['status', '--json', '--json'], ['describe', 'native'], ['init'], ['__proto__'],
    ['file.reply', '{"ref":"../x","key":"a"}'], ['message.reply', '{"text":{"as":"bot"},"key":"a"}']]) {
    assert.equal((await runCli(argv, host)).state, 'rejected');
  }
  assert.equal((await runCli(['message.reply', JSON.stringify(reply)])).state, 'rejected');
  assert.equal(calls.length, 0);
});

test('owner reply deduplicates across restarts, rejects conflicting text, and records undo receipt for yellow tier', async t => {
  const { host, event, binding, act, calls, db } = fixture(t);
  assert.deepEqual((await act('message.read')).data, { message_id: event.message_id, chat_id: event.chat_id, content: event.content });
  const sent = await act('message.reply', reply);
  assert.deepEqual([sent.state, sent.tier, sent.receipt.external_id], ['accepted', 'green', 'om_reply']);
  assert.equal(sent.receipt.key.length, 48);
  host.journal = journalFor(db);
  assert.deepEqual((await act('message.reply', reply)).receipt, sent.receipt);
  assert.equal((await act('message.reply', { ...reply, text: '不同' })).state, 'rejected');
  assert.equal(calls.length, 1);
  binding.chat_type = event.chat_type = 'p2p';
  assert.equal((await act('file.reply', { ref: 'missing', key: 'one' })).state, 'rejected');
  assert.equal((await act('file.reply', { ref: 'report', key: 'two' })).state, 'verified');
  const yellow = await act('reaction', { emoji: 'DONE' });
  assert.equal(yellow.tier, 'yellow');
  assert.deepEqual(yellow.receipt.undo, { action: 'unreact', message_id: event.message_id, reaction_id: 'reaction1' });
  assert.doesNotMatch(JSON.stringify(sent), /hidden/);
});

test('red-tier actions require single-use approval digest and never send when approval service is offline', async t => {
  const { host, binding, calls, act } = fixture(t);
  const requested = [];
  host.requestApproval = data => { requested.push(data); throw new Error('offline'); };
  for (const effect of [{}, { external: true }, { payment: true, amount: 15 }, { financial: true }, { irreversible: true }]) {
    binding.exclusive = !!Object.keys(effect).length;
    host.effect = effect;
    const { state, data } = await act('message.reply', reply);
    assert.equal(state, 'approval_required');
    assert.equal(data.action, 'message.reply');
    assert.equal(data.risks.length, 1);
    assert.equal(data.amount, effect.amount ?? null);
    assert.ok(data.digest && data.chat_id && data.expires_at > Date.now());
    assert.deepEqual((await act('message.reply', reply)).data, data);
    assert.equal(host.journal.takeDecision('wrong', data.decision_key), undefined);
    assert.deepEqual(host.journal.takeDecision(data.digest, data.decision_key), data);
    assert.equal(host.journal.takeDecision(data.digest, data.decision_key), undefined);
  }
  assert.equal(requested.length, 5);
  assert.equal(calls.length, 0);
});

test('credential isolation strips sensitive env vars and passes secrets strictly via stdin', async t => {
  const root = scratch(t);
  const secret = randomUUID();
  assert.deepEqual(childEnvironment({ PATH: 'safe', SECRET: secret, NODE_OPTIONS: secret, GH_TOKEN: secret, LARKSUITE_CLI_CONFIG_DIR: secret }), { PATH: 'safe' });
  const seen = [];
  for (const app of ['main', 'procurement']) {
    mkdirSync(path.join(root, app));
    writeFileSync(path.join(root, app, 'credentials.json'), JSON.stringify({ app_id: 'cli_' + app, secret }));
    const result = await initializeAccount(root, app, (args, options) => {
      seen.push({ args, options });
      throw new Error(secret);
    });
    assert.equal(result.state, 'failed');
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0].options.env.LARKSUITE_CLI_CONFIG_DIR, seen[1].options.env.LARKSUITE_CLI_CONFIG_DIR);
  for (const { args, options } of seen) {
    assert.ok(!JSON.stringify([args, options.env]).includes(secret));
    assert.equal(options.input, secret + '\n');
    assert.equal(options.shell, false);
  }
});

test('progress card verification tolerates object key reordering while rejecting body/element drift', async t => {
  assert.notEqual(cardDigest({ elements: ['a', 'b'] }), cardDigest({ elements: ['b', 'a'] }));
  const { host, event, binding, act, transport } = fixture(t);
  let body;
  transport.sendCard = ({ content }) => { body = JSON.parse(content); throw new Error('lost'); };
  const pending = await act('card.open', first);
  const reordered = JSON.parse(JSON.stringify(body, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).reverse()) : value));
  let content;
  transport.findCard = key => ({
    key,
    message_id: 'om_back',
    chat_id: event.chat_id,
    app_id: binding.app_id,
    sender: { id: binding.bot_id, sender_type: 'app' },
    msg_type: 'interactive',
    body: { content },
  });
  for (const wrong of [
    JSON.stringify(reordered).replace(first.text, '另一件事'),
    JSON.stringify({ ...reordered, body: { elements: [...body.body.elements, {}] } }),
  ]) {
    content = wrong;
    assert.equal((await act('card.open', first)).state, 'unknown');
  }
  content = JSON.stringify(reordered);
  assert.equal((await act('card.open', first)).state, 'verified');
  const { key } = pending.receipt;
  host.journal.set(key, { ...pending, receipt: { ...pending.receipt, digest: digest(body), open_digest: digest(body) } });
  assert.equal((await act('card.open', first)).state, 'verified');
  assert.equal((await act('card.update', update(1))).state, 'accepted');
  assert.equal((await act('card.update', update(2, 'done'))).receipt.state, 'done');
  assert.equal((await act('card.update', update(3))).state, 'rejected');
});

test('edited messages and same-id content rewrites are blocked from invoking control commands', async t => {
  const { host, event } = fixture(t);
  let resets = 0;
  host.resetSession = () => { resets++; };
  const { receive: handle } = connector(host);
  assert.equal((await handle(event)).state, 'queued');
  for (const content of ['/clear', '/help', '/status']) {
    for (const input of [
      { ...event, content },
      { ...event, content, message_id: 'om_edited', create_time: '123', update_time: '124' },
    ]) {
      assert.equal((await handle(input)).state, 'rejected');
      assert.equal((await execute('session.control', {}, { ...host, event: input })).state, 'rejected');
    }
  }
  assert.equal(resets, 0);
});

test('serializes normal deliveries and /clear resets per chat window and drains cleanly', async t => {
  const { host, event } = fixture(t);
  const order = [];
  host.deliver = ({ data, receipt }) => {
    order.push(data.message_id);
    return { key: receipt.key, id: 'mail' };
  };
  host.resetSession = args => {
    order.push('reset');
    return { ...args, id: 'reset1', state: 'reset' };
  };
  const { receive: handle } = connector(host);
  const messages = ['前件', '/clear', '后件'].map((content, i) => ({ ...event, message_id: 'om_' + i, event_id: 'e' + i, content }));
  await Promise.all(messages.map(handle));
  assert.deepEqual(order, ['om_0', 'reset', 'om_2']);

  const stopped = [];
  const tail = Promise.withResolvers();
  const task = tag => signal => new Promise(resolve => signal.addEventListener('abort', () => { stopped.push(tag); resolve(); }));
  const service = serve({
    subscriptions: [task('reader')],
    processQueue: async signal => {
      await task('worker')(signal);
      await tail.promise;
      stopped.push('saved');
    },
  });
  await service.stopIntake();
  assert.deepEqual(stopped, ['reader']);
  const drain = service.drain();
  assert.deepEqual(stopped, ['reader', 'worker']);
  tail.resolve();
  await Promise.all([drain, service.closed]);
  assert.deepEqual(stopped, ['reader', 'worker', 'saved']);
});

test('status reports healthy vs degraded across multi-app event subscriptions without leaking extras', async () => {
  const ready = { ready: true, running: true, bus: true, pid: 42, secret: 'hidden' };
  const input = {
    generation: 'v3',
    apps: {
      main: { events: { [receive]: ready, [click]: ready, 'im.message.reaction.created_v1': ready } },
      procurement: { events: { [receive]: ready, [click]: ready, 'im.chat.member.bot.added_v1': ready } },
    },
    oldest_pending_at: null,
    durable: true,
    in_flight: 0,
    unknown: 0,
    last_delivery: null,
    orca: true,
    hub: true,
  };
  const read = async () => (await runCli(['status', '--json'], { snapshot: () => input })).data;
  const initial = await read();
  assert.equal(initial.health, 'healthy');
  assert.doesNotMatch(JSON.stringify(initial), /hidden/);
  Object.assign(input, { in_flight: 2, unknown: 1, oldest_pending_at: new Date(Date.now() - 60000).toISOString() });
  input.apps.procurement.events[click] = { ...ready, bus: false };
  const degraded = await read();
  assert.equal(degraded.health, 'degraded');
  assert.equal(degraded.apps.procurement.events[click].bus, false);
});
