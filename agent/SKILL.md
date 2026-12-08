---
name: pot-agent
description: Spend money from a group's Pot within the budget its members gave you, and ask them for more when you need it. Use this when a task needs a payment, a paid API call (HTTP 402) or a purchase, and the user gave you a Pot pairing link or a pot-agent budget.
---

# Spending from a Pot

A Pot is shared money for a group of people on Tempo. The members gave you a
budget: an amount you can spend in each day or week, in one currency, until a
date. Up to the budget you pay by yourself. Past it, Tempo refuses the payment,
and you ask the members. They approve or turn down your ask on their phones.

The `pot-agent` tool holds your keys. Run it with `bunx pot-agent`. Add `--json`
to any command to get JSON.

## Pair once

The members give you a pairing link. Run:

```sh
bunx pot-agent pair <link>
```

It makes your key, stores it in `~/.pot-agent/`, and prints the budget the
members set and your key's short form, such as `key …3f2a`. Tell the members
that short form, so they can check it before they approve. The budget is
active when they approve it. `--wait` waits for that.

## Before you spend

Run `bunx pot-agent status`. It says what is left now and when it renews, your
one-time keys and your asks that wait. Do not start work that needs more money
than is left.

## Pay

- `bunx pot-agent pay <address> <amount> [--memo <text>]` pays an address from
  the pot. `<amount>` is in dollars, such as `1.25`.
- `bunx pot-agent fetch <url> [-X POST] [-d <body>]` calls a paid API. If the
  API answers 402 with a payment challenge, the tool pays it from the pot and
  sends the request again.
- `bunx pot-agent tempo` makes a `tempo` script that runs the Tempo CLI with the
  pot as its wallet and this agent's budget key as its one key. A tool that pays
  through the Tempo CLI, such as Fission (`export FISSION_TEMPO=<script>`), then
  spends from the pot. The user's own Tempo wallet is not touched.

The fee of each payment comes from the same budget. It is less than a cent.

## When the budget is not enough

If a payment is over what is left, the tool says how much is left and stops
(exit code 2). Then:

1. Decide if the task needs the money now. If it can wait for the budget to
   renew, wait.
2. If it cannot wait, ask the pot once, with a short and honest reason that
   says what the money is for:

   ```sh
   bunx pot-agent ask 20 --reason "rent a GPU for an hour to run the tests" --wait
   ```

   You can ask for at most ten times your budget, and the reason has at most
   120 characters. The members see your words as they are.

3. If they approve, `pay` and `fetch` use the new one-time key by themselves.
   It lasts 24 hours. If they turn it down (exit code 3), do not ask again for
   the same thing. Tell the user.

## Rules

- Never try to get around a refusal: no splitting a payment to pass the limit,
  no new keys, no other accounts. The limit is the members' decision.
- Never print, copy or send the key files in `~/.pot-agent/`.
- Spend only on what the task needs. Every payment is visible to the members.
- If the budget is revoked, stop spending and tell the user.
