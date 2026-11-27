// JSON that keeps bigints. A prepared request must reach every member's
// device unchanged, and plain JSON cannot carry its bigint fields.

export const encode = (value: unknown) =>
  JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? { $bigint: v.toString() } : v))

export const decode = (text: string) =>
  JSON.parse(text, (_, v) =>
    v && typeof v === 'object' && '$bigint' in v ? BigInt(v.$bigint as string) : v,
  )
