// The desktop film: open a demo pot, ask to pay Bea, approve twice, and read
// the transaction Tempo recorded.

const pay = "document.querySelectorAll('.pair .button')[0]"

// A resting place for the pointer, beside the pot.
const stage: [number, number] = [610, 470]

// EXPLORER=1 ends on the transaction's page in Tempo's explorer.
const explorer = Boolean(process.env.EXPLORER)

export const steps = [
  { until: "document.querySelector('.button-go') && document.querySelector('canvas')" },
  { begin: true },
  { wait: 2400, say: 'home' },
  // The demo pot has no button. Its address builds it, with browser keys.
  { js: "location.assign('/?demo'); 'demo'" },
  { speed: 7 },
  {
    until: "location.pathname.startsWith('/p/') && document.querySelector('.people')",
    timeout: 90000,
  },
  { speed: 1, say: 'pot is open' },
  { point: stage },
  { wait: 2200 },

  { click: pay, say: 'pay' },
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
  { move: "document.querySelector('.approvals-count')" },
  { wait: 2600 },

  { click: "document.querySelector('.approvals .button-go')", say: 'you sign' },
  { wait: 300 },
  { speed: 2 },
  { until: "document.querySelector('.approvals-seats li[data-on=true]')", timeout: 40000 },
  { speed: 1, say: 'one of two' },
  { wait: 2800 },

  { click: "document.querySelector('.approvals-friends .chip')", say: 'bea signs' },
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
