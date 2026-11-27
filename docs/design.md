# Design

A pot is one Tempo configurable account and a small server that acts as its
mailbox. Tempo enforces the owners, weights and threshold. The server stores the
configuration and passes signature requests between members.

## Flows

**Create.** The address is derived from the first set of owners, so it cannot
exist before the members are known. The creator opens a lobby, each member adds
a passkey, and closing the lobby derives the address. Nothing is sent to the
chain.

**Pay.** A member proposes a payment. The server calls
`prepareTransactionRequest` once with no keys attached and stores the request.
Each member signs that same request with `signTransaction`, which returns an
approval. The server submits the request unchanged with the approvals.

**Change members.** Adding, removing or replacing a member is a configuration
update, approved at the current threshold. The address, balance and access keys
stay the same.

## Rules that Tempo imposes

- Submit exactly the approvals that the threshold needs. Tempo rejects a
  transaction that carries one more.
- Give each proposal its own `nonceKey`. Without it, two open proposals share a
  nonce and the second one fails.
- Collect approvals again after a configuration update. The update raises the
  version and voids every pending approval.
- An approval carries at most 8 signatures. A pot can have 48 members, but the
  8 largest weights must reach the threshold.
- Tempo stores only a hash of the configuration. Save the address and
  configuration at creation and after each update.

## Rules that the app imposes

- Each member's browser decodes the raw request and shows what it does. It does
  not trust the server's description.
- The request crosses devices in an encoding that keeps bigints. The account
  object does not survive it, so the server attaches the keyless account again
  before it submits.
- Passkeys belong to the app's domain. The domain must be final before real
  members join.

## Stack

Bun, Hono and SQLite for the server. React and Vite with Viem's Tempo module for
the client. A fee payer relay sponsors a pot's first transactions.

## Roadmap

1. **Spike.** Done on testnet with headless passkey-type keys: a 2-of-3 pot, one
   payment, approvals signed apart ([`spike/approve.ts`](../spike/approve.ts)).
   Not yet tested with real browser passkeys.
2. **Group money.** Lobby, invite link, propose, approve, activity feed.
3. **Members and presets.** Add and remove members, weights, and the personal
   vault and inheritance presets.
4. **Budgets.** A pot grants an access key with a spending limit and a period,
   so an agent or a service spends within what the group approved.
5. **Mainnet.** Configurable accounts reach mainnet with the T14 upgrade,
   scheduled for December 8, 2026.

## Open questions

- Members learn of a proposal from a link in their chat. Web push is not planned
  for the first version.
- The personal vault needs keys that do not sync between a person's devices.
  Browser passkeys on Apple devices sync through iCloud Keychain, so this preset
  needs a native helper that uses the Secure Enclave.
