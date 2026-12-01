// A check, not a film: a member with a real passkey approves payments, and
// the server's answer to each approval is printed. Run it with PASSKEYS=1.
//
//   PASSKEYS=1 bun film/record.ts http://localhost:8820/?demo <framesdir> film/passkey.ts
//
// It opens a demo pot for test money, opens a real pot with a passkey, pays
// the real pot from the demo pot, then pays RUNS times from the real pot. The
// first of those payments proves the passkey to the server for its token: to
// open a pot gives none. Two more payments follow, each after the browser
// loses that token, so the page must prove the passkey again. Last, the
// browser forgets its keys and its pots, as a new device has none, and the
// Sign in button brings the real pot back with one passkey prompt.

const runs = Number(process.env.RUNS ?? 8)

const button = (text: string) =>
  `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(text)})`
const tab = (text: string) =>
  `[...document.querySelectorAll('.tabpot')].find((b) => b.textContent.trim() === ${JSON.stringify(text)})`
const pay = "document.querySelector('.pair .button')"
const amount = "document.querySelector('.sheet .amount input')"
const ousd =
  "[...document.querySelectorAll('.sheet .picks:not(.picks-left) button')].find((b) => b.textContent.trim() === 'OUSD')"
const request = "document.querySelector('.request')"
const approvals = "window.__qa.posts.filter((p) => /\\/approvals$/.test(p.url))"

// Puts an address in the "Or" field, as a paste does.
const paste = (address: string) => `(() => {
  const el = document.querySelector('.sheet input[placeholder^="paste"]')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${address})
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return 'to ' + el.value
})()`

// Records the server's answer to every POST and what the authenticator returns for every
// passkey prompt: whether its signature is high-s before the client normalises it.
const install = `(() => {
  if (window.__qa) return 'already installed'
  window.__qa = { posts: [], sigs: [], made: [] }
  const fetch = window.fetch
  window.fetch = async (...args) => {
    const response = await fetch(...args)
    if (args[1]?.method === 'POST') {
      const json = await response.clone().json().catch(() => null)
      window.__qa.posts.push({ url: String(args[0]), status: response.status, json, sent: args[1].body })
    }
    return response
  }
  const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
  const get = navigator.credentials.get.bind(navigator.credentials)
  navigator.credentials.get = async (options) => {
    const credential = await get(options)
    try {
      // DER: 30 len 02 len r 02 len s.
      const der = new Uint8Array(credential.response.signature)
      const at = 4 + der[3]
      const s = BigInt('0x' + hex(der.slice(at + 2, at + 2 + der[at + 1])))
      const data = new Uint8Array(credential.response.authenticatorData)
      window.__qa.sigs.push({
        highS: s > n / 2n,
        flags: '0x' + data[32].toString(16).padStart(2, '0'),
        counter: new DataView(data.buffer).getUint32(33),
        clientData: new TextDecoder().decode(credential.response.clientDataJSON),
        der: hex(der),
      })
    } catch (error) {
      window.__qa.sigs.push({ error: String(error) })
    }
    return credential
  }
  const create = navigator.credentials.create.bind(navigator.credentials)
  navigator.credentials.create = async (options) => {
    const credential = await create(options)
    window.__qa.made.push({ id: credential.id, attachment: credential.authenticatorAttachment })
    return credential
  }
  return 'installed'
})()`

const keys = `JSON.parse(localStorage.getItem('pot:keys') ?? '[]').map((k) => [k.name, 'kind=' + k.kind, 'self=' + k.self, 'demo=' + Boolean(k.demo), k.address].join(' ')).join(' | ')`

// The answer to the newest approval: its status, and how the request ended.
const answer = `(() => {
  const post = ${approvals}.at(-1)
  if (!post) return 'no approval was sent'
  const id = post.url.split('/').at(-2)
  const proposal = post.json?.proposals?.find((p) => p.id === id)
  return [
    'approval ' + id,
    'http=' + post.status,
    post.json?.error ? 'error=' + post.json.error : 'state=' + proposal?.status,
    'tx=' + proposal?.txHash,
    'approvals=' + proposal?.approvals?.length,
  ].join(' ')
})()`

