import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIST_INDEX = path.join(PROJECT_ROOT, 'dist', 'index.html');
const VITE_BIN = path.join(PROJECT_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const CHROME_PATH =
  process.env.CHROME_PATH ||
  [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((candidate) => fs.existsSync(candidate)) ||
  null;
const PREVIEW_PORT = 4179;
const PREVIEW_URL = `http://127.0.0.1:${PREVIEW_PORT}/`;
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR || path.join(PROJECT_ROOT, 'test-results');
const FORBIDDEN_META_RE =
  /GPT|Claude|Opus|Scenario-Labs|CC BY|PROMPT|提示词|千模|\.glb|\btris\b|AI ARMADA|AI 舰队|真实骨骼|跳字/i;

function assertImmersionPurity(text, stageLabel) {
  const match = text.match(FORBIDDEN_META_RE);
  assert.equal(
    match,
    null,
    `[${stageLabel}] Immersion purity violation matched "${match?.[0]}" in text: ${text.slice(0, 280)}`
  );
  assert.equal(
    text.includes('//'),
    false,
    `[${stageLabel}] UI still contains forbidden "//" separator in text: ${text.slice(0, 280)}`
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServerReady(url, child, getLogs, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`vite preview exited early (${child.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Server not ready yet
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${url}:\n${getLogs()}`);
}

function startPreviewServer() {
  if (!fs.existsSync(DIST_INDEX)) {
    throw new Error(`Missing build output at ${DIST_INDEX}. Run "npm run build" first.`);
  }
  if (!fs.existsSync(VITE_BIN)) {
    throw new Error(`Missing Vite CLI at ${VITE_BIN}.`);
  }

  let logs = '';
  const child = spawn(
    process.execPath,
    [VITE_BIN, 'preview', '--port', String(PREVIEW_PORT), '--strictPort', '--host', '127.0.0.1'],
    {
      cwd: PROJECT_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  child.stdout?.on('data', (chunk) => {
    logs += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    logs += chunk.toString();
  });

  return {
    child,
    getLogs: () => logs,
  };
}

async function stopPreviewServer(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const deadline = Date.now() + 2000;
  while (child.exitCode === null && Date.now() < deadline) {
    await sleep(50);
  }
  if (child.exitCode === null) {
    child.kill('SIGKILL');
  }
}

function computePixelMetrics(data, info) {
  const totalPixels = info.width * info.height;
  let litPixels = 0;
  let sumLuma = 0;
  let maxChannel = 0;

  for (let i = 0; i < data.length; i += info.channels) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const maxC = Math.max(r, g, b);
    if (maxC > maxChannel) maxChannel = maxC;
    if (maxC > 22) litPixels += 1;
    sumLuma += 0.299 * r + 0.587 * g + 0.114 * b;
  }

  return {
    raw: data,
    width: info.width,
    height: info.height,
    channels: info.channels,
    litRatio: litPixels / totalPixels,
    meanLuma: sumLuma / totalPixels,
    maxChannel,
  };
}

async function analyzeCenterCanvasPixels(pngBuffer, clipRect) {
  const img = sharp(pngBuffer);
  const meta = await img.metadata();
  const extract = clipRect ?? {
    left: Math.floor((meta.width ?? 1440) * 0.28),
    top: Math.floor((meta.height ?? 900) * 0.14),
    width: Math.floor((meta.width ?? 1440) * 0.44),
    height: Math.floor((meta.height ?? 900) * 0.68),
  };
  const { data, info } = await img
    .extract(extract)
    .raw()
    .toBuffer({ resolveWithObject: true });

  return computePixelMetrics(data, info);
}

async function analyzeFullCanvasPixels(pngBuffer) {
  const { data, info } = await sharp(pngBuffer)
    .raw()
    .toBuffer({ resolveWithObject: true });
  return computePixelMetrics(data, info);
}

function meanPixelDiff(sampleA, sampleB) {
  assert.equal(sampleA.raw.length, sampleB.raw.length, 'Canvas crop sizes must match for diff');
  let diffSum = 0;
  const totalChannels = sampleA.raw.length;
  for (let i = 0; i < totalChannels; i++) {
    diffSum += Math.abs(sampleA.raw[i] - sampleB.raw[i]);
  }
  return diffSum / totalChannels;
}

async function assertVisibleImagesLoaded(page, stageLabel) {
  await page
    .waitForFunction(
      () => {
        for (const img of document.querySelectorAll('img')) {
          if (img.closest('[hidden]')) continue;
          if (img.closest('dialog:not([open])')) continue;
          const style = window.getComputedStyle(img);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
            continue;
          }
          const rect = img.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;
          if (!img.complete) return false;
        }
        return true;
      },
      null,
      { timeout: 3000 }
    )
    .catch(() => {});

  const badImages = await page.evaluate(() => {
    const issues = [];
    for (const img of document.querySelectorAll('img')) {
      if (img.closest('[hidden]')) continue;
      if (img.closest('dialog:not([open])')) continue;
      const style = window.getComputedStyle(img);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        continue;
      }
      const rect = img.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (!img.complete || img.naturalWidth === 0) {
        issues.push({
          id: img.id || '(no-id)',
          className: img.className,
          src: img.getAttribute('src') || img.src,
          complete: img.complete,
          naturalWidth: img.naturalWidth,
        });
      }
    }
    return issues;
  });
  assert.equal(
    badImages.length,
    0,
    `[${stageLabel}] Found broken visible <img> elements: ${JSON.stringify(badImages)}`
  );
}

async function assertRectFitsViewport(rect, vw, vh, label) {
  assert.ok(rect.width > 0 && rect.height > 0, `${label} must have non-zero size`);
  assert.ok(
    rect.left >= -1 && rect.top >= -1 && rect.right <= vw + 1 && rect.bottom <= vh + 1,
    `${label} clipped outside ${vw}x${vh}: ${JSON.stringify(rect)}`
  );
}

function rectsOverlap(a, b, tolerance = 2) {
  return !(
    a.right <= b.left + tolerance ||
    a.left >= b.right - tolerance ||
    a.bottom <= b.top + tolerance ||
    a.top >= b.bottom - tolerance
  );
}

async function installMockTelemetryApi(browserContext, trackedEvents, leaderboardStore) {
  await browserContext.route('**/api/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method().toUpperCase();

    if (url.pathname === '/api/events' && method === 'POST') {
      try {
        const body = JSON.parse(req.postData() || '{}');
        trackedEvents.push(body);
      } catch {
        // Ignore malformed test body
      }
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true }),
      });
      return;
    }

    if (url.pathname === '/api/presence') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, online: 7, windowSec: 65 }),
      });
      return;
    }

    if (url.pathname === '/api/leaderboard') {
      const sortEntries = () =>
        [...leaderboardStore]
          .sort((a, b) => b.score - a.score)
          .slice(0, 20)
          .map((e, i) => ({ ...e, rank: i + 1 }));

      if (method === 'GET') {
        const pilotId = url.searchParams.get('pilotId') || '';
        const ranked = sortEntries();
        const myEntry = ranked.find((e) => e.pilotId === pilotId) || null;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            totalPlayers: leaderboardStore.length,
            entries: ranked,
            myRank: myEntry ? myEntry.rank : null,
            myEntry,
          }),
        });
        return;
      }

      if (method === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        const idx = leaderboardStore.findIndex((e) => e.pilotId === body.pilotId);
        let improved = false;
        let bestScore = body.score;
        if (idx === -1) {
          improved = true;
          leaderboardStore.push({
            pilotId: body.pilotId,
            callsign: body.callsign || 'ACE-PILOT',
            shipId: body.shipId || 'astra',
            score: Number(body.score) || 0,
            wave: Number(body.wave) || 1,
            kills: Number(body.kills) || 0,
            maxCombo: Number(body.maxCombo) || 1,
            device: body.device || 'pc',
            updatedAt: Date.now(),
          });
        } else if (body.score > leaderboardStore[idx].score) {
          improved = true;
          leaderboardStore[idx] = {
            ...leaderboardStore[idx],
            callsign: body.callsign || leaderboardStore[idx].callsign,
            shipId: body.shipId || leaderboardStore[idx].shipId,
            score: Number(body.score) || 0,
            wave: Number(body.wave) || 1,
            kills: Number(body.kills) || 0,
            maxCombo: Number(body.maxCombo) || 1,
            updatedAt: Date.now(),
          };
        } else {
          bestScore = leaderboardStore[idx].score;
        }
        const ranked = sortEntries();
        const myEntry = ranked.find((e) => e.pilotId === body.pilotId) || null;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            improved,
            rank: myEntry ? myEntry.rank : null,
            bestScore,
            totalPlayers: leaderboardStore.length,
            entries: ranked,
            myEntry,
          }),
        });
        return;
      }
    }

    await route.fulfill({ status: 404, contentType: 'application/json', body: '{"ok":false}' });
  });
}

async function assertFpsHudVisible(page, stageLabel) {
  const info = await page.evaluate(() => {
    const hud = document.getElementById('fps-hud');
    const btn = document.getElementById('fps-hud-btn');
    const val = document.getElementById('fps-hud-val')?.textContent?.trim() || '';
    const mode = document.getElementById('fps-hud-mode')?.textContent?.trim() || '';
    if (!hud || !btn) return null;
    const style = getComputedStyle(hud);
    const r = btn.getBoundingClientRect();
    return {
      display: style.display,
      visibility: style.visibility,
      opacity: Number.parseFloat(style.opacity || '1'),
      rect: {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      },
      innerW: window.innerWidth,
      innerH: window.innerHeight,
      valNum: Number.parseInt(val, 10),
      mode,
      text: btn.innerText || '',
    };
  });
  assert.ok(info, `[${stageLabel}] Missing #fps-hud or #fps-hud-btn`);
  assert.notEqual(info.display, 'none', `[${stageLabel}] #fps-hud has display:none`);
  assert.equal(info.visibility, 'visible', `[${stageLabel}] #fps-hud visibility=${info.visibility}`);
  assert.ok(info.opacity > 0.5, `[${stageLabel}] #fps-hud opacity too low: ${info.opacity}`);
  assert.ok(
    info.rect.width >= 100 && info.rect.height >= 24,
    `[${stageLabel}] #fps-hud-btn rect collapsed: ${JSON.stringify(info.rect)}`
  );
  await assertRectFitsViewport(info.rect, info.innerW, info.innerH, `${stageLabel} #fps-hud-btn`);
  assert.ok(Number.isFinite(info.valNum) && info.valNum >= 1, `[${stageLabel}] Invalid FPS value: "${info.text}"`);
  assert.ok(info.text.includes('FPS'), `[${stageLabel}] Expected "FPS" label in #fps-hud: "${info.text}"`);
  assert.ok(
    info.mode.includes('[G]') && /自动|720P|1080P|2K|4K/.test(info.mode),
    `[${stageLabel}] Unexpected #fps-hud-mode text: "${info.mode}"`
  );
  assertImmersionPurity(info.text, `fps-${stageLabel}`);
  return info.rect;
}

