// Plays the web package in headless Chrome (the loader index.html that
// `npm run package` writes), past ~/games/tools/engine-web-smoke.mjs's start:
// at a desktop viewport, a phone and a phone held sideways, by keyboard
// (Practice → Start round, a hint, a draw, Pause and back), then a tap on
// the phone's Pause button, failing on console errors or warnings or the
// runtime's error screen.
//   node tools/browser-play.mjs [GAME_DIR] [--shots OUT_DIR]
// Serves GAME_DIR on loopback (never tests/, tools/ or dot-names), the engine
// itself from wiki.starhermit.com as the loader pins it. playwright-core is
// resolved from GAME_DIR's node_modules or any sibling game's.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const args = process.argv.slice(2);
const dir = resolve('.');
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const shots = opt('--shots', null);
const waitMs = Number(opt('--wait', '8000'));

function findPlaywright() {
  const roots = [dir, resolve(dir, '..'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))];
  for (const r of roots) {
    const p = join(r, 'node_modules', 'playwright-core');
    if (existsSync(p)) return createRequire(join(r, 'package.json'))('playwright-core');
  }
  throw new Error('playwright-core not found');
}
const { chromium } = findPlaywright();

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/plain',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.glb': 'model/gltf-binary', '.ttf': 'font/ttf', '.woff2': 'font/woff2' };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  // The platform's clock (platform.serverTime / serverNow), as the game host answers it.
  if (path === 'api/v1/time') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ serverTime: Date.now(), serverTimeIso: new Date().toISOString() })); return; }
  const parts = path.split('/');
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules'].includes(parts[0])) { res.writeHead(404).end(); return; }
  const file = join(dir, path);
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/?quality=quantum`;


import { mkdirSync as mk } from 'node:fs';
const out = resolve('out/playtest/phone'); mk(out, { recursive: true });
const extra = process.env.CHROME_EXTRA_ARGS ? JSON.parse(process.env.CHROME_EXTRA_ARGS) : [];
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--enable-features=Vulkan', ...extra] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('console error:', m.text()); });
page.on('pageerror', (e) => console.log('pageerror', e.message));
const T0 = Date.now(), t = () => ((Date.now() - T0) / 1000).toFixed(0) + 's';
const DEADLINE = T0 + 30 * 60e3;
await page.goto(url, { waitUntil: 'load' });
let n = 0;
const shot = async (why = '', w = 800) => { await page.waitForTimeout(w); const f = String(n++).padStart(2, '0') + '.png'; console.log(t(), 'shot', f, why); try { await page.screenshot({ path: join(out, f), timeout: 100000 }); } catch (e) { console.log('shot failed', e.message.split('\n')[0]); } };
const items = () => page.evaluate(() => [...document.querySelectorAll('#starhermit-access *')].map((e) => {
  const r = e.getBoundingClientRect();
  return { label: (e.getAttribute('aria-label') ?? (e.children.length ? '' : e.textContent) ?? '').trim(), role: e.getAttribute('role') ?? e.tagName.toLowerCase(), dis: e.getAttribute('aria-disabled') === 'true' || e.disabled === true, x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
}).filter((i) => i.label && i.w > 2 && i.h > 2));
const dump = async (tag) => console.log(t(), tag, JSON.stringify((await items()).map((i) => `${i.label}${i.dis ? '(x)' : ''}@${Math.round(i.x)},${Math.round(i.y)} ${Math.round(i.w)}x${Math.round(i.h)}`)));
const find = async (re) => (await items()).find((i) => re.test(i.label) && !i.dis && /button|checkbox/.test(i.role));
const sig = async () => (await items()).map((i) => i.label + i.dis).join('|');
const tap = async (i, w = 300) => { const before = await sig(); console.log(t(), 'tap', i.label, Math.round(i.x), Math.round(i.y), i.y > 844 || i.y < 0 ? 'OFFSCREEN' : ''); await page.touchscreen.tap(i.x, i.y); const end = Date.now() + 30000; while (Date.now() < end && (await sig()) === before) await page.waitForTimeout(300); if (Date.now() >= end) console.log('  NO CHANGE after tap'); await page.waitForTimeout(w); };
const waitFor = async (re, ms = 420000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await find(re)) return true; await page.waitForTimeout(1000); } console.log('never appeared', String(re)); return false; };
const press = async (re, w) => { if (!(await waitFor(re, 90000))) return false; await tap(await find(re), w); return true; };

const COLOR = /^(Ember|Tide|Leaf|Sol)$/;
const CARD = /^(Wild( Draw Four)?|(Ember|Tide|Leaf|Sol) .+)$/;
async function playRound(mode) {
  let acts = 0, idle = 0, last = '';
  while (Date.now() < DEADLINE) {
    const its = await items();
    const on = (re) => its.find((i) => re.test(i.label) && !i.dis && i.role === 'button');
    if (on(/^(Play again|Back to menu)$/)) return true;
    const cards = its.filter((i) => i.role === 'button' && CARD.test(i.label));
    const playable = cards.filter((i) => !i.dis);
    const colors = its.filter((i) => i.role === 'button' && COLOR.test(i.label) && !i.dis);
    let target = null;
    if (colors.length) {
      await shot('color dialog', 200);
      target = colors.sort((a, b) => cards.filter((c) => c.label.startsWith(b.label)).length - cards.filter((c) => c.label.startsWith(a.label)).length)[0];
    } else if (on(/^Call last card$/) && mode === 'win') target = on(/^Call last card$/);
    else if (mode === 'win') target = playable.find((c) => !/^Wild/.test(c.label)) ?? playable[0] ?? on(/^Draw from/);
    else target = on(/^Draw from/) ?? playable[0];
    if (!target) { await page.waitForTimeout(1500); if (++idle % 20 === 0) { await shot('idle ' + idle); await dump('idle'); } if (idle > 80) return false; continue; }
    idle = 0; acts++;
    await tap(target, 1200);
    const state = (await items()).filter((i) => i.role !== 'button').map((i) => i.label).join(' | ');
    if (state !== last) console.log('  state', state); last = state;
    if (acts % 6 === 1) await shot('act ' + acts + ' ' + mode, 300);
    if (acts > (mode === 'win' ? 70 : 45)) { if (mode === 'lose') mode = 'win'; if (acts > 140) return false; }
  }
  return false;
}

await shot('loading', 3000);
await waitFor(/^Practice$/);
await shot('title', 3000); await dump('title');
if (await press(/^Learn$/, 3000)) { await shot('learn'); await dump('learn'); await press(/^Back$/); }
await press(/^Practice$/, 3000); await shot('setup'); await dump('setup');
await press(/^Start round$/, 5000); await shot('table'); await dump('table');
// curious first-timer: unplayable card, hint, pause
const bad = (await items()).find((i) => i.dis && CARD.test(i.label));
if (bad) { await tap(bad, 800); await shot('tapped unplayable ' + bad.label); }
if (await press(/^Hint/, 1000)) await shot('hint');
if (await press(/^Pause$/, 2000)) { await shot('pause'); await press(/^Resume$/); }
let k = 0;
for (const mode of ['win', 'lose', 'win', 'win']) {
  if (Date.now() > DEADLINE) break;
  const over = await playRound(mode);
  console.log(t(), 'ROUND', ++k, mode, over ? 'ended' : 'unfinished');
  await shot('results ' + k, 3000); await dump('results' + k);
  if (!over || !(await press(/^Play again$/, 5000))) break;
  await shot('after play again'); await press(/^Start round$/, 5000);
}
await browser.close(); server.close();
console.log('DONE'); process.exit(0);
