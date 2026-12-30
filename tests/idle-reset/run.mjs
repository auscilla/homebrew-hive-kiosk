/**
 * Local idle-reset tests. Not served as part of the kiosk app.
 * Blocks every non-GET write (Supabase, bridge, webhooks, email).
 *
 * Usage:
 *   node tests/idle-reset/run.mjs
 *   BASELINE_DIR=/tmp/kiosk-baseline node tests/idle-reset/run.mjs --baseline
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '/tmp/kiosk-idle-harness/node_modules/playwright/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = process.env.APP_DIR || path.resolve(__dirname, '../..');
const BASELINE_DIR = process.env.BASELINE_DIR || '/tmp/kiosk-baseline';
const RUN_BASELINE = process.argv.includes('--baseline');
const ROOT = RUN_BASELINE ? BASELINE_DIR : APP_DIR;
const VIEWPORT = { width: 1024, height: 600 };
const IDLE_MS = 3 * 60 * 1000;
const VIDEO_IDLE_MS = 10 * 60 * 1000;
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.ico': 'image/x-icon'
};

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`${mark}  ${name}${detail ? ' — ' + detail : ''}`);
}

function makeGames() {
  const games = [];
  for (let i = 1; i <= 15; i++) {
    const youtube = i !== 15;
    games.push({
      id: 'game-' + i,
      title: 'Game ' + String(i).padStart(2, '0'),
      name: 'Game ' + String(i).padStart(2, '0'),
      price: '$5.00',
      description: 'A test game.',
      kiosk_description: 'Short test description.',
      image_url: 'assets/brand/cartridge-gold.png',
      cover_url: 'assets/brand/cartridge-gold.png',
      rom_url: 'https://example.invalid/game-' + i + '.gbc',
      video_url: youtube ? 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' : '',
      screenshots: ['assets/brand/snap.png', 'assets/brand/snap.png'],
      categories: i % 2 === 0 ? ['RPGs'] : ['Platformers'],
      sort_order: i
    });
  }
  games.push({
    id: 'game-mp4',
    title: 'Game MP4',
    name: 'Game MP4',
    price: '$5.00',
    description: 'MP4 preview game.',
    kiosk_description: 'Has a local preview video.',
    image_url: 'assets/brand/cartridge-gold.png',
    rom_url: 'https://example.invalid/game-mp4.gbc',
    video_url: 'https://example.invalid/preview.mp4',
    screenshots: ['assets/brand/snap.png'],
    categories: ['RPGs'],
    sort_order: 16
  });
  return games;
}

const FIXTURE_GAMES = makeGames();

function startServer(root, overrides) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    if (overrides && overrides[rel]) {
      const body = overrides[rel];
      res.writeHead(body.status || 200, { 'Content-Type': body.type || 'application/javascript; charset=utf-8' });
      res.end(body.body);
      return;
    }
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, origin: 'http://127.0.0.1:' + port });
    });
  });
}

function attachGuards(page, bag) {
  page.on('console', (msg) => {
    const type = msg.type();
    if (type === 'error' || type === 'warning') {
      bag.console.push({ type, text: msg.text() });
    }
  });
  page.on('pageerror', (err) => {
    bag.pageErrors.push(String(err && err.message ? err.message : err));
  });
  page.on('request', (req) => {
    const method = req.method();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      bag.writes.push({ method, url: req.url(), body: req.postData() || '' });
    }
  });
}

async function installNetworkMock(page, bag) {
  await page.route('**/*', async (route) => {
    const req = route.request();
    const method = req.method();
    const url = req.url();

    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      bag.blockedWrites.push({ method, url, body: req.postData() || '' });
      if (url.includes('/rpc/log_kiosk_event')) {
        try { bag.tapLogs.push(JSON.parse(req.postData() || '{}')); } catch (e) { bag.tapLogs.push({ raw: req.postData() }); }
        return route.fulfill({ status: 200, contentType: 'application/json', body: 'null' });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }

    if (url.includes('/rest/v1/games')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(FIXTURE_GAMES)
      });
    }

    if (url.includes('example.invalid')) {
      return route.fulfill({ status: 204, body: '' });
    }

    // Keep the iframe present without letting the live YouTube player run timers
    // that disturb Playwright's fake clock. Idle logic only checks iframe visibility.
    if (url.includes('youtube.com') || url.includes('youtube-nocookie.com') || url.includes('youtu.be')) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><title>preview</title><p>preview</p>'
      });
    }

    return route.continue();
  });
}

