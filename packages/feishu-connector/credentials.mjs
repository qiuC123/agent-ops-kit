import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

export function childEnvironment(parent = process.env) {
  const allowed = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'LANG', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA'];
  return Object.fromEntries(allowed.filter(key => parent[key]).map(key => [key, parent[key]]));
}

export async function initializeAccount(privateRoot, app, run) {
  try {
    if (!['main', 'procurement'].includes(app) || !path.isAbsolute(privateRoot)) throw new Error();
    const root = realpathSync(privateRoot), directory = path.join(root, app), file = path.join(directory, 'credentials.json');
    if (!lstatSync(directory).isDirectory() || !lstatSync(file).isFile() || realpathSync(file) !== file) throw new Error();
    const { app_id, secret } = JSON.parse(readFileSync(file, 'utf8'));
    if (!/^cli_[a-zA-Z0-9]+$/.test(app_id) || typeof secret !== 'string' || !secret || /[\r\n]/.test(secret)) throw new Error();
    const env = { ...childEnvironment(), LARKSUITE_CLI_CONFIG_DIR: directory };
    const result = await run(['config', 'init', '--brand', 'feishu', '--app-id', app_id, '--app-secret-stdin'],
      { env, input: secret + '\n', stdio: 'pipe', shell: false });
    if (result?.code === 0) return { state: 'accepted' };
  } catch {}
  return { state: 'failed', error: 'account_unavailable' };
}
