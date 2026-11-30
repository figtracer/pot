// The desktop film: open a demo pot, add money, ask to pay Bea, sign twice,
// and read the transaction Tempo recorded.

const action = (n: number) => `document.querySelectorAll('.action')[${n}]`

// A resting place for the pointer, beside the pot.
const stage: [number, number] = [610, 470]

// EXPLORER=1 ends on the transaction's page in Tempo's explorer.
const explorer = Boolean(process.env.EXPLORER)

export const steps = [
  { until: "document.querySelector('.pair .button') && document.querySelector('canvas')" },
  // Off camera: the demo's own member signs with a browser key, for a headless browser has no passkey.
  {
    js: "(async () => { document.querySelector('.button-go').click(); await new Promise((r) => setTimeout(r, 400)); [...document.querySelectorAll('.sheet .quiet')].find((x) => /browser key/.test(x.textContent)).click(); await new Promise((r) => setTimeout(r, 200)); document.querySelector('.sheet-head .quiet').click(); await new Promise((r) => setTimeout(r, 700)); return 'browser key' })()",
  },
  { begin: true },
  { wait: 2400, say: 'home' },
  { click: "document.querySelectorAll('.pair .button')[1]", say: 'try it alone' },
  { wait: 500 },
  { speed: 7 },
  {
    until: "location.pathname.startsWith('/p/') && document.querySelector('.account')",
    timeout: 90000,
  },
  { speed: 1, say: 'pot is open' },
  { point: stage },
  { wait: 2200 },

  { click: action(0), say: 'add money' },
  { wait: 1100 },
  { click: "document.querySelector('.sheet .button-go')" },
  { wait: 300 },
  { speed: 3 },
  { until: "!document.querySelector('.sheet')", timeout: 40000 },
  { speed: 1, say: 'money is in' },
  { point: stage },
  { wait: 1600 },

  { click: action(1), say: 'pay' },
  { wait: 700 },
  { type: '48' },
  { wait: 250 },
  { click: "document.querySelector('.picks-left button:nth-child(2)')" },
  { click: "document.querySelector('.sheet input[placeholder=dinner]')" },
  { type: 'dinner' },
  { wait: 300 },
  { click: "document.querySelector('.sheet .button-go')" },
  { wait: 300 },
  { speed: 3 },
  { until: "document.querySelector('.request')", timeout: 40000 },
  { speed: 1, say: 'request is open' },
  {
    js: "document.querySelector('.request').scrollIntoView({ block: 'center', behavior: 'smooth' })",
  },
  { move: "document.querySelector('.signers-count')" },
  { wait: 2600 },

  { click: "document.querySelector('.signer .chip-go')", say: 'you sign' },
  { wait: 300 },
  { speed: 2 },
  { until: "document.querySelector('.signer[data-on=true]')", timeout: 40000 },
  { speed: 1, say: 'one of two' },
  { wait: 2800 },

  { click: "document.querySelector('.signer .chip:not(.chip-go)')", say: 'bea signs' },
  { wait: 300 },
  { speed: 2 },
  { until: "document.querySelector('.receipt')", timeout: 60000 },
  { speed: 1, say: 'landed' },
  { point: stage },
  { wait: 4600 },
  {
    js: "document.querySelector('.receipt').scrollIntoView({ block: 'center', behavior: 'smooth' }); document.querySelector('.receipt').innerText.replace(/\\n+/g, ' | ')",
  },
  { wait: 3600, say: 'receipt' },
  { move: "document.querySelector('.receipt a.chip')" },
  { wait: 500 },
  ...(explorer
    ? [
        {
          js: "window.__recTap(); setTimeout(() => (location.href = document.querySelector('.receipt a.chip').href), 250); 'to the explorer'",
        },
        { wait: 400 },
        { speed: 5 },
        {
          until: "location.host.startsWith('explore') && document.readyState === 'complete'",
          timeout: 40000,
        },
        { wait: 4000 },
        { speed: 1, say: 'explorer' },
        { js: "document.body.innerText.replace(/\\n+/g, ' | ').slice(0, 900)" },
        { wait: 4200 },
      ]
    : [{ wait: 1200 }]),
]
