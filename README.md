<div align="center">

# Pot

**A group chat with a bank account.**

[Quick start](#quick-start) | [How it works](#how-it-works) | [Design](docs/design.md) | [Roadmap](docs/design.md#roadmap)

</div>

---

Pot is shared money for a group of people, built on Tempo
[configurable accounts](https://tempo.com/developers/docs/development/configurable-accounts).
Each member joins with a passkey, and a payment runs only when enough members
approve it. No seed phrase, no hardware wallet and no contract.

> Pot is an early prototype and runs on Tempo testnet only. Today the
> repository holds the approval spike; the app is not built yet.

## Highlights

- One address for the group. Members can join, leave or replace a lost phone
  and the address and balance stay the same.
- Approval is Face ID or Touch ID. Any 3 of 5 friends, or any rule that weights
  and a threshold can express.
- The server is a mailbox. It stores the pot's configuration and passes requests
  between members, and it never holds a key.
- One model, three uses: group money, a personal vault across your own devices,
  and an inheritance vault.

## Quick start

```sh
git clone https://github.com/figtracer/pot.git
cd pot
bun install
bun run spike
```

The last command creates a 2-of-3 pot of passkey-type keys on testnet, funds it
from the faucet and pays 5 test dollars with two approvals signed apart:

```text
pot 0x2C1D3DaE2B96508476b80D2da2B752C4bf04B1f1
funded { amount: 1000000000000n, decimals: 6, formatted: "1000000" }
paid success 0x964481a4b21b3a62b4ba2c1d6f5aeeec201a139eb7c00d5cc940ac348ec7f9ad
payee balance { amount: 5000000n, decimals: 6, formatted: "5" }
registered true
```

Keys are random on each run, so your address and hash will differ.

## How it works

A pot is a set of owners, a weight for each, and a threshold:

| Preset | Owners | Weights | Threshold |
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

## What the server can and cannot do

| Action | |
| --- | :---: |
| Move a pot's money | No |
| Change a pot's members or threshold | No |
| Change a payment after a member approved it | No |
| Refuse or delay a proposal | Yes |
| See each pot's members, balances and payments | Yes |
| Lose the configuration of a pot that never transacted | Yes |

A pot that has sent one transaction can be rebuilt from chain events without
the server. Before that, the saved configuration is the only record. See
[design](docs/design.md) for the protocol rules behind each row.

## Documentation

[Design and roadmap](docs/design.md).

## License

[MIT](LICENSE). Built with [Tempo](https://tempo.com) and
[Viem](https://viem.sh).