const payment = (i: number) => [
  { click: pay, say: `passkey payment ${i}` },
  { until: amount, timeout: 10000 },
  { click: amount },
  { type: '1' },
  { js: paste('window.__bea') },
  { wait: 300 },
  { js: 'window.__n = ' + approvals + '.length; window.__s = window.__qa.sigs.length; undefined' },
  { js: 'window.__p = window.__qa.posts.length; undefined' },
  { click: button('Ask the group') },
  { until: `!document.querySelector('.sheet') && ${request}`, timeout: 60000 },
  // How the request to pay got its token: a proof when the passkey had none or the server
  // refused the one it had, and nothing when it had the right one. The page fetches the
  // challenge of a passkey with no token before the press, so only a refused token shows a
  // challenge here.
  {
    js: `(() => {
      const answers = (end) => window.__qa.posts.slice(window.__p).filter((p) => p.url.endsWith(end)).map((p) => p.status + (p.json?.code ? ' code=' + p.json.code : '')).join(', ') || 'none'
      const key = JSON.parse(localStorage.getItem('pot:keys')).find((k) => k.kind === 'passkey')
      return [
        'proof: /api/challenge http=' + answers('/api/challenge'),
        '/api/tokens http=' + answers('/api/tokens'),
        '/proposals http=' + answers('/proposals'),
        'passkey prompts=' + (window.__qa.sigs.length - window.__s),
        'tokens kept for ' + JSON.stringify(Object.keys(key.tokens ?? {})),
      ].join(' | ')
    })()`,
  },
  ...(i === runs ? [{ begin: true }, { wait: 1200 }] : []),
  { click: "document.querySelector('.approvals .button-go')" },
  { until: `${approvals}.length > window.__n`, timeout: 90000 },
  { js: answer },
  {
    js: `(() => {
      const sig = window.__qa.sigs.at(-1)
      if (window.__qa.sigs.length === window.__s) return 'no passkey prompt was answered'
      return 'authenticator highS=' + sig.highS + ' flags=' + sig.flags + ' counter=' + sig.counter + ' error=' + sig.error + ' clientData=' + sig.clientData
    })()`,
  },
  { until: `!${request}`, timeout: 60000 },
  { js: "'toast=' + (document.querySelector('.toast')?.textContent ?? 'none') + ' balance=' + document.querySelector('.balance').textContent" },
  // A refused request stays open. It goes, so the next payment starts clean.
  { js: `${request} ? (${button('cancel')}?.click(), 'cancelled an open request') : undefined` },
  { until: `!${request}`, timeout: 20000 },
  { wait: 500 },
]

// Changes the token that the passkey holds for the real pot, loads the page again and pays
// once. The payment prints how the page got a token again.
const proof = (i: number, label: string, change: string) => [
  {
    js: `(() => {
      const keys = JSON.parse(localStorage.getItem('pot:keys'))
      const key = keys.find((k) => k.kind === 'passkey')
      const had = JSON.stringify(Object.keys(key.tokens ?? {}))
      ${change}
      localStorage.setItem('pot:keys', JSON.stringify(keys))
      return 'the passkey had tokens for ' + had + ', and now holds ' + JSON.stringify(key.tokens ?? null)
    })()`,
    say: label,
  },
  { js: 'location.reload(); undefined' },
  // The new page has none of the recorders, so they go in again.
  {
    until: `!window.__qa && document.querySelector('.title')?.textContent === 'Passkey QA' && /[1-9]/.test(document.querySelector('.balance')?.textContent ?? '') && !document.querySelector('.pair .button').disabled`,
    timeout: 60000,
  },
  { js: install },
  {
    js: "window.__real = location.pathname.split('/')[2]; window.__bea = JSON.parse(localStorage.getItem('pot:keys')).find((k) => k.name === 'Bea').address; undefined",
  },
  ...payment(i),
]

