// Spike: pays from a pot whose member keys are in a key file that
// `spike/mainnet-pot.ts` wrote. It is an ordinary payment request: the first
// key asks, and each key approves as a member's device would, after it
// rebuilds the call from what the request says.
//
//   bun spike/pot-pay.ts --keys <file> --to <address> --amount <dollars> [--token <address>] [--memo <text>] [--dry-run]
//   bun spike/pot-pay.ts --keys <file> --to <address> --rest [--reserve <dollars>] [--token <address>] [--dry-run]
//
// `--rest` pays all of the token that the pot holds but `--reserve` (default
// 0.01), because the fee of a payment is paid in the same token and a payment
// of the whole balance would leave nothing for it. If the request's highest
// possible fee does not fit in the reserve, the request is cancelled and
// nothing is signed. `--dry-run` only says what it would pay.

import { formatUnits, isAddress, parseUnits } from 'viem'
import { Chain } from 'viem/tempo'
import { matches } from '../shared/rebuild'
import { signInHash } from '../shared/signin'
import { decode } from '../shared/wire'
import type { Pot, Proposal } from '../shared/types'
import { call, type LocalKey, load, type Saved, signer } from './mainnet-pot'

const OUSD = '0x20c0000000000000000000006a37DA5C996874BE'
const chains = { testnet: Chain.testnet, mainnet: Chain.mainnet }

const argv = process.argv.slice(2)
const flag = (name: string) => {
  const at = argv.indexOf(name)
  return at === -1 ? undefined : argv[at + 1]
}
const has = (name: string) => argv.includes(name)

const keysFile = flag('--keys')
const to = flag('--to') ?? ''
if (!keysFile) throw new Error('Give the key file: --keys <file>.')
if (!isAddress(to)) throw new Error('Give the recipient: --to <address>.')
if (has('--rest') === Boolean(flag('--amount')))
  throw new Error('Give either --amount <dollars> or --rest.')

const saved: Saved = load(keysFile)
if (!saved.pot) throw new Error('The key file has no pot.')
const { server } = saved
const potId = saved.pot.id
const [asker] = saved.keys as [LocalKey]
const token = (flag('--token') ?? OUSD).toLowerCase()
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** Signs a key in for its token in the pot, as the web client does when it has none. */
async function prove(key: LocalKey) {
  const { challenge } = await call<{ challenge: string }>(server, '/challenge', {
    address: key.address,
  })
  const { tokens } = await call<{ tokens: Record<string, string> }>(server, '/tokens', {
    address: key.address,
    challenge,
    signature: await signer(key, server).sign({ hash: signInHash(challenge) }),
  })
  Object.assign(key.tokens, tokens)
}

/** A request in a member's name, with the member's token. A refused token is renewed once. */
async function act<T = Pot>(key: LocalKey, path: string, body: Record<string, unknown>) {
  if (!key.tokens[potId]) await prove(key)
  const post = () =>
    call<T>(server, path, { ...body, by: key.address, memberToken: key.tokens[potId] })
  try {
    return await post()
  } catch (error) {
    if ((error as { code?: string }).code !== 'token') throw error
    await prove(key)
    return post()
  }
}

/** One member's approval, signed only if the call can be rebuilt from what the request shows. */
async function approve(pot: Pot, proposal: Proposal, key: LocalKey) {
  const request = decode(proposal.wire!)
  if (!matches(pot, proposal, request))
    throw new Error('The request does not match what it says. Nothing was signed.')
  const network = (pot as { network?: keyof typeof chains }).network ?? 'testnet'
  const chain = chains[network]
  const account = signer(key, server)
  const signature = await account.signTransaction(
    { ...request, account, chainId: chain.id } as never,
    { serializer: chain.serializers?.transaction } as never,
  )
  return call(server, `/proposals/${proposal.id}/approvals`, { address: key.address, signature })
}