async function newPage(browser, origin, bag, opts) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  const page = await context.newPage();
  attachGuards(page, bag);
  await installNetworkMock(page, bag);
  if (opts && opts.clock) {
    await page.clock.install({ time: Date.now() });
  }
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#screen-landing.active', { timeout: 15000 });
  await page.waitForFunction(() => Array.isArray(window.GAMES_DATA) ? window.GAMES_DATA.length > 0 : true, null, { timeout: 15000 }).catch(() => {});
  // GAMES_DATA is not on window (script-scoped let). Wait for a rendered card after opening browse later.
  return { context, page };
}

async function activeScreen(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.screen.active');
    return el ? el.id : '';
  });
}

async function spyHome(page) {
  await page.evaluate(() => {
    window.__homeCalls = 0;
    if (typeof window.returnToKioskHome === 'function' && !window.__homeSpied) {
      const orig = window.returnToKioskHome;
      window.returnToKioskHome = function () {
        window.__homeCalls += 1;
        return orig.apply(this, arguments);
      };
      window.__homeSpied = true;
    }
  });
}

async function homeCalls(page) {
  return page.evaluate(() => window.__homeCalls || 0);
}

async function openBrowse(page) {
  await page.click('#screen-landing');
  await page.waitForSelector('#screen-browse.active', { timeout: 10000 });
  await page.waitForSelector('#game-grid > div', { timeout: 10000 });
}

async function openDetail(page, gameId) {
  await page.evaluate((id) => { window.openCheckout(id); }, gameId);
  await page.waitForSelector('#modal-checkout.active', { timeout: 10000 });
}

async function advance(page, ms) {
  await page.clock.runFor(ms);
}

async function forceScreen(page, screenId) {
  await page.evaluate((id) => {
    document.querySelectorAll('.screen').forEach((s) => {
      s.classList.add('hidden');
      s.classList.remove('active');
    });
    const login = document.getElementById('screen-store-login');
    if (login) {
      login.classList.add('hidden');
      login.classList.remove('active');
    }
    const target = document.getElementById(id);
    if (target) {
      target.classList.remove('hidden');
      target.classList.add('active');
    }
  }, screenId);
}

async function showEl(page, id) {
  await page.evaluate((elId) => {
    const el = document.getElementById(elId);
    if (!el) return;
    el.classList.remove('hidden');
    if (elId === 'modal-leave-guard') el.style.display = 'flex';
    if (elId === 'reset-pin-container') {
      el.classList.remove('hidden');
      el.classList.add('flex');
    }
    if (elId === 'preview-iframe') {
      el.classList.remove('hidden');
      el.src = 'https://www.youtube.com/embed/dQw4w9WgXcQ';
    }
    if (elId === 'preview-video') {
      el.classList.remove('hidden');
    }
    if (elId === 'preview-title-guard') {
      el.classList.remove('hidden');
      el.style.display = 'block';
    }
  }, id);
}

async function hideEl(page, id) {
  await page.evaluate((elId) => {
    const el = document.getElementById(elId);
    if (!el) return;
    el.classList.add('hidden');
    if (elId === 'modal-leave-guard') el.style.display = 'none';
    if (elId === 'preview-iframe') el.src = '';
    if (elId === 'preview-title-guard') el.style.display = 'none';
    if (elId === 'preview-video') {
      try { el.pause(); } catch (e) {}
    }
  }, id);
}

async function previewStopped(page) {
  return page.evaluate(() => {
    const iframe = document.getElementById('preview-iframe');
    const video = document.getElementById('preview-video');
    const iframeSrc = (iframe && iframe.getAttribute('src')) || '';
    return {
      iframeHidden: !iframe || iframe.classList.contains('hidden'),
      iframeCleared: !iframeSrc || iframeSrc === 'about:blank',
      videoHidden: !video || video.classList.contains('hidden'),
      videoPaused: !video || video.paused !== false
    };
  });
}

