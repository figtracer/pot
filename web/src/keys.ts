// The keys this browser holds, and everything that signs with them.
//
// A passkey never leaves the device's authenticator. A `local` key is a plain
// P-256 key in localStorage: it exists for the solo demo's friends and as a
// fallback for browsers without passkeys.

import * as Passkey from 'ox/WebAuthnP256'
import { Account, AccountConfig, Actions, createClient, P256, WebAuthnP256 } from 'viem/tempo'
import { currencies, currencyOf, decimals } from '../../shared/money'
import { chains } from '../../shared/network'
import { signInHash } from '../../shared/signin'
import { decode } from '../../shared/wire'
import type { Address, ConfigDetail, NewMember, PayDetail, Pot, Proposal } from '../../shared/types'
import { parseUnits, toHex } from 'viem'
import { api } from './api'

const token = currencies[0]!.token

const clients = {
  testnet: createClient({ chain: chains.testnet, feeToken: token }),
  mainnet: createClient({ chain: chains.mainnet, feeToken: token }),
}

export type Key = NewMember & {
  privateKey?: `0x${string}`
  // The person at this browser, as opposed to a demo friend.
  self: boolean
  // Made for the solo demo. Such a key acts in its demo pot only: it is never the
  // person's key for a real pot, and it leaves with the demo pot.
  demo?: boolean
  // The secret the server gave this key in each pot, by pot id, when the key proved itself.
  // A request that a member makes carries it, because the member's address alone is public.
  tokens?: Record<string, string>
}

const store = 'pot:keys'

export function keys(): Key[] {
  try {
    return JSON.parse(localStorage.getItem(store) ?? '[]')
  } catch {
    return []
  }
}

function save(key: Key) {
  const rest = keys().filter((k) => k.address !== key.address)
  localStorage.setItem(store, JSON.stringify([...rest, key]))
  return key
}

/** Keeps the tokens that the server gave a key. The key stays where it is in the list. */
function keep(key: Key, tokens: Record<string, string>) {
  const next = keys().map((k) =>
    k.address === key.address ? { ...k, tokens: { ...k.tokens, ...tokens } } : k,
  )
  localStorage.setItem(store, JSON.stringify(next))
}

/** The person's own key, for real pots. A demo key is not one. */
export const self = () => keys().find((k) => k.self && !k.demo)

/** Takes the keys of a pot's demo members out of this browser. The person's own key stays. */
export function dropFriends(pot: Pot) {
  const members = new Set(pot.members.map((m) => m.address.toLowerCase()))
  const kept = keys().filter((k) => (k.self && !k.demo) || !members.has(k.address.toLowerCase()))
  localStorage.setItem(store, JSON.stringify(kept))
}

/** Takes keys out of this browser, such as those of a demo pot that was not built. */
export function drop(made: Key[]) {
  const gone = new Set(made.map((k) => k.address))
  localStorage.setItem(store, JSON.stringify(keys().filter((k) => !gone.has(k.address))))
}

export const passkeysWork = () =>
  typeof window.PublicKeyCredential === 'function' && window.isSecureContext

/** A key that lives in this browser only. */
export function createLocal(name: string, isSelf: boolean, demo = false): Key {
  const privateKey = P256.randomPrivateKey()
  const account = signer({ kind: 'local', privateKey } as Key)
  return save({
    name,
    address: account.address,
    credentialId: `local:${account.address}`,
    publicKey: account.publicKey,
    kind: 'local',
    privateKey,
    self: isSelf,
    ...(demo ? { demo } : {}),
  })
}

/** Creates a passkey for the person at this browser. */
export async function createPasskey(name: string): Promise<Key> {
  const credential = await WebAuthnP256.createCredential({
    label: `${name} (pot)`,
    // A fresh user id, so a second passkey never replaces the first one.
    userId: crypto.getRandomValues(new Uint8Array(16)),
  })
  const account = Account.fromWebAuthnP256(credential)
  return save({
    name,
    address: account.address,
    credentialId: credential.id,
    publicKey: credential.publicKey,
    kind: 'passkey',
    self: true,
  })
}

function signer(key: Key) {
  if (key.kind === 'local')
    return Account.fromHeadlessWebAuthn(key.privateKey!, {
      origin: location.origin,
      rpId: location.hostname,
    })
  return Account.fromWebAuthnP256({
    id: key.credentialId,
    publicKey: key.publicKey as `0x${string}`,
  })
}