let pot = await call(server, `/pots/${potId}`)
const network = (pot as { network?: keyof typeof chains }).network ?? 'testnet'
if (network !== saved.network)
  throw new Error(
    `The server says the pot is on ${network}, but the key file says ${saved.network}.`,
  )
const held = BigInt(pot.balances.find((b) => same(b.token, token))?.amount ?? '0')
const reserve = parseUnits(flag('--reserve') ?? '0.01', 6)
let amount = has('--rest') ? held - reserve : parseUnits(flag('--amount')!, 6)
if (amount <= 0n)
  throw new Error(`The pot holds ${formatUnits(held, 6)} of ${token}, which leaves nothing to pay.`)
if (amount > held)
  throw new Error(
    `The pot holds ${formatUnits(held, 6)} of ${token}, less than ${formatUnits(amount, 6)}.`,
  )

const plan = {
  pot: potId,
  network,
  from: pot.address,
  to,
  token,
  held: formatUnits(held, 6),
  amount: formatUnits(amount, 6),
}
if (has('--dry-run')) {
  // For the rest, the real run pays more than this: all but the request's fee cap, which is
  // known only once the server prepares the request.
  const rest = has('--rest')
    ? { amount: `up to ${formatUnits(held, 6)} less a fee cap near 0.001` }
    : {}
  console.log(JSON.stringify({ ...plan, ...rest, dryRun: true }, null, 2))
  process.exit(0)
}

/**
 * Opens the payment request and reads the highest fee it can cost, in the token: gas times its
 * highest price, which Tempo counts in units of 10^-18 dollars, while a token has 6 decimals.
 */
async function propose(value: bigint) {
  pot = await act(asker, `/pots/${potId}/proposals`, {
    kind: 'pay',
    to,
    amount: formatUnits(value, 6),
    token,
    memo: flag('--memo') ?? 'What was left, back to its owner',
  })
  const opened = pot.proposals.find(
    (p) => p.status === 'open' && p.kind === 'pay' && same((p.detail as { to: string }).to, to),
  )
  if (!opened) throw new Error('The server did not open the request.')
  const { gas = 0n, maxFeePerGas = 0n } = decode(opened.wire!) as {
    gas?: bigint
    maxFeePerGas?: bigint
  }
  return { proposal: opened, maxFee: (gas * maxFeePerGas) / 10n ** 12n }
}

let { proposal, maxFee } = await propose(amount)
// For the rest, the reserve only has to hold the fee. When the fee's cap is well below the
// reserve, the request is made again for all but that cap, so less dust stays in the pot.
if (has('--rest') && held - maxFee - amount > parseUnits('0.001', 6)) {
  await act(asker, `/proposals/${proposal.id}/cancel`, {})
  amount = held - maxFee
  plan.amount = formatUnits(amount, 6)
  ;({ proposal, maxFee } = await propose(amount))
}
if (amount + maxFee > held) {
  await act(asker, `/proposals/${proposal.id}/cancel`, {})
  throw new Error(
    `The fee can be up to ${formatUnits(maxFee, 6)}, which does not fit beside ${formatUnits(amount, 6)}. The request was cancelled. Raise --reserve.`,
  )
}

for (const key of saved.keys) pot = await approve(pot, proposal, key)

// The last approval submits the request. Wait for Tempo's answer.
let done = pot.proposals.find((p) => p.id === proposal.id)!
for (let i = 0; i < 40 && done.status === 'open'; i++) {
  await Bun.sleep(3000)
  pot = await call(server, `/pots/${potId}`)
  done = pot.proposals.find((p) => p.id === proposal.id)!
}
console.log(
  JSON.stringify(
    {
      ...plan,
      maxFee: formatUnits(maxFee, 6),
      status: done.status,
      error: done.error,
      tx: done.txHash ? `${chains[network].blockExplorers?.default.url}/tx/${done.txHash}` : null,
      balances: pot.balances,
    },
    null,
    2,
  ),
)
if (done.status !== 'sent') process.exit(1)
