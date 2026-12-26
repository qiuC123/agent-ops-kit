import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claimSecondary, openGroupQueue } from '../packages/feishu-connector/group-claims.mjs';

function tempSqlite(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-ops-claims-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'inbox.sqlite');
}

test('pins ownership to main when message is already sending or delivered, while other chats remain claimable', t => {
  const sqliteFile = tempSqlite(t);
  const group = 'oc_shared_group';
  using db = openGroupQueue(sqliteFile);
  for (const mail of [null, 'msg_receipt_1']) {
    const id = mail ? 'om_delivered' : 'om_sending';
    db.prepare('INSERT INTO messages(chat, id, sending, mail) VALUES(?, ?, 1, ?)').run(group, id, mail);
    assert.equal(claimSecondary(sqliteFile, group, id), mail ? 'delivered' : 'pending');
    assert.equal(claimSecondary(sqliteFile, 'oc_other_group', id), 'claimed');
  }
});

test('two independent OS processes racing on 50 message keys yield strictly exclusive winners', async t => {
  const sqliteFile = tempSqlite(t);
  const moduleUrl = new URL('../packages/feishu-connector/group-claims.mjs', import.meta.url).href;

  const workers = ['main', 'secondary'].map(owner => {
    const child = spawn(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--input-type=module',
        '-e',
        `import { openGroupQueue, claimGroup } from '${moduleUrl}';
         const db = openGroupQueue(process.argv[1]);
         process.send('ready');
         process.once('message', () => {
           const wins = Array.from({ length: 50 }, (_, i) => claimGroup(db, 'oc_daily', 'om_race_' + i, process.argv[2]));
           db.close();
           process.send(wins);
           process.disconnect();
         });`,
        sqliteFile,
        owner,
      ],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true },
    );
    t.after(() => { if (child.exitCode === null) child.kill(); });
    return { child, ready: once(child, 'message'), done: once(child, 'exit') };
  });

  await Promise.all(workers.map(w => w.ready));
  const [[mainWins], [secondaryWins]] = await Promise.all(workers.map(({ child }) => {
    const reply = once(child, 'message');
    child.send('go');
    return reply;
  }));
  for (const worker of workers) {
    assert.equal((await worker.done)[0], 0);
  }
  assert.equal(mainWins.length, 50);
  assert.ok(mainWins.every((won, idx) => won !== secondaryWins[idx]));
});