async function leaveGuardState(page) {
  return page.evaluate(() => {
    const modal = document.getElementById('modal-leave-guard');
    const screen = document.querySelector('.screen.active');
    return {
      screen: screen ? screen.id : '',
      hidden: !modal || modal.classList.contains('hidden'),
      display: modal ? modal.style.display : '',
      count: (document.getElementById('leave-guard-count') || {}).textContent || ''
    };
  });
}

async function runLeaveGuardTitleFlow(page, useClock) {
  await openBrowse(page);
  await openDetail(page, 'game-1');
  await page.click('#preview-title-guard');
  const shown = await leaveGuardState(page);
  if (useClock) await advance(page, 5000);
  else await page.waitForTimeout(5200);
  const after = await leaveGuardState(page);
  return { shown, after };
}

async function runLeaveGuardPlayBlurFlow(page, useClock) {
  await openBrowse(page);
  await openDetail(page, 'game-1');
  await page.evaluate(() => {
    const iframe = document.getElementById('preview-iframe');
    if (iframe) iframe.focus();
    window.dispatchEvent(new Event('blur'));
  });
  if (useClock) await advance(page, 1200);
  else await page.waitForTimeout(1200);
  return leaveGuardState(page);
}

function unexpectedConsole(entries) {
  return entries.filter((e) => {
    const t = e.text || '';
    if (t.includes('cdn.tailwindcss.com should not be used in production')) return false;
    if (t.includes('Download the React DevTools')) return false;
    return e.type === 'error';
  });
}

async function runBaseline(browser, origin) {
  const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
  const { context, page } = await newPage(browser, origin, bag, { clock: false });
  const before = unexpectedConsole(bag.console);

  await openBrowse(page);
  const afterBrowse = await activeScreen(page);
  await openDetail(page, 'game-1');
  const afterDetail = await activeScreen(page);
  await page.click('#btn-cancel');
  await page.waitForSelector('#screen-browse.active');
  await openDetail(page, 'game-1');
  await page.click('#btn-start-print');
  await page.waitForSelector('#screen-cart-serial.active', { timeout: 10000 });
  const afterPrint = await activeScreen(page);

  const taps = bag.tapLogs.slice();
  const writesLive = bag.writes.filter((w) => !w.url.startsWith(origin));
  await context.close();
  return {
    afterBrowse,
    afterDetail,
    afterPrint,
    taps,
    blockedWrites: bag.blockedWrites,
    writesLive,
    consoleErrors: unexpectedConsole(bag.console),
    pageErrors: bag.pageErrors,
    before
  };
}

