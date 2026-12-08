// Spike: a 2-of-2 pot whose two member keys live on this computer, made
// through Pot's HTTP API on any server and network.
//
// The keys are browser keys ("local" keys), made exactly as the web client
// makes them in `createLocal`: a P-256 key that signs as a headless WebAuthn
// credential. They are saved to one file, readable by its owner alone, so a
// browser profile can act as both members later, for example in a film.
//
//   bun spike/mainnet-pot.ts create --server <url> --network <testnet|mainnet> --keys <file> [--name <name>]
//   bun spike/mainnet-pot.ts show --keys <file>
//   bun spike/mainnet-pot.ts inject --keys <file> --out <file.js>
//   bun spike/mainnet-pot.ts live --network <testnet|mainnet> [--server <url>]
//
// `create` refuses to go on when the server does not put the pot on the
// network it was asked for, so a mainnet pot never lands on a testnet server
// by mistake. `inject` writes a script that puts both keys and the pot in a
// browser's localStorage, in the formats of `pot:keys` and `pot:pots`. The
// script holds the private keys, so it is written with mode 0600 and never
// printed. Nothing here prints a private key. `live` says whether the network
// has configurable accounts yet, and which network the server makes new pots on.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { Account, Addresses, Chain, createClient, P256 } from 'viem/tempo'
import { signInHash } from '../shared/signin'
import type { Pot } from '../shared/types'

export type Network = 'testnet' | 'mainnet'

/** A key in the shape of the web client's `Key`, so the browser takes it as it is. */
export type LocalKey = {
  name: string
  address: `0x${string}`
  credentialId: string
  publicKey: `0x${string}`
  kind: 'local'
  privateKey: `0x${string}`
  self: boolean
  tokens: Record<string, string>
}

export type Saved = {
  server: string
  network: Network
  pot: { id: string; name: string; address: `0x${string}` | null; creatorToken: string } | null
  keys: LocalKey[]
}

/** Signs as the web client does: a WebAuthn assertion for the page's origin. */
export function signer(key: LocalKey, server: string) {
  const { origin, hostname } = new URL(server)
  return Account.fromHeadlessWebAuthn(key.privateKey, { origin, rpId: hostname })
}

/** Calls the pot server. A refusal keeps the server's words and code. */
export async function call<T = Pot>(server: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${server}/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = (await response.json().catch(() => ({ error: `HTTP ${response.status}` }))) as {
    error?: string
    code?: string
  }
  if (!response.ok)
    throw Object.assign(new Error(json.error ?? `HTTP ${response.status}`), { code: json.code })
  return json as T
}

/** Reads a saved key file. */
export const load = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Saved

// The file holds private keys, so it and its folder are readable by their owner alone. The
// mode is set again after each write, in case the file existed with another one.
function save(file: string, saved: Saved) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  chmodSync(dirname(file), 0o700)
  writeFileSync(file, JSON.stringify(saved, null, 2), { mode: 0o600 })
  chmodSync(file, 0o600)
}

/** The same key that `createLocal` makes in a browser. */
function makeKey(name: string, self: boolean): LocalKey {
  const privateKey = P256.randomPrivateKey()
  const account = Account.fromHeadlessWebAuthn(privateKey, { origin: 'x', rpId: 'x' })
  return {
    name,
    address: account.address,
    credentialId: `local:${account.address}`,
    publicKey: account.publicKey,
    kind: 'local',
    privateKey,
    self,
    tokens: {},
  }
}

const asMember = ({ name, address, credentialId, publicKey, kind }: LocalKey) => ({
  name,
  address,
  credentialId,
  publicKey,
  kind,
})

/** A key's answer to a fresh sign-in challenge, as a browser key sends it. */
async function proof(server: string, key: LocalKey) {
  const { challenge } = await call<{ challenge: string }>(server, '/challenge', {})
  return { challenge, signature: await signer(key, server).sign({ hash: signInHash(challenge) }) }
}

/**
 * What a browser keeps for these keys and this pot: the values of `pot:keys` and `pot:pots`.
 * The first key is the person at the browser, and the second one a friend whose key is there too.
 */
export function browserState(saved: Saved) {
  if (!saved.pot) throw new Error('The key file has no pot yet.')
  return {
    keys: saved.keys,
    pots: [{ id: saved.pot.id, name: saved.pot.name, creatorToken: saved.pot.creatorToken }],
  }
}

/** A script that puts the keys and the pot in a page's localStorage. */
export function injectScript(saved: Saved) {
  const { keys, pots } = browserState(saved)
  return `localStorage.setItem('pot:keys', ${JSON.stringify(JSON.stringify(keys))});
localStorage.setItem('pot:pots', ${JSON.stringify(JSON.stringify(pots))});`
}