export const asMember = ({ name, address, credentialId, publicKey, kind }: Key): NewMember => ({
  name,
  address,
  credentialId,
  publicKey,
  kind,
})

/**
 * What a member's request carries: who acts, and the token that proves it. The field is not
 * `token`, which in a request to pay is the currency.
 */
const acting = (potId: string, key: Key) => ({
  by: key.address,
  // Read from the store, because the caller's copy of the key can be from before a proof.
  memberToken: keys().find((k) => k.address === key.address)?.tokens?.[potId],
})

// A sign-in challenge that waits for the next proof. Safari lets a page ask for a passkey
// only right after a press, and a call to the server between the press and the prompt can
// make it refuse. So a page fetches a challenge before the press, and the press goes straight
// to the signature. The challenge is for no address: it serves whichever key proves next.
let spare: { challenge: string; at: number } | null = null
let fetching = false
// The server keeps a challenge for five minutes. One that is older than four is not used.
const SPARE_MS = 4 * 60_000

const fresh = () => spare !== null && Date.now() - spare.at < SPARE_MS

/** Fetches a challenge ahead of a press. It does nothing while a fresh one waits. */
export function warm() {
  if (fetching || fresh()) return
  fetching = true
  api<{ challenge: string }>('/challenge', {})
    .then(
      ({ challenge }) => {
        spare = { challenge, at: Date.now() }
      },
      // With no challenge ready, the press fetches one itself.
      () => {},
    )
    .finally(() => {
      fetching = false
    })
}

/** Gets a challenge ready when a key of this browser has no token for the pot yet. */
export function ready(pot: Pot) {
  if (held(pot).some((k) => !k.tokens?.[pot.id])) warm()
}

/** The challenge for one proof: the one that waits, or else a new one from the server. */
async function challenge() {
  const waiting = fresh() ? spare!.challenge : null
  // A challenge is answered once.
  spare = null
  return waiting ?? (await api<{ challenge: string }>('/challenge', {})).challenge
}

/**
 * A key's answer to a sign-in challenge, which proves the key to the server. The server
 * sends random bytes and the key signs the sign-in hash of them, never the bytes themselves.
 * A browser key signs in silence. A passkey asks for Face ID or Touch ID.
 */
async function answer(key: Key) {
  const asked = await challenge()
  return { challenge: asked, signature: await signer(key).sign({ hash: signInHash(asked) }) }
}

/**
 * Proves a key to the server, which answers with the token of every pot the key is in. All of
 * them are kept, so one proof serves each of those pots.
 */
async function prove(key: Key) {
  const { tokens } = await api<{ tokens: Record<string, string> }>('/tokens', {
    address: key.address,
    ...(await answer(key)),
  })
  keep(key, tokens)
}

/**
 * Signs in with a passkey this browser has not seen, such as one synced from a phone. One
 * prompt does it. The request names no passkey, so the browser offers the ones of this site,
 * and the one that the person picks signs the sign-in hash. The server finds the key by the
 * id of the passkey, checks the signature, and only then says which pots the key is in.
 */
export async function signIn() {
  const asked = await challenge()
  const { raw, metadata, signature } = await Passkey.sign({ challenge: signInHash(asked) })
  const found = await api<{
    publicKey: `0x${string}`
    name: string
    pots: { id: string; name: string; token: string }[]
  }>('/signin', {
    credentialId: raw.id,
    challenge: asked,
    // The public key is a part of a whole signature, and this browser does not have it yet.
    // The server puts these parts together with the public key that it stored.
    signature: {
      authenticatorData: metadata.authenticatorData,
      clientDataJSON: metadata.clientDataJSON,
      r: toHex(signature.r),
      s: toHex(signature.s),
    },
  })
  const account = Account.fromWebAuthnP256({ id: raw.id, publicKey: found.publicKey })
  const key = save({
    name: found.name,
    address: account.address,
    credentialId: raw.id,
    publicKey: found.publicKey,
    kind: 'passkey',
    self: true,
    tokens: {
      // A browser that already had this key keeps the tokens it holds.
      ...keys().find((k) => k.address === account.address)?.tokens,
      ...Object.fromEntries(found.pots.map((p) => [p.id, p.token])),
    },
  })
  return { key, pots: found.pots.map(({ id, name }) => ({ id, name })) }
}