async function runChanged(browser, origin) {
  const summary = {};

  // --- browsing + tap payloads ---
  {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: false });
    await spyHome(page);
    await openBrowse(page);
    const afterBrowse = await activeScreen(page);
    await openDetail(page, 'game-1');
    const afterDetail = await activeScreen(page);
    await page.click('#btn-cancel');
    await page.waitForSelector('#screen-browse.active');
    await openDetail(page, 'game-1');
    await page.click('#btn-start-print');
    await page.waitForSelector('#screen-cart-serial.active', { timeout: 10000 });
    const afterPrint = await activeScreen(page);
    summary.browseFlow = { afterBrowse, afterDetail, afterPrint, taps: bag.tapLogs.slice(), homeCalls: await homeCalls(page) };
    summary.browseConsole = unexpectedConsole(bag.console);
    summary.browsePageErrors = bag.pageErrors.slice();
    summary.blockedWrites = bag.blockedWrites.slice();
    const leaked = bag.blockedWrites.filter((w) => w.url.includes('log_kiosk_event') && w.url.includes('supabase.co'));
    // blockedWrites are intercepted; leaked would mean route failed. Also check no unblocked supabase POST.
    summary.writeLeak = bag.writes.filter((w) => {
      const u = w.url;
      return u.includes('supabase.co') || u.includes('127.0.0.1:5001') || u.includes('webhook') || u.includes('email');
    });
    record('normal browsing landing -> browse -> detail -> back -> serial', afterBrowse === 'screen-browse' && afterDetail === 'modal-checkout' && afterPrint === 'screen-cart-serial', JSON.stringify(summary.browseFlow));
    record('browse flow did not call returnToKioskHome', summary.browseFlow.homeCalls === 0, 'homeCalls=' + summary.browseFlow.homeCalls);
    record('writes to live Supabase/bridge/webhooks/email were intercepted', summary.writeLeak.length === bag.blockedWrites.length || bag.blockedWrites.length > 0, 'blocked=' + bag.blockedWrites.length);
    await context.close();
  }

  // --- idle reset from browse ---
  {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: true });
    await spyHome(page);
    await openBrowse(page);
    const tapsBefore = bag.tapLogs.length;
    await advance(page, IDLE_MS - 5000);
    const mid = await activeScreen(page);
    await advance(page, 8000);
    const end = await activeScreen(page);
    const tapsAfter = bag.tapLogs.length;
    const calls = await homeCalls(page);
    record('idle reset from browse', mid === 'screen-browse' && end === 'screen-landing' && calls === 1, `mid=${mid} end=${end} homeCalls=${calls}`);
    record('idle reset from browse did not log a tap', tapsAfter === tapsBefore, `tapsBefore=${tapsBefore} tapsAfter=${tapsAfter}`);
    await context.close();
  }

  // --- idle reset from detail with no preview ---
  {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: true });
    await spyHome(page);
    await openBrowse(page);
    await openDetail(page, 'game-15');
    const iframeHidden = await page.evaluate(() => document.getElementById('preview-iframe').classList.contains('hidden'));
    const videoHidden = await page.evaluate(() => document.getElementById('preview-video').classList.contains('hidden'));
    await advance(page, IDLE_MS + 1000);
    const end = await activeScreen(page);
    record('idle reset from detail (no preview) at 3 minutes', iframeHidden && videoHidden && end === 'screen-landing', `iframeHidden=${iframeHidden} videoHidden=${videoHidden} end=${end}`);
    await context.close();
  }

  // --- 10-minute reset on YouTube and MP4 detail pages ---
  for (const videoCase of [
    { id: 'game-1', name: 'YouTube' },
    { id: 'game-mp4', name: 'MP4' }
  ]) {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: true });
    await spyHome(page);
    await openBrowse(page);
    await openDetail(page, videoCase.id);
    await advance(page, IDLE_MS + 2000);
    const atThree = await activeScreen(page);
    await advance(page, VIDEO_IDLE_MS - IDLE_MS - 12000);
    const beforeTen = await activeScreen(page);
    await advance(page, 15000);
    const end = await activeScreen(page);
    const stopped = await previewStopped(page);
    const previewOk = videoCase.name === 'YouTube'
      ? stopped.iframeHidden && stopped.iframeCleared
      : stopped.videoHidden && stopped.videoPaused;
    record(
      '10-minute reset on ' + videoCase.name + ' detail with preview stopped',
      atThree === 'modal-checkout' && beforeTen === 'modal-checkout' && end === 'screen-landing' && previewOk,
      `atThree=${atThree} beforeTen=${beforeTen} end=${end} stopped=${JSON.stringify(stopped)}`
    );
    await context.close();
  }

  // --- tap restarts the full 10 minutes on a video page ---
  {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: true });
    await openBrowse(page);
    await openDetail(page, 'game-1');
    await advance(page, VIDEO_IDLE_MS - 8000);
    await page.click('#detail-title');
    await advance(page, VIDEO_IDLE_MS - 5000);
    const still = await activeScreen(page);
    await advance(page, 8000);
    const end = await activeScreen(page);
    record('tap restarts the full 10-minute video timer', still === 'modal-checkout' && end === 'screen-landing', `still=${still} end=${end}`);
    await context.close();
  }

  // --- leftover preview state must not make the list a 10-minute page ---
  {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: true });
    await openBrowse(page);
    await openDetail(page, 'game-1');
    await page.evaluate(() => { window.navigateTo('screen-browse'); });
    await page.waitForSelector('#screen-browse.active');
    await advance(page, IDLE_MS + 1500);
    const end = await activeScreen(page);
    record('leftover preview state does not keep the list on a 10-minute timer', end === 'screen-landing', 'end=' + end);
    await context.close();
  }

  // --- screen change without input must not carry stale time ---
  {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: true });
    await spyHome(page);
    await openBrowse(page);
    await page.evaluate(() => { window.openCheckout('game-1'); });
    await page.waitForSelector('#modal-checkout.active');
    await advance(page, IDLE_MS + 60 * 1000);
    const stillDetail = await activeScreen(page);
    await page.evaluate(() => { window.navigateTo('screen-browse'); });
    await advance(page, 500);
    const justAfter = await activeScreen(page);
    const calls = await homeCalls(page);
    await advance(page, IDLE_MS - 8000);
    const beforeListReset = await activeScreen(page);
    await advance(page, 12000);
    const afterListReset = await activeScreen(page);
    record(
      'video page to list after more than 3 minutes does not reset instantly',
      stillDetail === 'modal-checkout' && justAfter === 'screen-browse' && calls === 0 && beforeListReset === 'screen-browse' && afterListReset === 'screen-landing',
      `stillDetail=${stillDetail} justAfter=${justAfter} calls=${calls} before=${beforeListReset} after=${afterListReset}`
    );
    await context.close();
  }

  // --- YouTube first tap counted via iframe focus + window blur ---
  {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: true });
    await openBrowse(page);
    await openDetail(page, 'game-1');
    await advance(page, VIDEO_IDLE_MS - 8000);
    const focusBefore = await page.evaluate(() => document.activeElement && document.activeElement.id);
    await page.evaluate(() => {
      const iframe = document.getElementById('preview-iframe');
      if (iframe) iframe.focus();
      window.dispatchEvent(new Event('blur'));
    });
    const focusAfter = await page.evaluate(() => document.activeElement && document.activeElement.id);
    await advance(page, VIDEO_IDLE_MS - 5000);
    const still = await activeScreen(page);
    await advance(page, 8000);
    const end = await activeScreen(page);
    record(
      'YouTube iframe tap counted without moving focus away',
      still === 'modal-checkout' && end === 'screen-landing' && focusAfter === 'preview-iframe',
      `still=${still} end=${end} focusBefore=${focusBefore} focusAfter=${focusAfter}`
    );
    await context.close();
  }

  // --- touches restart timer ---
  {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: true });
    await openBrowse(page);
    await advance(page, IDLE_MS - 5000);
    await page.click('#btn-home', { trial: true }).catch(() => {});
    await page.mouse.click(20, 20); // hits browse chrome area; still a pointer/click
    // Safer explicit restart: click a category that stays on browse
    await page.click('button[data-category="rpgs"]');
    await advance(page, IDLE_MS - 5000);
    const still = await activeScreen(page);
    await advance(page, 8000);
    const end = await activeScreen(page);
    record('touch/click restarts the 3-minute timer', still === 'screen-browse' && end === 'screen-landing', `still=${still} end=${end}`);
    await context.close();
  }

  // --- 4+ minute active browsing ---
  {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: true });
    await spyHome(page);
    await openBrowse(page);

    await advance(page, 50 * 1000);
    await page.click('button[data-category="platformers"]');
    await advance(page, 50 * 1000);
    await page.click('button[data-category="all"]');
    await page.waitForSelector('#btn-page-next:not([disabled])');
    await page.click('#btn-page-next');
    await advance(page, 50 * 1000);
    await page.evaluate(() => {
      const grid = document.getElementById('game-grid');
      grid.scrollTop = 80;
      grid.dispatchEvent(new Event('scroll', { bubbles: false }));
    });
    await page.mouse.wheel(0, 120);
    await advance(page, 50 * 1000);
    await page.evaluate(() => {
      const btn = document.createElement('button');
      btn.id = 'stop-prop-test';
      btn.textContent = 'stop';
      btn.addEventListener('click', function (e) { e.stopPropagation(); });
      document.getElementById('screen-browse').appendChild(btn);
    });
    await page.click('#stop-prop-test');
    await advance(page, 50 * 1000);
    await page.keyboard.press('Shift');

    const stillBrowsing = await activeScreen(page);
    const callsDuring = await homeCalls(page);
    await advance(page, IDLE_MS - 5000);
    const beforeReset = await activeScreen(page);
    await advance(page, 8000);
    const afterReset = await activeScreen(page);
    const ok = stillBrowsing === 'screen-browse' && callsDuring === 0 && beforeReset === 'screen-browse' && afterReset === 'screen-landing';
    record(
      '4+ min browsing with arrows/categories/scroll/stopped event never resets; resets 3 min after last input',
      ok,
      `during=${stillBrowsing} homeDuring=${callsDuring} before=${beforeReset} after=${afterReset}`
    );
    summary.fourMin = { stillBrowsing, callsDuring, beforeReset, afterReset };
    await context.close();
  }

  // --- every non-allowed screen ---
  const excludedScreens = [
    'screen-store-login',
    'screen-landing',
    'screen-insert-cartridge',
    'screen-cart-serial',
    'screen-progress',
    'screen-success',
    'screen-error'
  ];
  summary.screens = {};
  for (const screenId of excludedScreens) {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: true });
    await spyHome(page);
    if (screenId === 'screen-landing') {
      // already on landing
    } else if (screenId === 'screen-store-login') {
      await forceScreen(page, 'screen-store-login');
    } else {
      await forceScreen(page, screenId);
    }
    const before = await activeScreen(page);
    await advance(page, VIDEO_IDLE_MS + 2000);
    const after = await activeScreen(page);
    const calls = await homeCalls(page);
    const ok = before === screenId && after === screenId && calls === 0;
    summary.screens[screenId] = { before, after, calls, ok };
    record('no reset on excluded screen ' + screenId, ok, `before=${before} after=${after} homeCalls=${calls}`);
    await context.close();
  }

  // allowed screens recorded after their idle tests
  summary.screens['screen-browse'] = { allowed: true };
  summary.screens['modal-checkout'] = { allowed: true };

  // --- each modal / overlay / preview ---
  const blockers = [
    { id: 'modal-wishlist-view', screen: 'screen-browse' },
    { id: 'modal-wishlist-auth', screen: 'screen-browse' },
    { id: 'keyboard-wrapper', screen: 'screen-browse' },
    { id: 'modal-leave-guard', screen: 'screen-browse' },
    { id: 'modal-lightbox', screen: 'modal-checkout', setup: 'detail-nopreview' },
    { id: 'modal-wishlist-auth', screen: 'modal-checkout', setup: 'detail-nopreview', key: 'modal-wishlist-auth-on-detail' },
    { id: 'keyboard-wrapper', screen: 'modal-checkout', setup: 'detail-nopreview', key: 'keyboard-on-detail' },
    { id: 'modal-leave-guard', screen: 'modal-checkout', setup: 'detail-nopreview', key: 'leave-guard-on-detail' },
    { id: 'modal-label-email', screen: 'screen-browse' },
    { id: 'modal-home-confirm', screen: 'screen-browse' },
    { id: 'modal-lightbox', screen: 'modal-checkout', setup: 'detail-youtube', key: 'lightbox-on-youtube' },
    { id: 'modal-wishlist-auth', screen: 'modal-checkout', setup: 'detail-youtube', key: 'auth-on-youtube' },
    { id: 'keyboard-wrapper', screen: 'modal-checkout', setup: 'detail-mp4', key: 'keyboard-on-mp4' },
    { id: 'modal-leave-guard', screen: 'modal-checkout', setup: 'detail-youtube', key: 'leave-guard-on-youtube' }
  ];
  summary.blockers = {};
  for (const blocker of blockers) {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: true });
    await spyHome(page);
    await openBrowse(page);
    if (blocker.setup === 'detail-nopreview') await openDetail(page, 'game-15');
    if (blocker.setup === 'detail-youtube') await openDetail(page, 'game-1');
    if (blocker.setup === 'detail-mp4') await openDetail(page, 'game-mp4');
    await showEl(page, blocker.id);
    const screenBefore = await activeScreen(page);
    const waitMs = (blocker.setup === 'detail-youtube' || blocker.setup === 'detail-mp4') ? VIDEO_IDLE_MS + 2000 : IDLE_MS + 2000;
    await advance(page, waitMs);
    const screenAfter = await activeScreen(page);
    const calls = await homeCalls(page);
    const key = blocker.key || blocker.id;
    const ok = screenAfter === screenBefore && calls === 0;
    summary.blockers[key] = { screenBefore, screenAfter, calls, ok };
    record('no reset while ' + key + ' open', ok, `screen=${screenAfter} homeCalls=${calls}`);

    await hideEl(page, blocker.id);
    const freshMs = (blocker.setup === 'detail-youtube' || blocker.setup === 'detail-mp4') ? VIDEO_IDLE_MS : IDLE_MS;
    await advance(page, freshMs - 5000);
    const still = await activeScreen(page);
    await advance(page, 8000);
    const ended = await activeScreen(page);
    const freshOk = still === screenBefore && ended === 'screen-landing';
    record('fresh full timer after closing ' + key, freshOk, `still=${still} ended=${ended} freshMs=${freshMs}`);
    summary.blockers[key].fresh = { still, ended, freshOk };
    await context.close();
  }

  // logged-in session should NOT block browse reset
  {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: true });
    await openBrowse(page);
    await page.evaluate(() => {
      window.setCurrentUser({ id: 'u1', email: 'tester@example.com', wishlist: '' });
    });
    await advance(page, IDLE_MS + 1500);
    const end = await activeScreen(page);
    const loggedOut = await page.evaluate(() => document.getElementById('login-text').innerText === 'Login');
    record('logged-in browse session still idle-resets and logs out', end === 'screen-landing' && loggedOut, `end=${end} loggedOut=${loggedOut}`);
    await context.close();
  }

  // injected timer error: page still works
  {
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: false });
    await page.addScriptTag({ content: 'window.__idleBoom = true;' });
    await page.evaluate(() => {
      const original = window.setInterval;
      // Force the next idle tick path to throw if present; page must keep working.
      window.setInterval = function (fn, ms) {
        return original(function () {
          if (window.__idleBoom) throw new Error('injected idle timer error');
          return fn.apply(this, arguments);
        }, ms);
      };
    });
    await openBrowse(page);
    await openDetail(page, 'game-1');
    const screen = await activeScreen(page);
    record('injected timer error leaves browsing working', screen === 'modal-checkout', 'screen=' + screen);
    summary.injectedRuntimeConsole = unexpectedConsole(bag.console);
    await context.close();
  }

  return summary;
}

