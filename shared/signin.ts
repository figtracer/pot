// What a key signs to prove itself to the pot server, which then gives it the
// tokens of its pots.
//
// A key never signs 32 bytes that the server chose. If it did, a server could
// pass the approval digest of a transaction as a "challenge" and get an
// approval for a payment that nobody saw. So the key signs this hash, which
// the device makes itself. No digest that Tempo accepts has this prefix: an
// approval digest starts with Tempo's own domain, and a transaction starts
// with its type.

import { concat, keccak256, stringToHex } from 'viem'

const prefix = stringToHex('Pot sign-in v1: ')

/** The hash that a key signs to answer a sign-in challenge of 32 bytes. */
export function signInHash(challenge: string) {
  // The length is fixed, so a challenge cannot carry a message of its own after the prefix.
  if (!/^0x[0-9a-f]{64}$/i.test(challenge)) throw new Error('The challenge is not 32 bytes.')
  return keccak256(concat([prefix, challenge as `0x${string}`]))
}
