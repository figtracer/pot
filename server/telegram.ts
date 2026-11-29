// The few Telegram Bot API calls the pot's bot needs.

/** One button under a message. It opens a link. */
export type Button = { text: string; url: string }

export type Telegram = {
  /** Sends a message and returns its id, or null if Telegram refused it. */
  send(chatId: string, html: string, buttons?: Button[]): Promise<number | null>
  edit(chatId: string, messageId: number, html: string, buttons?: Button[]): Promise<void>
  /** Points Telegram at the webhook and names the bot's commands. Returns the bot's username. */
  setup(hook: string, secret: string): Promise<string>
}

/** Telegram reads a small subset of HTML, so text from people is escaped. */
export const escape = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function telegram(token: string): Telegram {
  async function call<T>(method: string, body: unknown): Promise<T | null> {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const json = (await response.json().catch(() => null)) as { ok: boolean; result: T } | null
    if (!json?.ok) console.error(`telegram ${method} failed`, response.status)
    return json?.ok ? json.result : null
  }

  const keyboard = (buttons?: Button[]) =>
    buttons?.length ? { reply_markup: { inline_keyboard: [buttons] } } : {}

  const message = (html: string, buttons?: Button[]) => ({
    text: html,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...keyboard(buttons),
  })

  return {
    async send(chatId, html, buttons) {
      const sent = await call<{ message_id: number }>('sendMessage', {
        chat_id: chatId,
        ...message(html, buttons),
      })
      return sent?.message_id ?? null
    },
    async edit(chatId, messageId, html, buttons) {
      await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        ...message(html, buttons),
      })
    },
    async setup(hook, secret) {
      await call('setWebhook', {
        url: hook,
        secret_token: secret,
        allowed_updates: ['message', 'my_chat_member'],
      })
      await call('setMyCommands', {
        commands: [
          { command: 'pot', description: 'Show this chat’s pot, or set one up' },
          { command: 'pay', description: 'Ask the group to pay someone: /pay Bruno 20 for dinner' },
          {
            command: 'buy',
            description: 'Ask the group to buy something: /buy 50 gift card for Ana',
          },
        ],
      })
      const me = await call<{ username: string }>('getMe', {})
      return me?.username ?? ''
    },
  }
}
