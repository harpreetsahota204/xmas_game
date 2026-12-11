/**
 * Notice-frequency check: drives 20 s of mixed play (slides, hops, wall hits)
 * against the running dev server and lists every popup shown, so changes to
 * the announcement policy can be measured. Usage: node scripts/count-notices.mjs
 */
import { chromium } from '@playwright/test';
const browser = await chromium.launch({ channel: 'chromium' });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await page.goto('http://127.0.0.1:5188/');
await page.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 30);
await page.evaluate(() => {
  window.__popups = [];
  const el = document.querySelector('#stunt-banked');
  new MutationObserver(() => window.__popups.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true });
});
await page.keyboard.down('ArrowUp');
for (let i = 0; i < 8; i++) {
  await page.keyboard.down(i % 2 ? 'ArrowLeft' : 'ArrowRight');
  if (i % 3 === 0) await page.keyboard.down('Space');
  await page.keyboard.press('KeyW');
  await page.waitForTimeout(2500);
  await page.keyboard.up('Space');
  await page.keyboard.up(i % 2 ? 'ArrowLeft' : 'ArrowRight');
}
await page.keyboard.up('ArrowUp');
const out = await page.evaluate(() => ({ popups: window.__popups, bests: document.querySelector('#bests').textContent.replace(/\s+/g, ' ') }));
console.log(JSON.stringify({ errors, ...out }, null, 1));
await browser.close();
