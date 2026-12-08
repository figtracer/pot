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

**Give an agent a budget.** The pot authorizes an access key for the agent with
one call to Tempo's account keychain, approved at the threshold like a payment.
The key may spend an amount of one currency in each period, until an expiry, and
Tempo enforces it. The agent signs for the pot with that key and no member's
approval. See [Agent budgets](#agent-budgets).

## Rules that the app imposes

- Each member's browser rebuilds the call from what the screen shows and signs
  only if the server's request matches it byte for byte.
- A key signs one other thing: the sign-in hash, which the device makes itself.
  It never signs bytes that the server chose.
- The request crosses devices in an encoding that keeps bigints. The account
  object does not survive it, so the server attaches the keyless account again
  before it submits.
- Passkeys belong to the app's domain. The domain must be final before real
  members join.

## Agent budgets

A budget is one access key of the pot, authorized with `authorizeKey(keyId,
signatureType, config)` on the account keychain precompile. The config has one
limit: `{ token, amount, period }`, with `enforceLimits: true` and the expiry the
member picked. A period of a day or a week renews the limit. The fee of each
payment is paid in the same currency and counts against the limit, so an agent
needs no second currency. A budget allows any call (`allowAnyCalls: true`, no
allowed calls) in this first version: the limit is the guard. Tempo does not let
an access key change the account's owners or its keys, and a TIP-20 token that
the limit does not list has a limit of zero, fees included. So any call moves at
most the limit. A limit does not cover assets other than TIP-20 tokens, which a
pot does not hold. Call scopes, which name the contracts a key can call, are not
built.

Three kinds of request work on agent keys, and each makes one call:

- `budget` authorizes the agent's key with a renewing limit.
- `boost` authorizes a fresh key of the same agent with a one-time limit
  (`period` 0) that expires after 24 hours. The budget key stays as it is. A
  one-time key is used because `updateSpendingLimit` sets both the limit and
  what is left, which suits no top-up.
- `revoke` calls `revokeKey(keyId)`. Tempo never lets that key back in. To
  revoke an agent makes one request for each of its keys that can still sign,
  since a request makes one call. It voids at once every request of the agent
  that the members have not approved, so none of them can land after the revoke.

Each field of a request is part of the call: key, currency, amount, period and
expiry. A member's device rebuilds the call from them with `encodeFunctionData`
and signs only if the server's request matches it byte for byte
(`shared/rebuild.ts`). The page shows the key's short form, such as `key …3f2a`.

**Pairing.** A member sets the numbers and the server stores them with a random
code, and gives the code to that member alone: no view of the pot carries it,
because anyone with the pot's link could pair a key with it. The code lasts 30
minutes and is answered once. The agent answers it with its key and a proof of
the key, and the server makes the budget request with the member's numbers. The
member who made the link is its author. The agent picks only the key, and its
name when the member gave none.

**What an agent can do.** An agent proves its key as a member's device does: it
signs `signInHash(challenge)` with its secp256k1 key, never bytes that the server
chose. With that proof it can pair, read its status, and ask for more: at most
ten times its budget, with a reason of 1 to 120 characters, at most three open
asks and six an hour. It can do nothing that needs a member's token, and a
member's token is no proof for it. An ask has no member behind it, so any member
can turn it down, as with a request to join.

**Where the record is.** The `agents` table holds each agent and each boost. Its
status follows the requests: an agent is active once its budget lands, refused
once its request is cancelled, voided or failed, and revoked once a revoke of
its key lands. The server reads what each key has left from Tempo, with a short
cache, as it reads balances. An agent's own payments do not pass through the
server, so the activity list does not show them.

**Networks.** An agent's budget is on its pot's network. The keychain call is
the same on testnet and mainnet. A budget is in one of the currencies of that
network, and a device refuses a limit in a token that the network does not
list. The pairing and status answers name the network, so `pot-agent` signs
with its chain id (4217 on mainnet, 42431 on testnet) and refuses an MPP
charge on another chain. The paid demo stays on testnet, so a mainnet agent
cannot pay it.

**What survives the pot.** Access keys live on Tempo. A change of members leaves
them in place, and so does the deletion of a pot here. So a real pot is not
deleted while an agent holds a key that can still sign: money that reached the
address later would be the agent's alone to spend. A demo pot holds test money
and goes with its agents, and its delete sheet says that their keys keep working
until they expire.

**The paid demo.** `GET /api/demo/fortune` charges $0.10 of OUSD with mppx's
server and pays the tap's address, so the test money goes back where it came
from. mppx keeps its record of each payment in the pot's SQLite store, so one
payment buys one fortune across restarts. The secret that binds its challenges
is `MPP_SECRET_KEY`; without it the route answers 503.

## Paid services

An agent's budget pays anything that takes a Tempo payment: an address, an MPP
charge, or a service that pays through the Tempo CLI. The pot is the payer in
each case, Tempo applies the agent key's limit, and no member signs.

**The Tempo CLI.** `pot-agent tempo` makes a Tempo CLI home for one pot at
`~/.pot-agent/tempo/<potId>/`. Its wallet store
(`.tempo/wallet/store.json`, mode 0600) names the pot's address as the
account and the agent's budget key as its one access key, with the pot's chain
id, the key's expiry and its limit. A `tempo` script beside it runs the real
CLI with `HOME` set to that folder. So `tempo request`, and every tool that
calls it, pays from the pot, and the user's own Tempo wallet is not read or
changed. A one-time key from an ask is not in that store: the script pays with
the budget key only.

**Glue.** [Glue](https://glue.figtracer.com) sells native gas on other chains
for Tempo stablecoins. `POST https://glue.figtracer.com/api/refuel` takes
`{ sender, recipient, chainId, amount, token }` and an `Idempotency-Key`
header, and answers 402 with an MPP `tempo.charge` challenge. It is on Tempo
mainnet only and accepts OUSD, USDC.e and pathUSD, so a mainnet OUSD budget
pays it with no swap. The agent calls it with its pot's `tempo` script:

```sh
~/.pot-agent/tempo/<potId>/tempo request --network mainnet --payment-intent charge \
  --payment-token <OUSD> --max-spend 0.40 -X POST -H 'Idempotency-Key: <key>' \
  --json '{"sender":"<pot>","recipient":"<0x on Base>","chainId":8453,"amount":"0.30","token":"<OUSD>"}' \
  https://glue.figtracer.com/api/refuel
```

The answer has the order: `status` (`swap_pending`, then `submitted` or
`paid`), `relayAmount`, an `executionReserve` of 0.01 that comes back less
fees once the order is done (in OUSD, USDC.e or USDT0), `expectedEth`,
`minimumEth` and a `statusUrl`. `GET` on the `statusUrl` turns `success`, or
`refund`, `fallback` or `failure`. The same key and the same body return the
recorded order without a second charge, so a lost answer is retried with the
same key, never a new one. A new key is a second order.

**Fission.** [Fission](https://github.com/figtracer/fission) pays its jobs
through the Tempo CLI that `FISSION_TEMPO` names, so
`export FISSION_TEMPO=~/.pot-agent/tempo/<potId>/tempo` makes it pay from the
pot. Its providers set the currency: Judge0 charges USDC.e (0.006 per job on
December 8, 2026). An agent key has one limit, and Tempo gives a token with no
limit a limit of zero, so an OUSD budget cannot pay Judge0. A swap does not
help: Tempo's exchange counts the swap against the limit of the token it
sells, and the new USDC.e still has no limit. What works with no code change
is a second budget in USDC.e, paired as a second agent with its own
`POT_AGENT_DIR`, and Fission pointed at that agent's `tempo` script. Giving
one key limits in several currencies is not built.

**On mainnet.** The first run with real money was on December 8, 2026, on a
2-of-2 pot (`h8mug2jjkp`) whose members approved from two keys on one machine.
The pot was funded with 2.00 OUSD. The members gave an agent $1 a day in OUSD
for 7 days (approval fee $0.000541). The agent paid Glue 0.30 OUSD from the pot
with the Tempo CLI (Tempo tx `0x1faee97f…bd38`), and Glue delivered about
0.000191 ETH on Base (Base tx `0xa966eac6…b51f`, status `success`). The budget
showed $0.69 left. The agent asked for $0.50 once, both members approved (fee
$0.000213), and the one-time key became active without spending. The members
then sent the rest, 1.708425 OUSD, back to the funder (`0xa9520952…df5b`).
`film/crossover.ts` records this flow, and `spike/mainnet-pot.ts` and
`spike/pot-pay.ts` make, read and empty such a pot from the command line.

## Layout

- `server/` is the mailbox: `app.ts` holds the API, `chain.ts` every call to
  Tempo. `index.ts` runs it on Bun with a SQLite file, and `worker.ts` runs it
  on Cloudflare Workers with the store in one Durable Object.
- `web/` is the client: `keys.ts` holds the keys and everything that signs,
  `PotPage.tsx` the lobby and the pot, `multisig.tsx` the rule, a request's
  approvals and a landed transaction, `ui.tsx` the overlay's parts, `sound.ts`
  the synthesized sounds.
- `web/src/scene/` is the 3D pot. `types.ts` is the contract between its
  parts: `stage.ts` (renderer, light, camera), `vessel.ts` (the ceramic pot, its
  cracks, shards and repair), `physics.ts` and `coins.ts` (Rapier bodies
  and the coins). `director.ts` turns pot state into what the scene does:
  balance to coins, approvals to cracks, a landed proposal to a break and a
  repair. The scene loads after the page and the app works without it.
  `web/lab/` holds a test page for each part, and `/?smash` breaks the pot by
  itself in development.
- `server/bot.ts`, `telegram.ts` and `brain.ts` are the Telegram bot.
- `shared/money.ts` lists the currencies a pot can hold and the glazes it can
  wear. `shared/network.ts` lists the networks. Both the server and the client
  read them.
- `shared/` holds the types, the bigint-safe JSON and the sign-in hash that both
  sides use. `rebuild.ts` rebuilds the call of each kind of request, which a
  device compares with what it signs, and `agents.ts` words an agent's budget
  the same on every screen.
- `server/mpp.ts` is the paid demo. `agent/` is `pot-agent`, the agent's
  command-line tool, and `web/src/agents.tsx` the agents on the pot's page.
- `test/flow.test.ts` drives the server on testnet with headless keys, and
  `test/agent.test.ts` an agent's budget with the agent tool's own code.

Hono and SQLite run the server. React and Vite with Viem's Tempo module run the
client. `POT_URL=http://localhost:8787 bun test` runs the flow test against a
server that is already up, such as `wrangler dev`.

## Keys

A member's key is a passkey bound to the app's domain. The same passkey serves
every pot that person joins, and Sign in finds their pots on a new device.

A `local` key is a P-256 key in the browser's storage. It exists for the solo
demo's two friends and as a fallback where passkeys do not work. It is not safe
for real money.

## Member tokens

A member's address is public: the pot shows it to anyone with the link. So a
request that a member makes with no signature carries a secret as well, the
member's token. Those requests are to propose, to cancel a proposal, to repaint
the pot, to turn down a request to join and to put the pot in a chat. The body
names the member in `by` and carries the token in `memberToken`. An approval
needs no token, because it is a signature.

A token is given only against a signature of the member's key, and no view of
the pot carries one. A request to open a pot or to join one can carry that
signature, and then its answer has the member's token. A browser key always
sends it, because it signs in silence. A passkey does not: that would be one
more prompt, so its device signs in at the key's first request in the pot.

A request to join with no signature proves no key: anyone with the link can send
one under any address. The server checks only that the public key in the request
is the key of that address, so the person needs the public key too, which is
public once the key has approved a transaction. Such a person gets a row in the
pot and nothing more. The holder of the key takes the row back: a request to
join that carries the key's signature replaces the name, the credential id, the
public key and the kind of an existing row, and keeps its status and its weight.
The web client sends that request when the pot shows the key's address under
another name. In a lobby, the creator can also take any member out.

To get its tokens, a key signs in. `POST /api/challenge` returns 32 random
bytes. They last five minutes and one answer uses them up. A challenge that was
asked for an address is for that key only. One that was asked for no address is
for the key that answers it. The key signs
`keccak256("Pot sign-in v1: " || challenge)`, and `POST /api/tokens` answers
that signature with the token of each pot the key is in. A member's token is
made at the first such answer, and it stays the same after that, so a second
device of the same passkey gets the same one. A person who was removed and
joins again gets a new token. The prefix of the hash is the point. If the key
signed the server's bytes as they came, a server could send the approval digest
of a transaction as a challenge and get an approval for a payment that nobody
saw. `shared/signin.ts` makes the hash for both sides.

A new device has the passkey and nothing else: no address, no public key and no
list of pots. Sign in is one prompt. The device asks the browser for any passkey
of the site to sign the sign-in hash, and sends `POST /api/signin` the
credential id and the parts of the answer. A whole Tempo signature holds the
public key, which the device does not have yet, so the server puts the parts
together with the public key it stored for that credential id. It answers with
the key's address, public key and name, and each pot with its token. A request
to join can name any credential id, so only the rows of the address whose stored
public key made the signature count. Nothing lists the pots of a key without
this signature: the lookup by credential id that an earlier version had is gone,
because the credential id of a browser key is made of its public address.

The browser keeps the tokens with the key. The web client signs in when a key
has no token for a pot. One answer carries the token of every pot the key is in
at that time, so those pots need no sign-in of their own. A browser key signs in
silence, and a passkey asks for Face ID or Touch ID once. When the server
refuses a token, the answer carries `"code": "token"`, and the client signs in
and sends the request once more.

Safari lets a page ask for a passkey only right after a press, and a call to the
server between the press and the prompt can make it refuse. So the client
fetches a challenge before the press: when the home page loads, for Sign in, and
when a pot's page shows a key that has no token for the pot. It fetches one
again when the one it holds was used or is four minutes old. The challenge is
for no address, so one serves whichever key proves next. A press fetches a
challenge itself only when none waits.

The tokens keep outsiders out. They do not bind the server, which stores them:
the server can make any of those five requests itself. It still cannot approve.
The bot needs no token. It asks inside the server, as the pot's own address,
and never over the web.

The challenges live in the server's memory, as the request limits and the count
of tries of a submission do. On Cloudflare a Durable Object that restarts
forgets them. A sign-in that was under way is refused once and must be tried
again. A request that had its approvals and waited on Tempo is sent again when a
member next looks at the pot.

## Roadmap

1. **Spike.** Done: [`spike/approve.ts`](../spike/approve.ts).
2. **Group money.** Done: lobby, invite link, propose, approve, activity.
3. **Members.** Done: ask to join, add, remove, change the threshold, and weights
   set in the lobby. Not done: change a weight after the lobby closes.
4. **Real devices.** Test passkeys on phones and laptops, and two people at once.
5. **Hosting.** The domain is `pot.figtracer.com`, and passkeys are bound to it.
   Not done: a fee payer, so a pot can send before it holds a fee balance.
6. **Budgets.** Done: a pot gives an agent an access key with a spending limit
   and a period, the agent asks for more with one-time keys, and the members
   revoke it. Not done: call scopes, so a key can call only some contracts.
7. **Mainnet.** Done: configurable accounts went live on mainnet with the T14
   upgrade on December 8, 2026, and `pot.figtracer.com` opens new pots there.
   A pot on mainnet was funded, gave an agent a budget, paid Glue and was
   emptied (see [Paid services](#paid-services)). Not done: the bot's real
   purchases.
8. **Bounties.** A pot posts work with a price, anyone with the link claims it,
   and the members approve the payout. An earlier version had this; it was
   removed to keep one simple kind of pot, and it is in the git history.
9. **More currencies per agent.** One agent key with limits in several
   currencies, so one budget pays services that charge in different ones, such
   as Fission's Judge0 in USDC.e.

## Networks

A pot is on one network, testnet or mainnet. The server stores it with the pot
when the lobby opens, and it never changes: a prepared request holds the chain
id, and the owners' approvals are of that request. `server/chain.ts` has one
client for each network, and every call to Tempo names the network of its pot.

A new pot takes the network that the server is set to, `POT_NETWORK`, and a
request to open a pot can name the other one. A demo pot is always on testnet,
because only testnet has a faucet. The server opens a pot on a network only when
configurable accounts are live there. It reads the code of their precompile,
`0xAACC…0000`: Tempo gives every active precompile the code `0xef`. Once a
network answers yes, the server does not ask again.

A pot's address has no chain id in it, so the same owners hold the same address
on both networks. The app does not use this: a pot shows and spends the money of
its own network only.

## Money and colour

A pot holds the currencies that `shared/money.ts` lists for its network: OUSD
and alphaUSD on testnet, OUSD and USDC.e on mainnet. OUSD has one address on
both networks and is the default of every pot. The balance is their sum. The testnet faucet pays a million of each dollar, which no group
holds. So the faucet fills the tap, an account whose key the server makes at
first use, and the tap pays a demo pot $400 of each currency at one time. A pot that is
not a demo gets no test money: people send to its address, or press Add money,
which opens Tempo Wallet through the Accounts SDK with the amount, the currency
and the address. The tap
has no say over a pot. A payment names one currency and
pays its fee in the same one, so a pot needs no second currency to send.

A pot's colour is one of six glazes. It is stored with the pot on the server,
not on the chain, and any member can change it.

## The bot

`server/bot.ts` puts a pot in a Telegram chat. `telegram.ts` is the few Bot API
calls it needs. The bot reads the common requests with a few patterns, so it
runs with no model and no cost. `brain.ts` is optional: one Claude call with
tools, looped until it answers, for sentences the patterns do not match. The loop runs in the server, next to the store, because its tools read
and write the pot.

The bot holds no key. Its tools read the pot and make payment requests, and a
request it makes is an ordinary proposal: its author is the pot's own address,
it carries the name of the person who asked, and it needs the same approvals.
So a message that tricks the bot can at most post a request the members then
see and refuse.

A chat is tied to a pot by a setup link the bot posts. The link holds a random
token that lasts a week. One chat has one pot.

Text said to the bot goes to the Claude API. The bot reads only messages that
are addressed to it: a command, a mention or a reply.

Not built: real purchases. Configurable accounts are live on mainnet since
December 8, 2026, but `request_purchase` still pays a stand-in address and says
so. An agent with a budget can buy real services (see
[Paid services](#paid-services)); the bot cannot. For a pot on
mainnet the bot refuses the purchase: real money sent to the stand-in address
would be lost.

## Links and previews

WhatsApp has no free bot that joins an existing group, so there a pot travels
as links. `server/card.ts` writes a title and a line of text for a pot or for one
request, and both entries put them in the page's head for `/p/<id>`, where chat
apps read them. The picture is one static image, `web/public/card.jpg`.

## Open questions

- Members learn of a proposal from a link in their chat. Web push is not planned
  for the first version.
- Anyone with a pot's link can read it and can ask to join. A person who knows
  the public key of someone else can still take a place under that key, with a
  name of their choice, until the holder of the key takes it back or the
  creator takes it out of the lobby. That gives them no token and no approval.
  In a pot that has started, a member who was let in under a wrong name keeps
  that name until their own device joins again with a proof, and the web client
  offers that only to a person who is not yet an active member.
- The personal vault needs keys that do not sync between a person's devices.
  Browser passkeys on Apple devices sync through iCloud Keychain, so this preset
  needs a native helper that uses the Secure Enclave.
