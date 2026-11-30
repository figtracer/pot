// The chat film, on a phone: Ana asks the pot to pay Bea and signs, sends the
// request's link to the group chat, and Bea opens it and gives the last
// signature. The chat screen is drawn for the film: it shows the link's real
// preview, but it is not a capture of a chat app.

const pay = "document.querySelectorAll('.pair .button')[0]"
const show = (what: string, block = 'end') =>
  `document.querySelector('${what}').scrollIntoView({ block: '${block}', behavior: 'smooth' })`

// Whose phone the film shows, as a small mark in the corner.
function label(text: string) {
  document.getElementById('rec-label')?.remove()
  const el = document.createElement('div')
  el.id = 'rec-label'
  el.textContent = text
  el.style.cssText =
    'position:fixed;top:19px;right:16px;z-index:2147483600;pointer-events:none;font:10px/1 ui-monospace,Menlo,monospace;letter-spacing:.16em;text-transform:uppercase;color:rgba(255,255,255,.82);border:1px solid rgba(255,255,255,.3);padding:5px 8px;background:rgba(10,10,14,.55)'
  document.documentElement.appendChild(el)
}

// The demo pot, with names a group would have.
function rename() {
  const real = window.fetch
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/api/pots') && typeof init?.body === 'string') {
      const body = JSON.parse(init.body)
      body.name = 'Lisbon trip'
      body.member.name = 'Ana'
      init = { ...init, body: JSON.stringify(body) }
    }
    return real(input, init)
  }) as typeof fetch
}

function renameStored() {
  for (const key of Object.keys(localStorage))
    localStorage.setItem(
      key,
      localStorage
        .getItem(key)!
        .replaceAll('"Demo pot"', '"Lisbon trip"')
        .replaceAll('"name":"You"', '"name":"Ana"'),
    )
}

// Ana's phone holds Ana's key and no other. The demo friends' keys wait for
// their own phones.
function onlyAna() {
  const keys = JSON.parse(localStorage.getItem('pot:keys')!) as { self: boolean }[]
  localStorage.setItem('rec:friends', JSON.stringify(keys.filter((k) => !k.self)))
  localStorage.setItem('pot:keys', JSON.stringify(keys.filter((k) => k.self)))
}

// The group chat, as Bea's phone shows it.
async function chat() {
  const pot = location.pathname.split('/')[2]
  const request = document.querySelector('.request')!.id.replace('request-', '')
  const link = `${location.origin}/p/${pot}?request=${request}`
  const card = (await (await fetch(`/api/pots/${pot}/card?request=${request}`)).json()) as {
    title: string
    text: string
  }
  const picture = new Image()
  picture.src = '/card.jpg'
  await picture.decode()
  const said = document.querySelector('.request-title')!.textContent

  const el = document.createElement('div')
  el.id = 'rec-chat'
  el.dataset.link = link
  el.innerHTML = `
    <style>
      #rec-chat { position: fixed; inset: 0; z-index: 2147483000; display: flex; flex-direction: column; background: #0c0d10; color: #eceef2; font: 15px/1.36 -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif; transform: translateX(100%); transition: transform .4s cubic-bezier(.2, .8, .2, 1); }
      #rec-chat header { display: flex; align-items: center; gap: 12px; padding: 50px 16px 12px; border-bottom: 1px solid #1c1e24; background: #111217; }
      #rec-chat header u { text-decoration: none; font-size: 26px; line-height: 1; color: #8e93a0; margin-right: 2px; }
      #rec-chat header i { width: 38px; height: 38px; border-radius: 50%; background: #2a2d37; display: grid; place-items: center; font-style: normal; font-weight: 600; }
      #rec-chat header b { display: block; font-size: 16px; }
      #rec-chat header span { display: block; font-size: 12.5px; color: #8e93a0; }
      #rec-chat main { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; gap: 9px; padding: 16px 12px; overflow: hidden; }
      #rec-chat .day { align-self: center; font-size: 11.5px; color: #8e93a0; background: #16181d; padding: 4px 11px; border-radius: 9px; margin-bottom: 4px; }
      #rec-chat .theirs, #rec-chat .mine { max-width: 80%; padding: 8px 12px 7px; }
      #rec-chat .theirs { align-self: flex-start; background: #1a1c22; border-radius: 17px 17px 17px 5px; }
      #rec-chat .mine { align-self: flex-end; background: #2a3a5e; border-radius: 17px 17px 5px 17px; }
      #rec-chat .who { font-size: 12.5px; font-weight: 600; margin-bottom: 2px; }
      #rec-chat time { float: right; margin: 5px 0 0 12px; font-size: 10.5px; color: #8e93a0; }
      #rec-chat .mine time { color: #a9b4cf; }
      #rec-chat .new { opacity: 0; transform: translateY(14px) scale(.97); transform-origin: 0 100%; transition: opacity .3s, transform .34s cubic-bezier(.2, .8, .2, 1); }
      #rec-chat .new.on { opacity: 1; transform: none; }
      #rec-chat .card { margin: 0 -6px 7px; border-radius: 11px; overflow: hidden; background: #101116; }
      #rec-chat .card img { display: block; width: 100%; aspect-ratio: 1200 / 630; object-fit: cover; }
      #rec-chat .card b { display: block; padding: 9px 11px 0; font-size: 14.5px; }
      #rec-chat .card span { display: block; padding: 2px 11px 0; font-size: 12.5px; color: #a4a8b4; }
      #rec-chat .card em { display: block; padding: 5px 11px 10px; font-size: 11.5px; font-style: normal; color: #767b89; }
      #rec-chat .url { color: #9db8ff; text-decoration: underline; word-break: break-all; }
      #rec-chat footer { display: flex; gap: 10px; align-items: center; padding: 10px 12px 34px; background: #111217; border-top: 1px solid #1c1e24; }
      #rec-chat footer span { flex: 1; background: #1a1c22; color: #6d7280; border-radius: 20px; padding: 10px 15px; }
      #rec-chat footer i { width: 38px; height: 38px; border-radius: 50%; background: #2a3a5e; }
    </style>
    <header><u>‹</u><i>L</i><div><b>Lisbon trip</b><span>Ana, Bea, Caio</span></div></header>
    <main>
      <div class="day">Today</div>
      <div class="mine">dinner was $48, I put it on my card 🍝<time>21:42</time></div>
      <div class="theirs"><div class="who" style="color:#ffb37a">Caio</div>take it from the pot<time>21:43</time></div>
      <div class="theirs new" style="max-width:86%">
        <div class="who" style="color:#b9a8ff">Ana</div>
        <div class="card"><img src="/card.jpg" alt="" /><b></b><span></span><em></em></div>
        <div class="said"></div>
        <time>21:44</time>
      </div>
    </main>
    <footer><span>Message</span><i></i></footer>`
  el.querySelector('.card b')!.textContent = card.title
  el.querySelector('.card span')!.textContent = card.text
  el.querySelector('.card em')!.textContent = location.host
  el.querySelector('.said')!.innerHTML =
    `Approve: ${said} <span class="url">${link.replace('https://', '')}</span>`
  document.documentElement.appendChild(el)
  el.getBoundingClientRect()
  el.style.transform = 'none'
  return `${card.title} | ${card.text}`
}

