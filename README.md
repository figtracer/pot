<div align="center">

# Pot

**A group chat with a bank account.**

[Website](https://pot.figtracer.com) | [Quick start](#quick-start) | [How it works](#how-it-works) | [Design](docs/design.md) | [Roadmap](docs/design.md#roadmap)

<img src="docs/assets/pot.jpg" width="720" alt="The ceramic pot breaking open as a payment is approved, with USDC coins in the air">

</div>

---

Pot is shared money for a group of people, built on Tempo
[configurable accounts](https://tempo.com/developers/docs/development/configurable-accounts).
Each member joins with a passkey, and a payment runs only when enough members
approve it. No seed phrase, no hardware wallet and no contract.

> Pot is a prototype. The live site opens pots on Tempo testnet, with play money.
> Try it at [pot.figtracer.com](https://pot.figtracer.com). A pot on mainnet waits
> for Tempo's T14 upgrade: see [networks](#networks).

## Highlights

- One address for the group. Members can join or leave, and the address and
  balance stay the same.
- Approval is Face ID or Touch ID. Any 3 of 5 friends, or any rule that weights
  and a threshold can express.
- The pot screen has one job at a time. It shows the balance, the rule in a
  line ("Any 2 of 3 approve each payment") and two buttons. An open request
  comes first: every member with a tick when they approved, how many are
  left, and one Approve button.
- A landed request opens as the transaction Tempo recorded: who signed, the
  fee, the block and a link to the explorer.
- A pot holds two currencies at once, and each payment picks one: OUSD and
  alphaUSD on testnet, OUSD and USDC.e on mainnet.
- Anyone can add money. **Add money** opens Tempo Wallet with the amount, the
  currency and the pot's address, or you send to the address yourself. Only the
  solo demo pot gets free test money.
- An AI agent can get a budget from a pot, such as $5 a day for 30 days. Up to
  the budget it pays by itself, and Tempo refuses it past the limit. For more
  it asks the pot, and the members approve on their phones. Any member can
  revoke it. See [Agent budgets](#agent-budgets).
- A pot can live in a Telegram chat. The chat sees every request, and anyone
  there can ask the bot in plain words to pay someone. The bot holds no key: it
  can only ask, and the members still approve on their own devices.
- A pot works in any chat app through its links. A link to a pot or to one
  request shows a preview with what it is about, and Share and WhatsApp buttons
  send it to a group. No bot is needed there.
- You can have many pots. Each has its own colour, which every member sees.
  The person who opened a pot can delete it for everyone, and anyone can take
  a pot off their own list.
- The pot is a real one, drawn with three.js on WebGPU. Each approval cracks
  it, the last one breaks it and the paid coins fly off, and it is mended,
  which leaves one more fine line. Each currency has its own coin.
- The server is a mailbox. It stores the pot's configuration and passes requests
  between members, and it never holds a key.
- To ask, cancel, repaint or turn down in a member's name, a request carries
  that member's token. The server gives the token only against a signature of
  the member's key. The address alone is not enough, because the pot shows it
  to everyone.
- Each device rebuilds the transaction from what the screen shows and signs only
  if the server's request matches it.
- A solo demo puts two friends' keys in your browser, so one person can see the
  whole flow. It has no button: open `/?demo`.

## Quick start

```sh
git clone https://github.com/figtracer/pot.git
cd pot
bun install
bun run dev
```

Open <http://localhost:5173/?demo>. It builds a demo pot with two friends whose
keys are in your browser, and gives it $800 of test dollars. Press **Pay**, pick
an amount, a currency and a friend, then press **Approve**, or knock on the pot
twice.

To host it, pick one:

```sh
bun run build && bun run start   # one Bun process with a SQLite file, port 8787
bun run deploy                   # Cloudflare Workers, store in a Durable Object
```

## Networks

A pot is on one Tempo network from the start, testnet or mainnet, and stays
there. A new pot is on testnet. To open new pots on mainnet, set
`POT_NETWORK=mainnet`: in the environment for Bun, in `vars` in `wrangler.jsonc`
for Cloudflare. A demo pot is on testnet in both cases, and the pots that exist
keep their network.

The server refuses a mainnet pot until Tempo has configurable accounts there.
It asks a mainnet node whether their precompile has code, so no date is in the
code. To open one pot on the other network, add `?network=mainnet` or
`?network=testnet` to the home page's address.

`bun test` drives the server through a pot's whole life on testnet: payments in
two currencies, a new member, a removed one, and a chat that sets up a pot and
pays through the bot (with a recorded Telegram and a scripted model).

## The Telegram bot

Add the bot to a group and send `/pot`. It posts a link to set up the chat's
pot. After that:

```text
Ana:  @potbot pay Bruno back 20 for dinner
Pot:  Pay $20.00 OUSD to Bruno
      dinner · asked by Ana
      □□ 0 of 2 approved            [ Approve ]
```

Each approval edits that message, and the last one pays.

The bot reads the common requests by itself, so it costs nothing to run:
`/pay Bruno 20 for dinner`, `/buy 50 gift card for Ana`, `/pot`. A model is
optional. With a Claude API key the bot also takes looser sentences, at most 40
a day for each chat; `POT_MODEL` picks the model.

To run the bot, set its secrets and call the setup route once:

```sh
bunx wrangler secret put TELEGRAM_TOKEN      # from BotFather
bunx wrangler secret put ANTHROPIC_API_KEY   # optional: lets the bot read looser sentences
bunx wrangler secret put TELEGRAM_SECRET     # any long random string
curl -X POST https://your.host/api/telegram/setup -H "x-pot-secret: $TELEGRAM_SECRET"
```

On the test network a purchase pays a stand-in address and the chat is told that
nothing real was bought. For a pot on mainnet the bot refuses to buy.

## Agent budgets

A member presses **Give an agent a budget** on the pot's page and sets the
amount, a day or a week, the currency and how long it lasts: 7, 30 or 90 days.
The page shows a pairing link, a command for the agent and a paragraph to paste
into it:

```sh
bunx pot-agent pair https://pot.figtracer.com/agents/pair/<code>
```

The agent's tool makes a key, and the budget becomes an ordinary request with
the member's numbers and the agent's key. The page and the tool both show the
key's short form, such as `key …3f2a`, so the members can compare them before
they approve. Once it lands, the agent spends by itself:

```text
pot-agent status                          what is left now, and when it renews
pot-agent pay <address> 1.25              pays from the pot
pot-agent fetch <url>                     pays an HTTP 402 challenge (MPP) from the pot
pot-agent ask 20 --reason "rent a GPU"    asks the pot for more, once
pot-agent tempo                           a Tempo CLI that pays from the pot, for Fission
```

`pot-agent tempo` writes a separate home for the Tempo CLI whose wallet is the
pot and whose one key is the agent's budget key, and a `tempo` script that runs
the real CLI there. `tempo request`, and so Fission with `FISSION_TEMPO` set to
that script, then pays from the pot, held to the same budget. The tool follows
the pot's network: for a mainnet pot it writes chain 4217 and says to use
`--network mainnet`.

An ask is a request too, and it shows in the pot's chat. It authorizes a fresh
key for that amount once, for 24 hours, and leaves the budget as it is.
**Revoke** ends every key of the agent for good.

The tool lives in [`agent/`](agent/), and [`agent/SKILL.md`](agent/SKILL.md)
tells an AI agent how to use it. Until the package is published, run it as
`bun agent/cli.ts` from this repository. It keeps its keys in `~/.pot-agent/`,
readable by its user alone, or under `$POT_AGENT_DIR`.

`GET /api/demo/fortune` is a paid route to try the loop on testnet: a fortune
for $0.10 of OUSD over the Machine Payments Protocol. It runs when the server
has a secret for its challenges:

```sh
bunx wrangler secret put MPP_SECRET_KEY   # at least 32 random bytes: openssl rand -base64 32
```

## Recording the films

`film/` holds the scripts that record the demo films. They drive the real app in
a headless Chromium browser with WebGPU, on a pot with browser keys, and save
the screen as frames. `encode.swift` makes an H.264 film from the frames, so it
needs a Mac with the Swift compiler and no other tool.

```sh
swiftc -O film/encode.swift -o out/encode
EXPLORER=1 bun film/record.ts https://your.host out/desktop film/desktop.ts
out/encode out/desktop out/pot-demo.mp4 60 5
MOBILE=1 bun film/record.ts https://your.host out/chat film/chat.ts
out/encode out/chat out/pot-chat.mp4 60 5
POT_AGENT_DIR=out/agent-keys bun film/record.ts http://localhost:8860/?demo out/agents film/agents.ts
```

`film/agents.ts` runs the agent's tool beside the browser, against a local
server on port 8860 that has an `MPP_SECRET_KEY`.

`PASSKEYS=1` gives the headless browser a virtual authenticator, so the app makes and
uses real passkeys there. `film/passkey.ts` is not a film: it is a check that a passkey
approval passes the server and lands on Tempo.

The films have no sound. The chat screen in `chat.ts` is drawn for the film: it
shows the link's real preview, but it is not a capture of a chat app.

## How it works

A pot is a set of owners, a weight for each, and a threshold:

| Use | Owners | Weights | Threshold |
| --- | --- | --- | :---: |
| Group money | 5 friends | 1 each | 3 |
| Personal vault | your phone, laptop and security key | 1 each | 2 |
| Inheritance | you, spouse, lawyer | 2, 1, 1 | 2 |

To create a pot, one person opens a lobby and shares a link. Each friend joins
with a passkey. When the lobby closes, the address is derived from the members
with no transaction, and it can receive stablecoins at once.

To pay, one member proposes a payment. The server prepares the transaction once.
Each member sees the recipient and amount on their own device and approves. When
the approvals reach the threshold, the server submits it.

To change who is in, a member proposes it and the others approve, as they would
a payment. A new person asks to join from the invite link.

## What the server can and cannot do

| Action | |
| --- | :---: |
| Move a pot's money | No |
| Change a pot's members or threshold | No |
| Change a payment after a member approved it | No |
| Refuse or delay a proposal | Yes |
| Ask to pay, cancel a request, repaint, turn down a request to join or move the pot's chat, in a member's name | Yes |
| Turn a member's sign-in into an approval | No |
| Give an agent a budget, a larger limit or more time without the members' approval | No |
| Spend from an agent's budget | No |
| Put a key of its choice in an agent's budget request | Yes |
| See each pot's members, balances and payments | Yes |
| Lose the configuration of a pot that never transacted | Yes |
| Hold test money, in a key of its own, and give it to demo pots | Yes |

What needs no approval needs a member's token: to ask, to cancel, to repaint,
to turn down a request to join and to put the pot in a chat. A token is given
only against a signature of the member's key. A browser key sends that
signature when it opens a pot or joins one. A passkey does not, so that a join
has one prompt: its device signs in at the key's first such request. The key
signs a hash that the device makes itself from the server's challenge, so the
server cannot pass a transaction as a sign-in. The server makes the tokens and
stores them, so they keep outsiders out and do not bind the server. Nothing
lists the pots of a key without that signature.

An agent's budget names the agent's key, and the server keeps the pairing code,
so a server could pair a key of its own. The request shows the key's short form,
and the agent's tool prints the same, so the members compare the two before
they approve. Past the budget, Tempo refuses the key whatever the server says.

A pot that has sent one transaction can be rebuilt from chain events without
the server. Before that, the saved configuration is the only record. See
[design](docs/design.md) for the protocol rules behind each row.

## What is and is not tested

| Path | |
| --- | :---: |
| Pay, add a member, remove a member, change the threshold (server, testnet) | Yes |
| A pot keeps its network, and mainnet is refused until Tempo has the accounts there (server) | Yes |
| A pot on mainnet: any transaction with real money | No |
| The same flow on the deployed site | Yes |
| A request in a member's name without that member's token is refused, only the key signs in for the token, and to join under another person's address gives none (server) | Yes |
| The whole flow in a browser with keys stored in the browser | Yes |
| The 3D pot: crack, break, pay out and repair, desktop and phone size, headless at 60 fps | Yes |
| Passkeys from a virtual authenticator in a headless browser: make one, approve, pay | Yes |
| The same passkey signs in for its token at the first request, for one that its browser lost, and for one that the server refuses | Yes |
| An agent's whole budget on testnet: pairing, approval, payments within the limit, Tempo's refusal past it, a paid fortune over MPP, an ask for more, a revoke (server and agent tool) | Yes |
| The same budget against the Worker, under `wrangler dev` | Yes |
| A pairing link used twice, too late or unknown, a proof by another key, a member's token in place of an agent's proof, and an agent that tries a member's action, are refused | Yes |
| A device refuses a request for an agent key whose key, currency, amount, period or expiry differs from what it shows | Yes |
| The agents film: give a budget, pair the tool, approve, pay, see what is left drop, ask and approve, desktop and phone size | Yes |
| An agent's ask in a Telegram chat | No |
| Agent budgets with real paid services on mainnet | No |
| Passkeys on a real device (Face ID, Touch ID, security key) | No |
| The 3D pot on a real phone, and how the sounds sound | No |
| Two people on two devices at the same time | No |

## Documentation

[Design and roadmap](docs/design.md).

## License

[MIT](LICENSE). Built with [Tempo](https://tempo.com) and
[Viem](https://viem.sh).
