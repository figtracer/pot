// Spike: a 2-of-3 pot of passkey-type owners on Tempo testnet.
//
// It proves the flow the app depends on: the server prepares one request,
// each member signs it on a separate "device", and the server submits it
// with exactly the approvals the threshold needs.
//
// The owners are headless WebAuthn keys, which sign the same envelope a
// browser passkey does. Keys are random on every run and never leave memory.

import { parseUnits } from 'viem'
import { Account, AccountConfig, Actions, createClient, P256 } from 'viem/tempo'

const token = '0x20c0000000000000000000000000000000000001'
const origin = 'https://pot.example'
const rpId = 'pot.example'

const client = createClient({ feeToken: token, testnet: true })

// JSON that keeps bigints, as the request must cross devices unchanged.
const encode = (value: unknown) =>
  JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? { $bigint: v.toString() } : v))
const decode = (text: string) =>
  JSON.parse(text, (_, v) => (v && typeof v === 'object' && '$bigint' in v ? BigInt(v.$bigint) : v))

const member = () => Account.fromHeadlessWebAuthn(P256.randomPrivateKey(), { origin, rpId })
const [ana, bruno, carla] = [member(), member(), member()]
const members = [ana, bruno, carla]

// 1. Lobby closes: derive the pot from the members' addresses. No transaction.
const pot = Account.fromConfig({
  address: 'infer',
  owners: members.map((m) => ({ owner: m.address, weight: 1 })),
  threshold: 2,
})
const saved = encode({ address: pot.address, config: AccountConfig.toRpc(pot.config) })
console.log('pot', pot.address)

// 2. Anyone can fund the address before it has transacted.
await Actions.faucet.fundSync(client, { account: pot.address })
const before = await client.token.getBalance({ account: pot.address, token })
console.log('funded', before)

// 3. Server: prepare the payment once, with no keys attached.
const record = decode(saved)
const config = AccountConfig.fromRpc(record.config)
const keyless = Account.fromConfig({
  address: 'infer',
  owners: config.owners,
  salt: config.salt,
  threshold: config.threshold,
})
const payee = member().address
const request = await client.prepareTransactionRequest({
  account: keyless,
  calls: [Actions.token.transfer.call({ amount: parseUnits('5', 6), to: payee, token })],
  nonceKey: BigInt(P256.randomPrivateKey()) >> 8n,
})
const wire = encode(request)

// 4. Two members sign the same request, each from their own copy of it.
const approvals = []
for (const signer of [carla, ana]) {
  const onDevice = decode(wire)
  approvals.push(await client.signTransaction({ ...onDevice, account: signer }))
}

// 5. Server: submit the request unchanged with exactly two approvals.
// The account object does not survive JSON, so attach the keyless one again.
const receipt = await client.sendTransactionSync({
  ...decode(wire),
  account: keyless,
  signatures: approvals,
})
console.log('paid', receipt.status, receipt.transactionHash)

const paid = await client.token.getBalance({ account: payee, token })
const commitment = await client.accounts.getConfigCommitment({ account: pot.address })
console.log('payee balance', paid)
console.log('registered', commitment === AccountConfig.getCommitment(config))
