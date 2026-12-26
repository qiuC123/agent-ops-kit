import { actorFor, digest, messageId, refused } from './policy.mjs';

export async function message(action, params, host, { tier, scope, target, binding }) {
  const { transport, journal, event } = host;
  const { message_id, chat_id } = event;
  if (action === 'message.read') {
    const row = await transport.readMessage(message_id);
    if (row?.message_id !== message_id || row.chat_id !== chat_id || row.deleted || row.recalled ||
        row.sender?.id !== event.sender_id || row.sender.sender_type !== 'user' || row.sender.id_type !== 'open_id' ||
        row.app_id && row.app_id !== event.app_id || typeof row.body?.content !== 'string') return refused('source_mismatch');
    return { tier, state: 'verified', data: { message_id, chat_id, content: row.body.content } };
  }
  if (action === 'file.get') {
    const { folder, attachment } = await host.resolveFile(params.ref, action, event);
    const file = await transport.download({ folder, message_id, attachment });
    if (!Number.isSafeInteger(file?.size_bytes) || file.size_bytes <= 0) return refused('file_mismatch');
    return { tier, state: 'verified', data: { ref: params.ref, size_bytes: file.size_bytes } };
  }
  const reaction = action === 'reaction';
  const key = digest([...scope, action, params.key ?? params.emoji]).slice(0, 48);
  const file = action === 'file.reply' && await host.resolveFile(params.ref, action, event);
  if (action === 'file.reply' && (!file || !/^[a-f0-9]{64}$/.test(file.digest) || typeof file.confirm !== 'function')) return refused('file_mismatch');
  const receipt = { ...target, key, digest: digest([params.text, params.ref, params.emoji, file?.digest]) };
  const prior = journal.get(key);
  if (prior) return prior.receipt.digest === receipt.digest ? prior : refused('key_conflict');
  const unknown = { tier, state: 'unknown', receipt };
  journal.set(key, unknown);
  try {
    let result;
    if (reaction) {
      const id = await transport.react({ message_id, emoji: params.emoji });
      if (typeof id !== 'string' || !/^[\w=-]{1,200}$/.test(id)) return unknown;
      result = { tier, state: 'accepted', receipt: { ...receipt, version: 1, external_id: id,
        undo: { action: 'unreact', message_id, reaction_id: id } } };
    } else {
      let sent;
      if (action === 'message.reply') sent = await transport.replyMessage({ message_id, key, text: params.text });
      else {
        sent = {};
        await transport.replyFile({ message_id, chat_id, key, file: file.file, folder: file.folder, delivery: sent,
          save: () => { if (messageId(sent.message_id)) journal.set(key, { ...unknown, receipt: { ...receipt, external_id: sent.message_id } }); },
          beforeSend: async () => {
            const current = await host.binding(event);
            if (actorFor(event, current) !== 'owner' || current.app !== host.app || current.exclusive !== true ||
                current.session_id !== binding.session_id || !Array.isArray(current.files) || !current.files.includes(params.ref)) throw new Error();
            await file.confirm();
          } });
        if (!sent.verified) return journal.get(key);
      }
      if (!messageId(sent?.message_id)) return unknown;
      result = { tier, state: sent.verified === true ? 'verified' : 'accepted', receipt: { ...receipt, external_id: sent.message_id } };
    }
    journal.set(key, result);
    return result;
  } catch { return unknown; }
}
