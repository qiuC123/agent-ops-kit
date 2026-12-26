import { digest, edited, messageKey, refused } from './policy.mjs';
import { status } from './status.mjs';

export const isCommand = content => ['/help', '/status', '/clear'].includes(content);

function shortcut(event) {
  if (event?.message_type !== 'text' || event.type !== 'im.message.receive_v1' || event.forwarded || event.quoted ||
      event.root_id || event.reply_to || event.parent_id || event.thread_id || event.attachment || event.file_key ||
      event.forward_message_id || event.original_message_id || event.upper_message_id || edited(event) || event.deleted || event.recalled ||
      [event.mentions, event.attachments].some(items => items != null && (!Array.isArray(items) || items.length))) return;
  if (isCommand(event.content)) return event.content;
}

export async function control(host, { binding, target, scope }, version) {
  const { event, journal } = host;
  const command = shortcut(event);
  if (!command || binding.actor !== 'owner' || binding.kind !== 'conversation') return refused('invalid_command');
  if (journal) {
    const key = messageKey(host.app, event), prior = journal.get(key);
    const hash = digest([scope, command]);
    if (prior && (prior.state !== 'control' || prior.receipt?.digest !== hash)) return refused('event_conflict');
    if (!prior) journal.set(key, { state: 'control', receipt: { digest: hash } });
  }
  if (command === '/help') return { state: 'verified', data: { text: '/help 查看帮助，/status 查看本会话与连接器状态，/clear 请求重置当前对话上下文。支持原窗文字、文件、进度卡和表情。' } };
  if (command === '/status') {
    const health = await status(version, host.snapshot);
    const label = { healthy: '正常', degraded: '部分不可用', unknown: '尚未取得体检数据' }[health.health];
    return { state: 'verified', data: { text: `当前会话已绑定，连接器${label}。在途 ${health.in_flight ?? '未知'}，未知回执 ${health.unknown ?? '未知'}。`, health } };
  }
  if (typeof host.resetSession !== 'function') return { state: 'unsupported', data: { text: '宿主不支持重置当前对话上下文，未执行。' } };
  if (!journal) return refused('journal_required');
  const key = 'reset:' + digest(['reset', host.app, event.app_id, event.message_id]).slice(0, 42);
  const receipt = { ...target, key, digest: digest(scope) };
  const prior = journal.get(key);
  if (prior) return prior.receipt.digest === receipt.digest ? prior : refused('binding_changed');
  const unknown = { state: 'unknown', receipt, data: { text: '未取得重置上下文的回执，请先核实。' } };
  journal.set(key, unknown);
  try {
    const ack = await host.resetSession({ session_id: binding.session_id, generation: binding.generation, key });
    if (ack?.key !== key || ack.session_id !== binding.session_id || ack.state !== 'reset' ||
        typeof ack.id !== 'string' || !/^[\w-]{1,128}$/.test(ack.id)) return unknown;
    const result = { state: 'verified', receipt: { ...receipt, external_id: ack.id }, data: { text: '当前对话上下文已重置，历史记录和授权保留。' } };
    journal.set(key, result);
    return result;
  } catch { return unknown; }
}
