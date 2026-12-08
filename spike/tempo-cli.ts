// Spike: the Tempo CLI pays from a pot with the pot's agent key.
//
// Fission and other tools pay through `tempo request`, which signs with the
// access keys in `~/.tempo/wallet/store.json`. This makes a 1-of-1 pot on
// testnet, gives an agent key a $1 daily budget, and writes a separate CLI
// home whose store holds only that key, as an access key of the pot. A tool
// that runs the CLI with HOME set to that folder then pays from the pot, and
// Tempo holds it to the budget.
//
// The folder holds a testnet key, so it is made with mode 0700 and the store
// with mode 0600. It runs on testnet: `bun spike/tempo-cli.ts <folder>`.

import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { encodeFunctionData, parseUnits } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Abis, Account, Actions, Addresses, createClient } from 'viem/tempo'

const folder = process.argv[2]
if (!folder) throw new Error('Give the folder for the separate CLI home.')

const ousd = '0x20c0000000000000000000006a37DA5C996874BE'
const client = createClient({ feeToken: ousd, testnet: true })
const day = 86_400

const member = privateKeyToAccount(generatePrivateKey())
const pot = Account.fromConfig({ address: 'infer', owners: [member], threshold: 1 })
await Actions.faucet.fundSync(client, { account: pot.address })

const agentKey = generatePrivateKey()
const agentAddress = privateKeyToAccount(agentKey).address
const expiry = Math.floor(Date.now() / 1000) + day
const granted = await client.sendTransactionSync({
  account: pot,
  calls: [
    {
      to: Addresses.accountKeychain,
      data: encodeFunctionData({
        abi: Abis.accountKeychain,
        functionName: 'authorizeKey',
        args: [
          agentAddress,
          0,
          {
            expiry: BigInt(expiry),
            enforceLimits: true,
            limits: [{ token: ousd, amount: parseUnits('1', 6), period: BigInt(day) }],
            allowAnyCalls: true,
            allowedCalls: [],
          },
        ],
      }),
    },
  ],
} as never)
if (granted.status !== 'success') throw new Error('The budget was not authorized.')

// The CLI finds its extensions in ~/.tempo/bin, so the separate home links to the real ones.
const tempo = join(folder, '.tempo')
mkdirSync(join(tempo, 'wallet'), { recursive: true, mode: 0o700 })
chmodSync(folder, 0o700)
try {
  symlinkSync(join(homedir(), '.tempo', 'bin'), join(tempo, 'bin'))
} catch {
  // An earlier run made the link already.
}
const store = join(tempo, 'wallet', 'store.json')
writeFileSync(
  store,
  JSON.stringify({
    'tempo-cli.store': {
      state: {
        accounts: [{ address: pot.address }],
        activeAccount: 0,
        accessKeys: [
          {
            address: agentAddress,
            access: pot.address,
            chainId: 42431,
            expiry,
            keyType: 'secp256k1',
            privateKey: agentKey,
            limits: [{ token: ousd, limit: parseUnits('1', 6).toString(), period: day }],
          },
        ],
        chainId: 42431,
      },
      version: 0,
    },
  }),
  { mode: 0o600 },
)
console.log(JSON.stringify({ pot: pot.address, agent: agentAddress, home: folder }))
