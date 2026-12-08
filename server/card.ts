// The preview a chat app shows when a pot's link is pasted in it: a title, a
// line of text and a picture. A link to one request previews that request.

import { describeAgent, isAgentKind } from '../shared/agents'
import { currencyOf } from '../shared/money'
import type { Address, ConfigDetail, PayDetail, Pot, Proposal } from '../shared/types'

/** Where a purchase is paid on testnet, in place of a real shop. */
export const SHOP = '0x000000000000000000000000000000000000b07a' as Address

export const money = (amount: string | number) =>
  Number(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** What a proposal does, in plain words: "Pay $20.00 OUSD to Bruno". */
export function describe(pot: Pot, proposal: Proposal) {
  if (isAgentKind(proposal.kind)) return describeAgent(proposal)
  if (proposal.kind !== 'pay') return (proposal.detail as ConfigDetail).summary
  const detail = proposal.detail as PayDetail
  // Only an active member has a name here. A person who only asked to join picks their own
  // name, so a payee could pass as a member.
  const member = pot.members.find((m) => m.status === 'active' && same(m.address, detail.to))
  const payee = same(detail.to, SHOP)
    ? 'the shop'
    : (member?.name ?? `${detail.to.slice(0, 6)}…${detail.to.slice(-4)}`)
  return `Pay $${money(detail.amount)} ${currencyOf(detail.token).symbol} to ${payee}`
}

/** How much of the threshold a proposal has. */
export const weightOf = (pot: Pot, proposal: Proposal) =>
  proposal.approvals.reduce(
    (sum, address) => sum + (pot.members.find((m) => same(m.address, address))?.weight ?? 0),
    0,
  )

export type Card = { title: string; text: string }

/** The preview of a pot, or of one of its requests. */
export function cardOf(pot: Pot, requestId?: string | null): Card {
  const request = requestId ? pot.proposals.find((p) => p.id === requestId) : undefined
  if (request) {
    const detail = request.detail as PayDetail
    const memo = request.kind === 'pay' && detail.memo ? `${detail.memo} · ` : ''
    const state =
      request.status === 'open'
        ? `${weightOf(pot, request)} of ${pot.threshold} approved. Tap to approve.`
        : request.status === 'sent'
          ? request.kind === 'pay'
            ? 'Paid.'
            : 'Done.'
          : request.status === 'void'
            ? 'Cancelled.'
            : 'Failed.'
    return { title: describe(pot, request), text: `${memo}${pot.name} · ${state}` }
  }

  const active = pot.members.filter((m) => m.status === 'active').length
  if (pot.status === 'lobby')
    return {
      title: `Join ${pot.name}`,
      text: `${active} ${active === 1 ? 'friend is' : 'friends are'} in. Join with Face ID: a pot is shared money that moves only when enough of you approve.`,
    }
  const balance = pot.balance == null ? '' : `$${money(Number(BigInt(pot.balance)) / 1e6)} · `
  return {
    title: pot.name,
    text: `${balance}${pot.threshold} of ${active} approve each payment.`,
  }
}

const attribute = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Puts a card in a page's head, where chat apps look for it. */
export function withCard(html: string, card: Card, url: string) {
  const origin = new URL(url).origin
  const tags = [
    ['og:type', 'website'],
    ['og:site_name', 'pot'],
    ['og:title', card.title],
    ['og:description', card.text],
    ['og:url', url],
    ['og:image', `${origin}/card.jpg`],
    ['og:image:width', '1200'],
    ['og:image:height', '630'],
    ['twitter:card', 'summary_large_image'],
  ]
    .map(([name, value]) => `<meta property="${name}" content="${attribute(value!)}" />`)
    .join('\n    ')
  return (
    html
      // The page's own preview, of the home page, gives way to this one.
      .replace(/\s*<meta property="(?:og|twitter):[^>]*>/g, '')
      // Each new text is given by a function: in a plain string, `replace` reads `$&` and
      // `$'` as patterns, and a memo or a name can hold them.
      .replace(/<title>[^<]*<\/title>/, () => `<title>${attribute(card.title)} · pot</title>`)
      .replace(
        /<meta name="description"[^>]*>/,
        () => `<meta name="description" content="${attribute(card.text)}" />\n    ${tags}`,
      )
  )
}
