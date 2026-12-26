import { createHash, randomUUID } from 'node:crypto';

export const digest = (value, replacer) => createHash('sha256').update(JSON.stringify(value, replacer)).digest('hex');
export const messageKey = (app, event) => digest([app, event.app_id, event.message_id]).slice(0, 48);
export const edited = event => event.updated || Number(event.update_time) > 0 && Number(event.update_time) !== Number(event.create_time);
export const cardDigest = value => digest(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
export const refused = error => ({ state: 'rejected', error });
export const messageId = value => typeof value === 'string' && /^om_[\w-]{1,197}$/.test(value);
const present = value => typeof value === 'string' && !!value.trim();
const identity = ['app_id', 'tenant_key', 'chat_type', 'chat_id', 'generation'];

export function actorFor(event, binding) {
  if (!['main', 'procurement'].includes(binding?.app) || binding.active !== true || binding.stopped || !present(binding.session_id) || event.type !== 'im.message.receive_v1' ||
      !present(binding.open_id) || !present(binding.owner_id) || event.header?.tenant_key && event.header.tenant_key !== event.tenant_key ||
      !identity.every(field => present(binding[field]) && binding[field] === event[field]) ||
      !['p2p', 'group'].includes(event.chat_type) || !/^oc_[\w-]{1,197}$/.test(event.chat_id) ||
      !messageId(event.message_id) || event.sender_type !== 'user' || event.sender_id !== binding.open_id ||
      !/^ou_[\w-]+$/.test(binding.open_id) || !/^ou_[\w-]+$/.test(binding.owner_id) ||
      event.deleted || event.recalled || edited(event) || event.forwarded || event.upper_message_id || event.original_message_id ||
      event.forward_message_id || event.message_type === 'merge_forward' || event.header?.app_id && event.header.app_id !== event.app_id) return;
  if (binding.actor === 'owner' && binding.owner_id === binding.open_id) return 'owner';
  if (binding.actor === 'employee' && binding.owner_id !== binding.open_id && event.chat_type === 'p2p' && binding.exclusive === true) return 'employee';
}

export async function authorize(spec, params, host) {
  const { event, app, effect = {}, journal } = host;
  const binding = await host.binding(event);
  const actor = actorFor(event, binding), action = spec.name;
  if (!actor || app !== binding.app || !spec.actors.includes(actor)) return refused('identity_denied');
  if (event.quoted || event.parent_id || event.reply_to || event.root_id || event.thread_id || event.attachment || event.file_key ||
      event.attachments != null && !Array.isArray(event.attachments) || event.mentions != null && (!Array.isArray(event.mentions) || event.mentions.length) ||
      action !== 'file.get' && (event.attachments?.length || event.message_type !== 'text')) return refused('indirect_source');
  if (action.startsWith('card.') && binding.kind !== 'conversation') return refused('not_progress');
  if (action === 'file.get' && !event.attachments?.some(item => item.ref === params.ref)) return refused('file_denied');
  if (action === 'file.reply' && !(Array.isArray(binding.files) && binding.files.includes(params.ref))) return refused('file_denied');
  const scope = [app, event.app_id, event.tenant_key, event.chat_id, event.sender_id, binding.session_id, event.generation, event.message_id];
  const target = { app, chat_id: event.chat_id, in_reply_to: event.message_id };
  if (['message.read', 'file.get', 'status', 'session.control'].includes(action)) {
    if (binding.exclusive !== true) return refused('window_denied');
    return { tier: 'green', scope, target, binding };
  }
  if (!journal) return refused('journal_required');
  const risks = [];
  if (binding.exclusive !== true || effect.external) risks.push('external');
  if (effect.payment || effect.amount != null) risks.push('payment');
  if (effect.financial) risks.push('finance');
  if (effect.irreversible) risks.push('irreversible');
  if (risks.length || effect.operation && effect.operation !== action) {
    const operation = ['payment', 'finance', 'external', 'irreversible'].includes(effect.operation) ? effect.operation : action;
    const amount = Number.isSafeInteger(effect.amount) ? effect.amount : null;
    const summary = { action, ...target, operation, risks, amount, digest: digest([scope, action, params, effect]) };
    const key = 'approval:' + summary.digest, prior = journal.get(key);
    if (prior && prior.expires_at > Date.now()) return { tier: 'red', state: 'approval_required', data: prior };
    const data = { ...summary, expires_at: Date.now() + 300000, decision_key: randomUUID() };
    journal.set(key, data);
    try { await host.requestApproval?.(structuredClone(data)); } catch {}
    return { tier: 'red', state: 'approval_required', data };
  }
  return { tier: action === 'reaction' ? 'yellow' : 'green', scope, target, binding };
}
