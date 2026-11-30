// The keys this browser holds, and everything that signs with them.
//
// A passkey never leaves the device's authenticator. A `local` key is a plain
// P-256 key in localStorage: it exists for the solo demo's friends and as a
// fallback for browsers without passkeys.

import { Account, AccountConfig, Actions, createClient, P256, WebAuthnP256 } from 'viem/tempo'
import { currencies, currencyOf, decimals } from '../../shared/money'
import { decode } from '../../shared/wire'
import type { Address, ConfigDetail, NewMember, PayDetail, Pot, Proposal } from '../../shared/types'
import { parseUnits } from 'viem'

const token = currencies[0]!.token

const client = createClient({ feeToken: token, testnet: true })

export type Key = NewMember & {
  privateKey?: `0x${string}`
  // The person at this browser, as opposed to a demo friend.
  self: boolean
  // Made for the solo demo. Such a key acts in its demo pot only: it is never the
  // person's key for a real pot, and it leaves with the demo pot.
  demo?: boolean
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

/** Signs in with a passkey this browser has not seen, such as one synced from a phone. */
export async function findPasskey() {
  let found: { name: string; pots: { id: string; name: string }[] } | undefined
  const credential = await WebAuthnP256.getCredential({
    async getPublicKey(raw) {
      const response = await fetch(`/api/credentials/${encodeURIComponent(raw.id)}`)
      const json = (await response.json()) as {
        error?: string
        publicKey: `0x${string}`
        name: string
        pots: { id: string; name: string }[]
      }
      if (!response.ok) throw new Error(json.error)
      found = json
      return json.publicKey
    },
  })
  const account = Account.fromWebAuthnP256(credential)
  const key = save({
    name: found!.name,
    address: account.address,
    credentialId: credential.id,
    publicKey: credential.publicKey,
    kind: 'passkey',
    self: true,
  })
  return { key, pots: found!.pots }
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

/** The keys in this browser that belong to active members of the pot. */
export function held(pot: Pot) {
  const mine = keys()
  return pot.members.flatMap((m) => {
    const key = mine.find((k) => k.address.toLowerCase() === m.address.toLowerCase())
    return key ? [{ ...key, status: m.status }] : []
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
  return client.signTransaction({ ...request, account: signer(key) })
}
