// Drives the server through a pot's whole life on Tempo testnet, with
// headless passkey-type keys in place of members' devices.
//
// It needs the network and the testnet faucet: `bun test`.

import { expect, test } from 'bun:test'
import { Account, createClient, P256 } from 'viem/tempo'
import { decode } from '../shared/wire'
import type { Pot, Receipt } from '../shared/types'

// Set POT_URL to test a running server, such as `wrangler dev`, in place of
// the in-process one.
const remote = process.env.POT_URL
process.env.POT_DB = ':memory:'
const local = remote ? null : (await import('../server/index')).default
const send = (request: Request) => (remote ? fetch(request) : local!.fetch(request))

const token = '0x20c0000000000000000000006a37DA5C996874BE'
const client = createClient({ feeToken: token, testnet: true })

async function call<T = Pot>(path: string, body?: unknown): Promise<T> {
  const response = await send(
    new Request(`${remote ?? 'http://pot.test'}/api${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }),
  )
  const json = (await response.json()) as { error?: string }
  if (!response.ok) throw new Error(json.error)
  return json as T
}

function person(name: string) {
  const key = Account.fromHeadlessWebAuthn(P256.randomPrivateKey(), {
    origin: 'http://pot.test',
    rpId: 'pot.test',
  })
  const member = {
    name,
    address: key.address,
    credentialId: name,
    publicKey: key.publicKey,
    kind: 'local',
  }
  return { key, member, address: key.address }
}

async function approve(pot: Pot, who: ReturnType<typeof person>) {
  const proposal = pot.proposals.find((p) => p.status === 'open')!
  const signature = await client.signTransaction({ ...decode(proposal.wire!), account: who.key })
  const next = await call(`/proposals/${proposal.id}/approvals`, {
    address: who.address,
    signature,
  })
  // A submission that Tempo refuses says why, so a rare failure can be traced.
  const after = next.proposals.find((p) => p.id === proposal.id)
  if (after?.status === 'failed') throw new Error(`Tempo refused the proposal: ${after.error}`)
  return next
}

test('a pot pays, gains a member and loses one', async () => {
  const [ana, bruno, carla, dana] = ['Ana', 'Bruno', 'Carla', 'Dana'].map(person) as [
    ReturnType<typeof person>,
    ReturnType<typeof person>,
    ReturnType<typeof person>,
    ReturnType<typeof person>,
  ]

  const { id, creatorToken } = await call<{ id: string; creatorToken: string }>('/pots', {
    name: 'Lisbon trip',
    member: ana.member,
  })
  await call(`/pots/${id}/members`, bruno.member)
  let pot = await call(`/pots/${id}/members`, carla.member)
  expect(pot.status).toBe('lobby')
  expect(pot.address).toBeNull()

  await expect(call(`/pots/${id}/seal`, { threshold: 2, creatorToken: 'wrong' })).rejects.toThrow()
  pot = await call(`/pots/${id}/seal`, { threshold: 2, creatorToken })
  expect(pot.status).toBe('open')
  expect(pot.address).toMatch(/^0x/)

  pot = await call(`/pots/${id}/fund`, {})

  // A second press right after the first must work too.

  pot = await call(`/pots/${id}/fund`, {})
  expect(BigInt(pot.balance!)).toBeGreaterThan(0n)

  // A payment needs two of the three members.
  pot = await call(`/pots/${id}/proposals`, {
    kind: 'pay',
    by: ana.address,
    to: dana.address,
    amount: '12.50',
    memo: 'dinner',
  })
  pot = await approve(pot, carla)
  expect(pot.proposals[0]!.status).toBe('open')
  pot = await approve(pot, ana)
  expect(pot.proposals[0]!.status).toBe('sent')
  const paid = await client.token.getBalance({ account: dana.address, token })
  expect(paid.amount).toBe(12_500_000n)

  // The receipt says what Tempo recorded: the block, and the fee in the payment's currency.
  const receipt = await call<Receipt>(`/proposals/${pot.proposals[0]!.id}/receipt`)
  expect(receipt).toMatchObject({ hash: pot.proposals[0]!.txHash, ok: true })
  expect(receipt.block).toBeGreaterThan(0)
  expect(receipt.at).toBeGreaterThan(0)
  expect(receipt.fee!.token.toLowerCase()).toBe(token.toLowerCase())
  expect(BigInt(receipt.fee!.amount)).toBeGreaterThan(0n)

  // The pot holds two currencies, and a payment can use either of them.

  expect(pot.balances).toHaveLength(2)

  const alpha = '0x20c0000000000000000000000000000000000001'

  pot = await call(`/pots/${id}/proposals`, {
    kind: 'pay',

    by: bruno.address,

    to: dana.address,

    amount: '3',

    token: alpha,
  })

  pot = await approve(pot, bruno)

  pot = await approve(pot, carla)

  expect(pot.proposals[0]!.status).toBe('sent')

  const inAlpha = await client.token.getBalance({ account: dana.address, token: alpha })

  expect(inAlpha.amount).toBe(3_000_000n)

  // Any member can repaint the pot, and nobody else can.

  pot = await call(`/pots/${id}/color`, { by: carla.address, color: 'sky' })

  expect(pot.color).toBe('sky')

  await expect(call(`/pots/${id}/color`, { by: dana.address, color: 'rose' })).rejects.toThrow()

  // Dana asks to join, and the members approve the update.
  pot = await call(`/pots/${id}/members`, dana.member)
  expect(pot.members.find((m) => m.name === 'Dana')!.status).toBe('pending')
  pot = await call(`/pots/${id}/proposals`, {
    kind: 'add',
    by: bruno.address,
    member: dana.address,
  })
  pot = await approve(pot, bruno)
  pot = await approve(pot, carla)
  expect(pot.proposals[0]!.status).toBe('sent')
  expect(pot.members.filter((m) => m.status === 'active')).toHaveLength(4)

  // The new member can approve at the new version, and the address is the same.
  const address = pot.address
  pot = await call(`/pots/${id}/proposals`, {
    kind: 'remove',
    by: dana.address,
    member: ana.address,
  })
  pot = await approve(pot, dana)
  pot = await approve(pot, bruno)
  expect(pot.proposals[0]!.status).toBe('sent')
  expect(pot.members.map((m) => m.name)).toEqual(['Bruno', 'Carla', 'Dana'])
  expect(pot.address).toBe(address)

  // A removed member's approval no longer counts.
  pot = await call(`/pots/${id}/proposals`, {
    kind: 'pay',
    by: dana.address,
    to: ana.address,
    amount: '1',
  })
  await expect(approve(pot, ana)).rejects.toThrow('Only members can approve.')

  // Only the creator deletes the pot, and then it is gone for every member.
  await expect(call(`/pots/${id}/delete`, { creatorToken: 'wrong' })).rejects.toThrow(
    'Only the person who opened the pot can delete it.',
  )
  await call(`/pots/${id}/delete`, { creatorToken })
  await expect(call(`/pots/${id}`)).rejects.toThrow('No such pot.')
}, 120_000)

test('a bounty pot pays the claim its members approve', async () => {
  const [ana, bruno, dev] = ['Ana', 'Bruno', 'Dev'].map(person) as [
    ReturnType<typeof person>,
    ReturnType<typeof person>,
    ReturnType<typeof person>,
  ]
  const alpha = '0x20c0000000000000000000000000000000000001'

  const { id, creatorToken } = await call<{ id: string; creatorToken: string }>('/pots', {
    name: 'foundry bounties',
    kind: 'bounty',
    member: ana.member,
  })
  await call(`/pots/${id}/members`, bruno.member)
  let pot = await call(`/pots/${id}/seal`, { threshold: 2, creatorToken })
  expect(pot.kind).toBe('bounty')
  pot = await call(`/pots/${id}/fund`, {})

  // Only a member can post a bounty.
  const bounty = { title: 'Fix the flaky fork test', link: '', amount: '25', token: alpha }
  await expect(call(`/pots/${id}/bounties`, { ...bounty, by: dev.address })).rejects.toThrow()
  pot = await call(`/pots/${id}/bounties`, { ...bounty, by: ana.address })
  const posted = pot.bounties[0]!
  expect(posted.status).toBe('open')

  // Anyone can claim it, with a real link to the work.
  const claim = { name: 'Dev', address: dev.address, link: 'https://github.com/x/y/pull/1' }
  await expect(
    call(`/bounties/${posted.id}/claims`, { ...claim, link: 'javascript:alert(1)' }),
  ).rejects.toThrow()
  pot = await call(`/bounties/${posted.id}/claims`, claim)
  const claimed = pot.bounties[0]!.claims[0]!
  expect(claimed.name).toBe('Dev')

  // A cancelled payout opens the bounty again.
  const payout = { kind: 'pay', by: ana.address, bounty: posted.id, claim: claimed.id }
  pot = await call(`/pots/${id}/proposals`, payout)
  expect(pot.bounties[0]!.status).toBe('paying')
  pot = await call(`/proposals/${pot.proposals[0]!.id}/cancel`, { by: ana.address })
  expect(pot.bounties[0]!.status).toBe('open')

  // The members approve the payout, and the claimant is paid in the bounty's currency.
  pot = await call(`/pots/${id}/proposals`, payout)
  pot = await approve(pot, ana)
  pot = await approve(pot, bruno)
  expect(pot.bounties[0]!.status).toBe('paid')
  expect(pot.bounties[0]!.txHash).toMatch(/^0x/)
  const paid = await client.token.getBalance({ account: dev.address, token: alpha })
  expect(paid.amount).toBe(25_000_000n)

  // A paid bounty takes no more claims.
  await expect(call(`/bounties/${posted.id}/claims`, claim)).rejects.toThrow()
}, 120_000)