/**
 * Opens a pot with the key as its first member. A browser key proves itself in the same
 * request, in silence, and gets its token with the answer. A passkey does not: that would be
 * one more prompt, so it proves itself at its first request in the pot.
 */
export async function openPot(key: Key, body: Record<string, unknown>) {
  const { memberToken, ...created } = await api<{
    id: string
    creatorToken: string
    memberToken?: string
  }>('/pots', {
    ...body,
    member: asMember(key),
    ...(key.kind === 'local' ? await answer(key) : {}),
  })
  if (memberToken) keep(key, { [created.id]: memberToken })
  return created
}

/**
 * Joins a pot's lobby, or asks to join an open pot, as the key. Anyone with the link can take
 * a place under any address, and a proof of the key takes that place back. So the request
 * carries a proof when the pot shows the key's address already, or when the server answers
 * that it is there. A browser key always sends one: it costs no prompt, and the answer has
 * the key's token.
 */
export async function join(pot: Pick<Pot, 'id' | 'members'>, key: Key) {
  const post = async (proved: boolean) => {
    const { memberToken, ...next } = await api<Pot & { memberToken?: string }>(
      `/pots/${pot.id}/members`,
      { ...asMember(key), ...(proved ? await answer(key) : {}) },
    )
    if (memberToken) keep(key, { [pot.id]: memberToken })
    return next as Pot
  }
  const proved =
    key.kind === 'local' ||
    pot.members.some((m) => m.address.toLowerCase() === key.address.toLowerCase())
  try {
    return await post(proved)
  } catch (error) {
    if (proved || (error as { code?: string }).code !== 'taken') throw error
    return post(true)
  }
}

/**
 * Posts a request that a member makes, as the key. A key with no token for the pot proves
 * itself first. That is the case at a passkey's first request in a pot on this device: a
 * passkey gets no token when it opens a pot or joins one. When the server refuses the token,
 * the key proves itself and the request goes once more.
 */
export async function act<T = Pot>(
  potId: string,
  key: Key,
  path: string,
  body: Record<string, unknown> = {},
) {
  const post = () => api<T>(path, { ...body, ...acting(potId, key) })
  const fresh = !acting(potId, key).memberToken
  if (fresh) await prove(key)
  try {
    return await post()
  } catch (error) {
    if (fresh || (error as { code?: string }).code !== 'token') throw error
    await prove(key)
    return post()
  }
}

/**
 * The keys in this browser that have a place in the pot. `named` is false when the place
 * does not carry the key's name: then someone else took it, and the key can take it back.
 */
export function held(pot: Pot) {
  const mine = keys()
  return pot.members.flatMap((m) => {
    const key = mine.find((k) => k.address.toLowerCase() === m.address.toLowerCase())
    return key ? [{ ...key, status: m.status, named: m.name === key.name.trim() }] : []
  })
}

/**
 * Rebuilds the call that the proposal claims to make and compares it with the
 * request the server prepared. A device signs only what it can rebuild.
 */
function matches(
  pot: Pot,
  proposal: Proposal,
  request: { calls?: { to: Address; data: string }[] },
) {
  const [call, ...extra] = request.calls ?? []
  if (!call || extra.length) return false
  const expected =
    proposal.kind === 'pay'
      ? Actions.token.transfer.call({
          amount: parseUnits((proposal.detail as PayDetail).amount, decimals),
          to: (proposal.detail as PayDetail).to,
          token: currencyOf((proposal.detail as PayDetail).token).token,
        })
      : Actions.accounts.updateConfig.call({
          currentConfig: AccountConfig.fromRpc(pot.config as never),
          nextConfig: proposal.detail as ConfigDetail,
        })
  return (
    call.to.toLowerCase() === expected.to.toLowerCase() &&
    call.data.toLowerCase() === expected.data.toLowerCase()
  )
}

/** Signs one member's approval of a proposal. */
export async function sign(pot: Pot, proposal: Proposal, key: Key) {
  const request = decode(proposal.wire!)
  if (!matches(pot, proposal, request))
    throw new Error('The request does not match what is shown. Nothing was signed.')
  // The key signs with no network call before it. The client's own `signTransaction` asks
  // the node for the chain id first, and Safari opens a passkey prompt only right after the
  // press. This is the same call that it makes, with the chain id the client already has.
  const account = signer(key)
  const { chain } = clients[pot.network]
  return account.signTransaction(
    { ...request, account, chainId: chain.id } as never,
    { serializer: chain.serializers?.transaction } as never,
  )
}