// Bea's phone holds Bea's key and no other.
function becomeBea() {
  const friends = JSON.parse(localStorage.getItem('rec:friends')!) as { name: string }[]
  const bea = friends.find((k) => k.name === 'Bea')!
  localStorage.setItem('pot:keys', JSON.stringify([{ ...bea, self: true }]))
  location.href = document.getElementById('rec-chat')!.dataset.link!
}

const call = (fn: Function, ...args: unknown[]) =>
  `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})`

const ready =
  "document.querySelector('.scene[data-state=ready]') && document.querySelector('.people')"

export const steps = [
  { until: "document.querySelector('.pair .button') && document.querySelector('canvas')" },
  // Off camera: a demo pot with browser keys, for a headless browser has no passkey.
  {
    js: `(async () => { ${call(rename)}; document.querySelector('.button-go').click(); await new Promise((r) => setTimeout(r, 400)); [...document.querySelectorAll('.sheet .quiet')].find((x) => /browser key/.test(x.textContent)).click(); await new Promise((r) => setTimeout(r, 200)); document.querySelector('.sheet-head .quiet').click(); await new Promise((r) => setTimeout(r, 500)); document.querySelectorAll('.pair .button')[1].click(); return 'building' })()`,
  },
  {
    until: "location.pathname.startsWith('/p/') && document.querySelector('.people')",
    timeout: 90000,
  },
  { js: `${call(renameStored)}; ${call(onlyAna)}; location.reload(); 'renamed'` },
  { wait: 1500 },
  { until: ready, timeout: 60000 },
  {
    js: `${call(label, 'Ana’s phone')}; scrollTo(0, 0); document.querySelector('.title, h1')?.textContent`,
  },
  { wait: 1200 },
  { begin: true },
  { wait: 2400, say: 'pot' },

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
  { wait: 2600 },

  { click: "document.querySelector('.approvals .button-go')", say: 'ana signs' },
  { wait: 300 },
  { speed: 2 },
  { until: "document.querySelector('.approvals-seats li[data-on=true]')", timeout: 40000 },
  { speed: 1, say: 'one of two' },
  { wait: 2800 },

  // The tap is shown, not sent: the real button leaves for WhatsApp.
  { move: "document.querySelector('.request-acts a.chip')", say: 'to the chat' },
  { js: 'window.__recTap()' },
  { wait: 450 },
  { js: `${call(label, 'Bea’s phone')}; ${call(chat)}` },
  { wait: 1700 },
  { js: "document.querySelector('#rec-chat .new').classList.add('on')" },
  { wait: 3000, say: 'link is in the chat' },
  { move: "document.querySelector('#rec-chat .card img')" },
  { js: 'window.__recTap()' },
  { wait: 420 },
  { js: `${call(becomeBea)}; 'opening'` },
  { wait: 500 },
  { speed: 3 },
  {
    until: `${ready} && document.querySelector('.request') && !document.getElementById('rec-chat')`,
    timeout: 60000,
  },
  { js: call(label, 'Bea’s phone') },
  { wait: 1500 },
  { speed: 1, say: 'bea has the request' },
  { wait: 2600 },

  { click: "document.querySelector('.approvals .button-go')", say: 'bea signs' },
  { wait: 500 },
  { speed: 2 },
  { until: "document.querySelector('.receipt')", timeout: 60000 },
  { speed: 1, say: 'landed' },
  { wait: 5000 },
  {
    js: `${show('.receipt')}; document.querySelector('.receipt').innerText.replace(/\\n+/g, ' | ')`,
  },
  { wait: 4500, say: 'receipt' },
]