async function create(file: string, server: string, network: Network, name: string) {
  if (existsSync(file)) throw new Error(`${file} exists. Pick a new file, so no key is lost.`)
  const [ana, bea] = [makeKey('Ana', true), makeKey('Bea', false)] as [LocalKey, LocalKey]
  const saved: Saved = { server, network, pot: null, keys: [ana, bea] }
  // The keys are saved before the server sees them, so a pot that gets money always has them.
  save(file, saved)

  const opened = await call<{ id: string; creatorToken: string; memberToken?: string }>(
    server,
    '/pots',
    { name, network, member: asMember(ana), ...(await proof(server, ana)) },
  )
  if (opened.memberToken) ana.tokens[opened.id] = opened.memberToken
  saved.pot = { id: opened.id, name, address: null, creatorToken: opened.creatorToken }
  save(file, saved)

  const joined = await call<Pot & { memberToken?: string }>(server, `/pots/${opened.id}/members`, {
    ...asMember(bea),
    ...(await proof(server, bea)),
  })
  if (joined.memberToken) bea.tokens[opened.id] = joined.memberToken
  save(file, saved)

  // A server from before pots had a network names none, and its pots are on testnet.
  const on = (joined as { network?: Network }).network ?? 'testnet'
  if (on !== network)
    throw new Error(
      `The server put the pot on ${on}, not ${network}. The lobby stays open and holds no money. Deploy the server for ${network} first.`,
    )

  const pot = await call(server, `/pots/${opened.id}/seal`, {
    threshold: 2,
    creatorToken: opened.creatorToken,
  })
  saved.pot.address = pot.address
  save(file, saved)
  console.log(
    JSON.stringify(
      {
        pot: pot.id,
        address: pot.address,
        network: on,
        rule: `${pot.threshold} of ${pot.members.length}`,
        members: pot.members.map((m) => `${m.name} ${m.address}`),
        page: `${server}/p/${pot.id}`,
        keys: file,
      },
      null,
      2,
    ),
  )
}

async function show(file: string) {
  const saved = load(file)
  if (!saved.pot) throw new Error('The key file has no pot yet.')
  const pot = await call(saved.server, `/pots/${saved.pot.id}`)
  console.log(
    JSON.stringify(
      {
        pot: pot.id,
        name: pot.name,
        status: pot.status,
        network: (pot as { network?: Network }).network ?? 'testnet',
        address: pot.address,
        balances: pot.balances,
        agents: pot.agents.map((a) => ({ name: a.name, status: a.status })),
        open: pot.proposals.filter((p) => p.status === 'open').map((p) => p.kind),
        page: `${saved.server}/p/${pot.id}`,
      },
      null,
      2,
    ),
  )
}

function inject(file: string, out: string) {
  const script = injectScript(load(file))
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 })
  writeFileSync(out, script, { mode: 0o600 })
  chmodSync(out, 0o600)
  console.log(
    `Wrote ${out}. It holds both private keys: keep it, and never paste it in a page you do not own.`,
  )
}

/**
 * Whether the network has the accounts that a pot is: Tempo turns them on with an upgrade, and
 * from then on their precompile has code. The server asks the same question before a new pot.
 */
async function live(network: Network, server?: string) {
  const chain = network === 'mainnet' ? Chain.mainnet : Chain.testnet
  const client = createClient({ chain })
  const code = await client.getCode({ address: Addresses.configurableAccount })
  const block = await client.getBlockNumber()
  const usual = server
    ? await call<{ network: string }>(server, '/network').then(
        (r) => r.network,
        // A server from before pots had a network has no such route, and makes testnet pots.
        () => 'testnet (no /api/network)',
      )
    : undefined
  console.log(
    JSON.stringify(
      {
        network,
        chainId: chain.id,
        block: block.toString(),
        accounts: Boolean(code),
        server: usual,
      },
      null,
      2,
    ),
  )
  if (!code) process.exit(1)
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const flag = (name: string) => {
    const at = argv.indexOf(name)
    return at === -1 ? undefined : argv[at + 1]
  }
  const keys = flag('--keys') ?? ''
  const command = argv[0]
  if (command === 'live') {
    const network = flag('--network')
    if (network !== 'testnet' && network !== 'mainnet')
      throw new Error('Give the network: --network testnet or --network mainnet.')
    await live(network, flag('--server')?.replace(/\/$/, ''))
  } else if (!keys) throw new Error('Give the key file: --keys <file>.')
  else if (command === 'create') {
    const server = flag('--server')?.replace(/\/$/, '')
    const network = flag('--network')
    if (!server) throw new Error('Give the server: --server <url>.')
    if (network !== 'testnet' && network !== 'mainnet')
      throw new Error('Give the network: --network testnet or --network mainnet.')
    await create(keys, server, network, flag('--name') ?? 'Crossover')
  } else if (command === 'show') await show(keys)
  else if (command === 'inject') {
    const out = flag('--out')
    if (!out) throw new Error('Give the file for the script: --out <file.js>.')
    inject(keys, out)
  } else throw new Error('Commands: create, show, inject, live.')
}
