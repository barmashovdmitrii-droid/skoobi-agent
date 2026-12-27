// Собственный чат Скуби на этом устройстве, без внешнего мессенджера.
//
// Адрес лежит в том же пространстве tg:-JID, что и чаты именованных ботов:
// `tg:<bot>:<chat>` с зарезервированным ботом `local`. Поэтому память, история,
// задачи и проверки владельца работают с ним по тем же правилам, без второй
// копии этих правил. Настоящий Telegram-бот занять это имя не может: каналу
// telegram запрещён bot id `local` (telegram-bot-config.ts).
export const LOCAL_BOT_ID = 'local';
/** Меньше любого настоящего Telegram id, с человеком не пересекается. */
export const LOCAL_OWNER_ID = '1';
export const LOCAL_OWNER_JID = `tg:${LOCAL_BOT_ID}:${LOCAL_OWNER_ID}`;
export const LOCAL_OWNER_FOLDER = 'local_owner';

export function isLocalOwnerJid(jid: string): boolean {
  return jid === LOCAL_OWNER_JID;
}

/**
 * The sender this device's own authenticated chat reports. All three parts are
 * required: the bare id `1` means nothing in any other chat.
 */
export function isLocalOwnerSender(sender: {
  botId?: string;
  chatId: string | number;
  fromId: string | number | null | undefined;
}): boolean {
  return (
    sender.botId === LOCAL_BOT_ID &&
    String(sender.chatId) === LOCAL_OWNER_ID &&
    String(sender.fromId ?? '') === LOCAL_OWNER_ID
  );
}

const MESSAGE_ID_PREFIX = 'local-';

/** Id in the engine of a message the app sent with this uuid. */
export function localMessageId(turnId: string): string {
  return MESSAGE_ID_PREFIX + turnId;
}

/** The app's uuid of the question a run answers; undefined for other chats. */
export function localTurnId(
  chatJid: string,
  messageIds: readonly string[] = [],
): string | undefined {
  if (!isLocalOwnerJid(chatJid)) return undefined;
  return messageIds
    .find((id) => id.startsWith(MESSAGE_ID_PREFIX))
    ?.slice(MESSAGE_ID_PREFIX.length);
}
