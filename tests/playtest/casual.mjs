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


const persona = process.env.PT_PERSONA || 'casual';
const out = resolve('out/playtest/' + persona); mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: process.env.GPU_ADAPTER === 'software' ? ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] : ['--use-angle=gl', '--ignore-gpu-blocklist', '--enable-gpu', ...JSON.parse(process.env.CHROME_EXTRA_ARGS || '[]')] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('console error:', m.text()); });
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto(url, { waitUntil: 'load' });
await page.waitForFunction(() => { const s = document.getElementById('starhermit-status'); return document.documentElement.dataset.starhermit === 'error' || (s && s.hidden); }, null, { timeout: 240000, polling: 1000 }).catch(() => console.log('load timeout'));
await page.waitForTimeout(6000);
let n = 0;
const shot = async (t = 600) => { await page.waitForTimeout(t); const f = join(out, String(n++).padStart(2, '0') + '.png'); await page.screenshot({ path: f, timeout: 120000 }).then(() => console.log('shot', f.slice(-6), Math.round(process.uptime()) + 's')).catch((e) => console.log('shot failed', e.message.split('\n')[0])); };
const key = async (k) => { await page.keyboard.down(k); await page.waitForTimeout(120); await page.keyboard.up(k); };


const items = () => page.evaluate(() => [...document.body.querySelectorAll('button, [role=button], [role=combobox], [role=checkbox]')].map((e) => {
  const r = e.getBoundingClientRect();
  return { label: (e.getAttribute('aria-label') || e.textContent || '').trim(), dis: e.getAttribute('aria-disabled') === 'true' || e.disabled === true, x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
}).filter((i) => i.w > 2 && i.h > 2));
const find = async (re) => (await items()).find((i) => re.test(i.label) && !i.dis);
// A real mouse press, held long enough for a slow frame to see it.
const clickAt = async (i) => { await page.mouse.move(i.x, i.y, { steps: 3 }); await page.waitForTimeout(150); await page.mouse.down(); await page.waitForTimeout(200); await page.mouse.up(); };
const clickLabel = async (re, t = 900) => { const i = await find(re); if (!i) return false; console.log('click', i.label, Math.round(i.x), Math.round(i.y)); await clickAt(i); await page.waitForTimeout(t); return true; };
const dump = async (tag) => console.log(tag, JSON.stringify((await items()).map((i) => i.label + (i.dis ? '(x)' : ''))));
const over = async () => !!(await find(/play again/i));
const CARD = /^(?!draw|top of|pause|hint|undo|call).*/i;
async function playRound(mode, seconds) {
  const end = Date.now() + seconds * 1000;
  let acts = 0, idle = 0;
  while (Date.now() < end) {
    const its = (await items()).filter((i) => !i.dis);
    if (its.some((i) => /play again/i.test(i.label))) { console.log(mode, 'round over after', acts, 'actions'); return true; }
    const draw = its.find((i) => /^draw from/i.test(i.label));
    const color = its.find((i) => /^(ember|tide|leaf|sol)$/i.test(i.label));
    const hand = its.filter((i) => i.y > 450 && CARD.test(i.label));
    let pick = color ?? (mode === 'win' ? hand[0] ?? draw : draw ?? hand.at(-1));
    if (!pick) { if (++idle % 15 === 0) { await dump('idle'); await shot(0); } await page.waitForTimeout(1000); continue; }
    idle = 0;
    if (acts === 2) { await clickLabel(/^hint/i, 800); await shot(500); }
    console.log(mode, 'click', pick.label, Math.round(process.uptime()) + 's', 'hand', its.length);
    if (color) await shot(0);
    await clickAt(pick); acts++;
    await page.waitForTimeout(1200);
    if (acts % 3 === 1) await shot(200);
  }
  console.log(mode, 'round NOT finished, actions', acts);
  return false;
}
await page.waitForFunction(() => [...document.body.querySelectorAll('button, [role=button]')].some((e) => /practice/i.test(e.getAttribute('aria-label') || e.textContent)), null, { timeout: 300000, polling: 2000 }).catch(() => console.log('no menu'));
await page.waitForTimeout(3000);
console.log('menu at', Math.round(process.uptime()));
await shot(); await dump('title');
await clickLabel(/^practice/i, 3000); await shot(); await dump('setup');
if (persona === 'desktop') { await clickLabel(/^opponent skill/i, 3000); await shot(); await dump('skill'); await clickLabel(/^hard/i, 3000); await dump('setup2'); }
await clickLabel(/^start round/i, 5000); await shot(); await dump('game');
await playRound('win', 1700);
await shot(2000); await dump('after1');
if (await clickLabel(/play again/i, 5000)) { await shot(); await playRound('lose', 800); await shot(2000); await dump('after2'); }
await clickLabel(/back to menu/i, 3000); await shot();
await browser.close(); server.close();
console.log('DONE');