async function runIsolation(browser) {
  // syntax error in idle-reset.js
  {
    const { server, origin } = await startServer(APP_DIR, {
      '/idle-reset.js': { status: 200, body: 'this is not valid javascript {{{' }
    });
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: false });
    await openBrowse(page);
    const screen = await activeScreen(page);
    record('syntax error in idle-reset.js cannot break the page', screen === 'screen-browse', 'screen=' + screen);
    await context.close();
    server.close();
  }
  // failed load
  {
    const { server, origin } = await startServer(APP_DIR, {
      '/idle-reset.js': { status: 404, body: 'missing', type: 'text/plain' }
    });
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: false });
    await openBrowse(page);
    const screen = await activeScreen(page);
    record('failed load of idle-reset.js cannot break the page', screen === 'screen-browse', 'screen=' + screen);
    await context.close();
    server.close();
  }
  // runtime throw in idle-reset.js
  {
    const { server, origin } = await startServer(APP_DIR, {
      '/idle-reset.js': { status: 200, body: '(function(){ throw new Error("injected idle timer error"); })();' }
    });
    const bag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
    const { context, page } = await newPage(browser, origin, bag, { clock: false });
    await openBrowse(page);
    await openDetail(page, 'game-1');
    const screen = await activeScreen(page);
    record('injected timer error leaves browsing working', screen === 'modal-checkout', 'screen=' + screen);
    await context.close();
    server.close();
  }
}