export const steps = [
  // a. The demo pot: three browser keys, 2 of 3, with test money.
  {
    until: "location.pathname.startsWith('/p/') && document.querySelector('.people')",
    timeout: 120000,
    say: 'demo pot',
  },
  { js: install },
  { js: "window.__demo = location.pathname.split('/')[2]; 'demo pot ' + window.__demo" },
  { js: keys },
  {
    js: "window.__bea = JSON.parse(localStorage.getItem('pot:keys')).find((k) => k.name === 'Bea').address; 'bea ' + window.__bea",
  },
  {
    until: "/[1-9]/.test(document.querySelector('.balance')?.textContent ?? '')",
    timeout: 90000,
  },
  { js: "'demo balance ' + document.querySelector('.balance').textContent + ' ' + document.querySelector('.held').innerText.replace(/\\n+/g, ' ')" },

  // b. A real pot, whose opener makes a passkey.
  { click: "document.querySelector('.tabpot-new')", say: 'home' },
  { until: button('Open a pot'), timeout: 10000 },
  { js: "'passkeysWork ' + (typeof window.PublicKeyCredential === 'function' && window.isSecureContext)" },
  { click: button('Open a pot') },
  { until: "document.querySelector('.sheet input[placeholder=\"Lisbon trip\"]')", timeout: 10000 },
  { click: "document.querySelector('.sheet input[placeholder=\"Lisbon trip\"]')" },
  { type: 'Passkey QA' },
  { click: "document.querySelector('.sheet input[placeholder=\"your name\"]')" },
  { type: 'Ana' },
  { js: "'sheet says: ' + [...document.querySelectorAll('.sheet .fine')].map((p) => p.textContent).join(' ')" },
  { click: button('Open the pot'), say: 'make the passkey' },
  {
    until: `location.pathname.startsWith('/p/') && location.pathname.split('/')[2] !== window.__demo && ${button('Start the pot')}`,
    timeout: 60000,
  },
  { js: "window.__real = location.pathname.split('/')[2]; 'real pot ' + window.__real + ' toast=' + (document.querySelector('.toast')?.textContent ?? 'none')" },
  { js: keys },
  { js: "'credentials.create answered: ' + JSON.stringify(window.__qa.made)" },

  // c. Start it, 1 of 1.
  { js: "'rule ' + document.querySelector('.rule span')?.textContent" },
  { click: button('Start the pot'), say: 'start the pot' },
  { until: "document.querySelector('.people') && document.querySelector('.pair')", timeout: 60000 },
  {
    js: `fetch('/api/pots/' + window.__real).then((r) => r.json()).then((pot) => {
      window.__realAddress = pot.address
      return 'real pot address ' + pot.address + ' threshold ' + pot.threshold + ' members ' + pot.members.map((m) => m.name + ':' + m.kind + ':' + m.address).join(',') + ' balance ' + pot.balance
    })`,
  },

  // d. The demo pot pays the real pot. Two browser keys approve.
  { click: tab('Demo pot'), say: 'demo pot pays the real pot' },
  {
    until: "document.querySelector('.title').textContent === 'Demo pot' && /[1-9]/.test(document.querySelector('.balance').textContent) && !document.querySelector('.pair .button').disabled",
    timeout: 60000,
  },
  { click: pay },
  { until: amount, timeout: 10000 },
  { click: amount },
  { type: '20' },
  { click: ousd },
  { js: paste('window.__realAddress') },
  { wait: 300 },
  { js: "'sheet says: ' + [...document.querySelectorAll('.sheet .fine')].map((p) => p.textContent).join(' ')" },
  { click: button('Ask the group') },
  { until: `!document.querySelector('.sheet') && ${request}`, timeout: 60000 },
  { js: "document.querySelector('.request').innerText.replace(/\\n+/g, ' | ')" },
  { js: 'window.__n = ' + approvals + '.length; undefined' },
  { click: "document.querySelector('.approvals .button-go')", say: 'browser key 1' },
  { until: `${approvals}.length > window.__n`, timeout: 90000 },
  { js: answer },
  { until: "document.querySelector('.approvals-friends .chip')", timeout: 20000 },
  { js: 'window.__n = ' + approvals + '.length; undefined' },
  { click: "document.querySelector('.approvals-friends .chip')", say: 'browser key 2' },
  { until: `${approvals}.length > window.__n`, timeout: 90000 },
  { js: answer },
  { until: `!${request}`, timeout: 60000 },

  // e. The real pot pays, and the passkey approves.
  { click: tab('Passkey QA'), say: 'real pot' },
  {
    until: "document.querySelector('.title').textContent === 'Passkey QA' && /[1-9]/.test(document.querySelector('.balance').textContent) && !document.querySelector('.pair .button').disabled",
    timeout: 90000,
  },
  { js: "'real balance ' + document.querySelector('.balance').textContent + ' ' + document.querySelector('.held').innerText.replace(/\\n+/g, ' ')" },
  ...Array.from({ length: runs }, (_, i) => payment(i + 1)).flat(),

  { wait: 2500 },
  {
    js: `(() => {
      const passkey = JSON.parse(localStorage.getItem('pot:keys')).find((k) => k.kind === 'passkey').address
      const mine = ${approvals}.filter((p) => JSON.parse(p.sent).address === passkey)
      return 'passkey approvals: ' + mine.length + ', answers ' + mine.map((p) => p.status).join(',') + '; passkey prompts answered: ' + window.__qa.sigs.length
    })()`,
  },
  { js: "'high-s raw signatures: ' + window.__qa.sigs.map((s) => (s.highS ? 'high' : 'low')).join(',')" },
  { js: "'activity: ' + document.querySelector('.section .list')?.innerText.replace(/\\n+/g, ' | ')" },

  // f. The passkey has no token again, as on a new device. The page proves the passkey
  // first: one more prompt, then the payment as before.
  ...proof(runs + 1, 'passkey with no token', 'delete key.tokens'),
  // g. The passkey holds a token that the server does not know. The server refuses the
  // request and names the reason, the page proves the passkey, and the request goes again.
  ...proof(
    runs + 2,
    'passkey with a wrong token',
    "key.tokens = { ...key.tokens, [window.__real]: 'not-the-token' }",
  ),

  // h. A new device: the browser has no key and no pot, and the authenticator still holds
  // the passkey. Sign in asks for it once, and the answer brings the pot and its token.
  {
    js: `(() => {
      const key = JSON.parse(localStorage.getItem('pot:keys')).find((k) => k.kind === 'passkey')
      localStorage.setItem('qa:real', window.__real)
      localStorage.setItem('qa:bea', window.__bea)
      localStorage.setItem('qa:passkey', key.address)
      localStorage.setItem('qa:credential', key.credentialId)
      localStorage.removeItem('pot:keys')
      localStorage.removeItem('pot:pots')
      location.assign('/')
      return 'the browser forgot its keys and its pots'
    })()`,
    say: 'sign in with no keys',
  },
  {
    until: `!window.__qa && ${button('Sign in')} && !document.querySelector('.tabpot:not(.tabpot-new)')`,
    timeout: 30000,
  },
  { js: install },
  // The page fetches the challenge of the sign-in by itself, before any press.
  {
    until: "performance.getEntriesByType('resource').some((r) => r.name.endsWith('/api/challenge') && r.responseEnd > 0)",
    timeout: 10000,
  },
  { wait: 500 },
  {
    js: `(() => {
      window.__real = localStorage.getItem('qa:real')
      window.__bea = localStorage.getItem('qa:bea')
      window.__p = window.__qa.posts.length
      return 'before the press: keys=' + localStorage.getItem('pot:keys') + ' pots=' + localStorage.getItem('pot:pots') + ' tabs=' + document.querySelectorAll('.tabpot:not(.tabpot-new)').length + ' challenges fetched by the page=' + performance.getEntriesByType('resource').filter((r) => r.name.endsWith('/api/challenge')).length
    })()`,
  },
  { click: button('Sign in') },
  {
    until: "location.pathname === '/p/' + window.__real && document.querySelector('.title')?.textContent === 'Passkey QA'",
    timeout: 60000,
  },
  {
    js: `(() => {
      const posts = window.__qa.posts.slice(window.__p)
      const answer = posts.find((p) => p.url.endsWith('/api/signin'))
      const keys = JSON.parse(localStorage.getItem('pot:keys') ?? '[]')
      const key = keys.find((k) => k.kind === 'passkey')
      return [
        'sign-in: posts after the press=' + posts.map((p) => p.url.replace(/^.*\\/api/, '/api') + ' ' + p.status).join(', '),
        'navigator.credentials.get calls=' + window.__qa.sigs.length,
        'answer keys=' + Object.keys(answer?.json ?? {}).sort().join(','),
        'pots in the answer=' + JSON.stringify((answer?.json?.pots ?? []).map((p) => [p.name, p.id === window.__real, typeof p.token])),
        'tabs=' + [...document.querySelectorAll('.tabpot:not(.tabpot-new)')].map((b) => b.textContent.trim()).join(','),
        'keys here=' + keys.length,
        'same passkey=' + (key?.address === localStorage.getItem('qa:passkey') && key?.credentialId === localStorage.getItem('qa:credential')),
        'token for the real pot=' + Boolean(key?.tokens?.[window.__real]),
      ].join(' | ')
    })()`,
  },
  {
    until: `/[1-9]/.test(document.querySelector('.balance')?.textContent ?? '') && !document.querySelector('.pair .button').disabled`,
    timeout: 60000,
  },
  // The token from the sign-in serves the next request: no proof, and one prompt to approve.
  ...payment(runs + 3),
  { js: "'after the sign-in: navigator.credentials.get calls=' + window.__qa.sigs.length + ' (one to sign in, one to approve)'" },
]