async function runTests() {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const { child: serverProc, getLogs } = startPreviewServer();
  let browser;
  const httpErrors = [];
  const pageErrors = [];
  const consoleErrors = [];
  let passedChecks = 0;

  const check = (cond, msg) => {
    assert.ok(cond, msg);
    passedChecks += 1;
  };

  try {
    await waitForServerReady(PREVIEW_URL, serverProc, getLogs);
    console.log(`[e2e] Preview server listening at ${PREVIEW_URL}`);

    const launchOptions = {
      headless: true,
      args: ['--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist'],
    };
    if (CHROME_PATH && fs.existsSync(CHROME_PATH)) {
      launchOptions.executablePath = CHROME_PATH;
    } else {
      launchOptions.channel = 'chrome';
    }
    browser = await chromium.launch(launchOptions);

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    const trackedEvents = [];
    const leaderboardStore = [
      {
        pilotId: 'seed_ace_01',
        callsign: 'AERO-ALPHA',
        shipId: 'aero',
        score: 128400,
        wave: 12,
        kills: 214,
        maxCombo: 6.4,
        device: 'pc',
        updatedAt: Date.now() - 3600_000,
      },
      {
        pilotId: 'seed_ace_02',
        callsign: 'ORBIT-STAR',
        shipId: 'morph',
        score: 64200,
        wave: 7,
        kills: 118,
        maxCombo: 4.8,
        device: 'mobile',
        updatedAt: Date.now() - 1800_000,
      },
    ];
    await installMockTelemetryApi(context, trackedEvents, leaderboardStore);
    const page = await context.newPage();

    page.on('response', (res) => {
      if (res.status() >= 400) {
        httpErrors.push({ status: res.status(), url: res.url() });
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err?.stack || err?.message || String(err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    // ==================== STAGE 1: Bootloader ====================
    console.log('[e2e] Stage 1: Bootloader & Asset Preload...');
    await page.goto(PREVIEW_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => {
        const pct = document.getElementById('boot-progress-pct')?.textContent?.trim();
        const btn = document.getElementById('boot-enter-btn');
        return pct === '100%' && btn instanceof HTMLButtonElement && !btn.disabled;
      },
      null,
      { timeout: 45000, polling: 25 }
    );

    const bootState = await page.evaluate(() => {
      const pct = document.getElementById('boot-progress-pct')?.textContent?.trim();
      const btn = document.getElementById('boot-enter-btn');
      const logLines = document.querySelectorAll('#boot-log .boot-log-line').length;
      const bootText = document.getElementById('boot-screen')?.innerText || '';
      const canvas = document.getElementById('game-canvas');
      const gl =
        canvas instanceof HTMLCanvasElement
          ? canvas.getContext('webgl2') || canvas.getContext('webgl')
          : null;
      return {
        title: document.title,
        pct,
        disabled: btn instanceof HTMLButtonElement ? btn.disabled : true,
        logLines,
        bootText,
        hasWebGL: Boolean(gl && !gl.isContextLost()),
        hasHook: Boolean(window.__STARFORGE__),
        loadProgress: window.__STARFORGE__?.getSnapshot().loadProgress ?? -1,
      };
    });
    check(
      bootState.title.includes('星穹战翼：破晓远征') &&
        bootState.title.includes('STARFORGE: ECLIPSE VANGUARD'),
      `Expected title to include immersive v3 brand, got "${bootState.title}"`
    );
    check(bootState.pct === '100%', `Expected boot progress 100%, got ${bootState.pct}`);
    check(bootState.loadProgress === 100, `Expected snapshot loadProgress 100, got ${bootState.loadProgress}`);
    check(!bootState.disabled, 'Expected #boot-enter-btn enabled');
    check(bootState.logLines >= 14, `Expected >=14 boot log lines, got ${bootState.logLines}`);
    check(bootState.hasWebGL, 'Expected active WebGL context without context loss');
    check(bootState.hasHook, 'Expected window.__STARFORGE__ QA hook to be registered');
    assertImmersionPurity(bootState.bootText, 'bootloader');
    passedChecks += 1;

    await assertVisibleImagesLoaded(page, 'bootloader');
    passedChecks += 1;
    await assertFpsHudVisible(page, 'bootloader');
    passedChecks += 1;

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_01_bootloader.png') });
    console.log('[e2e] Saved v4_01_bootloader.png');

    await page.click('#boot-enter-btn');

    // ==================== STAGE 2: Hangar & 4 Ships ====================
    console.log('[e2e] Stage 2: 3D Hangar & 4-Ship Verification...');
    await page.waitForFunction(
      () => {
        const boot = document.getElementById('boot-screen');
        const hangar = document.getElementById('hangar-ui');
        return Boolean(boot?.hidden && hangar && !hangar.hidden);
      },
      null,
      { timeout: 10000 }
    );

    const shipCardsCount = await page.locator('#hangar-ship-list .hangar-ship-card').count();
    check(shipCardsCount === 4, `Expected 4 ship cards in hangar, got ${shipCardsCount}`);

    const expectedShips = [
      { id: 'astra', corpsTag: '赫利俄斯航宇' },
      { id: 'opus', corpsTag: '伏尔甘重工' },
      { id: 'morph', corpsTag: '瓦尔基里特装' },
      { id: 'aero', corpsTag: '暴风气动院' },
    ];

    const shipPixelSamples = [];
    for (let i = 0; i < expectedShips.length; i++) {
      await page.locator('#hangar-ship-list .hangar-ship-card').nth(i).click();
      await sleep(320);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      const uiInfo = await page.evaluate(() => ({
        shipName: document.getElementById('hangar-ship-name')?.textContent?.trim() || '',
        corpsTag: document.getElementById('hangar-corps-tag')?.textContent?.trim() || '',
        loreText: document.getElementById('hangar-lore')?.textContent?.trim() || '',
        hasBlueprintSvg: Boolean(document.querySelector('#hangar-blueprint-svg svg')),
        specCellCount: document.querySelectorAll('#hangar-spec-grid .bp-spec-cell').length,
        statPipCount: document.querySelectorAll('#hangar-stats .stat-pip').length,
        hangarText: document.getElementById('hangar-ui')?.innerText || '',
        snap: window.__STARFORGE__.getSnapshot(),
      }));

      check(
        uiInfo.snap.selectedShipId === expectedShips[i].id,
        `Expected selectedShipId=${expectedShips[i].id}, got ${uiInfo.snap.selectedShipId}`
      );
      check(
        uiInfo.corpsTag === expectedShips[i].corpsTag,
        `Expected #hangar-corps-tag="${expectedShips[i].corpsTag}", got "${uiInfo.corpsTag}"`
      );
      check(
        uiInfo.hasBlueprintSvg,
        `Expected holographic SVG schematic inside #hangar-blueprint-svg for ${expectedShips[i].id}`
      );
      check(
        uiInfo.specCellCount === 4,
        `Expected 4 .bp-spec-cell telemetry items for ${expectedShips[i].id}, got ${uiInfo.specCellCount}`
      );
      check(
        uiInfo.statPipCount === 48,
        `Expected 48 segmented stat pips (4x12) for ${expectedShips[i].id}, got ${uiInfo.statPipCount}`
      );
      check(
        uiInfo.loreText.length > 20,
        `Expected non-empty #hangar-lore for ${expectedShips[i].id}, got "${uiInfo.loreText}"`
      );
      assertImmersionPurity(uiInfo.hangarText, `hangar-${expectedShips[i].id}`);
      passedChecks += 1;
      await assertVisibleImagesLoaded(page, `hangar-${expectedShips[i].id}`);
      passedChecks += 1;

      const canvasBuf = await page.locator('#game-canvas').screenshot();
      const sample = await analyzeCenterCanvasPixels(canvasBuf);
      check(
        sample.litRatio > 0.08 && sample.maxChannel > 70,
        `Hangar ship ${expectedShips[i].id} rendered too dark/black: litRatio=${sample.litRatio.toFixed(3)}, max=${sample.maxChannel}`
      );
      shipPixelSamples.push({ id: expectedShips[i].id, sample });
    }

    // Confirm distinct 3D models render across ships
    for (let i = 1; i < shipPixelSamples.length; i++) {
      const diff = meanPixelDiff(shipPixelSamples[0].sample, shipPixelSamples[i].sample);
      check(
        diff > 1.2,
        `Expected distinct 3D canvas render between ${shipPixelSamples[0].id} and ${shipPixelSamples[i].id}, got meanDiff=${diff.toFixed(2)}`
      );
    }

    // Switch back to Astra (index 0) for illuminated Hangar brightness check & v4 screenshot
    await page.locator('#hangar-ship-list .hangar-ship-card').nth(0).click();
    await sleep(320);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const hangarCanvasBuf = await page.locator('#game-canvas').screenshot();
    const hangarFull = await analyzeFullCanvasPixels(hangarCanvasBuf);
    console.log(`[e2e] Hangar full-canvas meanLuma=${hangarFull.meanLuma.toFixed(2)}`);
    check(
      hangarFull.meanLuma > 26,
      `Expected bright Hangar full-canvas meanLuma > 26, got ${hangarFull.meanLuma.toFixed(2)}`
    );

    const hangarAudioSnap = await page.evaluate(() => window.__STARFORGE__.getSnapshot());
    console.log(
      `[e2e] Stage 2 audio: sfx=${hangarAudioSnap.audio.loadedSfxCount}/${hangarAudioSnap.audio.totalSfxCount}, bgm=${hangarAudioSnap.audio.loadedBgmCount}/${hangarAudioSnap.audio.totalBgmCount}, activeBgm=${hangarAudioSnap.audio.activeBgm}, unlocked=${hangarAudioSnap.audio.unlocked}`
    );
    check(
      hangarAudioSnap.audio.totalSfxCount >= 18 &&
        hangarAudioSnap.audio.loadedSfxCount === hangarAudioSnap.audio.totalSfxCount,
      `Expected all SFX loaded (${hangarAudioSnap.audio.loadedSfxCount}/${hangarAudioSnap.audio.totalSfxCount})`
    );
    check(
      hangarAudioSnap.audio.loadedBgmCount >= 2,
      `Expected >=2 core BGM tracks preloaded, got ${hangarAudioSnap.audio.loadedBgmCount}`
    );
    check(
      hangarAudioSnap.audio.activeBgm === 'hangar' && hangarAudioSnap.audio.muffled === false,
      `Expected activeBgm='hangar' and muffled=false in Hangar, got ${JSON.stringify(hangarAudioSnap.audio)}`
    );

    const hangarLayout1440 = await page.evaluate(() => {
      const box = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        leftCol: box('.hangar-left-col'),
        rightCol: box('.hangar-right-col'),
        shipList: box('#hangar-ship-list'),
        blueprintPanel: box('#hangar-blueprint-panel'),
        loreBox: box('#hangar-lore'),
        controlTip: box('#hangar-control-tip'),
        controlTipText: document.getElementById('hangar-control-tip')?.innerText?.trim() || '',
        launchBtn: box('#hangar-launch-btn'),
        launchSubDisplay: getComputedStyle(document.getElementById('hangar-launch-sub')).display,
        rightScrollOverflowY:
          (document.querySelector('.hangar-right-col .panel-scroll-inner')?.scrollHeight ?? 0) -
          (document.querySelector('.hangar-right-col .panel-scroll-inner')?.clientHeight ?? 0),
      };
    });
    check(
      hangarLayout1440.scrollW <= hangarLayout1440.innerW,
      `Horizontal overflow on Hangar at 1440x900: scrollWidth=${hangarLayout1440.scrollW} > innerWidth=${hangarLayout1440.innerW}`
    );
    await assertRectFitsViewport(hangarLayout1440.leftCol, 1440, 900, 'Hangar left col at 1440x900');
    await assertRectFitsViewport(hangarLayout1440.rightCol, 1440, 900, 'Hangar right col at 1440x900');
    await assertRectFitsViewport(hangarLayout1440.blueprintPanel, 1440, 900, 'Hangar blueprint at 1440x900');
    await assertRectFitsViewport(hangarLayout1440.loreBox, 1440, 900, 'Hangar lore at 1440x900');
    await assertRectFitsViewport(hangarLayout1440.controlTip, 1440, 900, 'Hangar mouse control tip at 1440x900');
    await assertRectFitsViewport(hangarLayout1440.launchBtn, 1440, 900, 'Hangar launch button at 1440x900');
    check(
      hangarLayout1440.launchSubDisplay === 'none',
      `Expected #hangar-launch-sub hidden on desktop, got display=${hangarLayout1440.launchSubDisplay}`
    );
    check(
      hangarLayout1440.controlTipText.includes('鼠标') &&
        hangarLayout1440.controlTip.bottom <= hangarLayout1440.launchBtn.top + 1,
      `Expected #hangar-control-tip directly above #hangar-launch-btn, got tip=${JSON.stringify(hangarLayout1440.controlTip)} btn=${JSON.stringify(hangarLayout1440.launchBtn)} text="${hangarLayout1440.controlTipText}"`
    );
    check(
      hangarLayout1440.rightScrollOverflowY <= 2,
      `Expected zero vertical scroll overflow in right Hangar col at 1440x900, got ${hangarLayout1440.rightScrollOverflowY}px`
    );
    check(
      !rectsOverlap(hangarLayout1440.leftCol, hangarLayout1440.rightCol),
      'Hangar left and right columns overlap at 1440x900'
    );
    check(
      !rectsOverlap(hangarLayout1440.shipList, hangarLayout1440.blueprintPanel),
      'Hangar ship list overlaps blueprint panel at 1440x900'
    );
    const hangarFpsRect1440 = await assertFpsHudVisible(page, 'hangar-1440');
    const hangarMuteRect1440 = await page.evaluate(() => {
      const r = document.getElementById('hangar-mute-btn')?.getBoundingClientRect();
      return r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null;
    });
    check(
      Boolean(hangarMuteRect1440) && !rectsOverlap(hangarFpsRect1440, hangarMuteRect1440),
      'Hangar #fps-hud overlaps #hangar-mute-btn at 1440x900'
    );
    passedChecks += 9;

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_02_hangar_astra.png') });
    console.log('[e2e] Saved v4_02_hangar_astra.png');

    await page.waitForFunction(
      () => document.getElementById('hangar-online-text')?.textContent?.includes('在线 7 人'),
      null,
      { timeout: 5000 }
    );
    const desktopPresenceLb = await page.evaluate(() => {
      const box = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        onlineText: document.getElementById('hangar-online-text')?.textContent?.trim() || '',
        chip: box('.topbar-telemetry-chip'),
        trophyBtn: box('#hangar-trophy-btn'),
        lbBtn: box('#hangar-leaderboard-btn'),
        crest: box('.topbar-center-crest'),
      };
    });
    check(
      desktopPresenceLb.onlineText === '在线 7 人',
      `Expected live online pill to read "在线 7 人", got "${desktopPresenceLb.onlineText}"`
    );
    check(
      Boolean(desktopPresenceLb.lbBtn) && desktopPresenceLb.lbBtn.width >= 60,
      `Expected #hangar-leaderboard-btn visible at 1440x900, got ${JSON.stringify(desktopPresenceLb.lbBtn)}`
    );
    check(
      !rectsOverlap(desktopPresenceLb.lbBtn, desktopPresenceLb.crest) &&
        !rectsOverlap(desktopPresenceLb.lbBtn, desktopPresenceLb.trophyBtn) &&
        !rectsOverlap(desktopPresenceLb.lbBtn, desktopPresenceLb.chip),
      `Expected #hangar-leaderboard-btn clear of crest/trophy/chip at 1440x900: ${JSON.stringify(desktopPresenceLb)}`
    );

    await page.click('#hangar-leaderboard-btn');
    await page.waitForFunction(() => document.getElementById('leaderboard-dialog')?.hasAttribute('open'));
    await page.waitForFunction(() => document.querySelectorAll('#lb-list .lb-row').length >= 2);
    await sleep(160);
    const desktopLbModal = await page.evaluate(() => ({
      onlineVal: document.getElementById('lb-online-val')?.textContent?.trim() || '',
      rowCount: document.querySelectorAll('#lb-list .lb-row').length,
      text: document.getElementById('leaderboard-dialog')?.innerText || '',
    }));
    check(
      desktopLbModal.onlineVal.includes('7') && desktopLbModal.rowCount >= 2,
      `Expected seeded desktop leaderboard rows and onlineVal=7, got ${JSON.stringify(desktopLbModal)}`
    );
    assertImmersionPurity(desktopLbModal.text, 'leaderboard-desktop');
    await assertVisibleImagesLoaded(page, 'leaderboard-desktop');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v8_01_leaderboard_desktop.png') });
    console.log('[e2e] Saved v8_01_leaderboard_desktop.png');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('leaderboard-dialog')?.hasAttribute('open'));
    await sleep(120);

    // Open hardware & resolution picker popover, inspect purity & geometry, capture v4_07, then dismiss via Escape
    await page.click('#fps-hud-btn');
    await sleep(160);
    const gfxPanelOpenInfo = await page.evaluate(() => {
      const btn = document.getElementById('fps-hud-btn');
      const panel = document.getElementById('gfx-popover-panel');
      const r = panel ? panel.getBoundingClientRect() : null;
      return {
        expanded: btn?.getAttribute('aria-expanded') || '',
        hidden: panel?.hidden ?? true,
        rect: r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null,
        gpu: document.getElementById('gfx-hw-gpu')?.textContent?.trim() || '',
        sys: document.getElementById('gfx-hw-sys')?.textContent?.trim() || '',
        buf: document.getElementById('gfx-hw-buf')?.textContent?.trim() || '',
        text: panel?.innerText || '',
      };
    });
    check(gfxPanelOpenInfo.expanded === 'true' && !gfxPanelOpenInfo.hidden, 'Expected #gfx-popover-panel to open when clicking #fps-hud-btn');
    check(Boolean(gfxPanelOpenInfo.rect) && gfxPanelOpenInfo.rect.width >= 260 && gfxPanelOpenInfo.rect.height >= 240, `Invalid #gfx-popover-panel rect: ${JSON.stringify(gfxPanelOpenInfo.rect)}`);
    await assertRectFitsViewport(gfxPanelOpenInfo.rect, 1440, 900, 'Gfx popover panel at 1440x900');
    check(gfxPanelOpenInfo.gpu.length > 0 && gfxPanelOpenInfo.gpu !== '检测中', `Expected detected GPU label, got "${gfxPanelOpenInfo.gpu}"`);
    check(gfxPanelOpenInfo.sys.includes('核') && gfxPanelOpenInfo.buf.includes('像素'), `Expected hardware summary & buffer readout, got sys="${gfxPanelOpenInfo.sys}" buf="${gfxPanelOpenInfo.buf}"`);
    assertImmersionPurity(gfxPanelOpenInfo.text, 'gfx-popover-panel');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_07_gfx_hardware_picker.png') });
    console.log('[e2e] Saved v4_07_gfx_hardware_picker.png');
    await page.keyboard.press('Escape');
    await sleep(120);
    const gfxPanelClosedInfo = await page.evaluate(() => ({
      expanded: document.getElementById('fps-hud-btn')?.getAttribute('aria-expanded') || '',
      hidden: document.getElementById('gfx-popover-panel')?.hidden ?? false,
    }));
    check(gfxPanelClosedInfo.expanded === 'false' && gfxPanelClosedInfo.hidden === true, 'Expected Escape to dismiss #gfx-popover-panel cleanly');
    passedChecks += 6;

    // Capture Opus vs Morph in 3D Hangar for visual model comparison
    await page.locator('#hangar-ship-list .hangar-ship-card').nth(1).click();
    await sleep(240);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_02b_hangar_opus.png') });
    console.log('[e2e] Saved v4_02b_hangar_opus.png');

    // Verify pointer-tracking spotlight coordinates & hover state over Morph card
    const morphCardBox = await page.locator('#hangar-ship-list .hangar-ship-card').nth(2).boundingBox();
    check(Boolean(morphCardBox), 'Expected bounding box for Morph ship card');
    await page.mouse.move(morphCardBox.x + 20, morphCardBox.y + 18);
    await sleep(60);
    await page.mouse.move(
      morphCardBox.x + morphCardBox.width * 0.65,
      morphCardBox.y + morphCardBox.height * 0.5,
      { steps: 5 }
    );
    await sleep(160);
    const spotlightVars = await page.evaluate(() => {
      const cards = document.querySelectorAll('#hangar-ship-list .hangar-ship-card');
      const card = cards[2];
      return {
        mouseX: card ? card.style.getPropertyValue('--mouse-x').trim() : '',
        mouseY: card ? card.style.getPropertyValue('--mouse-y').trim() : '',
      };
    });
    check(
      spotlightVars.mouseX.endsWith('px') && spotlightVars.mouseY.endsWith('px'),
      `Expected --mouse-x / --mouse-y updated on hover, got ${JSON.stringify(spotlightVars)}`
    );
    await page.locator('#hangar-ship-list .hangar-ship-card').nth(2).click();
    await page.mouse.move(
      morphCardBox.x + morphCardBox.width * 0.65,
      morphCardBox.y + morphCardBox.height * 0.5,
      { steps: 3 }
    );
    await sleep(320);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_03_hangar_hover_morph.png') });
    console.log('[e2e] Saved v4_03_hangar_hover_morph.png');

    // ==================== STAGE 3: Active Combat, Passives, Roll & Ultimates ====================
    console.log('[e2e] Stage 3: Active Combat, Ship Passives, Roll & Ultimates...');

    // 3a. Morph sortie (verify 3 -> 2 -> 1 launch countdown transition before enemies engage)
    await page.locator('#hangar-ship-list .hangar-ship-card').nth(2).click();
    await page.click('#hangar-launch-btn');
    await page.waitForFunction(() => !document.getElementById('hud-ui')?.hidden, null, {
      timeout: 5000,
    });
    await sleep(180);
    const countdownInfo = await page.evaluate(() => {
      const el = document.getElementById('launch-countdown');
      return {
        snap: window.__STARFORGE__.getSnapshot(),
        hidden: el?.hidden ?? true,
        numText: document.getElementById('launch-countdown-num')?.textContent?.trim() || '',
        fullText: el?.innerText || '',
      };
    });
    check(
      countdownInfo.snap.countdownActive === true &&
        countdownInfo.hidden === false &&
        ['3', '2', '1'].includes(countdownInfo.numText),
      `Expected active 3-2-1 launch countdown overlay after sortie launch, got ${JSON.stringify(countdownInfo)}`
    );
    check(
      countdownInfo.snap.enemyCount === 0,
      `Expected 0 enemies spawned during launch countdown, got ${countdownInfo.snap.enemyCount}`
    );
    assertImmersionPurity(countdownInfo.fullText, 'launch-countdown');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_03b_launch_countdown.png') });
    console.log('[e2e] Saved v4_03b_launch_countdown.png');

    // Wait for 3-2-1 countdown to finish and wave enemies to engage
    await page.waitForFunction(
      () => {
        const s = window.__STARFORGE__.getSnapshot();
        return s.countdownActive === false && document.getElementById('launch-countdown')?.hidden === true;
      },
      null,
      { timeout: 6000 }
    );
    await page.waitForFunction(
      () => {
        const s = window.__STARFORGE__.getSnapshot();
        return s.enemyCount >= 2 && s.enemyBulletCount >= 1;
      },
      null,
      { timeout: 6000 }
    ).catch(() => {});
    await sleep(350);

    const morphSnap = await page.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(morphSnap.selectedShipId === 'morph', `Expected morph sortie, got ${morphSnap.selectedShipId}`);
    check(morphSnap.mode === 'playing', `Expected playing state after launch, got ${morphSnap.mode}`);
    check(morphSnap.pierceCount >= 1, `Expected ship_morph passive pierceCount >= 1, got ${morphSnap.pierceCount}`);

    // Fill/Trigger Ultimate on Morph (18x Missile Salvo) and capture rich homing trail + enemy plasma orbs
    await page.evaluate(() => {
      window.__STARFORGE__.fillUltimate();
    });
    const filledSnap = await page.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(filledSnap.ultCharge >= 100, `Expected ultCharge >= 100 after fillUltimate(), got ${filledSnap.ultCharge}`);

    const morphUltTriggered = await page.evaluate(() => window.__STARFORGE__.triggerUltimate());
    check(morphUltTriggered === true, 'Expected Morph triggerUltimate() to return true');
    await sleep(220);
    const afterUltSnap = await page.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(afterUltSnap.ultCharge === 0, `Expected ultCharge reset to 0 after triggerUltimate(), got ${afterUltSnap.ultCharge}`);

    // Trigger Barrel Roll and verify cooldown/invulnerability
    const rollTriggered = await page.evaluate(() => window.__STARFORGE__.triggerBarrelRoll());
    check(rollTriggered === true, 'Expected triggerBarrelRoll() to return true');
    await sleep(120);
    const rollSnap = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      rollStatus: document.getElementById('hud-roll-status')?.textContent?.trim(),
    }));
    check(rollSnap.snap.rollCooldown > 0, `Expected rollCooldown > 0 after triggerBarrelRoll, got ${rollSnap.snap.rollCooldown}`);
    check(rollSnap.snap.rollActive === true, `Expected rollActive === true during roll, got ${rollSnap.snap.rollActive}`);
    check(rollSnap.snap.invulnTimer > 0, `Expected invulnTimer > 0 during barrel roll, got ${rollSnap.snap.invulnTimer}`);
    check(rollSnap.rollStatus !== 'READY', `Expected #hud-roll-status cooldown text, got ${rollSnap.rollStatus}`);

    // 3b. Aero sortie (+15% crit & refractive purple bounce + Act 1 metropolis HDR combat + Fresnel hex roll shield)
    await page.evaluate(() => {
      window.__STARFORGE__.selectShip(3);
      window.__STARFORGE__.startSortie();
    });
    await page.waitForFunction(
      () => {
        const s = window.__STARFORGE__.getSnapshot();
        return s.enemyCount >= 2 && s.enemyBulletCount >= 1;
      },
      null,
      { timeout: 8000 }
    ).catch(() => {});
    for (const [x, y] of [
      [520, 340],
      [720, 380],
      [920, 340],
      [720, 450],
      [560, 480],
      [880, 480],
    ]) {
      await page.mouse.move(x, y);
      await sleep(220);
    }

    // Measure Act 1 full-canvas luminance before triggering roll/ult overlay effects
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const act1CombatBuf = await page.locator('#game-canvas').screenshot();
    const act1Full = await analyzeFullCanvasPixels(act1CombatBuf);
    console.log(`[e2e] Act 1 full-canvas meanLuma=${act1Full.meanLuma.toFixed(2)}`);
    check(
      act1Full.meanLuma > 24,
      `Expected Act 1 full-canvas meanLuma > 24, got ${act1Full.meanLuma.toFixed(2)}`
    );

    // Wait for continuous player bolts + incoming enemy plasma orbs before triggering roll shield
    await page.mouse.move(720, 440);
    await page
      .waitForFunction(
        () => {
          const s = window.__STARFORGE__.getSnapshot();
          return s.playerBulletCount >= 3 && s.enemyBulletCount >= 1;
        },
        null,
        { timeout: 3000 }
      )
      .catch(() => {});

    await page.evaluate(() => {
      window.__STARFORGE__.fillUltimate();
    });
    const aeroUltTriggered = await page.evaluate(() => window.__STARFORGE__.triggerUltimate());
    check(aeroUltTriggered === true, 'Expected Aero triggerUltimate() to return true');
    await page.evaluate(() => {
      window.__STARFORGE__.triggerBarrelRoll();
    });
    await sleep(170);

    await page.evaluate(() => {
      window.__STARFORGE__.spawnPickupNow('repair', -4.2, 0.2, -13);
      window.__STARFORGE__.spawnPickupNow('energy', 4.2, 0.2, -13);
    });
    await sleep(120);

    const aeroSnap = await page.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(aeroSnap.selectedShipId === 'aero', `Expected aero sortie, got ${aeroSnap.selectedShipId}`);
    check(
      aeroSnap.pickupCount >= 2,
      `Expected >=2 active 3D pickups spawned for HUD/visual inspection, got ${aeroSnap.pickupCount}`
    );
    check(
      aeroSnap.critChance >= 0.25,
      `Expected ship_aero passive critChance >= 0.25, got ${aeroSnap.critChance}`
    );
    check(
      aeroSnap.ultActiveTimer > 0,
      `Expected Aero Chrono Prism ultActiveTimer > 0, got ${aeroSnap.ultActiveTimer}`
    );
    check(
      aeroSnap.audio?.activeBgm === 'act1' && aeroSnap.audio?.muffled === false,
      `Expected activeBgm='act1' and muffled=false in Act 1 combat, got ${JSON.stringify(aeroSnap.audio)}`
    );
    console.log(
      `[e2e] Stage 3 telemetry: morph.pierceCount=${morphSnap.pierceCount}, aero.critChance=${aeroSnap.critChance}, aeroBounceCount=${aeroSnap.aeroBounceCount}, kills=${aeroSnap.kills}`
    );
    const hudCheck = await page.evaluate(() => ({
      combatHudText: document.getElementById('hud-ui')?.innerText || '',
      hasVisorOverlay: Boolean(document.querySelector('.hud-visor-overlay')),
      hasSvgReticle: Boolean(document.querySelector('#hud-reticle svg')),
      hasHpGhost: Boolean(document.getElementById('hud-hp-ghost')),
    }));
    check(!hudCheck.hasVisorOverlay, 'Expected .hud-visor-overlay to be removed from #hud-ui');
    check(hudCheck.hasSvgReticle, 'Expected vector SVG flight reticle inside #hud-reticle');
    check(hudCheck.hasHpGhost, 'Expected #hud-hp-ghost trailing HP fill element');
    assertImmersionPurity(hudCheck.combatHudText, 'combat-hud');
    await assertVisibleImagesLoaded(page, 'combat-hud');
    await assertFpsHudVisible(page, 'combat-hud');
    passedChecks += 5;

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_04_combat_hud.png') });
    console.log('[e2e] Saved v4_04_combat_hud.png');

    // ==================== STAGE 4: Modals (<dialog>) ====================
    console.log('[e2e] Stage 4: Native <dialog> Pause (ESC + Button) & Upgrade Modals...');

    // 4a. Keyboard Escape must open #pause-dialog AND keep it open after keyup (no CloseWatcher instant-dismiss)
    await page.keyboard.press('Escape');
    await sleep(360);
    const escPauseOpenInfo = await page.evaluate(() => ({
      openAttr: document.getElementById('pause-dialog')?.hasAttribute('open') ?? false,
      snap: window.__STARFORGE__.getSnapshot(),
      text: document.getElementById('pause-dialog')?.innerText || '',
    }));
    check(
      escPauseOpenInfo.openAttr === true && escPauseOpenInfo.snap.dialogs?.pauseOpen === true,
      `Expected pressing Escape during combat to open and hold #pause-dialog, got ${JSON.stringify(escPauseOpenInfo.snap.dialogs)} mode=${escPauseOpenInfo.snap.mode}`
    );
    check(
      escPauseOpenInfo.snap.mode === 'paused' && escPauseOpenInfo.snap.audio?.muffled === true,
      `Expected mode=paused and audio.muffled=true after Escape, got mode=${escPauseOpenInfo.snap.mode} audio=${JSON.stringify(escPauseOpenInfo.snap.audio)}`
    );
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_04b_pause_esc.png') });
    console.log('[e2e] Saved v4_04b_pause_esc.png');

    // Second Escape press must close #pause-dialog and resume gameplay cleanly
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () =>
        !document.getElementById('pause-dialog')?.hasAttribute('open') &&
        window.__STARFORGE__.getSnapshot().mode === 'playing',
      null,
      { timeout: 3000 }
    );
    const escPauseClosedSnap = await page.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(
      escPauseClosedSnap.dialogs?.pauseOpen === false && escPauseClosedSnap.audio?.muffled === false,
      `Expected second Escape to resume combat & unmuffle audio, got ${JSON.stringify(escPauseClosedSnap.audio)}`
    );

    // 4b. Also verify Pause button click + Resume button flow
    await page.click('#hud-pause-btn');
    await page.waitForFunction(() => document.getElementById('pause-dialog')?.hasAttribute('open'));
    const pauseOpenInfo = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      text: document.getElementById('pause-dialog')?.innerText || '',
    }));
    check(pauseOpenInfo.snap.dialogs?.pauseOpen === true, 'Expected pauseOpen=true when pause dialog opens');
    check(pauseOpenInfo.snap.audio?.muffled === true, `Expected audio.muffled=true during pause dialog, got ${JSON.stringify(pauseOpenInfo.snap.audio)}`);
    assertImmersionPurity(pauseOpenInfo.text, 'pause-dialog');
    passedChecks += 1;
    await assertVisibleImagesLoaded(page, 'pause-dialog');
    await assertFpsHudVisible(page, 'pause-dialog');
    passedChecks += 2;

    // 4c. Desktop Settings Dialog: Sensitivity slider inside Left card (alongside BGM/SFX)
    await page.click('#pause-dialog button[value="settings"]');
    await page.waitForFunction(() => document.getElementById('settings-dialog')?.hasAttribute('open'));
    await sleep(200);
    const pcSettingsCheck = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('#settings-dialog .settings-card'));
      const leftCard = cards[0];
      const sensSlider = document.getElementById('settings-sensitivity-slider');
      const bgmSlider = document.getElementById('settings-bgm-slider');
      const sfxSlider = document.getElementById('settings-sfx-slider');
      const sliderVisible = sensSlider ? getComputedStyle(sensSlider).display !== 'none' : false;
      if (sensSlider) {
        sensSlider.value = '130';
        sensSlider.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const valAfter = document.getElementById('settings-sensitivity-val')?.textContent?.trim() || '';
      const snapAfter = window.__STARFORGE__.getSnapshot().controlSensitivity;
      return {
        leftContainsAllThree:
          Boolean(leftCard && sensSlider && bgmSlider && sfxSlider) &&
          leftCard.contains(bgmSlider) &&
          leftCard.contains(sfxSlider) &&
          leftCard.contains(sensSlider),
        sliderVisible,
        valAfter,
        snapAfter,
      };
    });
    check(
      pcSettingsCheck.leftContainsAllThree &&
        pcSettingsCheck.sliderVisible &&
        pcSettingsCheck.valAfter === '130%' &&
        pcSettingsCheck.snapAfter === 1.3,
      `Expected PC #settings-sensitivity-slider inside left card alongside BGM/SFX and working at 130%, got ${JSON.stringify(pcSettingsCheck)}`
    );
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v8_07_settings_desktop.png') });
    console.log('[e2e] Saved v8_07_settings_desktop.png');
    await page.evaluate(() => {
      const sensSlider = document.getElementById('settings-sensitivity-slider');
      if (sensSlider) {
        sensSlider.value = '100';
        sensSlider.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    await page.click('#settings-dialog button[value="close"]');
    await page.waitForFunction(() => document.getElementById('pause-dialog')?.hasAttribute('open'));
    passedChecks += 1;

    await page.click('#pause-dialog button[value="resume"]');
    await page.waitForFunction(
      () =>
        !document.getElementById('pause-dialog')?.hasAttribute('open') &&
        window.__STARFORGE__.getSnapshot().mode === 'playing'
    );
    const pauseClosedSnap = await page.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(pauseClosedSnap.dialogs?.pauseOpen === false, 'Expected pauseOpen=false after resume');
    check(pauseClosedSnap.audio?.muffled === false, `Expected audio.muffled=false after resuming combat, got ${JSON.stringify(pauseClosedSnap.audio)}`);

    // Open Upgrade Modal
    await page.evaluate(() => window.__STARFORGE__.forceUpgradeModal());
    await page.waitForFunction(() => document.getElementById('upgrade-dialog')?.hasAttribute('open'));
    await sleep(320);
    const upgOpenInfo = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      cards: document.querySelectorAll('#upgrade-cards-grid .chip-card').length,
      text: document.getElementById('upgrade-dialog')?.innerText || '',
    }));
    check(upgOpenInfo.snap.dialogs?.upgradeOpen === true, 'Expected upgradeOpen=true');
    check(upgOpenInfo.snap.audio?.muffled === true, `Expected audio.muffled=true during upgrade dialog, got ${JSON.stringify(upgOpenInfo.snap.audio)}`);
    check(upgOpenInfo.cards === 3, `Expected 3 upgrade cards, got ${upgOpenInfo.cards}`);
    assertImmersionPurity(upgOpenInfo.text, 'upgrade-dialog');
    passedChecks += 1;
    await assertVisibleImagesLoaded(page, 'upgrade-dialog');
    await assertFpsHudVisible(page, 'upgrade-dialog');
    passedChecks += 2;

    const firstChipBox = await page.locator('#upgrade-cards-grid .chip-card').first().boundingBox();
    if (firstChipBox) {
      await page.mouse.move(
        firstChipBox.x + firstChipBox.width * 0.5,
        firstChipBox.y + firstChipBox.height * 0.45,
        { steps: 4 }
      );
      await sleep(160);
    }
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_05_upgrade_dialog.png') });
    console.log('[e2e] Saved v4_05_upgrade_dialog.png');

    // Confirm Escape does NOT close mandatory upgrade modal
    await page.keyboard.press('Escape');
    await sleep(120);
    const stillOpen = await page.evaluate(
      () => document.getElementById('upgrade-dialog')?.hasAttribute('open') ?? false
    );
    check(stillOpen, 'Expected #upgrade-dialog (closedby="none") to resist Escape');

    // Select first upgrade card
    await page.locator('#upgrade-cards-grid .chip-card').first().click();
    await page.waitForFunction(() => !document.getElementById('upgrade-dialog')?.hasAttribute('open'));
    const upgClosedAudio = await page.evaluate(() => window.__STARFORGE__.getSnapshot().audio);
    check(upgClosedAudio?.muffled === false, `Expected audio.muffled=false after closing upgrade dialog, got ${JSON.stringify(upgClosedAudio)}`);
    const chipCount = await page.locator('#hud-chip-strip .hud-chip-mini').count();
    check(chipCount >= 1, `Expected >=1 mini chip icon in #hud-chip-strip, got ${chipCount}`);
    await assertVisibleImagesLoaded(page, 'hud-after-upgrade');
    passedChecks += 1;

    // ==================== STAGE 5: 4-Act Bosses, Slow-Mo Intro Cinema, Biomes & Part Destruction ====================
    console.log('[e2e] Stage 5: 4-Act Bosses, Slow-Mo Intro Cinema, Biome Differentiation & Destructible Parts...');

    // Wait for background BGM tracks (act2, act3, boss) to finish decoding cleanly
    await page
      .waitForFunction(
        () => {
          const a = window.__STARFORGE__.getSnapshot().audio;
          return a && a.loadedBgmCount === a.totalBgmCount;
        },
        null,
        { timeout: 8000 }
      )
      .catch(() => {});

    // Act 1 Boss (Skyward Valkyrie) with full 3-Beat Cinema Slow-Mo Entrance!
    await page.evaluate(() => window.__STARFORGE__.spawnBossNow(1, { playIntro: true }));
    await page.waitForFunction(
      () => {
        const s = window.__STARFORGE__.getSnapshot();
        const ov = document.getElementById('boss-cinema-overlay');
        return Boolean(
          s.bossIntroActive &&
            s.boss?.entering &&
            ov &&
            !ov.hidden &&
            ov.classList.contains('is-card-visible')
        );
      },
      null,
      { timeout: 4000 }
    );
    await sleep(320);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const introCinemaInfo = await page.evaluate(() => {
      const ov = document.getElementById('boss-cinema-overlay');
      const card = document.getElementById('boss-cinema-card');
      const r = card ? card.getBoundingClientRect() : null;
      return {
        snap: window.__STARFORGE__.getSnapshot(),
        overlayHidden: ov?.hidden ?? true,
        isActive: ov?.classList.contains('is-active') ?? false,
        isCardVisible: ov?.classList.contains('is-card-visible') ?? false,
        bossHudHidden: document.getElementById('boss-hud')?.hidden ?? false,
        cinemaName: document.getElementById('boss-cinema-name')?.textContent?.trim() || '',
        cinemaText: ov?.innerText || '',
        cardRect: r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null,
      };
    });
    console.log(
      `[e2e] Boss Slow-Mo Intro Beat 2: timeScale=${introCinemaInfo.snap.timeScale}, fov=${introCinemaInfo.snap.cameraFov}, progress=${introCinemaInfo.snap.boss?.introProgress}`
    );
    check(
      introCinemaInfo.snap.bossIntroActive === true && introCinemaInfo.snap.boss?.entering === true,
      `Expected active Boss slow-mo entrance state, got ${JSON.stringify(introCinemaInfo.snap.boss)}`
    );
    check(
      introCinemaInfo.snap.timeScale > 0 && introCinemaInfo.snap.timeScale < 0.45,
      `Expected bullet-time slow-mo timeScale < 0.45 during Boss intro, got ${introCinemaInfo.snap.timeScale}`
    );
    check(
      introCinemaInfo.snap.cameraFov < 56,
      `Expected telephoto cinema FOV < 56 during Boss close-up sweep, got ${introCinemaInfo.snap.cameraFov}`
    );
    check(
      !introCinemaInfo.overlayHidden && introCinemaInfo.isActive && introCinemaInfo.isCardVisible,
      `Expected visible widescreen letterbox & title slam card during Beat 2, got ${JSON.stringify(introCinemaInfo)}`
    );
    check(
      introCinemaInfo.bossHudHidden === true,
      'Expected top #boss-hud hidden during widescreen Boss entrance Beat 2'
    );
    check(
      introCinemaInfo.cinemaName.includes('云穹折翼指挥舰'),
      `Expected Act 1 Boss cinema name 云穹折翼指挥舰, got "${introCinemaInfo.cinemaName}"`
    );
    await assertRectFitsViewport(introCinemaInfo.cardRect, 1440, 900, 'Boss cinema title card at 1440x900');
    assertImmersionPurity(introCinemaInfo.cinemaText, 'boss-cinema-overlay');
    passedChecks += 2;

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_05b_boss_intro_slowmo.png') });
    console.log('[e2e] Saved v4_05b_boss_intro_slowmo.png');

    // Wait for 3-beat Boss entrance (~2.65s) to snap back cleanly into active combat
    await page.waitForFunction(
      () => {
        const s = window.__STARFORGE__.getSnapshot();
        return (
          s.boss &&
          s.boss.act === 1 &&
          !s.bossIntroActive &&
          !s.boss.entering &&
          !document.getElementById('boss-hud')?.hidden
        );
      },
      null,
      { timeout: 6000 }
    );
    await sleep(320);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const act1BossInfo = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      partPills: document.querySelectorAll('#boss-parts-row .boss-part-pill').length,
      threatBadge: document.getElementById('boss-hud-threat-badge')?.textContent?.trim() || '',
      barBadge: document.getElementById('boss-hud-bar-badge')?.textContent?.trim() || '',
      intelLine: document.getElementById('boss-hud-intel')?.textContent?.trim() || '',
      hudText: document.getElementById('boss-hud')?.innerText || '',
      hasBossHpGhost: Boolean(document.getElementById('boss-hud-hp-ghost')),
    }));
    check(
      act1BossInfo.snap.audio?.loadedBgmCount === act1BossInfo.snap.audio?.totalBgmCount &&
        act1BossInfo.snap.audio?.activeBgm === 'boss' &&
        act1BossInfo.snap.audio?.muffled === false,
      `Expected all BGM tracks loaded, activeBgm='boss' and muffled=false after intro, got ${JSON.stringify(act1BossInfo.snap.audio)}`
    );
    check(
      act1BossInfo.snap.timeScale >= 0.95,
      `Expected timeScale restored to ~1.0 after Boss intro, got ${act1BossInfo.snap.timeScale}`
    );
    check(
      act1BossInfo.hasBossHpGhost,
      'Expected #boss-hud-hp-ghost trailing Boss HP element'
    );
    check(
      act1BossInfo.snap.boss?.act === 1 &&
        act1BossInfo.snap.boss?.hpBarCount === 2 &&
        act1BossInfo.barBadge === '×2' &&
        act1BossInfo.partPills === 2,
      `Act 1 boss HUD mismatch: ${JSON.stringify(act1BossInfo)}`
    );
    check(
      act1BossInfo.threatBadge.includes('威胁 III 级'),
      `Expected Act 1 #boss-hud-threat-badge, got "${act1BossInfo.threatBadge}"`
    );
    check(
      act1BossInfo.intelLine.includes('战术弱点'),
      `Expected Act 1 #boss-hud-intel, got "${act1BossInfo.intelLine}"`
    );
    assertImmersionPurity(act1BossInfo.hudText, 'boss-hud-act1');
    passedChecks += 1;
    const act1BossBuf = await page.locator('#game-canvas').screenshot();
    const act1BossFull = await analyzeFullCanvasPixels(act1BossBuf);
    check(
      act1BossFull.meanLuma > 24,
      `Expected Act 1 Boss full-canvas meanLuma > 24, got ${act1BossFull.meanLuma.toFixed(2)}`
    );

    // Act 2 Boss (Restored Orbital Metropolis Corridor + Ironclad Mech)
    await page.evaluate(() => window.__STARFORGE__.spawnBossNow(2));
    await page.waitForFunction(
      () => {
        const s = window.__STARFORGE__.getSnapshot();
        return s.boss && s.boss.act === 2 && !document.getElementById('boss-hud')?.hidden;
      },
      null,
      { timeout: 5000 }
    );
    await sleep(320);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const act2BossInfo = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      partPills: document.querySelectorAll('#boss-parts-row .boss-part-pill').length,
      threatBadge: document.getElementById('boss-hud-threat-badge')?.textContent?.trim() || '',
      barBadge: document.getElementById('boss-hud-bar-badge')?.textContent?.trim() || '',
      intelLine: document.getElementById('boss-hud-intel')?.textContent?.trim() || '',
      hudText: document.getElementById('boss-hud')?.innerText || '',
    }));
    check(
      act2BossInfo.snap.boss?.act === 2 &&
        act2BossInfo.snap.boss?.hpBarCount === 3 &&
        act2BossInfo.barBadge === '×3' &&
        act2BossInfo.partPills === 2,
      `Act 2 boss HUD mismatch: ${JSON.stringify(act2BossInfo)}`
    );
    check(
      act2BossInfo.threatBadge.includes('威胁 IV 级'),
      `Expected Act 2 #boss-hud-threat-badge, got "${act2BossInfo.threatBadge}"`
    );
    check(
      act2BossInfo.intelLine.includes('战术弱点'),
      `Expected Act 2 #boss-hud-intel, got "${act2BossInfo.intelLine}"`
    );
    assertImmersionPurity(act2BossInfo.hudText, 'boss-hud-act2');
    passedChecks += 1;
    const act2CanvasBuf = await page.locator('#game-canvas').screenshot();
    const act2Full = await analyzeFullCanvasPixels(act2CanvasBuf);
    console.log(`[e2e] Act 2 (Orbital Metropolis) full-canvas meanLuma=${act2Full.meanLuma.toFixed(2)}`);
    check(
      act2Full.meanLuma > 24,
      `Expected Act 2 full-canvas meanLuma > 24, got ${act2Full.meanLuma.toFixed(2)}`
    );

    // Act 3 Boss, Nebula Biome & Opening Warp Gate (spawns at 2.0s dt, opens at z>=-195)
    await page.evaluate(() => window.__STARFORGE__.spawnBossNow(3));
    await page.waitForFunction(
      () => {
        const s = window.__STARFORGE__.getSnapshot();
        return s.boss && s.boss.act === 3 && !document.getElementById('boss-hud')?.hidden;
      },
      null,
      { timeout: 5000 }
    );
    await page.mouse.move(320, 380);
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          let simTime = 0;
          let last = performance.now();
          let rolled = false;
          function step(now) {
            const rawDt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
            last = now;
            simTime += rawDt;
            if (simTime >= 2.6 && !rolled) {
              rolled = true;
              window.__STARFORGE__.triggerBarrelRoll();
            }
            if (simTime >= 5.9) {
              resolve();
            } else {
              requestAnimationFrame(step);
            }
          }
          requestAnimationFrame(step);
        })
    );
    await page.mouse.move(720, 450);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const act3BossInfo = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      partPills: document.querySelectorAll('#boss-parts-row .boss-part-pill').length,
      threatBadge: document.getElementById('boss-hud-threat-badge')?.textContent?.trim() || '',
      barBadge: document.getElementById('boss-hud-bar-badge')?.textContent?.trim() || '',
      intelLine: document.getElementById('boss-hud-intel')?.textContent?.trim() || '',
      hudText: document.getElementById('boss-hud')?.innerText || '',
    }));
    check(
      act3BossInfo.snap.boss?.act === 3 &&
        act3BossInfo.snap.boss?.hpBarCount === 4 &&
        act3BossInfo.barBadge.startsWith('×') &&
        act3BossInfo.partPills === 2,
      `Act 3 boss HUD mismatch: ${JSON.stringify(act3BossInfo)}`
    );
    check(
      act3BossInfo.threatBadge.includes('威胁 V 级'),
      `Expected Act 3 #boss-hud-threat-badge, got "${act3BossInfo.threatBadge}"`
    );
    check(
      act3BossInfo.intelLine.includes('战术弱点'),
      `Expected Act 3 #boss-hud-intel, got "${act3BossInfo.intelLine}"`
    );
    assertImmersionPurity(act3BossInfo.hudText, 'boss-hud-act3');
    passedChecks += 1;
    const act3CanvasBuf = await page.locator('#game-canvas').screenshot();
    const act3Full = await analyzeFullCanvasPixels(act3CanvasBuf);
    console.log(`[e2e] Act 3 (Warp Gateway) full-canvas meanLuma=${act3Full.meanLuma.toFixed(2)}`);
    check(
      act3Full.meanLuma > 24,
      `Expected Act 3 full-canvas meanLuma > 24, got ${act3Full.meanLuma.toFixed(2)}`
    );

    // Act 4 Boss (NEW): Solar Canyon Sandstorm pure 1080p vista + Solar Scarab Blender GLB & Destructible Cannon
    await page.evaluate(() => window.__STARFORGE__.spawnBossNow(4));
    await page.waitForFunction(
      () => {
        const s = window.__STARFORGE__.getSnapshot();
        return s.boss && s.boss.act === 4 && !document.getElementById('boss-hud')?.hidden;
      },
      null,
      { timeout: 5000 }
    );
    await sleep(650);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const act4DesertInfo = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      partPills: document.querySelectorAll('#boss-parts-row .boss-part-pill').length,
      threatBadge: document.getElementById('boss-hud-threat-badge')?.textContent?.trim() || '',
      barBadge: document.getElementById('boss-hud-bar-badge')?.textContent?.trim() || '',
      intelLine: document.getElementById('boss-hud-intel')?.textContent?.trim() || '',
      hudText: document.getElementById('boss-hud')?.innerText || '',
    }));
    check(
      act4DesertInfo.snap.boss?.act === 4 &&
        act4DesertInfo.snap.boss?.hpBarCount === 5 &&
        act4DesertInfo.barBadge === '×5' &&
        act4DesertInfo.partPills === 2,
      `Act 4 (Desert) boss HUD mismatch: ${JSON.stringify(act4DesertInfo)}`
    );
    check(
      act4DesertInfo.threatBadge.includes('威胁 VI 级'),
      `Expected Act 4 #boss-hud-threat-badge, got "${act4DesertInfo.threatBadge}"`
    );
    check(
      act4DesertInfo.intelLine.includes('战术弱点'),
      `Expected Act 4 #boss-hud-intel, got "${act4DesertInfo.intelLine}"`
    );
    assertImmersionPurity(act4DesertInfo.hudText, 'boss-hud-act4-desert');
    passedChecks += 1;

    const act4CanvasBuf = await page.locator('#game-canvas').screenshot();
    const act4Full = await analyzeFullCanvasPixels(act4CanvasBuf);
    console.log(`[e2e] Act 4 (Solar Canyon Sandstorm) full-canvas meanLuma=${act4Full.meanLuma.toFixed(2)}`);
    check(
      act4Full.meanLuma > 24,
      `Expected Act 4 (Desert) full-canvas meanLuma > 24, got ${act4Full.meanLuma.toFixed(2)}`
    );
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v5_act4_desert_boss_1440x900.png') });
    console.log('[e2e] Saved v5_act4_desert_boss_1440x900.png');

    // Verify Act 4 Desert Boss destructible SolarCannon_L part break
    const scarabPart0 = act4DesertInfo.snap.boss.parts[0];
    const scarabHpBefore = act4DesertInfo.snap.boss.hp;
    const scarabPartBroken = await page.evaluate(
      ({ pid, dmg }) => window.__STARFORGE__.damageBossPart(pid, dmg),
      { pid: scarabPart0.id, dmg: scarabPart0.maxHp + 40 }
    );
    check(scarabPartBroken === true, `Expected damageBossPart(${scarabPart0.id}) to return true on Act 4 Solar Scarab`);
    await sleep(160);
    const act4AfterPart = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      brokenPills: document.querySelectorAll('#boss-parts-row .boss-part-pill.is-broken').length,
    }));
    check(
      act4AfterPart.snap.boss.parts[0].destroyed === true && act4AfterPart.brokenPills >= 1,
      `Expected Act 4 Solar Scarab part ${scarabPart0.id} destroyed, got ${JSON.stringify(act4AfterPart)}`
    );
    check(
      act4AfterPart.snap.boss.hp > 0 && act4AfterPart.snap.boss.hp < scarabHpBefore,
      `Expected Act 4 Solar Scarab alive with reduced HP after cannon break (${act4AfterPart.snap.boss.hp}/${scarabHpBefore})`
    );
    passedChecks += 1;

    // Act 5 Boss (Shifted Finale), Dreadnought Trench Biome & Destructible Part Break
    await page.evaluate(() => window.__STARFORGE__.spawnBossNow(5));
    await page.waitForFunction(
      () => {
        const s = window.__STARFORGE__.getSnapshot();
        return s.boss && s.boss.act === 5 && !document.getElementById('boss-hud')?.hidden;
      },
      null,
      { timeout: 5000 }
    );
    await sleep(320);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const act5BeforeInfo = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      partPills: document.querySelectorAll('#boss-parts-row .boss-part-pill').length,
      threatBadge: document.getElementById('boss-hud-threat-badge')?.textContent?.trim() || '',
      barBadge: document.getElementById('boss-hud-bar-badge')?.textContent?.trim() || '',
      fillBg: document.getElementById('boss-hud-hp-fill')?.style.background || '',
      intelLine: document.getElementById('boss-hud-intel')?.textContent?.trim() || '',
      hudText: document.getElementById('boss-hud')?.innerText || '',
    }));
    check(
      act5BeforeInfo.snap.boss?.act === 5 &&
        act5BeforeInfo.snap.boss?.hpBarCount === 6 &&
        act5BeforeInfo.snap.boss?.remainingHpBars === 6 &&
        act5BeforeInfo.barBadge === '×6' &&
        act5BeforeInfo.partPills === 2,
      `Act 5 boss HUD mismatch: ${JSON.stringify(act5BeforeInfo)}`
    );
    check(
      act5BeforeInfo.threatBadge.includes('终极威胁'),
      `Expected Act 5 #boss-hud-threat-badge, got "${act5BeforeInfo.threatBadge}"`
    );
    check(
      act5BeforeInfo.intelLine.includes('战术弱点'),
      `Expected Act 5 #boss-hud-intel, got "${act5BeforeInfo.intelLine}"`
    );
    assertImmersionPurity(act5BeforeInfo.hudText, 'boss-hud-act5');
    passedChecks += 1;

    const act5CanvasBuf = await page.locator('#game-canvas').screenshot();
    const act5Full = await analyzeFullCanvasPixels(act5CanvasBuf);
    console.log(`[e2e] Act 5 (Dreadnought Citadel) full-canvas meanLuma=${act5Full.meanLuma.toFixed(2)}`);
    check(
      act5Full.meanLuma > 24,
      `Expected Act 5 full-canvas meanLuma > 24, got ${act5Full.meanLuma.toFixed(2)}`
    );

    const diff12 = meanPixelDiff(act1Full, act2Full);
    const diff23 = meanPixelDiff(act2Full, act3Full);
    const diff34 = meanPixelDiff(act3Full, act4Full);
    const diff45 = meanPixelDiff(act4Full, act5Full);
    const diff14 = meanPixelDiff(act1Full, act4Full);
    const diff15 = meanPixelDiff(act1Full, act5Full);
    console.log(
      `[e2e] 5-Act differentiation meanDiff: Act1-2=${diff12.toFixed(2)}, Act2-3=${diff23.toFixed(2)}, Act3-4=${diff34.toFixed(2)}, Act4-5=${diff45.toFixed(2)}, Act1-4=${diff14.toFixed(2)}, Act1-5=${diff15.toFixed(2)}`
    );
    check(diff12 > 6.0, `Expected Act 1 vs Act 2 meanDiff > 6.0, got ${diff12.toFixed(2)}`);
    check(diff23 > 6.0, `Expected Act 2 vs Act 3 meanDiff > 6.0, got ${diff23.toFixed(2)}`);
    check(diff34 > 6.0, `Expected Act 3 vs Act 4 meanDiff > 6.0, got ${diff34.toFixed(2)}`);
    check(diff45 > 6.0, `Expected Act 4 vs Act 5 meanDiff > 6.0, got ${diff45.toFixed(2)}`);
    check(diff14 > 6.0, `Expected Act 1 vs Act 4 meanDiff > 6.0, got ${diff14.toFixed(2)}`);
    check(diff15 > 6.0, `Expected Act 1 vs Act 5 meanDiff > 6.0, got ${diff15.toFixed(2)}`);

    const act5Before = act5BeforeInfo.snap;
    const targetPart = act5Before.boss.parts[0];
    const targetPartId = targetPart.id;
    const partKillDmg = targetPart.maxHp + 40;
    const hpBefore = act5Before.boss.hp;

    const partDamaged = await page.evaluate(
      ({ pid, dmg }) => window.__STARFORGE__.damageBossPart(pid, dmg),
      { pid: targetPartId, dmg: partKillDmg }
    );
    check(partDamaged === true, `Expected damageBossPart(${targetPartId}) to return true`);
    await sleep(160);

    const act5AfterPart = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      brokenPills: document.querySelectorAll('#boss-parts-row .boss-part-pill.is-broken').length,
    }));
    check(
      act5AfterPart.snap.boss.parts[0].destroyed === true,
      `Expected part ${targetPartId} destroyed, got ${JSON.stringify(act5AfterPart.snap.boss.parts[0])}`
    );
    check(
      act5AfterPart.brokenPills >= 1,
      `Expected >=1 .boss-part-pill.is-broken in HUD, got ${act5AfterPart.brokenPills}`
    );
    check(
      act5AfterPart.snap.boss.hp > 0 && act5AfterPart.snap.boss.hp < hpBefore,
      `Expected boss alive with reduced HP after part break (0 < ${act5AfterPart.snap.boss.hp} < ${hpBefore})`
    );
    check(
      act5AfterPart.snap.boss.dying === false,
      `Expected boss.dying === false after breaking single part, got ${act5AfterPart.snap.boss.dying}`
    );
    await assertVisibleImagesLoaded(page, 'boss-hud');

    // Peel Act 5 Boss from bar 6 (Violet) cleanly into bar 5 (Cyan over Emerald under-layer)
    await page.evaluate(() => {
      const s = window.__STARFORGE__.getSnapshot();
      if (!s.boss) return;
      const barHp = s.boss.maxHp / s.boss.hpBarCount;
      const targetHp = barHp * 4.62;
      const delta = Math.max(0, s.boss.hp - targetHp);
      if (delta > 0) window.__STARFORGE__.damageBossCore(delta);
    });
    await sleep(180);
    const act5PeelInfo = await page.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const hud = document.getElementById('boss-hud');
      const badge = document.getElementById('boss-hud-bar-badge');
      return {
        snap: window.__STARFORGE__.getSnapshot(),
        hasHpNumericText: Boolean(document.getElementById('boss-hud-hp-text')),
        barBadge: badge?.textContent?.trim() || '',
        fillBg: document.getElementById('boss-hud-hp-fill')?.style.background || '',
        underWidthPx: document.getElementById('boss-hud-hp-under')?.getBoundingClientRect().width ?? 0,
        hudBox: box(hud),
        badgeBox: box(badge),
        hudScrollW: hud?.scrollWidth ?? 0,
        hudClientW: hud?.clientWidth ?? 0,
      };
    });
    check(
      act5PeelInfo.hasHpNumericText === false,
      `Expected #boss-hud-hp-text removed from Boss HUD DOM, got ${JSON.stringify(act5PeelInfo)}`
    );
    check(
      act5PeelInfo.hudBox &&
        act5PeelInfo.badgeBox &&
        act5PeelInfo.badgeBox.right <= act5PeelInfo.hudBox.right + 0.5 &&
        act5PeelInfo.badgeBox.left >= act5PeelInfo.hudBox.left &&
        act5PeelInfo.hudScrollW <= act5PeelInfo.hudClientW + 1,
      `Expected #boss-hud-bar-badge strictly inside #boss-hud without horizontal overflow: ${JSON.stringify(act5PeelInfo)}`
    );
    check(
      act5PeelInfo.snap.boss?.remainingHpBars === 5 &&
        act5PeelInfo.barBadge === '×5' &&
        act5PeelInfo.underWidthPx > 0 &&
        act5PeelInfo.fillBg !== act5BeforeInfo.fillBg,
      `Expected Act 5 Boss to drop from ×6 (Violet) to ×5 (Cyan) with visible under-layer, got ${JSON.stringify(act5PeelInfo)}`
    );
    passedChecks += 2;

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_06_boss_hud.png') });
    console.log('[e2e] Saved v4_06_boss_hud.png');

    // ==================== STAGE 6: Slow-Mo Boss Kill, Victory, Save & Endless ====================
    console.log('[e2e] Stage 6: Slow-Mo Boss Kill, Victory Dialog, Save & Endless Mode...');

    await page.evaluate(() => window.__STARFORGE__.setPlayerHp(35));
    const preClearSnap = await page.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(preClearSnap.hp === 35, `Expected pre-clear damaged hp === 35, got ${preClearSnap.hp}`);

    const bossKilled = await page.evaluate(() => window.__STARFORGE__.damageBossCore(999999));
    check(bossKilled === true, 'Expected damageBossCore() to return true');
    await sleep(120);

    const midDeathSnap = await page.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(midDeathSnap.boss?.dying === true, `Expected boss.dying === true during slow-mo kill, got ${JSON.stringify(midDeathSnap.boss)}`);
    check(
      midDeathSnap.invulnTimer >= 2.0,
      `Expected player invulnerability >= 2.0s during boss slow-mo death, got invulnTimer=${midDeathSnap.invulnTimer}`
    );
    check(
      midDeathSnap.enemyBulletCount === 0,
      `Expected enemy bullets cleared on boss fatal hit, got ${midDeathSnap.enemyBulletCount}`
    );
    check(
      !midDeathSnap.dialogs?.resultOpen,
      'Expected slow-mo death sequence (~1.8s) before result dialog opens'
    );

    // Wait for slow-mo sequence (~1.8s) to complete and open #result-dialog
    await page.waitForFunction(
      () => document.getElementById('result-dialog')?.hasAttribute('open'),
      null,
      { timeout: 6000 }
    );
    await sleep(320);

    const resultInfo = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      endlessBtnHidden: document.getElementById('result-endless-btn')?.hidden ?? true,
      title: document.getElementById('result-dialog-title')?.textContent?.trim() || '',
      subtitle: document.getElementById('result-subtitle')?.textContent?.trim() || '',
      dialogText: document.getElementById('result-dialog')?.innerText || '',
      rawSave: localStorage.getItem('starforge_armada_save_v1'),
    }));
    check(resultInfo.snap.dialogs?.resultOpen === true, 'Expected resultOpen=true');
    check(
      resultInfo.snap.hp === resultInfo.snap.maxHp,
      `Expected full HP restored on stage clear (${resultInfo.snap.hp}/${resultInfo.snap.maxHp})`
    );
    check(
      resultInfo.snap.audio?.activeBgm === null,
      `Expected activeBgm=null during result stinger, got ${JSON.stringify(resultInfo.snap.audio)}`
    );
    check(!resultInfo.endlessBtnHidden, 'Expected #result-endless-btn visible on campaign victory');
    check(resultInfo.title.includes('CAMPAIGN CLEARED'), `Unexpected victory title: ${resultInfo.title}`);
    check(
      resultInfo.subtitle.includes('破晓航道已全面肃清'),
      `Expected immersive victory subtitle, got "${resultInfo.subtitle}"`
    );
    assertImmersionPurity(resultInfo.dialogText, 'result-dialog');
    passedChecks += 1;
    check(Boolean(resultInfo.rawSave), 'Expected localStorage save under starforge_armada_save_v1');

    const parsedSave = JSON.parse(resultInfo.rawSave);
    check(parsedSave.totalRuns >= 1, `Expected save totalRuns >= 1, got ${parsedSave.totalRuns}`);
    check(parsedSave.endlessUnlocked === true, `Expected save endlessUnlocked === true, got ${parsedSave.endlessUnlocked}`);
    check(
      (parsedSave.ships?.aero?.clears ?? 0) >= 1,
      `Expected aero clear count >= 1 in save, got ${JSON.stringify(parsedSave.ships)}`
    );

    await assertVisibleImagesLoaded(page, 'victory-dialog');
    await assertFpsHudVisible(page, 'victory-dialog');
    passedChecks += 2;

    // Enter Endless Mode (verify full HP restoration again)
    await page.evaluate(() => window.__STARFORGE__.setPlayerHp(40));
    await page.click('#result-endless-btn');
    await page.waitForFunction(
      () =>
        !document.getElementById('result-dialog')?.hasAttribute('open') &&
        window.__STARFORGE__.getSnapshot().mode !== 'result',
      null,
      { timeout: 5000 }
    );
    const endlessSnap = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      actLabel: document.getElementById('hud-act-label')?.textContent?.trim() || '',
    }));
    check(
      endlessSnap.snap.hp === endlessSnap.snap.maxHp,
      `Expected full HP restored on entering Endless Mode (${endlessSnap.snap.hp}/${endlessSnap.snap.maxHp})`
    );
    check(
      endlessSnap.snap.endless === true,
      `Expected snapshot.endless === true after clicking Endless Mode, got ${JSON.stringify(endlessSnap)}`
    );
    check(
      endlessSnap.actLabel.includes('无尽深空'),
      `Expected endless HUD label, got "${endlessSnap.actLabel}"`
    );
    check(
      endlessSnap.snap.audio?.activeBgm === 'act3',
      `Expected activeBgm='act3' in Endless Mode, got ${JSON.stringify(endlessSnap.snap.audio)}`
    );

    // Stage 6a: Endless Mode Superlinear + Gear-Coupled Scaling Verification (W1 -> W5 Act5 -> W6 Act1 wrap -> W9 Boss)
    const endlessScalingCheck = await page.evaluate(() => {
      window.__STARFORGE__.setEndlessWaveForQa(1, 0);
      const w1 = window.__STARFORGE__.getSnapshot();
      window.__STARFORGE__.setEndlessWaveForQa(5, 4);
      const w5 = window.__STARFORGE__.getSnapshot();
      window.__STARFORGE__.setEndlessWaveForQa(6, 5);
      const w6 = window.__STARFORGE__.getSnapshot();
      window.__STARFORGE__.setEndlessWaveForQa(10, 9);
      const w10 = window.__STARFORGE__.getSnapshot();
      window.__STARFORGE__.setEndlessWaveForQa(9, 8);
      const w9Boss = window.__STARFORGE__.getSnapshot();
      return { w1, w5, w6, w10, w9Boss };
    });
    check(
      endlessScalingCheck.w5.act === 5 &&
        endlessScalingCheck.w6.act === 1 &&
        endlessScalingCheck.w5.combatScaling.enemyHpMult > endlessScalingCheck.w1.combatScaling.enemyHpMult * 3.0 &&
        endlessScalingCheck.w5.combatScaling.enemyFireRateMult > endlessScalingCheck.w1.combatScaling.enemyFireRateMult &&
        endlessScalingCheck.w5.combatScaling.enemyDamageMult > endlessScalingCheck.w1.combatScaling.enemyDamageMult &&
        endlessScalingCheck.w5.enemyMaxHpSample >= 200,
      `Expected Endless W5 (Act 5, 4 chips) & W6 (Act 1 wrap) monotonic HP/fireRate/damage scaling, got w1=${JSON.stringify(endlessScalingCheck.w1.combatScaling)} w5=${JSON.stringify(endlessScalingCheck.w5.combatScaling)} w5.act=${endlessScalingCheck.w5.act} w6.act=${endlessScalingCheck.w6.act} sampleHp=${endlessScalingCheck.w5.enemyMaxHpSample}`
    );
    check(
      endlessScalingCheck.w10.combatScaling.enemyHpMult > endlessScalingCheck.w5.combatScaling.enemyHpMult * 3.0 &&
        endlessScalingCheck.w10.enemyMaxHpSample >= 700,
      `Expected Endless W10 (9 chips) superlinear enemy HP scaling to counter stacked upgrades, got w10=${JSON.stringify(endlessScalingCheck.w10.combatScaling)} sampleHp=${endlessScalingCheck.w10.enemyMaxHpSample}`
    );
    check(
      Boolean(endlessScalingCheck.w9Boss.boss) &&
        endlessScalingCheck.w9Boss.boss.act === 4 &&
        endlessScalingCheck.w9Boss.boss.maxHp >= 14000,
      `Expected Endless W9 Boss (Act 4 Solar Scarab rotation) floor-normalized scaled HP >= 14000, got ${JSON.stringify(endlessScalingCheck.w9Boss.boss)}`
    );
    passedChecks += 3;

    // ==================== STAGE 6b: Warp Gate Safe Passage vs Solid Door Crash ====================
    console.log('[e2e] Stage 6b: Warp Gate Safe Passage vs Solid Door Crash Destruction...');
    await page.evaluate(() => window.__STARFORGE__.spawnBossNow(3));
    await page.mouse.move(720, 450);
    await sleep(320);

    // 6b-1. Centered flight through a wide-open 112-deg portal must stay completely safe (no clipping)
    await page.evaluate(() => window.__STARFORGE__.spawnGateNow(-50, 'open'));
    await sleep(1900);
    const gatePassSnap = await page.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(
      gatePassSnap.hp > 0 && gatePassSnap.playerDying === false && gatePassSnap.mode === 'playing',
      `Expected centered flight through open gate to survive cleanly, got hp=${gatePassSnap.hp} dying=${gatePassSnap.playerDying} mode=${gatePassSnap.mode}`
    );

    // 6b-2. Steer to far right (+x into swung-open vault door slab) -> must explode & open defeat dialog
    await page.mouse.move(1400, 450, { steps: 6 });
    await sleep(500);
    await page.evaluate(() => window.__STARFORGE__.spawnGateNow(-30, 'open'));
    await page.waitForFunction(
      () => {
        const s = window.__STARFORGE__.getSnapshot();
        return s.hp === 0 && (s.playerDying || s.dialogs?.resultOpen);
      },
      null,
      { polling: 'raf', timeout: 5000 }
    );
    await sleep(140);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_06b_gate_crash_explosion.png') });
    console.log('[e2e] Saved v4_06b_gate_crash_explosion.png');

    await page.waitForFunction(
      () => document.getElementById('result-dialog')?.hasAttribute('open'),
      null,
      { timeout: 5000 }
    );
    const crashResultInfo = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      subtitle: document.getElementById('result-subtitle')?.textContent?.trim() || '',
      dialogText: document.getElementById('result-dialog')?.innerText || '',
    }));
    check(
      crashResultInfo.snap.dialogs?.resultOpen === true && crashResultInfo.snap.hp === 0,
      `Expected defeat result dialog open after gate crash, got ${JSON.stringify(crashResultInfo.snap)}`
    );
    check(
      crashResultInfo.subtitle.includes('撞击星际跃迁闸门'),
      `Expected gate crash subtitle, got "${crashResultInfo.subtitle}"`
    );
    assertImmersionPurity(crashResultInfo.dialogText, 'gate-crash-result');
    // Endless Result Leaderboard Submission & Hotkey Focus Guard Verification
    const lbSubmitCheckBefore = await page.evaluate(() => ({
      boxHidden: document.getElementById('result-leaderboard-box')?.hidden ?? true,
      snap: window.__STARFORGE__.getSnapshot(),
    }));
    check(
      lbSubmitCheckBefore.boxHidden === false,
      `Expected #result-leaderboard-box visible on Endless result with score >= 100, got hidden=${lbSubmitCheckBefore.boxHidden}`
    );

    const desktopResultMetrics = await page.evaluate(() => {
      const dialog = document.getElementById('result-dialog');
      const shell = dialog?.querySelector('.result-shell');
      const inner = dialog?.querySelector('.result-inner');
      const debrief = dialog?.querySelector('.result-debrief-col');
      const lbBox = document.getElementById('result-leaderboard-box');
      const submitBtn = document.getElementById('result-lb-submit-btn');
      const retryBtn = document.getElementById('result-retry-btn');
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          left: Math.round(r.left),
          right: Math.round(r.right),
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
      };
      const shellCs = shell ? getComputedStyle(shell) : null;
      return {
        isEndlessSubmit: dialog?.classList.contains('is-endless-submit') ?? false,
        isSubmitted: dialog?.classList.contains('is-score-submitted') ?? false,
        shellFilter: shellCs?.filter || '',
        shellClipPath: shellCs?.clipPath || '',
        dialogOverflowY: dialog ? dialog.scrollHeight - dialog.clientHeight : 99,
        shellOverflowY: shell ? shell.scrollHeight - shell.clientHeight : 99,
        innerOverflowY: inner ? inner.scrollHeight - inner.clientHeight : 99,
        debrief: rect(debrief),
        lbBox: rect(lbBox),
        submitBtn: rect(submitBtn),
        retryBtn: rect(retryBtn),
      };
    });
    check(
      desktopResultMetrics.isEndlessSubmit === true &&
        desktopResultMetrics.isSubmitted === false &&
        desktopResultMetrics.shellFilter === 'none' &&
        desktopResultMetrics.shellClipPath === 'none',
      `Expected desktop Endless result in 2-column hero state without dark drop-shadow clip box: ${JSON.stringify(desktopResultMetrics)}`
    );
    check(
      desktopResultMetrics.dialogOverflowY <= 2 &&
        desktopResultMetrics.shellOverflowY <= 2 &&
        desktopResultMetrics.innerOverflowY <= 2 &&
        desktopResultMetrics.debrief &&
        desktopResultMetrics.lbBox &&
        desktopResultMetrics.submitBtn &&
        desktopResultMetrics.retryBtn &&
        desktopResultMetrics.debrief.right <= desktopResultMetrics.lbBox.left + 2 &&
        desktopResultMetrics.lbBox.width > desktopResultMetrics.debrief.width &&
        desktopResultMetrics.submitBtn.height >= 40 &&
        desktopResultMetrics.submitBtn.height > desktopResultMetrics.retryBtn.height &&
        desktopResultMetrics.submitBtn.bottom >= desktopResultMetrics.lbBox.top + desktopResultMetrics.lbBox.height * 0.65,
      `Expected desktop 2-column layout with lowered hero upload CTA & zero overflow: ${JSON.stringify(desktopResultMetrics)}`
    );
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v8_05_endless_result_desktop.png') });
    console.log('[e2e] Saved v8_05_endless_result_desktop.png');

    const mutedBeforeTyping = lbSubmitCheckBefore.snap.audio?.muted;
    const gfxBeforeTyping = lbSubmitCheckBefore.snap.graphicsPreset;
    await page.click('#result-callsign-input');
    await page.keyboard.type('ACE-mgf', { delay: 15 });
    const afterTyping = await page.evaluate(() => ({
      inputVal: document.getElementById('result-callsign-input')?.value || '',
      snap: window.__STARFORGE__.getSnapshot(),
    }));
    check(
      afterTyping.inputVal === 'ACE-mgf' &&
        afterTyping.snap.audio?.muted === mutedBeforeTyping &&
        afterTyping.snap.graphicsPreset === gfxBeforeTyping,
      `Expected typing M/G/F inside callsign input NOT to toggle mute or graphics preset: ${JSON.stringify(afterTyping)}`
    );
    await page.click('#result-lb-submit-btn');
    await page.waitForFunction(() => document.getElementById('result-lb-status')?.classList.contains('is-success'));
    const afterLbSubmit = await page.evaluate(() => ({
      statusText: document.getElementById('result-lb-status')?.textContent?.trim() || '',
      btnDisabled: document.getElementById('result-lb-submit-btn')?.hasAttribute('disabled') ?? false,
      isSubmitted: document.getElementById('result-dialog')?.classList.contains('is-score-submitted') ?? false,
    }));
    check(
      afterLbSubmit.statusText.includes('已登榜') &&
        afterLbSubmit.btnDisabled === true &&
        afterLbSubmit.isSubmitted === true,
      `Expected ranked confirmation after submitting Endless score, got ${JSON.stringify(afterLbSubmit)}`
    );
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v8_06_endless_result_submitted_desktop.png') });
    console.log('[e2e] Saved v8_06_endless_result_submitted_desktop.png');
    passedChecks += 3;
    await page.click('#result-open-lb-btn');
    await page.waitForFunction(() => document.getElementById('leaderboard-dialog')?.hasAttribute('open'));
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () =>
        !document.getElementById('leaderboard-dialog')?.hasAttribute('open') &&
        document.getElementById('result-dialog')?.hasAttribute('open')
    );
    await page.click('#result-retry-btn');
    await page.waitForFunction(
      () => !document.getElementById('result-dialog')?.hasAttribute('open'),
      null,
      { timeout: 5000 }
    );
    await page.mouse.move(720, 450);

    // ==================== STAGE 6c: 30-Enemy 5-Act Biome Roster & Randomized 6-per-Act Verification ====================
    console.log('[e2e] Stage 6c: 30-Enemy 5-Act Biome Roster & Randomized 6-per-Act Showcase...');
    const allSeenBiomeKinds = new Set();
    for (const actNum of [1, 2, 3, 4, 5]) {
      const randomCheck = await page.evaluate((a) => {
        const snap = window.__STARFORGE__.getSnapshot();
        const pool = snap.actEnemyPools[a] || [];
        const drawn = window.__STARFORGE__.sampleActRandomEnemies(a, 12);
        return { pool, drawn };
      }, actNum);
      check(
        randomCheck.pool.length === 6,
        `Expected Act ${actNum} to have exactly 6 biome enemies, got ${randomCheck.pool.length}`
      );
      const poolSet = new Set(randomCheck.pool);
      const drawnUnique = new Set(randomCheck.drawn);
      for (const k of randomCheck.drawn) {
        check(
          poolSet.has(k),
          `Expected Act ${actNum} random enemy "${k}" to belong to Act ${actNum} pool`
        );
      }
      check(
        drawnUnique.size === 6,
        `Expected Act ${actNum} randomized 12-draw shuffle-bag to cover all 6 enemies, got ${drawnUnique.size}`
      );
      for (let idx = 1; idx < randomCheck.drawn.length; idx++) {
        check(
          randomCheck.drawn[idx] !== randomCheck.drawn[idx - 1],
          `Expected Act ${actNum} shuffle-bag to avoid consecutive duplicates at index ${idx}`
        );
      }
      for (const k of randomCheck.pool) allSeenBiomeKinds.add(k);

      await page.evaluate((a) => window.__STARFORGE__.showcaseActEnemies(a), actNum);
      await sleep(320);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const showSnap = await page.evaluate(() => window.__STARFORGE__.getSnapshot());
      check(
        showSnap.act === actNum && showSnap.enemyCount === 6,
        `Expected Act ${actNum} showcase to render all 6 biome enemies, got act=${showSnap.act} count=${showSnap.enemyCount}`
      );
      const showSet = new Set(showSnap.activeEnemyKinds);
      check(
        showSet.size === 6,
        `Expected 6 unique active enemy kinds in Act ${actNum} showcase, got ${JSON.stringify(showSnap.activeEnemyKinds)}`
      );
      const shotName = `v6_act${actNum}_enemies_6.png`;
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, shotName) });
      console.log(`[e2e] Saved ${shotName} (${showSnap.activeEnemyKinds.join(', ')})`);
      passedChecks += 5;
    }
    check(
      allSeenBiomeKinds.size === 30,
      `Expected 30 distinct biome enemies across 5 Acts, got ${allSeenBiomeKinds.size}`
    );
    passedChecks += 1;

    // ==================== STAGE 7: 1280x720 Responsive Bounds Check ====================
    console.log('[e2e] Stage 7: 1280x720 Responsive Bounds & Overlap Checks...');
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.evaluate(() => window.__STARFORGE__.spawnBossNow(4));
    await sleep(350);

    const hudLayout720 = await page.evaluate(() => {
      const box = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        tl: box('.hud-cluster-tl'),
        tc: box('.hud-cluster-tc'),
        boss: box('#boss-hud'),
        bossIntel: box('#boss-hud-intel'),
        legend: box('.hud-controls-legend'),
        br: box('.hud-cluster-br'),
      };
    });
    check(
      hudLayout720.scrollW <= hudLayout720.innerW,
      `Horizontal overflow on HUD at 1280x720: scrollWidth=${hudLayout720.scrollW} > innerWidth=${hudLayout720.innerW}`
    );
    await assertRectFitsViewport(hudLayout720.tl, 1280, 720, 'HUD top-left');
    await assertRectFitsViewport(hudLayout720.tc, 1280, 720, 'HUD top-center');
    await assertRectFitsViewport(hudLayout720.boss, 1280, 720, 'Boss HUD');
    await assertRectFitsViewport(hudLayout720.bossIntel, 1280, 720, 'Boss HUD intel line');
    await assertRectFitsViewport(hudLayout720.legend, 1280, 720, 'HUD legend');
    await assertRectFitsViewport(hudLayout720.br, 1280, 720, 'HUD bottom-right');
    check(!rectsOverlap(hudLayout720.tl, hudLayout720.tc), 'HUD top-left overlaps top-center at 1280x720');
    check(!rectsOverlap(hudLayout720.legend, hudLayout720.br), 'HUD legend overlaps bottom-right skills at 1280x720');
    const hudFpsRect720 = await assertFpsHudVisible(page, 'hud-1280');
    check(!rectsOverlap(hudFpsRect720, hudLayout720.tc), 'HUD #fps-hud overlaps top-center at 1280x720');
    passedChecks += 10;

    // Upgrade dialog responsive check at 1280x720
    await page.evaluate(() => window.__STARFORGE__.forceUpgradeModal());
    await page.waitForFunction(() => document.getElementById('upgrade-dialog')?.hasAttribute('open'));
    const upgRect720 = await page.evaluate(() => {
      const r = document.querySelector('#upgrade-dialog .dialog-shell').getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    });
    await assertRectFitsViewport(upgRect720, 1280, 720, 'Upgrade dialog at 1280x720');
    passedChecks += 1;
    await page.locator('#upgrade-cards-grid .chip-card').first().click();
    await page.waitForFunction(() => !document.getElementById('upgrade-dialog')?.hasAttribute('open'));

    // Hangar responsive check at 1280x720
    await page.click('#hud-pause-btn');
    await page.waitForFunction(() => document.getElementById('pause-dialog')?.hasAttribute('open'));
    await page.click('#pause-dialog button[value="hangar"]');
    await page.waitForFunction(() => !document.getElementById('hangar-ui')?.hidden);
    await sleep(250);

    const hangarLayout720 = await page.evaluate(() => {
      const box = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        leftCol: box('.hangar-left-col'),
        rightCol: box('.hangar-right-col'),
        shipList: box('#hangar-ship-list'),
        blueprintPanel: box('#hangar-blueprint-panel'),
        loreBox: box('#hangar-lore'),
        controlTip: box('#hangar-control-tip'),
        launchBtn: box('#hangar-launch-btn'),
        launchSubDisplay: getComputedStyle(document.getElementById('hangar-launch-sub')).display,
        rightScrollOverflowY:
          (document.querySelector('.hangar-right-col .panel-scroll-inner')?.scrollHeight ?? 0) -
          (document.querySelector('.hangar-right-col .panel-scroll-inner')?.clientHeight ?? 0),
      };
    });
    check(
      hangarLayout720.scrollW <= hangarLayout720.innerW,
      `Horizontal overflow on Hangar at 1280x720: scrollWidth=${hangarLayout720.scrollW} > innerWidth=${hangarLayout720.innerW}`
    );
    await assertRectFitsViewport(hangarLayout720.leftCol, 1280, 720, 'Hangar left col at 1280x720');
    await assertRectFitsViewport(hangarLayout720.rightCol, 1280, 720, 'Hangar right col at 1280x720');
    await assertRectFitsViewport(hangarLayout720.blueprintPanel, 1280, 720, 'Hangar blueprint at 1280x720');
    await assertRectFitsViewport(hangarLayout720.loreBox, 1280, 720, 'Hangar lore at 1280x720');
    await assertRectFitsViewport(hangarLayout720.controlTip, 1280, 720, 'Hangar mouse control tip at 1280x720');
    await assertRectFitsViewport(hangarLayout720.launchBtn, 1280, 720, 'Hangar launch button at 1280x720');
    check(
      hangarLayout720.controlTip.bottom <= hangarLayout720.launchBtn.top + 1,
      `Expected #hangar-control-tip above #hangar-launch-btn at 1280x720, got tip=${JSON.stringify(hangarLayout720.controlTip)} btn=${JSON.stringify(hangarLayout720.launchBtn)}`
    );
    check(
      hangarLayout720.rightScrollOverflowY <= 2,
      `Expected zero vertical scroll overflow in right Hangar col at 1280x720, got ${hangarLayout720.rightScrollOverflowY}px`
    );
    check(
      !rectsOverlap(hangarLayout720.leftCol, hangarLayout720.rightCol),
      'Hangar left and right columns overlap at 1280x720'
    );
    check(
      !rectsOverlap(hangarLayout720.shipList, hangarLayout720.blueprintPanel),
      'Hangar ship list overlaps blueprint panel at 1280x720'
    );
    const hangarFpsRect720 = await assertFpsHudVisible(page, 'hangar-1280');
    const hangarMuteRect720 = await page.evaluate(() => {
      const r = document.getElementById('hangar-mute-btn')?.getBoundingClientRect();
      return r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null;
    });
    check(
      Boolean(hangarMuteRect720) && !rectsOverlap(hangarFpsRect720, hangarMuteRect720),
      'Hangar #fps-hud overlaps #hangar-mute-btn at 1280x720'
    );
    const hangarTrophy720 = await page.evaluate(() => {
      const t = document.getElementById('hangar-trophy-btn')?.getBoundingClientRect();
      const lb = document.getElementById('hangar-leaderboard-btn')?.getBoundingClientRect();
      const c = document.querySelector('.topbar-center-crest')?.getBoundingClientRect();
      const chip = document.querySelector('.topbar-telemetry-chip')?.getBoundingClientRect();
      const box = (r) =>
        r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null;
      return { trophy: box(t), lb: box(lb), crest: box(c), chip: box(chip) };
    });
    check(
      Boolean(hangarTrophy720.trophy) && hangarTrophy720.trophy.width > 80,
      'Expected #hangar-trophy-btn visible at 1280x720'
    );
    check(
      Boolean(hangarTrophy720.lb) && hangarTrophy720.lb.width >= 32,
      `Expected #hangar-leaderboard-btn visible at 1280x720, got ${JSON.stringify(hangarTrophy720.lb)}`
    );
    check(
      !rectsOverlap(hangarTrophy720.trophy, hangarTrophy720.crest) &&
        !rectsOverlap(hangarTrophy720.lb, hangarTrophy720.crest),
      `Hangar left topbar buttons overlap center crest at 1280x720: ${JSON.stringify(hangarTrophy720)}`
    );
    check(
      !rectsOverlap(hangarTrophy720.trophy, hangarTrophy720.chip) &&
        !rectsOverlap(hangarTrophy720.trophy, hangarTrophy720.lb),
      `Hangar topbar left items overlap each other at 1280x720: ${JSON.stringify(hangarTrophy720)}`
    );
    passedChecks += 12;

    // 4K UHD (3840x2160) Hardware Detection & 5-Tier Manual Resolution Switching Checks
    console.log('[e2e] Stage 7b: 4K UHD (3840x2160) Hardware Detection & Manual Resolution Picker...');
    await page.setViewportSize({ width: 3840, height: 2160 });
    await sleep(240);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const snap4kAuto = await page.evaluate(() => window.__STARFORGE__.getSnapshot());
    const px4kAuto = snap4kAuto.internalWidth * snap4kAuto.internalHeight;
    console.log(
      `[e2e] 4K auto buffer=${snap4kAuto.internalWidth}x${snap4kAuto.internalHeight} (${px4kAuto} px, dpr=${snap4kAuto.renderPixelRatio}, tier=${snap4kAuto.hardware.tier}, gpu="${snap4kAuto.hardware.gpuName}", fps=${snap4kAuto.fps})`
    );
    check(snap4kAuto.graphicsPreset === 'auto', `Expected initial graphicsPreset=auto, got ${snap4kAuto.graphicsPreset}`);
    check(
      Boolean(snap4kAuto.hardware) &&
        typeof snap4kAuto.hardware.gpuName === 'string' &&
        snap4kAuto.hardware.gpuName.length > 0 &&
        snap4kAuto.hardware.cpuCores >= 1 &&
        snap4kAuto.hardware.isHighDpi4k === true &&
        ['low', 'mid', 'high'].includes(snap4kAuto.hardware.tier) &&
        ['720p', '1080p', '1440p'].includes(snap4kAuto.hardware.recommendedPreset),
      `Invalid 4K hardware profile: ${JSON.stringify(snap4kAuto.hardware)}`
    );
    check(
      px4kAuto > 0 && px4kAuto <= Math.round(snap4kAuto.hardware.autoPixelBudget * 1.1),
      `Expected 4K auto internal pixel budget <= ${Math.round(snap4kAuto.hardware.autoPixelBudget * 1.1)}, got ${snap4kAuto.internalWidth}x${snap4kAuto.internalHeight}=${px4kAuto}`
    );
    const fpsRect4k = await assertFpsHudVisible(page, 'hangar-4k-auto');
    const muteRect4k = await page.evaluate(() => {
      const r = document.getElementById('hangar-mute-btn')?.getBoundingClientRect();
      return r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null;
    });
    check(Boolean(muteRect4k) && !rectsOverlap(fpsRect4k, muteRect4k), 'Hangar #fps-hud overlaps #hangar-mute-btn at 3840x2160');

    // Open picker panel at 4K & test manual 720p -> 1080p -> 1440p -> native buttons, then KeyG -> auto
    await page.click('#fps-hud-btn');
    await sleep(140);
    const openAt4k = await page.evaluate(() => !document.getElementById('gfx-popover-panel')?.hidden);
    check(openAt4k === true, 'Expected #gfx-popover-panel open at 3840x2160');

    const manualTargets = [
      { preset: '720p', w: 1280, h: 720, modeSub: '720P' },
      { preset: '1080p', w: 1920, h: 1080, modeSub: '1080P' },
      { preset: '1440p', w: 2560, h: 1440, modeSub: '2K' },
      { preset: 'native', w: 3840, h: 2160, modeSub: '4K原生' },
    ];
    for (const target of manualTargets) {
      await page.click(`[data-gfx-preset="${target.preset}"]`);
      await sleep(140);
      const resState = await page.evaluate((p) => ({
        snap: window.__STARFORGE__.getSnapshot(),
        mode: document.getElementById('fps-hud-mode')?.textContent?.trim() || '',
        pressed: document.querySelector(`[data-gfx-preset="${p}"]`)?.getAttribute('aria-pressed') || '',
      }), target.preset);
      check(resState.snap.graphicsPreset === target.preset, `Expected preset=${target.preset}, got ${resState.snap.graphicsPreset}`);
      check(
        resState.snap.internalWidth === target.w && resState.snap.internalHeight === target.h,
        `Expected 4K ${target.preset} buffer ${target.w}x${target.h}, got ${resState.snap.internalWidth}x${resState.snap.internalHeight}`
      );
      check(resState.mode.includes(target.modeSub), `Expected #fps-hud-mode to contain ${target.modeSub}, got "${resState.mode}"`);
      check(resState.pressed === 'true', `Expected [data-gfx-preset="${target.preset}"] aria-pressed="true", got "${resState.pressed}"`);
    }

    // KeyG cycles native -> auto
    await page.keyboard.press('KeyG');
    await sleep(160);
    const snap4kBackAuto = await page.evaluate(() => ({
      snap: window.__STARFORGE__.getSnapshot(),
      mode: document.getElementById('fps-hud-mode')?.textContent?.trim() || '',
    }));
    check(snap4kBackAuto.snap.graphicsPreset === 'auto', `Expected preset=auto after KeyG, got ${snap4kBackAuto.snap.graphicsPreset}`);
    check(snap4kBackAuto.mode.includes('自动'), `Expected #fps-hud-mode to show 自动, got "${snap4kBackAuto.mode}"`);
    await page.keyboard.press('Escape');
    await sleep(120);
    const closedAt4k = await page.evaluate(() => document.getElementById('gfx-popover-panel')?.hidden === true);
    check(closedAt4k === true, 'Expected #gfx-popover-panel closed after Escape at 4K');
    passedChecks += 24;

    await page.setViewportSize({ width: 1440, height: 900 });
    await sleep(120);

    // ==================== STAGE 7c: PS5-Style 20-Trophy System, Real-Time Broadcast & Dedup ====================
    console.log('[e2e] Stage 7c: PS5-Style 20-Trophy System, Live Broadcast, Dedup & Gallery...');
    await page.evaluate(() => {
      window.__STARFORGE__.resetTrophiesForQa();
      window.__STARFORGE__.startSortie('arcade');
    });
    await sleep(360);

    // 1. Trigger a real-time bronze trophy unlock during active combat -> must immediately pop toast
    const firstUnlock = await page.evaluate(() => window.__STARFORGE__.unlockTrophyForQa('first_blood'));
    check(firstUnlock === true, 'Expected first unlock of first_blood to return true');
    await sleep(220);

    const toastAfterFirst = await page.evaluate(() => {
      const toastEl = document.getElementById('trophy-toast');
      const rect = toastEl?.getBoundingClientRect();
      const telRect = document.querySelector('.hud-top-telemetry')?.getBoundingClientRect();
      return {
        snap: window.__STARFORGE__.getSnapshot(),
        title: document.getElementById('trophy-toast-title')?.textContent?.trim() || '',
        kicker: document.getElementById('trophy-toast-kicker')?.textContent?.trim() || '',
        toastText: toastEl?.innerText || '',
        rect: rect
          ? {
              left: Math.round(rect.left),
              top: Math.round(rect.top),
              right: Math.round(rect.right),
              bottom: Math.round(rect.bottom),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              centerX: Math.round(rect.left + rect.width / 2),
            }
          : null,
        telBottom: telRect ? Math.round(telRect.bottom) : 0,
        viewportW: window.innerWidth,
        rawStore: localStorage.getItem('starforge_trophies_v1'),
      };
    });
    check(
      toastAfterFirst.snap.trophies.total === 20,
      `Expected exactly 20 trophies configured, got ${toastAfterFirst.snap.trophies.total}`
    );
    check(
      toastAfterFirst.snap.trophies.unlockedCount === 1,
      `Expected unlockedCount=1 after first_blood, got ${toastAfterFirst.snap.trophies.unlockedCount}`
    );
    check(
      toastAfterFirst.snap.trophies.toastVisible === true,
      'Expected real-time PS5 #trophy-toast visible immediately in combat'
    );
    check(
      toastAfterFirst.snap.trophies.broadcastCount === 1 &&
        toastAfterFirst.snap.trophies.lastBroadcastId === 'first_blood',
      `Expected broadcastCount=1 for first_blood, got ${JSON.stringify(toastAfterFirst.snap.trophies)}`
    );
    check(
      toastAfterFirst.title === '初露锋芒',
      `Expected toast title "初露锋芒", got "${toastAfterFirst.title}"`
    );
    check(
      Boolean(toastAfterFirst.rect) &&
        toastAfterFirst.rect.width <= 280 &&
        toastAfterFirst.rect.height <= 64 &&
        Math.abs(toastAfterFirst.rect.centerX - toastAfterFirst.viewportW / 2) <= 4 &&
        toastAfterFirst.rect.top >= toastAfterFirst.telBottom + 4 &&
        !toastAfterFirst.toastText.includes('击坠第 1 架'),
      `Expected compact centered trophy toast below top telemetry without details, got rect=${JSON.stringify(toastAfterFirst.rect)} telBottom=${toastAfterFirst.telBottom}`
    );
    assertImmersionPurity(toastAfterFirst.toastText, 'trophy-toast');
    check(Boolean(toastAfterFirst.rawStore), 'Expected starforge_trophies_v1 persisted in localStorage');
    await assertVisibleImagesLoaded(page, 'trophy-toast-live');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_08_trophy_live_toast.png') });
    console.log('[e2e] Saved v4_08_trophy_live_toast.png');

    // 2. Duplicate unlock MUST return false and MUST NOT re-broadcast or enqueue
    const dupUnlock = await page.evaluate(() => window.__STARFORGE__.unlockTrophyForQa('first_blood'));
    check(dupUnlock === false, 'Expected duplicate unlock of first_blood to return false');
    await sleep(160);
    const afterDup = await page.evaluate(() => window.__STARFORGE__.getSnapshot().trophies);
    check(
      afterDup.broadcastCount === 1 && afterDup.queuedCount === 0 && afterDup.unlockedCount === 1,
      `Duplicate trophy unlock must NOT re-broadcast or enqueue, got ${JSON.stringify(afterDup)}`
    );

    // 3. Unlocking remaining 18 non-platinum trophies MUST auto-award platinum_starforge (20/20, 100%)
    const platCheck = await page.evaluate(() => {
      const rest = [
        'barrel_parry',
        'overdrive_unleash',
        'slipstream_ace',
        'chip_architect',
        'part_breaker',
        'act1_clear',
        'act2_clear',
        'act3_clear',
        'field_medic',
        'combo_master',
        'parry_virtuoso',
        'arsenal_breaker',
        'ace_squadron',
        'century_hunter',
        'act4_victory',
        'untouchable_boss',
        'score_legend',
        'endless_voyager',
      ];
      for (const id of rest) {
        window.__STARFORGE__.unlockTrophyForQa(id);
      }
      // Verify duplicate platinum unlock also does nothing
      const dupPlat = window.__STARFORGE__.unlockTrophyForQa('platinum_starforge');
      return {
        dupPlat,
        trophies: window.__STARFORGE__.getSnapshot().trophies,
      };
    });
    check(platCheck.dupPlat === false, 'Expected duplicate platinum unlock to return false');
    check(
      platCheck.trophies.unlockedCount === 20 &&
        platCheck.trophies.percent === 100 &&
        platCheck.trophies.unlockedIds.includes('platinum_starforge'),
      `Expected automatic Platinum trophy unlock at 20/20 (100%), got ${JSON.stringify(platCheck.trophies)}`
    );

    // 4. Open PS5 Trophy Showcase Gallery Dialog, verify all 20 cards, Codex images, filters & immersion purity
    await page.evaluate(() => window.__STARFORGE__.openTrophyDialog());
    await sleep(280);
    const galleryInfo = await page.evaluate(() => {
      const dlg = document.getElementById('trophy-dialog');
      const cards = Array.from(document.querySelectorAll('#trophy-cards-grid .trophy-card'));
      return {
        open: dlg?.hasAttribute('open') ?? false,
        cardCount: cards.length,
        pctText: document.getElementById('trophy-pct-val')?.textContent?.trim() || '',
        unlockedText: document.getElementById('trophy-unlocked-count')?.textContent?.trim() || '',
        dialogText: dlg?.innerText || '',
        toastSuppressed: window.__STARFORGE__.getSnapshot().trophies.toastVisible === false,
      };
    });
    check(galleryInfo.open === true, 'Expected #trophy-dialog open');
    check(galleryInfo.cardCount === 20, `Expected 20 trophy cards in gallery, got ${galleryInfo.cardCount}`);
    check(galleryInfo.pctText === '100%', `Expected gallery completion 100%, got "${galleryInfo.pctText}"`);
    check(galleryInfo.unlockedText === '20', `Expected unlocked count 20, got "${galleryInfo.unlockedText}"`);
    check(
      galleryInfo.toastSuppressed === true,
      'Expected active trophy toast suppressed while modal #trophy-dialog is open'
    );
    assertImmersionPurity(galleryInfo.dialogText, 'trophy-dialog');
    await assertVisibleImagesLoaded(page, 'trophy-dialog');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'v4_09_trophy_gallery.png') });
    console.log('[e2e] Saved v4_09_trophy_gallery.png');

    // Test tier filter tabs -> verify exact counts AND strictly invariant fixed dialog height + inner cyan frame clearance!
    const galleryBoundsAll = await page.evaluate(() => {
      const shell = document.querySelector('#trophy-dialog .trophy-shell')?.getBoundingClientRect();
      const topBar = document.querySelector('#trophy-dialog .dialog-top-bar')?.getBoundingClientRect();
      const closeX = document.querySelector('#trophy-dialog .dialog-close-x')?.getBoundingClientRect();
      const returnBtn = document.querySelector('#trophy-dialog .trophy-dialog-actions button')?.getBoundingClientRect();
      return {
        shellH: shell ? Math.round(shell.height) : 0,
        topMarginPct: shell && topBar ? +(((topBar.top - shell.top) / shell.height) * 100).toFixed(1) : 0,
        closeRightPct: shell && closeX ? +(((shell.right - closeX.right) / shell.width) * 100).toFixed(1) : 0,
        botMarginPct: shell && returnBtn ? +(((shell.bottom - returnBtn.bottom) / shell.height) * 100).toFixed(1) : 0,
      };
    });
    check(
      galleryBoundsAll.topMarginPct >= 13.5 &&
        galleryBoundsAll.botMarginPct >= 13.5 &&
        galleryBoundsAll.closeRightPct >= 7.5,
      `Expected #trophy-dialog content strictly inside modal_frame_sci_fi inner blue frame (>=13.5% top/bot, >=7.5% sides), got ${JSON.stringify(galleryBoundsAll)}`
    );

    await page.click('.trophy-filter-btn[data-trophy-filter="gold"]');
    await sleep(120);
    const goldState = await page.evaluate(() => ({
      count: document.querySelectorAll('#trophy-cards-grid .trophy-card').length,
      shellH: Math.round(document.querySelector('#trophy-dialog .trophy-shell')?.getBoundingClientRect().height || 0),
    }));
    check(goldState.count === 3, `Expected 3 gold trophy cards under gold filter, got ${goldState.count}`);
    check(
      Math.abs(goldState.shellH - galleryBoundsAll.shellH) <= 1,
      `Expected fixed trophy dialog height across filters (all=${galleryBoundsAll.shellH}px, gold=${goldState.shellH}px)`
    );

    await page.click('.trophy-filter-btn[data-trophy-filter="locked"]');
    await sleep(120);
    const lockedState = await page.evaluate(() => ({
      count: document.querySelectorAll('#trophy-cards-grid .trophy-card').length,
      shellH: Math.round(document.querySelector('#trophy-dialog .trophy-shell')?.getBoundingClientRect().height || 0),
    }));
    check(lockedState.count === 0, `Expected 0 locked cards at 20/20 unlocked, got ${lockedState.count}`);
    check(
      Math.abs(lockedState.shellH - galleryBoundsAll.shellH) <= 1,
      `Expected fixed trophy dialog height even on empty filter (all=${galleryBoundsAll.shellH}px, locked=${lockedState.shellH}px)`
    );
    await page.keyboard.press('Escape');
    await sleep(180);
    const trophyClosed = await page.evaluate(() => !document.getElementById('trophy-dialog')?.hasAttribute('open'));
    check(trophyClosed === true, 'Expected #trophy-dialog closed on Escape');
    passedChecks += 23;

    // Close desktop context cleanly before spinning up mobile WebGL context for Stage 7d
    await context.close();

    // ==================== STAGE 7d: Mobile Portrait Guard, Landscape Layout & Multi-Touch ====================
    console.log('[e2e] Stage 7d: Mobile Portrait Guidance, Landscape Controls & Multi-Touch...');
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    await installMockTelemetryApi(mobileContext, trackedEvents, leaderboardStore);
    const mPage = await mobileContext.newPage();
    mPage.on('response', (res) => {
      if (res.status() >= 400) {
        httpErrors.push({ status: res.status(), url: res.url() });
      }
    });
    mPage.on('pageerror', (err) => {
      pageErrors.push(err?.stack || err?.message || String(err));
    });
    mPage.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    await mPage.goto(PREVIEW_URL, { waitUntil: 'domcontentloaded' });
    await mPage.waitForFunction(
      () =>
        Boolean(window.__STARFORGE__) &&
        document.getElementById('boot-enter-btn')?.getAttribute('disabled') === null,
      undefined,
      { timeout: 120000 }
    );
    await sleep(220);

    const portraitCheck = await mPage.evaluate(() => {
      const guard = document.getElementById('portrait-guard');
      const btn = document.getElementById('portrait-rotate-btn');
      const r = btn?.getBoundingClientRect();
      return {
        isMobile: document.body.dataset.mobile,
        isTouch: document.body.dataset.touch,
        orientation: document.body.dataset.orientation,
        guardHidden: guard?.hidden ?? true,
        snap: window.__STARFORGE__.getSnapshot(),
        btnRect: r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null,
      };
    });
    check(portraitCheck.isMobile === 'true', `Expected mobile dataset.mobile="true", got ${portraitCheck.isMobile}`);
    check(portraitCheck.isTouch === 'true', `Expected mobile dataset.touch="true", got ${portraitCheck.isTouch}`);
    check(
      portraitCheck.orientation === 'portrait' && portraitCheck.guardHidden === false && portraitCheck.snap.portraitLocked === true,
      `Expected #portrait-guard active in portrait 390x844: ${JSON.stringify(portraitCheck)}`
    );
    await assertRectFitsViewport(portraitCheck.btnRect, 390, 844, 'Mobile portrait rotate CTA button');
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v7_mobile_01_portrait_guard.png') });
    console.log('[e2e] Saved v7_mobile_01_portrait_guard.png');

    // Rotate viewport to landscape 844x390 -> portrait guard must dismiss automatically & show mobile Bootloader cleanly
    await mPage.setViewportSize({ width: 844, height: 390 });
    await sleep(260);
    await mPage.evaluate(() => {
      const log = document.getElementById('boot-log');
      if (log) log.scrollTop = log.scrollHeight;
    });
    await mPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const mobileBoot = await mPage.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        bootHidden: document.getElementById('boot-screen')?.hidden ?? true,
        guardHidden: document.getElementById('portrait-guard')?.hidden ?? false,
        consoleBox: box(document.querySelector('.boot-console')),
        logo: box(document.querySelector('.boot-logo')),
        logBox: box(document.getElementById('boot-log')),
        enterBtn: box(document.getElementById('boot-enter-btn')),
      };
    });
    check(mobileBoot.bootHidden === false, 'Expected #boot-screen still open before clicking enter');
    check(mobileBoot.guardHidden === true, 'Expected #portrait-guard dismissed on landscape bootloader');
    check(
      mobileBoot.consoleBox &&
        mobileBoot.consoleBox.height >= 340 &&
        mobileBoot.consoleBox.top >= 0 &&
        mobileBoot.consoleBox.bottom <= 390 &&
        mobileBoot.logo &&
        mobileBoot.enterBtn &&
        mobileBoot.logBox &&
        mobileBoot.logo.top >= mobileBoot.consoleBox.top + mobileBoot.consoleBox.height * 0.135 &&
        mobileBoot.enterBtn.bottom <= mobileBoot.consoleBox.bottom - mobileBoot.consoleBox.height * 0.135 &&
        mobileBoot.logBox.left >= mobileBoot.consoleBox.left + mobileBoot.consoleBox.width * 0.075 &&
        mobileBoot.logBox.right <= mobileBoot.consoleBox.right - mobileBoot.consoleBox.width * 0.075,
      `Expected taller mobile landscape bootloader (${Math.round(mobileBoot.consoleBox?.height || 0)}px) strictly inside modal_frame_sci_fi cyan border: ${JSON.stringify(mobileBoot)}`
    );
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v7_mobile_01b_landscape_bootloader.png') });
    console.log('[e2e] Saved v7_mobile_01b_landscape_bootloader.png');

    await mPage.evaluate(() => window.__STARFORGE__.selectShip(0));
    await sleep(320);

    const mobileHangar = await mPage.evaluate(() => {
      const guard = document.getElementById('portrait-guard');
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const ships = Array.from(document.querySelectorAll('#hangar-ship-list .hangar-ship-card')).map((c) => box(c));
      const leftInner = document.querySelector('.hangar-left-col .panel-scroll-inner');
      const rightInner = document.querySelector('.hangar-right-col .panel-scroll-inner');
      return {
        orientation: document.body.dataset.orientation,
        guardHidden: guard?.hidden ?? false,
        portraitLocked: window.__STARFORGE__.getSnapshot().portraitLocked,
        leftCol: box(document.querySelector('.hangar-left-col')),
        rightCol: box(document.querySelector('.hangar-right-col')),
        leftTitle: box(document.querySelector('.hangar-left-col .panel-header h2')),
        rightCode: box(document.getElementById('hangar-ship-code')),
        launchBtn: box(document.getElementById('hangar-launch-btn')),
        launchSubDisplay: getComputedStyle(document.getElementById('hangar-launch-sub')).display,
        modeDock: box(document.getElementById('hangar-mode-selector')),
        modeDockBadgeDisplay: getComputedStyle(document.querySelector('#hangar-mode-arcade .mode-dock-badge')).display,
        modeDockCodeDisplay: getComputedStyle(document.querySelector('#hangar-mode-arcade .mode-dock-code')).display,
        modeDockDescDisplay: getComputedStyle(document.querySelector('#hangar-mode-arcade .mode-dock-desc')).display,
        leftScrollOverflowY: leftInner ? leftInner.scrollHeight - leftInner.clientHeight : 0,
        rightScrollOverflowY: rightInner ? rightInner.scrollHeight - rightInner.clientHeight : 0,
        fpsDisplay: getComputedStyle(document.getElementById('fps-hud')).display,
        shipCount: ships.length,
        ships,
        snap: window.__STARFORGE__.getSnapshot(),
      };
    });
    check(
      mobileHangar.orientation === 'landscape' && mobileHangar.guardHidden === true && mobileHangar.portraitLocked === false,
      `Expected #portrait-guard dismissed in landscape 844x390: ${JSON.stringify(mobileHangar)}`
    );
    check(mobileHangar.fpsDisplay === 'none', `Expected #fps-hud hidden on mobile, got display=${mobileHangar.fpsDisplay}`);
    check(mobileHangar.shipCount === 4, `Expected 4 ship cards in mobile hangar, got ${mobileHangar.shipCount}`);
    check(
      mobileHangar.leftCol &&
        mobileHangar.leftTitle &&
        mobileHangar.leftTitle.top >= mobileHangar.leftCol.top + mobileHangar.leftCol.height * 0.105 &&
        mobileHangar.leftTitle.left >= mobileHangar.leftCol.left + mobileHangar.leftCol.width * 0.13,
      `Expected left hangar heading inside panel_frame_tall top chamfer clearance: col=${JSON.stringify(mobileHangar.leftCol)} title=${JSON.stringify(mobileHangar.leftTitle)}`
    );
    check(
      mobileHangar.rightCol &&
        mobileHangar.rightCode &&
        mobileHangar.rightCode.top >= mobileHangar.rightCol.top + mobileHangar.rightCol.height * 0.105 &&
        mobileHangar.rightCode.right <= mobileHangar.rightCol.right - mobileHangar.rightCol.width * 0.13,
      `Expected right hangar X-01 badge inside panel_frame_tall top-right chamfer clearance: col=${JSON.stringify(mobileHangar.rightCol)} code=${JSON.stringify(mobileHangar.rightCode)}`
    );
    check(
      mobileHangar.rightCol &&
        mobileHangar.launchBtn &&
        mobileHangar.launchBtn.bottom <= mobileHangar.rightCol.bottom - mobileHangar.rightCol.height * 0.075,
      `Expected #hangar-launch-btn inside bottom frame margin: col=${JSON.stringify(mobileHangar.rightCol)} btn=${JSON.stringify(mobileHangar.launchBtn)}`
    );
    check(
      mobileHangar.leftScrollOverflowY <= 2 && mobileHangar.rightScrollOverflowY <= 2,
      `Expected zero vertical scroll overflow in mobile hangar panels, got left=${mobileHangar.leftScrollOverflowY}px right=${mobileHangar.rightScrollOverflowY}px`
    );
    await assertRectFitsViewport(mobileHangar.launchBtn, 844, 390, 'Mobile landscape launch button');
    await assertRectFitsViewport(mobileHangar.modeDock, 844, 390, 'Mobile landscape mode dock');
    for (let i = 0; i < mobileHangar.ships.length; i++) {
      await assertRectFitsViewport(mobileHangar.ships[i], 844, 390, `Mobile ship card #${i + 1}`);
    }
    check(
      mobileHangar.launchSubDisplay === 'none',
      `Expected #hangar-launch-sub hidden on mobile, got display=${mobileHangar.launchSubDisplay}`
    );
    check(
      mobileHangar.modeDockBadgeDisplay !== 'none' &&
        mobileHangar.modeDockCodeDisplay === 'none' &&
        mobileHangar.modeDockDescDisplay === 'none',
      `Expected mobile mode dock badges visible while code/desc stay hidden: badge=${mobileHangar.modeDockBadgeDisplay} code=${mobileHangar.modeDockCodeDisplay} desc=${mobileHangar.modeDockDescDisplay}`
    );
    check(
      !rectsOverlap(mobileHangar.launchBtn, mobileHangar.modeDock) &&
        !rectsOverlap(mobileHangar.leftCol, mobileHangar.modeDock) &&
        !rectsOverlap(mobileHangar.rightCol, mobileHangar.modeDock),
      `Expected mobile launch button and side panels not to overlap mode dock: ${JSON.stringify({ leftCol: mobileHangar.leftCol, modeDock: mobileHangar.modeDock, rightCol: mobileHangar.rightCol })}`
    );
    await mPage.waitForFunction(
      () => document.getElementById('hangar-online-text')?.textContent?.includes('在线 7 人'),
      null,
      { timeout: 5000 }
    );
    const mobileTopbarPresence = await mPage.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        onlineText: document.getElementById('hangar-online-text')?.textContent?.trim() || '',
        onlinePill: box(document.querySelector('.topbar-telemetry-chip')),
        trophyBtn: box(document.getElementById('hangar-trophy-btn')),
        lbBtn: box(document.getElementById('hangar-leaderboard-btn')),
        crest: box(document.querySelector('.topbar-center-crest')),
      };
    });
    check(
      mobileTopbarPresence.onlineText === '在线 7 人' &&
        Boolean(mobileTopbarPresence.onlinePill) &&
        mobileTopbarPresence.onlinePill.width > 40 &&
        Boolean(mobileTopbarPresence.lbBtn) &&
        mobileTopbarPresence.lbBtn.width >= 30,
      `Expected mobile Hangar online badge & leaderboard button visible: ${JSON.stringify(mobileTopbarPresence)}`
    );
    check(
      !rectsOverlap(mobileTopbarPresence.lbBtn, mobileTopbarPresence.crest) &&
        !rectsOverlap(mobileTopbarPresence.lbBtn, mobileTopbarPresence.trophyBtn) &&
        !rectsOverlap(mobileTopbarPresence.onlinePill, mobileTopbarPresence.crest),
      `Expected mobile topbar left items zero overlap with crest: ${JSON.stringify(mobileTopbarPresence)}`
    );
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v7_mobile_02_landscape_hangar.png') });
    console.log('[e2e] Saved v7_mobile_02_landscape_hangar.png');

    // Verify ship selection exclusivity (no blue border bleed on unselected/selected cards, zero focus outline on touch)
    await mPage.locator('#hangar-ship-list .hangar-ship-card').nth(1).tap();
    await sleep(160);
    await mPage.locator('#hangar-ship-list .hangar-ship-card').nth(2).tap();
    await sleep(220);
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v7_mobile_02b_hangar_select.png') });
    console.log('[e2e] Saved v7_mobile_02b_hangar_select.png');
    const mobileShipStates = await mPage.evaluate(() =>
      Array.from(document.querySelectorAll('#hangar-ship-list .hangar-ship-card')).map((el) => {
        const base = el.querySelector('.slot-frame-base');
        const active = el.querySelector('.slot-frame-active');
        const spot = el.querySelector(':scope > .ui-spotlight');
        return {
          selected: el.classList.contains('is-selected'),
          baseOpacity: base ? parseFloat(getComputedStyle(base).opacity) : -1,
          baseFilter: base ? getComputedStyle(base).filter : '',
          activeOpacity: active ? parseFloat(getComputedStyle(active).opacity) : -1,
          spotlightDisplay: spot ? getComputedStyle(spot).display : 'missing',
          outlineStyle: getComputedStyle(el).outlineStyle,
        };
      })
    );
    check(
      mobileShipStates.length === 4 && mobileShipStates[2].selected === true,
      `Expected only ship index 2 selected, got ${JSON.stringify(mobileShipStates)}`
    );
    check(
      mobileShipStates[2].baseOpacity === 0 && mobileShipStates[2].activeOpacity === 1,
      `Expected selected ship card to hide blue base frame and show full amber active frame: ${JSON.stringify(mobileShipStates[2])}`
    );
    for (const [idx, st] of mobileShipStates.entries()) {
      check(
        st.spotlightDisplay === 'none',
        `Expected .hangar-ship-card > .ui-spotlight hidden (zero blue phantom box) on card #${idx}, got ${st.spotlightDisplay}`
      );
      check(
        st.outlineStyle === 'none',
        `Expected zero focus outline on mobile ship card #${idx}, got ${st.outlineStyle}`
      );
      if (idx !== 2) {
        check(
          st.selected === false &&
            st.activeOpacity === 0 &&
            st.baseOpacity < 0.7 &&
            st.baseFilter.includes('grayscale'),
          `Expected unselected ship card #${idx} grayscale standby without blue/amber active highlight: ${JSON.stringify(st)}`
        );
      }
    }

    // Verify mobile landscape Pilot Guide dialog (#guide-dialog): zero outer scroll, starts at scrollTop=0, touch copy only, safe closeX
    await mPage.click('#hangar-guide-btn');
    await mPage.waitForFunction(() => document.getElementById('guide-dialog')?.hasAttribute('open'));
    await sleep(220);
    const mobileGuide = await mPage.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const dialog = document.getElementById('guide-dialog');
      const shell = dialog?.querySelector('.guide-shell');
      const inner = shell?.querySelector('.dialog-inner');
      const panelControls = document.getElementById('guide-panel-controls');
      const actions = shell?.querySelector('.dialog-actions');
      return {
        dialogOverflowY: dialog ? dialog.scrollHeight - dialog.clientHeight : 0,
        shellOverflowY: shell ? shell.scrollHeight - shell.clientHeight : 0,
        dialogScrollTop: dialog ? dialog.scrollTop : -1,
        shellScrollTop: shell ? shell.scrollTop : -1,
        innerScrollTop: inner ? inner.scrollTop : -1,
        panelScrollTop: panelControls ? panelControls.scrollTop : -1,
        shell: box(shell),
        closeX: box(shell?.querySelector('.dialog-close-x')),
        actionsDisplay: actions ? getComputedStyle(actions).display : '',
        controlsText: panelControls?.innerText?.trim() || '',
      };
    });
    check(
      mobileGuide.dialogOverflowY <= 2 && mobileGuide.shellOverflowY <= 2,
      `Expected ZERO outer scrollbar on mobile #guide-dialog / .guide-shell, got dialog=${mobileGuide.dialogOverflowY}px shell=${mobileGuide.shellOverflowY}px`
    );
    check(
      mobileGuide.dialogScrollTop === 0 &&
        mobileGuide.shellScrollTop === 0 &&
        mobileGuide.innerScrollTop === 0 &&
        mobileGuide.panelScrollTop === 0,
      `Expected mobile #guide-dialog anchored at scrollTop=0 on open, got ${JSON.stringify(mobileGuide)}`
    );
    check(
      mobileGuide.controlsText.includes('单指') &&
        mobileGuide.controlsText.includes('翻滚按钮') &&
        !/WASD|鼠标|SHIFT|SPACE|方向键/.test(mobileGuide.controlsText),
      `Expected mobile #guide-panel-controls to show touch guidance without PC keys, got "${mobileGuide.controlsText}"`
    );
    check(
      mobileGuide.actionsDisplay === 'none',
      `Expected redundant bottom .dialog-actions hidden on mobile Guide dialog, got ${mobileGuide.actionsDisplay}`
    );
    check(
      mobileGuide.shell &&
        mobileGuide.closeX &&
        mobileGuide.closeX.right <= mobileGuide.shell.right - mobileGuide.shell.width * 0.1,
      `Expected mobile Guide close button inward (>=10% from right edge) away from corner bevel: ${JSON.stringify(mobileGuide)}`
    );
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v7_mobile_08_landscape_guide.png') });
    console.log('[e2e] Saved v7_mobile_08_landscape_guide.png');
    await mPage.click('#guide-dialog .dialog-close-x');
    await mPage.waitForFunction(() => !document.getElementById('guide-dialog')?.hasAttribute('open'));
    await sleep(160);

    // Verify mobile landscape Trophy gallery has generous scrollable card list height (>= 150px)
    await mPage.click('#hangar-trophy-btn');
    await mPage.waitForFunction(() => document.getElementById('trophy-dialog')?.hasAttribute('open'));
    await sleep(220);
    const mobileTrophy = await mPage.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const shell = document.querySelector('#trophy-dialog .trophy-shell');
      const actions = shell?.querySelector('.trophy-dialog-actions');
      return {
        shell: box(shell),
        header: box(shell?.querySelector('.dialog-top-bar')),
        grid: box(document.getElementById('trophy-cards-grid')),
        actionsDisplay: actions ? getComputedStyle(actions).display : '',
      };
    });
    check(mobileTrophy.actionsDisplay === 'none', `Expected redundant .trophy-dialog-actions hidden on mobile, got ${mobileTrophy.actionsDisplay}`);
    check(
      mobileTrophy.grid && mobileTrophy.grid.height >= 150,
      `Expected mobile #trophy-cards-grid visible height >= 150px, got ${JSON.stringify(mobileTrophy.grid)}`
    );
    check(
      mobileTrophy.shell &&
        mobileTrophy.header &&
        mobileTrophy.header.top >= mobileTrophy.shell.top + mobileTrophy.shell.height * 0.12 &&
        mobileTrophy.grid.bottom <= mobileTrophy.shell.bottom - mobileTrophy.shell.height * 0.11,
      `Expected mobile Trophy header & scrollable list strictly inside metallic frame notches: ${JSON.stringify(mobileTrophy)}`
    );
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v7_mobile_07_landscape_trophy.png') });
    console.log('[e2e] Saved v7_mobile_07_landscape_trophy.png');
    await mPage.click('#trophy-dialog .dialog-close-x');
    await mPage.waitForFunction(() => !document.getElementById('trophy-dialog')?.hasAttribute('open'));
    await sleep(160);

    // Verify mobile landscape Global Endless Leaderboard dialog
    await mPage.click('#hangar-leaderboard-btn');
    await mPage.waitForFunction(() => document.getElementById('leaderboard-dialog')?.hasAttribute('open'));
    await mPage.waitForFunction(() => document.querySelectorAll('#lb-list .lb-row').length >= 3);
    await sleep(220);
    const mobileLb = await mPage.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const dialog = document.getElementById('leaderboard-dialog');
      const shell = dialog?.querySelector('.leaderboard-shell');
      const actions = shell?.querySelector('.lb-dialog-actions');
      return {
        dialogOverflowY: dialog ? dialog.scrollHeight - dialog.clientHeight : 0,
        shellOverflowY: shell ? shell.scrollHeight - shell.clientHeight : 0,
        shell: box(shell),
        closeX: box(shell?.querySelector('.dialog-close-x')),
        listWrap: box(document.getElementById('lb-list-wrap')),
        actionsDisplay: actions ? getComputedStyle(actions).display : '',
        rowCount: document.querySelectorAll('#lb-list .lb-row').length,
      };
    });
    check(
      mobileLb.dialogOverflowY <= 2 && mobileLb.shellOverflowY <= 2,
      `Expected zero outer scrollbar on mobile #leaderboard-dialog, got dialog=${mobileLb.dialogOverflowY}px shell=${mobileLb.shellOverflowY}px`
    );
    check(
      mobileLb.actionsDisplay === 'none' && mobileLb.rowCount >= 3 && mobileLb.listWrap && mobileLb.listWrap.height >= 140,
      `Expected mobile leaderboard scrollable list >= 140px with >=3 rows & hidden bottom CTA: ${JSON.stringify(mobileLb)}`
    );
    check(
      mobileLb.shell &&
        mobileLb.closeX &&
        mobileLb.closeX.right <= mobileLb.shell.right - mobileLb.shell.width * 0.1,
      `Expected mobile Leaderboard closeX inward (>=10%): ${JSON.stringify(mobileLb)}`
    );
    await assertVisibleImagesLoaded(mPage, 'leaderboard-mobile');
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v8_02_leaderboard_mobile.png') });
    console.log('[e2e] Saved v8_02_leaderboard_mobile.png');
    await mPage.click('#leaderboard-dialog .dialog-close-x');
    await mPage.waitForFunction(() => !document.getElementById('leaderboard-dialog')?.hasAttribute('open'));
    await sleep(160);

    await mPage.locator('#hangar-ship-list .hangar-ship-card').nth(0).tap();
    await sleep(220);

    // Launch Combat on Mobile & test multi-touch isolation (Finger 1 drag + Finger 2 barrel roll tap)
    await mPage.evaluate(() => window.__STARFORGE__.startSortie('arcade'));
    await sleep(3600);

    const mobileHudInit = await mPage.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const socket = document.querySelector('.hud-badge-socket');
      const socketStyle = socket ? getComputedStyle(socket) : null;
      return {
        tlRect: box(document.getElementById('hud-cluster-tl')),
        badgeRect: box(document.getElementById('hud-ship-badge')),
        nameRect: box(document.getElementById('hud-ship-name')),
        hpFillRect: box(document.getElementById('hud-hp-fill')),
        comboRect: box(document.getElementById('hud-combo-box')),
        shipCodeDisplay: getComputedStyle(document.getElementById('hud-ship-code')).display,
        hpMetaDisplay: getComputedStyle(document.querySelector('.hud-hp-meta')).display,
        socketBorderTop: socketStyle?.borderTopStyle || '',
        socketBgImage: socketStyle?.backgroundImage || '',
        socketBgColor: socketStyle?.backgroundColor || '',
        rollRect: box(document.getElementById('hud-roll-card')),
        ultRect: box(document.getElementById('hud-ult-card')),
        legendDisplay: getComputedStyle(document.getElementById('hud-controls-legend')).display,
      };
    });
    check(mobileHudInit.legendDisplay === 'none', 'Expected keyboard #hud-controls-legend hidden on mobile');
    check(mobileHudInit.shipCodeDisplay === 'none', `Expected #hud-ship-code hidden on combat HUD, got display=${mobileHudInit.shipCodeDisplay}`);
    check(mobileHudInit.hpMetaDisplay === 'none', `Expected .hud-hp-meta hidden on combat HUD, got display=${mobileHudInit.hpMetaDisplay}`);
    check(
      mobileHudInit.socketBorderTop === 'none' &&
        mobileHudInit.socketBgImage === 'none' &&
        mobileHudInit.socketBgColor === 'rgba(0, 0, 0, 0)',
      `Expected frameless .hud-badge-socket with zero border/background, got border=${mobileHudInit.socketBorderTop} bgImg=${mobileHudInit.socketBgImage} bg=${mobileHudInit.socketBgColor}`
    );
    check(
      mobileHudInit.tlRect &&
        mobileHudInit.badgeRect?.width > 0 &&
        mobileHudInit.nameRect?.width > 0 &&
        mobileHudInit.hpFillRect?.height > 0 &&
        mobileHudInit.comboRect?.width > 0 &&
        mobileHudInit.nameRect.right <= mobileHudInit.tlRect.right + 1 &&
        mobileHudInit.comboRect.bottom <= mobileHudInit.tlRect.bottom + 1,
      `Expected icon, ship name, HP bar, and COMBO strictly inside #hud-cluster-tl: ${JSON.stringify(mobileHudInit)}`
    );
    check(
      mobileHudInit.rollRect && Math.abs(mobileHudInit.rollRect.width - mobileHudInit.rollRect.height) <= 4,
      `Expected circular #hud-roll-card on mobile, got ${JSON.stringify(mobileHudInit.rollRect)}`
    );
    check(
      mobileHudInit.ultRect && Math.abs(mobileHudInit.ultRect.width - mobileHudInit.ultRect.height) <= 4,
      `Expected circular #hud-ult-card on mobile, got ${JSON.stringify(mobileHudInit.ultRect)}`
    );
    await assertRectFitsViewport(mobileHudInit.rollRect, 844, 390, 'Mobile circular roll button');
    await assertRectFitsViewport(mobileHudInit.ultRect, 844, 390, 'Mobile circular ult button');

    // Dispatch synthetic PointerEvent('touch') sequence verifying default Virtual Joystick + Finger 2 roll isolation
    await mPage.evaluate(() => {
      const canvas = document.getElementById('game-canvas');
      canvas.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerId: 101,
          pointerType: 'touch',
          clientX: 220,
          clientY: 220,
          bubbles: true,
        })
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          pointerId: 101,
          pointerType: 'touch',
          clientX: 254,
          clientY: 205,
          bubbles: true,
        })
      );
    });
    await sleep(200);
    const afterTouchDrag = await mPage.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(
      afterTouchDrag.touchControlMode === 'joystick',
      `Expected mobile default touchControlMode='joystick', got ${JSON.stringify(afterTouchDrag.touchControlMode)}`
    );
    check(
      afterTouchDrag.playerPos.x > 1.2,
      `Expected default virtual joystick right deflection to steer ship right (playerPos.x > 1.2), got ${JSON.stringify(afterTouchDrag.playerPos)}`
    );

    // While Finger 1 (pointerId 101) is still held down, Finger 2 (pointerId 102) triggers Barrel Roll!
    await mPage.evaluate(() => {
      const rollBtn = document.getElementById('hud-roll-card');
      const r = rollBtn.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      rollBtn.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerId: 102,
          pointerType: 'touch',
          clientX: cx,
          clientY: cy,
          bubbles: true,
        })
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerId: 102,
          pointerType: 'touch',
          clientX: cx,
          clientY: cy,
          bubbles: true,
        })
      );
    });
    await sleep(90);
    const duringRollTouch = await mPage.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(duringRollTouch.rollActive === true, 'Expected touch pointerdown on #hud-roll-card to activate Barrel Roll immediately');
    check(
      duringRollTouch.playerPos.x < 10.5,
      `Expected Finger 2 tapping bottom-right skill NOT to pull ship toward corner, got playerPos.x=${duringRollTouch.playerPos.x}`
    );

    // Reverse Finger 1 full-left while still active & verify steering obeys Finger 1 cleanly, then cancel
    await mPage.evaluate(() => {
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          pointerId: 101,
          pointerType: 'touch',
          clientX: 140,
          clientY: 205,
          bubbles: true,
        })
      );
    });
    await sleep(300);
    const afterDragLeft = await mPage.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(
      afterDragLeft.playerPos.x < duringRollTouch.playerPos.x - 1.5,
      `Expected Finger 1 still active after Finger 2 tap to steer left cleanly: before=${duringRollTouch.playerPos.x}, after=${afterDragLeft.playerPos.x}`
    );
    await mPage.evaluate(() => {
      window.dispatchEvent(
        new PointerEvent('pointercancel', {
          pointerId: 101,
          pointerType: 'touch',
          clientX: 140,
          clientY: 205,
          bubbles: true,
        })
      );
    });
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v7_mobile_03_landscape_combat.png') });
    console.log('[e2e] Saved v7_mobile_03_landscape_combat.png');

    const mobileAct1Canvas = await mPage.locator('#game-canvas').screenshot();
    const mobileAct1Stats = await analyzeFullCanvasPixels(mobileAct1Canvas);
    console.log(`[e2e] Mobile Act 1 full-canvas meanLuma=${mobileAct1Stats.meanLuma.toFixed(2)}`);
    check(
      mobileAct1Stats.meanLuma >= 42,
      `Expected Mobile Act 1 scene luminance matching PC OutputPass brightness (meanLuma >= 42), got ${mobileAct1Stats.meanLuma.toFixed(2)}`
    );

    // Verify anti-long-press / anti-image-download protection on combat HUD & icons
    const touchGuardCheck = await mPage.evaluate(() => {
      const rollCard = document.getElementById('hud-roll-card');
      const ultCard = document.getElementById('hud-ult-card');
      const rollIcon = rollCard?.querySelector('.skill-card-icon');
      const shipBadge = document.getElementById('hud-ship-badge');
      const tlCluster = document.getElementById('hud-cluster-tl');
      const ctxRoll = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      const ctxTl = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      const dragIcon = new Event('dragstart', { bubbles: true, cancelable: true });
      rollCard.dispatchEvent(ctxRoll);
      tlCluster.dispatchEvent(ctxTl);
      rollIcon.dispatchEvent(dragIcon);
      return {
        rollIconPointer: rollIcon ? getComputedStyle(rollIcon).pointerEvents : '',
        rollIconSelect: rollIcon ? getComputedStyle(rollIcon).userSelect : '',
        badgePointer: shipBadge ? getComputedStyle(shipBadge).pointerEvents : '',
        rollTouchAction: rollCard ? getComputedStyle(rollCard).touchAction : '',
        ultTouchAction: ultCard ? getComputedStyle(ultCard).touchAction : '',
        ctxRollPrevented: ctxRoll.defaultPrevented,
        ctxTlPrevented: ctxTl.defaultPrevented,
        dragIconPrevented: dragIcon.defaultPrevented,
      };
    });
    check(
      touchGuardCheck.rollIconPointer === 'none' && touchGuardCheck.badgePointer === 'none',
      `Expected all HUD icons non-hittable for OS image menu (pointerEvents="none"), got ${JSON.stringify(touchGuardCheck)}`
    );
    check(
      touchGuardCheck.rollIconSelect === 'none' &&
        touchGuardCheck.rollTouchAction === 'none' &&
        touchGuardCheck.ultTouchAction === 'none',
      `Expected combat skill buttons userSelect="none" and touchAction="none", got ${JSON.stringify(touchGuardCheck)}`
    );
    check(
      touchGuardCheck.ctxRollPrevented && touchGuardCheck.ctxTlPrevented && touchGuardCheck.dragIconPrevented,
      `Expected global contextmenu and dragstart prevented across HUD elements, got ${JSON.stringify(touchGuardCheck)}`
    );

    // Stress-test top-center telemetry plaque with long Endless Wave label & 7-digit high score
    const telStress = await mPage.evaluate(async () => {
      const actEl = document.getElementById('hud-act-label');
      const scoreEl = document.getElementById('hud-score-value');
      const prevAct = actEl.textContent;
      const prevScore = scoreEl.textContent;
      actEl.textContent = '无尽深空 · WAVE 99';
      scoreEl.textContent = '9,876,543';
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const pill = document.getElementById('mobile-fs-pill');
      const pillVisible = pill && !pill.hidden && getComputedStyle(pill).display !== 'none';
      const result = {
        prevAct,
        prevScore,
        tel: box(document.querySelector('.hud-top-telemetry')),
        act: box(actEl),
        score: box(scoreEl),
        leftStack: box(document.querySelector('.hud-left-stack')),
        rightCluster: box(document.querySelector('.hud-cluster-tr')),
        fsPill: pillVisible ? box(pill) : null,
      };
      return result;
    });
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v7_mobile_03b_highscore_stress.png') });
    console.log('[e2e] Saved v7_mobile_03b_highscore_stress.png');
    await mPage.evaluate(
      ({ prevAct, prevScore }) => {
        document.getElementById('hud-act-label').textContent = prevAct;
        document.getElementById('hud-score-value').textContent = prevScore;
      },
      { prevAct: telStress.prevAct, prevScore: telStress.prevScore }
    );
    check(
      telStress.tel &&
        telStress.act &&
        telStress.score &&
        telStress.act.left >= telStress.tel.left + telStress.tel.width * 0.095 &&
        telStress.act.right <= telStress.tel.right - telStress.tel.width * 0.095 &&
        telStress.score.left >= telStress.tel.left + telStress.tel.width * 0.095 &&
        telStress.score.right <= telStress.tel.right - telStress.tel.width * 0.095 &&
        telStress.act.top >= telStress.tel.top + telStress.tel.height * 0.08 &&
        telStress.score.bottom <= telStress.tel.bottom - telStress.tel.height * 0.08,
      `Expected long Wave + 7-digit high score strictly inside .hud-top-telemetry cavity: ${JSON.stringify(telStress)}`
    );
    check(
      !rectsOverlap(telStress.tel, telStress.leftStack) && !rectsOverlap(telStress.tel, telStress.rightCluster),
      `Expected .hud-top-telemetry zero overlap with left/right HUD clusters: ${JSON.stringify(telStress)}`
    );
    if (telStress.fsPill) {
      check(
        !rectsOverlap(telStress.tel, telStress.fsPill),
        `Expected .hud-top-telemetry above #mobile-fs-pill without overlap: tel=${JSON.stringify(telStress.tel)} pill=${JSON.stringify(telStress.fsPill)}`
      );
    }
    const mobileToastRect = await mPage.evaluate(() => {
      const toast = document.getElementById('trophy-toast');
      if (!toast || !toast.matches(':popover-open')) return null;
      const r = toast.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    });
    if (mobileToastRect) {
      check(
        mobileToastRect.top >= telStress.tel.bottom + 2,
        `Expected mobile #trophy-toast below .hud-top-telemetry without overlap: telBottom=${telStress.tel.bottom}, toast=${JSON.stringify(mobileToastRect)}`
      );
    }

    // Verify 3-column single-screen Upgrade cards in mobile landscape 844x390
    await mPage.evaluate(() => window.__STARFORGE__.forceUpgradeModal());
    await mPage.waitForFunction(() => document.getElementById('upgrade-dialog')?.hasAttribute('open'));
    await sleep(220);
    const mobileUpgrade = await mPage.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('#upgrade-cards-grid .chip-card')).map((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      });
      return {
        hintText: document.getElementById('upgrade-status-hint')?.textContent?.trim() || '',
        cards,
      };
    });
    check(mobileUpgrade.cards.length === 3, `Expected 3 upgrade cards on mobile, got ${mobileUpgrade.cards.length}`);
    check(
      mobileUpgrade.cards[0].left < mobileUpgrade.cards[1].left &&
        mobileUpgrade.cards[1].left < mobileUpgrade.cards[2].left,
      `Expected 3 upgrade cards arranged in single horizontal row on mobile landscape: ${JSON.stringify(mobileUpgrade.cards)}`
    );
    for (let i = 0; i < mobileUpgrade.cards.length; i++) {
      await assertRectFitsViewport(mobileUpgrade.cards[i], 844, 390, `Mobile upgrade card #${i + 1}`);
    }
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v7_mobile_04_landscape_upgrade.png') });
    console.log('[e2e] Saved v7_mobile_04_landscape_upgrade.png');

    // Select upgrade card, verify mobile Pause & Settings zero-scroll safe bounds, then test visibilitychange auto-pause
    await mPage.locator('#upgrade-cards-grid .chip-card').first().click();
    await mPage.waitForFunction(() => !document.getElementById('upgrade-dialog')?.hasAttribute('open'));
    await sleep(180);

    await mPage.click('#hud-pause-btn');
    await mPage.waitForFunction(() => document.getElementById('pause-dialog')?.hasAttribute('open'));
    await sleep(220);
    const mobilePause = await mPage.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const shell = document.querySelector('#pause-dialog .pause-shell');
      const inner = shell?.querySelector('.dialog-inner');
      const buttons = ['resume', 'settings', 'restart', 'hangar'].map((v) => ({
        val: v,
        rect: box(shell?.querySelector(`button[value="${v}"]`)),
      }));
      const keycap = shell?.querySelector('.pause-keycap');
      return {
        shell: box(shell),
        topBar: box(shell?.querySelector('.dialog-top-bar')),
        overflowY: inner ? inner.scrollHeight - inner.clientHeight : 0,
        keycapDisplay: keycap ? getComputedStyle(keycap).display : '',
        buttons,
      };
    });
    check(
      mobilePause.overflowY <= 2,
      `Expected zero vertical scroll overflow in mobile Pause dialog, got ${mobilePause.overflowY}px`
    );
    check(
      mobilePause.keycapDisplay === 'none',
      `Expected ESC .pause-keycap hidden on touch mobile Pause dialog, got ${mobilePause.keycapDisplay}`
    );
    check(
      mobilePause.shell &&
        mobilePause.topBar &&
        mobilePause.topBar.top >= mobilePause.shell.top + mobilePause.shell.height * 0.125,
      `Expected mobile Pause top bar inside modal_frame_sci_fi top cyan notch: ${JSON.stringify(mobilePause)}`
    );
    for (const btn of mobilePause.buttons) {
      check(
        btn.rect &&
          btn.rect.width > 0 &&
          btn.rect.height > 0 &&
          btn.rect.bottom <= mobilePause.shell.bottom - mobilePause.shell.height * 0.125 &&
          btn.rect.left >= mobilePause.shell.left + mobilePause.shell.width * 0.06 &&
          btn.rect.right <= mobilePause.shell.right - mobilePause.shell.width * 0.06,
        `Expected mobile Pause button "${btn.val}" strictly inside metallic frame: shell=${JSON.stringify(mobilePause.shell)} btn=${JSON.stringify(btn.rect)}`
      );
    }
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v7_mobile_05_landscape_pause.png') });
    console.log('[e2e] Saved v7_mobile_05_landscape_pause.png');

    await mPage.click('#pause-dialog button[value="settings"]');
    await mPage.waitForFunction(() => document.getElementById('settings-dialog')?.hasAttribute('open'));
    await sleep(220);
    const mobileSettings = await mPage.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const shell = document.querySelector('#settings-dialog .settings-shell');
      const inner = shell?.querySelector('.dialog-inner');
      const gfxPills = Array.from(shell?.querySelectorAll('.settings-gfx-btn') || []).map((b) => ({
        text: b.textContent?.trim(),
        scrollW: b.scrollWidth,
        clientW: b.clientWidth,
      }));
      const hotkeyStrip = shell?.querySelector('.settings-hotkey-strip');
      const desktopOnlyRow = shell?.querySelector('.settings-row.is-desktop-only');
      const keyHintEl = shell?.querySelector('.settings-sub-label .key-hint-text');
      const cards = Array.from(shell?.querySelectorAll('.settings-card') || []);
      const leftCard = cards[0];
      const maxCardOverflowY = cards.reduce((acc, c) => Math.max(acc, c.scrollHeight - c.clientHeight), 0);
      const sensSlider = document.getElementById('settings-sensitivity-slider');
      const sensValEl = document.getElementById('settings-sensitivity-val');
      const touchModeLabel = document.getElementById('settings-touch-mode-toggle')?.textContent?.trim() || '';
      return {
        shell: box(shell),
        topBar: box(shell?.querySelector('.dialog-top-bar')),
        closeX: box(shell?.querySelector('.dialog-close-x')),
        confirmBtn: box(shell?.querySelector('.dialog-actions button[value="close"]')),
        overflowY: inner ? inner.scrollHeight - inner.clientHeight : 0,
        maxCardOverflowY,
        scrollTop: inner ? inner.scrollTop : -1,
        hotkeyDisplay: hotkeyStrip ? getComputedStyle(hotkeyStrip).display : '',
        desktopRowDisplay: desktopOnlyRow ? getComputedStyle(desktopOnlyRow).display : '',
        gfxKeyHintDisplay: keyHintEl ? getComputedStyle(keyHintEl).display : '',
        hasSensSlider: Boolean(sensSlider),
        leftContainsSensSlider: Boolean(leftCard && sensSlider && leftCard.contains(sensSlider)),
        sensDefaultVal: sensValEl?.textContent?.trim() || '',
        touchModeLabel,
        gfxPills,
      };
    });
    check(
      mobileSettings.overflowY <= 2 && mobileSettings.maxCardOverflowY <= 2 && mobileSettings.scrollTop === 0,
      `Expected zero vertical scroll overflow & scrollTop=0 in mobile Settings dialog, got overflow=${mobileSettings.overflowY}px cardOverflow=${mobileSettings.maxCardOverflowY}px scrollTop=${mobileSettings.scrollTop}`
    );
    check(
      mobileSettings.shell &&
        mobileSettings.topBar &&
        mobileSettings.closeX &&
        mobileSettings.confirmBtn &&
        mobileSettings.topBar.top >= mobileSettings.shell.top + mobileSettings.shell.height * 0.125 &&
        mobileSettings.confirmBtn.bottom <= mobileSettings.shell.bottom - mobileSettings.shell.height * 0.125 &&
        mobileSettings.closeX.right <= mobileSettings.shell.right - mobileSettings.shell.width * 0.1,
      `Expected mobile Settings header, inward close button (>=10%) & confirm button strictly inside modal_frame_sci_fi notches: ${JSON.stringify(mobileSettings)}`
    );
    check(
      mobileSettings.hotkeyDisplay === 'none' &&
        mobileSettings.desktopRowDisplay === 'none' &&
        mobileSettings.gfxKeyHintDisplay === 'none',
      `Expected desktop-only rows/hotkeys/[G] hint hidden on mobile Settings: hotkey=${mobileSettings.hotkeyDisplay} row=${mobileSettings.desktopRowDisplay} keyHint=${mobileSettings.gfxKeyHintDisplay}`
    );
    for (const pill of mobileSettings.gfxPills) {
      check(
        pill.scrollW <= pill.clientW + 1,
        `Expected mobile Settings pill "${pill.text}" zero horizontal clipping: scrollW=${pill.scrollW} clientW=${pill.clientW}`
      );
    }
    check(
      mobileSettings.hasSensSlider &&
        mobileSettings.leftContainsSensSlider &&
        mobileSettings.sensDefaultVal === '100%' &&
        mobileSettings.touchModeLabel === '虚拟摇杆',
      `Expected #settings-sensitivity-slider inside left card & default touch mode 虚拟摇杆, got ${JSON.stringify(mobileSettings)}`
    );
    const sensResult = await mPage.evaluate(() => {
      const slider = document.getElementById('settings-sensitivity-slider');
      if (!slider) return null;
      slider.value = '150';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        valText: document.getElementById('settings-sensitivity-val')?.textContent?.trim() || '',
        snapSens: window.__STARFORGE__.getSnapshot().controlSensitivity,
      };
    });
    check(
      sensResult?.valText === '150%' && sensResult?.snapSens === 1.5,
      `Expected control sensitivity slider to update readout to 150% and snapshot.controlSensitivity=1.5, got ${JSON.stringify(sensResult)}`
    );
    passedChecks += 2;
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v7_mobile_06_landscape_settings.png') });
    console.log('[e2e] Saved v7_mobile_06_landscape_settings.png');

    await mPage.click('#settings-dialog button[value="close"]');
    await mPage.waitForFunction(() => document.getElementById('pause-dialog')?.hasAttribute('open'));
    await mPage.click('#pause-dialog button[value="resume"]');
    await mPage.waitForFunction(() => !document.getElementById('pause-dialog')?.hasAttribute('open'));
    await sleep(160);

    await mPage.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(160);
    const afterBgSnap = await mPage.evaluate(() => window.__STARFORGE__.getSnapshot());
    check(
      afterBgSnap.mode === 'paused' && afterBgSnap.dialogs.pauseOpen === true,
      `Expected visibilitychange hidden to auto-pause combat, got ${JSON.stringify(afterBgSnap.mode)}`
    );

    // Mobile Landscape Endless Defeat Score-Upload Hero Redesign & Layout Verification
    await mPage.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
      window.__STARFORGE__.openEndlessResultForQa(24680, 4, 38, true);
    });
    await mPage.waitForFunction(
      () =>
        document.getElementById('result-dialog')?.hasAttribute('open') &&
        document.getElementById('result-dialog')?.classList.contains('is-endless-submit')
    );
    await sleep(160);

    const mobileResultMetrics = await mPage.evaluate(() => {
      const dialog = document.getElementById('result-dialog');
      const shell = dialog?.querySelector('.result-shell');
      const inner = dialog?.querySelector('.result-inner');
      const header = dialog?.querySelector('.result-header');
      const debrief = dialog?.querySelector('.result-debrief-col');
      const trophyPill = dialog?.querySelector('.result-trophy-pill');
      const lbBox = document.getElementById('result-leaderboard-box');
      const submitBtn = document.getElementById('result-lb-submit-btn');
      const retryBtn = document.getElementById('result-retry-btn');
      const actions = dialog?.querySelector('.dialog-actions');
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          left: Math.round(r.left),
          right: Math.round(r.right),
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
      };
      const shellCs = shell ? getComputedStyle(shell) : null;
      const trophyCs = trophyPill ? getComputedStyle(trophyPill) : null;
      return {
        isEndlessSubmit: dialog?.classList.contains('is-endless-submit') ?? false,
        isSubmitted: dialog?.classList.contains('is-score-submitted') ?? false,
        lbHidden: lbBox?.hidden ?? true,
        shellFilter: shellCs?.filter || '',
        shellClipPath: shellCs?.clipPath || '',
        trophyBorderStyle: trophyCs?.borderTopStyle || '',
        trophyBorderRadius: trophyCs?.borderRadius || '',
        dialogText: dialog?.innerText || '',
        dialogOverflowY: dialog ? dialog.scrollHeight - dialog.clientHeight : 99,
        shellOverflowY: shell ? shell.scrollHeight - shell.clientHeight : 99,
        innerOverflowY: inner ? inner.scrollHeight - inner.clientHeight : 99,
        activeElementId: document.activeElement?.id || '',
        shell: rect(shell),
        header: rect(header),
        debrief: rect(debrief),
        lbBox: rect(lbBox),
        submitBtn: rect(submitBtn),
        retryBtn: rect(retryBtn),
        actions: rect(actions),
      };
    });

    check(
      mobileResultMetrics.isEndlessSubmit === true &&
        mobileResultMetrics.isSubmitted === false &&
        mobileResultMetrics.lbHidden === false &&
        mobileResultMetrics.activeElementId !== 'result-callsign-input' &&
        mobileResultMetrics.shellFilter === 'none' &&
        mobileResultMetrics.shellClipPath === 'none',
      `Expected mobile Endless result open in hero-submit state without keyboard popup or clipped shadow backdrop: ${JSON.stringify(mobileResultMetrics)}`
    );
    check(
      mobileResultMetrics.trophyBorderStyle === 'none' &&
        mobileResultMetrics.trophyBorderRadius === '0px',
      `Expected unlocked trophy item without capsule border/radius: border=${mobileResultMetrics.trophyBorderStyle} radius=${mobileResultMetrics.trophyBorderRadius}`
    );
    check(
      mobileResultMetrics.dialogOverflowY <= 2 &&
        mobileResultMetrics.shellOverflowY <= 2 &&
        mobileResultMetrics.innerOverflowY <= 2,
      `Expected zero scrollbars/overflow on mobile Endless result modal: dialog=${mobileResultMetrics.dialogOverflowY} shell=${mobileResultMetrics.shellOverflowY} inner=${mobileResultMetrics.innerOverflowY}`
    );
    check(
      mobileResultMetrics.shell &&
        mobileResultMetrics.header &&
        mobileResultMetrics.actions &&
        mobileResultMetrics.header.top >= mobileResultMetrics.shell.top + mobileResultMetrics.shell.height * 0.115 &&
        mobileResultMetrics.actions.bottom <= mobileResultMetrics.shell.bottom - mobileResultMetrics.shell.height * 0.115,
      `Expected mobile Endless result header & actions strictly inside modal_frame_sci_fi bevels: ${JSON.stringify(mobileResultMetrics)}`
    );
    check(
      mobileResultMetrics.debrief &&
        mobileResultMetrics.lbBox &&
        mobileResultMetrics.debrief.right <= mobileResultMetrics.lbBox.left + 2 &&
        mobileResultMetrics.header.bottom <= mobileResultMetrics.debrief.top + 2 &&
        mobileResultMetrics.lbBox.bottom <= mobileResultMetrics.actions.top + 2,
      `Expected crisp non-overlapping 2-column mobile Endless result layout: ${JSON.stringify(mobileResultMetrics)}`
    );
    check(
      mobileResultMetrics.submitBtn &&
        mobileResultMetrics.retryBtn &&
        mobileResultMetrics.lbBox.width > mobileResultMetrics.debrief.width &&
        mobileResultMetrics.submitBtn.width >= 200 &&
        mobileResultMetrics.submitBtn.height >= 34 &&
        mobileResultMetrics.submitBtn.height > mobileResultMetrics.retryBtn.height &&
        mobileResultMetrics.submitBtn.bottom >= mobileResultMetrics.lbBox.top + mobileResultMetrics.lbBox.height * 0.65,
      `Expected lowered score submission CTA with highest visual priority on mobile Endless defeat: ${JSON.stringify({
        debriefW: mobileResultMetrics.debrief?.width,
        lbBoxW: mobileResultMetrics.lbBox?.width,
        lbBoxTop: mobileResultMetrics.lbBox?.top,
        lbBoxH: mobileResultMetrics.lbBox?.height,
        submitBtn: mobileResultMetrics.submitBtn,
        retryBtn: mobileResultMetrics.retryBtn,
      })}`
    );
    assertImmersionPurity(mobileResultMetrics.dialogText, 'mobile-endless-result');

    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v8_03_endless_result_mobile.png') });
    console.log('[e2e] Saved v8_03_endless_result_mobile.png');

    await mPage.fill('#result-callsign-input', 'MOBILE-ACE');
    await mPage.click('#result-lb-submit-btn');
    await mPage.waitForFunction(
      () =>
        document.getElementById('result-lb-status')?.classList.contains('is-success') &&
        document.getElementById('result-dialog')?.classList.contains('is-score-submitted')
    );
    const mobileAfterSubmit = await mPage.evaluate(() => ({
      statusText: document.getElementById('result-lb-status')?.textContent?.trim() || '',
      btnText: document.getElementById('result-lb-submit-btn')?.textContent?.trim() || '',
      btnDisabled: document.getElementById('result-lb-submit-btn')?.hasAttribute('disabled') ?? false,
    }));
    check(
      mobileAfterSubmit.statusText.includes('已登榜') && mobileAfterSubmit.btnDisabled === true,
      `Expected mobile Endless score submission confirmation, got ${JSON.stringify(mobileAfterSubmit)}`
    );
    await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v8_04_endless_result_submitted_mobile.png') });
    console.log('[e2e] Saved v8_04_endless_result_submitted_mobile.png');

    await mobileContext.close();

    // WeChat built-in browser simulation (390x844 portrait + MicroMessenger UA)
    const wechatContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.48(0x18003030) NetType/WIFI Language/zh_CN',
    });
    await installMockTelemetryApi(wechatContext, trackedEvents, leaderboardStore);
    const wPage = await wechatContext.newPage();
    wPage.on('response', (res) => {
      if (res.status() >= 400) {
        httpErrors.push({ status: res.status(), url: res.url() });
      }
    });
    wPage.on('pageerror', (err) => {
      pageErrors.push(err?.stack || err?.message || String(err));
    });
    wPage.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    await wPage.goto(PREVIEW_URL, { waitUntil: 'domcontentloaded' });
    await wPage.waitForFunction(
      () =>
        Boolean(window.__STARFORGE__) &&
        document.getElementById('boot-enter-btn')?.getAttribute('disabled') === null,
      undefined,
      { timeout: 120000 }
    );
    await sleep(240);

    const wechatCheck = await wPage.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const guard = document.getElementById('portrait-guard');
      const corner = document.getElementById('wechat-corner-guide');
      const steps = document.getElementById('portrait-wechat-steps');
      const card = guard?.querySelector('.portrait-guard-card');
      const btn = document.getElementById('portrait-rotate-btn');
      return {
        datasetWechat: document.body.dataset.wechat,
        snap: window.__STARFORGE__.getSnapshot(),
        guardHidden: guard?.hidden ?? true,
        cornerHidden: corner?.hidden ?? true,
        stepsHidden: steps?.hidden ?? true,
        titleText: document.getElementById('portrait-guard-title')?.textContent?.trim() || '',
        btnText: btn?.textContent?.trim() || '',
        cardRect: box(card),
        cornerRect: box(corner),
        btnRect: box(btn),
      };
    });
    check(
      wechatCheck.datasetWechat === 'true' &&
        wechatCheck.snap.isWeChatBrowser === true &&
        wechatCheck.guardHidden === false &&
        wechatCheck.cornerHidden === false &&
        wechatCheck.stepsHidden === false,
      `Expected WeChat external-browser guidance active in MicroMessenger UA: ${JSON.stringify(wechatCheck)}`
    );
    check(
      wechatCheck.titleText.includes('默认浏览器') && wechatCheck.btnText.includes('复制'),
      `Expected WeChat guidance copy & copy-link CTA, got title="${wechatCheck.titleText}" btn="${wechatCheck.btnText}"`
    );
    await assertRectFitsViewport(wechatCheck.cardRect, 390, 844, 'WeChat portrait card');
    await assertRectFitsViewport(wechatCheck.cornerRect, 390, 844, 'WeChat corner arrow guide');
    check(
      wechatCheck.cornerRect &&
        wechatCheck.cardRect &&
        wechatCheck.cornerRect.bottom <= wechatCheck.cardRect.top + 4,
      `Expected WeChat corner guide strictly above portrait card without overlap: ${JSON.stringify({
        cornerRect: wechatCheck.cornerRect,
        cardRect: wechatCheck.cardRect,
      })}`
    );

    await wPage.click('#portrait-rotate-btn');
    await sleep(120);
    const wechatAfterCopy = await wPage.evaluate(
      () => document.getElementById('portrait-guard-status')?.textContent?.trim() || ''
    );
    check(
      wechatAfterCopy.includes('已复制') || wechatAfterCopy.includes('右上角'),
      `Expected WeChat status update after clicking copy CTA, got "${wechatAfterCopy}"`
    );
    await wPage.screenshot({ path: path.join(SCREENSHOT_DIR, 'v8_08_wechat_browser_guide.png') });
    console.log('[e2e] Saved v8_08_wechat_browser_guide.png');

    await wechatContext.close();
    passedChecks += 30;

    // ==================== STAGE 8: Telemetry Coverage & Zero Error Invariant ====================
    console.log('[e2e] Stage 8: Telemetry Event Coverage & Zero HTTP/Page/Console Error Verification...');
    const seenEventTypes = new Set(trackedEvents.map((e) => e.event));
    const seenDevices = new Set(trackedEvents.map((e) => e.device));
    for (const requiredEv of [
      'boot_complete',
      'sortie_start',
      'act_clear',
      'upgrade_pick',
      'sortie_end',
      'trophy_unlock',
      'gfx_change',
    ]) {
      check(
        seenEventTypes.has(requiredEv),
        `Expected telemetry event "${requiredEv}" captured across E2E flow, saw=${JSON.stringify([...seenEventTypes])}`
      );
    }
    check(
      seenDevices.has('pc') && seenDevices.has('mobile'),
      `Expected telemetry events from both pc and mobile sessions, saw=${JSON.stringify([...seenDevices])}`
    );
    console.log(`[e2e] Telemetry captured ${trackedEvents.length} events (${[...seenEventTypes].join(', ')})`);
    check(httpErrors.length === 0, `HTTP >=400 failures detected: ${JSON.stringify(httpErrors)}`);
    check(pageErrors.length === 0, `Uncaught pageerror(s): ${JSON.stringify(pageErrors)}`);
    check(consoleErrors.length === 0, `Console error(s): ${JSON.stringify(consoleErrors)}`);

    console.log(`[e2e] ALL 8 STAGES PASSED (${passedChecks} assertions).`);
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await stopPreviewServer(serverProc);
  }
}

runTests().catch((err) => {
  console.error('[e2e] FAILED:', err);
  process.exitCode = 1;
});
