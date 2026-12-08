// Spike: a pot gives an agent a budget, and Tempo holds the agent to it.
//
// A 2-of-2 pot authorizes an access key for an agent, with a daily limit in
// OUSD. The agent then pays by itself, signing for the pot with its key and no
// member's approval. Past the limit Tempo refuses the payment. The members
// then revoke the key, and it can pay nothing.
//
// Keys are random on every run and never leave memory. It runs on testnet:
// `bun spike/agent.ts`.

import { encodeFunctionData, parseUnits } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Abis, Account, Actions, Addresses, createClient } from 'viem/tempo'

const ousd = '0x20c0000000000000000000006a37DA5C996874BE'
const client = createClient({ feeToken: ousd, testnet: true })
const day = 86_400

const step = (text: string) => console.log(`\n${text}`)

// A 2-of-2 pot whose two members sign here.
const [ana, bea] = [
  privateKeyToAccount(generatePrivateKey()),
  privateKeyToAccount(generatePrivateKey()),
]
const pot = Account.fromConfig({ address: 'infer', owners: [ana, bea], threshold: 2 })
console.log('pot', pot.address)

step('1. Fund the pot.')
await Actions.faucet.fundSync(client, { account: pot.address })
console.log('balance', await client.token.getBalance({ account: pot.address, token: ousd }))

step('2. The members approve a budget for the agent: $5 a day in OUSD, for one day.')
const agentKey = generatePrivateKey()
const agentAddress = privateKeyToAccount(agentKey).address
const now = Math.floor(Date.now() / 1000)
const authorize = encodeFunctionData({
  abi: Abis.accountKeychain,
  functionName: 'authorizeKey',
  args: [
    agentAddress,
    0, // secp256k1
    {
      expiry: BigInt(now + day),
      enforceLimits: true,
      limits: [{ token: ousd, amount: parseUnits('5', 6), period: BigInt(day) }],
      allowAnyCalls: true,
      allowedCalls: [],
    },
  ],
})
const granted = await client.sendTransactionSync({
  account: pot,
  calls: [{ to: Addresses.accountKeychain, data: authorize }],
} as never)
console.log('authorized', granted.status, granted.transactionHash)

const remaining = async () => {
  const [left, periodEnd] = (await client.readContract({
    address: Addresses.accountKeychain,
    abi: Abis.accountKeychain,
    functionName: 'getRemainingLimitWithPeriod',
    args: [pot.address, agentAddress, ousd],
  })) as readonly [bigint, bigint]
  return `$${Number(left) / 1e6} left, period ends ${new Date(Number(periodEnd) * 1000).toISOString()}`
}
console.log(await remaining())

// The agent's own account: its key, signing for the pot.
const agent = Account.fromSecp256k1(agentKey, { access: pot.address })
const shop = privateKeyToAccount(generatePrivateKey()).address
const pay = (amount: string) =>
  client.sendTransactionSync({
    account: agent,
    calls: [Actions.token.transfer.call({ token: ousd, to: shop, amount: parseUnits(amount, 6) })],
  } as never)

step('3. The agent pays $1 by itself.')
const paid = await pay('1')
console.log('paid', paid.status, paid.transactionHash, 'from', paid.from)
console.log(await remaining())

step('4. The agent tries $6, over its limit.')
try {
  const over = await pay('6')
  console.log('UNEXPECTED: it went through', over.status, over.transactionHash)
} catch (error) {
  console.log(
    'refused:',
    (error as Error).message.split('\n').find((l) => /limit|Limit/.test(l)) ??
      (error as Error).message.split('\n')[0],
  )
}

step('5. The members revoke the key.')
const revoked = await client.sendTransactionSync({
  account: pot,
  calls: [Actions.accessKey.revoke.call({ accessKey: agentAddress } as never)],
} as never)
console.log('revoked', revoked.status, revoked.transactionHash)

step('6. The agent tries $1 again.')
try {
  const after = await pay('1')
  console.log('UNEXPECTED: it went through', after.status, after.transactionHash)
} catch (error) {
  console.log('refused:', (error as Error).message.split('\n')[0])
}
console.log('\nshop received', await client.token.getBalance({ account: shop, token: ousd }))