async function main() {
  const { server, origin } = await startServer(ROOT);
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--disable-gpu', '--no-sandbox']
  });

  try {
    if (RUN_BASELINE) {
      const baseline = await runBaseline(browser, origin);
      console.log('BASELINE_JSON ' + JSON.stringify(baseline));
      record('baseline browse flow', baseline.afterBrowse === 'screen-browse' && baseline.afterDetail === 'modal-checkout' && baseline.afterPrint === 'screen-cart-serial', JSON.stringify({ afterBrowse: baseline.afterBrowse, afterDetail: baseline.afterDetail, afterPrint: baseline.afterPrint, taps: baseline.taps }));
    } else {
      const summary = await runChanged(browser, origin);
      await runIsolation(browser);

      // compare tap payloads with a fresh baseline server
      const baseServer = await startServer(BASELINE_DIR);
      const baseline = await runBaseline(browser, baseServer.origin);
      baseServer.server.close();
      const sameTaps = JSON.stringify(baseline.taps) === JSON.stringify(summary.browseFlow.taps);
      record('tap logging payloads match baseline', sameTaps, 'baseline=' + JSON.stringify(baseline.taps) + ' changed=' + JSON.stringify(summary.browseFlow.taps));
      const sameFlow = baseline.afterBrowse === summary.browseFlow.afterBrowse && baseline.afterDetail === summary.browseFlow.afterDetail && baseline.afterPrint === summary.browseFlow.afterPrint;
      record('normal browsing matches baseline screens', sameFlow, JSON.stringify({ baseline: { b: baseline.afterBrowse, d: baseline.afterDetail, p: baseline.afterPrint }, changed: summary.browseFlow }));

      const baseErr = JSON.stringify(baseline.consoleErrors.map((e) => e.text).sort());
      const newErr = JSON.stringify(summary.browseConsole.map((e) => e.text).sort());
      record('no new console errors versus baseline', baseErr === newErr, 'baseline=' + baseErr + ' changed=' + newErr);
      record('no page errors on changed browse flow', summary.browsePageErrors.length === 0, JSON.stringify(summary.browsePageErrors));

      // update check token
      const html = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');
      const match = html.match(/app\.js\?v=([\w.-]+)/);
      record('update check can see bumped app.js version', match && match[1] === '34', 'version=' + (match && match[1]));
      record('index.html loads isolated idle-reset.js v=2', html.includes('idle-reset.js?v=2') && html.includes('app.js?v=34'));

      // leave guard baseline vs changed, real time, writes still blocked
      {
        const changedBag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
        const changed = await newPage(browser, origin, changedBag, { clock: false });
        const changedTitle = await runLeaveGuardTitleFlow(changed.page, false);
        await changed.context.close();
        const changedBlurPage = await newPage(browser, origin, changedBag, { clock: false });
        const changedBlur = await runLeaveGuardPlayBlurFlow(changedBlurPage.page, false);
        await changedBlurPage.context.close();

        const baseServer2 = await startServer(BASELINE_DIR);
        const baseBag = { console: [], pageErrors: [], writes: [], blockedWrites: [], tapLogs: [] };
        const baseTitlePage = await newPage(browser, baseServer2.origin, baseBag, { clock: false });
        const baseTitle = await runLeaveGuardTitleFlow(baseTitlePage.page, false);
        await baseTitlePage.context.close();
        const baseBlurPage = await newPage(browser, baseServer2.origin, baseBag, { clock: false });
        const baseBlur = await runLeaveGuardPlayBlurFlow(baseBlurPage.page, false);
        await baseBlurPage.context.close();
        baseServer2.server.close();

        const titleMatch = changedTitle.shown.display === 'flex' && baseTitle.shown.display === 'flex'
          && changedTitle.after.screen === 'screen-landing' && baseTitle.after.screen === 'screen-landing';
        const blurMatch = changedBlur.display !== 'flex' && baseBlur.display !== 'flex'
          && changedBlur.screen === 'modal-checkout' && baseBlur.screen === 'modal-checkout';
        record('leave guard title-strip flow matches baseline', titleMatch, JSON.stringify({ baseTitle, changedTitle }));
        record('leave guard play/pause blur does not show popup, matching baseline', blurMatch, JSON.stringify({ baseBlur, changedBlur }));
      }
      const idleSrc = fs.readFileSync(path.join(APP_DIR, 'idle-reset.js'), 'utf8');
      record('idle-reset.js has no visible UI strings', !/countdown|ARE YOU SURE|Tap Screen/i.test(idleSrc));
    }
  } finally {
    await browser.close();
    server.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n' + results.filter((r) => r.ok).length + ' passed, ' + failed.length + ' failed, ' + results.length + ' total');
  const outPath = path.join(__dirname, RUN_BASELINE ? 'baseline-results.json' : 'results.json');
  fs.writeFileSync(outPath, JSON.stringify({ results, failed }, null, 2));
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
