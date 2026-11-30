#!/usr/bin/env node
// Render the real popup/options UI to PNG for store screenshots.
//
// Rather than hand-writing mock markup (which drifts from the real UI), this
// injects a chrome.* stub and lets the actual popup.js / options.js run, so
// the DOM is produced by the same render path users see. Only the data is
// seeded.
//
// Usage: node scripts/render_ui.mjs

import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.UI_OUT ? path.resolve(process.env.UI_OUT) : path.join(ROOT, 'docs');

// Build the cross-check sample with the real module, so its numbers are
// self-consistent by construction instead of hand-typed.
const ccSrc = fs.readFileSync(path.join(ROOT, 'crosscheck.js'), 'utf8');
const { CrossCheck } = await import('data:text/javascript;base64,' + Buffer.from(ccSrc + '\nexport { CrossCheck };').toString('base64'));

function findChrome() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium'
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error('Chrome not found; add its path to findChrome().');
}


// partial models Scholar blocking part-way: two papers still unverified.
function demoCrossCheck(partial) {
  const key = 'dcqk_mMAAAAJ|2249764692';
  const st = CrossCheck.newState(key);
  const spec = [
    // title, Scholar count, Semantic Scholar count, works listed by Scholar, by S2, shared
    ['Towards Emotionally Intelligent Dialogue Systems for Mental Health Support', 214, 196, 205, 188, 150],
    ['A Survey on Large Language Models for Psychological Counseling', 132, 118, 126, 112, 96],
    ['Modeling Defense Mechanisms in Counseling Conversations', 96, 71, 90, 68, 52],
    ['Retrieval-Augmented Generation for Low-Resource Domains', 74, 60, 70, 57, 41],
    ['Cross-Lingual Transfer for Affective Computing', 55, 43, 52, 41, 30]
  ];
  const targets = {};
  spec.forEach(([title, gc, sc], i) => {
    targets['s:p' + i] = { title, gs: { id: 'U:p' + i, citesId: String(100 + i), count: gc, url: '#' }, s2: { id: 'p' + i, count: sc, url: '#' } };
  });
  CrossCheck.reconcile(st, targets, Date.now());
  spec.forEach(([title, gc, sc, gl, sl, shared], i) => {
    const pk = 's:p' + i;
    const unverifiedGs = partial && i >= 3;
    const gs = Array.from({ length: gl }, (_, k) => ({ title: 'Citing work ' + i + '-' + (k + 1), year: 2025 }));
    const s2 = Array.from({ length: sl }, (_, k) => ({ title: 'Citing work ' + i + '-' + (gl - shared + k + 1), year: 2025 }));
    CrossCheck.applyList(st, pk, 's2', s2, sc, Date.now());
    if (!unverifiedGs) CrossCheck.applyList(st, pk, 'gs', gs, gc, Date.now());
  });
  st.blocked.gs = partial ? Date.now() + 90 * 60000 : 0;
  st.status = { state: partial ? 'blocked' : 'idle', at: Date.now() };
  st.summary = CrossCheck.summarize(st, Date.now());
  return st;
}
const now = Date.now();
const day = 86400000;
const KEY = 'combined:dcqk_mMAAAAJ|2249764692';
const CC_STATE = demoCrossCheck(process.env.CC_DEMO === 'partial');
const SNAP = CrossCheck.buildCombinedSnapshot(CC_STATE, now);
const CURRENT = SNAP.papers;
// Baseline is slightly behind so the growth list has content to show.
const BASELINE = {};
for (const [id, p] of Object.entries(CURRENT)) {
  BASELINE[id] = { ...p };
}
const pIds = Object.keys(BASELINE);
if (pIds[0]) BASELINE[pIds[0]].citations = Math.max(0, BASELINE[pIds[0]].citations - 5);
if (pIds[1]) BASELINE[pIds[1]].citations = Math.max(0, BASELINE[pIds[1]].citations - 3);
const TOTAL = SNAP.totalNum;

const STATE = {
  settings: {
    source: 'combined', scholarId: 'dcqk_mMAAAAJ', semanticScholarId: '2249764692',
    periodMinutes: 30, baselineMode: 'weekly', baselineIntervalDays: 10,
    endpointEnabled: true, endpointMode: 'github', endpointUrl: '',
    endpointIntervalDays: 1, endpointAuthType: 'none',
    githubOwner: 'sci-m-wang', githubRepo: 'sci-m-wang.github.io',
    githubBranch: 'main', githubPath: 'data/citations.json',
    githubCommitMessage: 'chore(citebeat): update citation snapshot'
  },
  citations: String(TOTAL),
  metrics: { citations: TOTAL, hIndex: 5, i10Index: 5, paperCount: pIds.length, trackingKey: KEY, updatedAt: now },
  currentPapers: CURRENT,
  currentPapersKey: KEY,
  baselinePapers: BASELINE,
  baselineAt: now - 5 * day,
  baselineKey: KEY,
  lastUpdatedAt: now - 6 * 60000,
  lastError: '',
  crossCheck: CC_STATE,
  citationHistory: [
    { ts: now - 28 * day, total: TOTAL - 73, trackingKey: KEY, calibrated: true },
    { ts: now - 24 * day, total: TOTAL - 59, trackingKey: KEY, calibrated: true },
    { ts: now - 20 * day, total: TOTAL - 52, trackingKey: KEY, calibrated: true },
    { ts: now - 16 * day, total: TOTAL - 41, trackingKey: KEY, calibrated: true },
    { ts: now - 12 * day, total: TOTAL - 30, trackingKey: KEY, calibrated: true },
    { ts: now - 8 * day,  total: TOTAL - 23, trackingKey: KEY, calibrated: true },
    { ts: now - 5 * day,  total: TOTAL - 8,  trackingKey: KEY, calibrated: true },
    { ts: now - 2 * day,  total: TOTAL - 3,  trackingKey: KEY, calibrated: true },
    { ts: now,            total: TOTAL,      trackingKey: KEY, calibrated: true }
  ],
  // Reporting looks configured and healthy, but no token is present.
  endpointLastSentAt: now - 20 * 3600000,
  endpointLastStatus: 'ok',
  endpointLastError: '',
  endpointLastHttpStatus: 200,
  endpointLastDetail: '已更新 sci-m-wang/sci-m-wang.github.io@main:data/citations.json (a1b2c3d)'
};

const STUB = `<script>
(function () {
  const STATE = ${JSON.stringify(STATE)};
  const noop = () => {};
  window.chrome = {
    storage: {
      local: {
        get: (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) if (k in STATE) out[k] = STATE[k];
          return Promise.resolve(out);
        },
        set: () => Promise.resolve(),
        remove: () => Promise.resolve()
      },
      onChanged: { addListener: noop }
    },
    runtime: {
      sendMessage: () => Promise.resolve({ ok: true }),
      openOptionsPage: noop,
      getURL: (p) => p,
      getManifest: () => ({ version: '0.3.2' })
    },
    permissions: {
      contains: () => Promise.resolve(true),
      request: () => Promise.resolve(true)
    }
  };
})();
</script>`;

function renderPage(srcHtmlRel, outPng, width, height) {
  const srcPath = path.join(ROOT, srcHtmlRel);
  const dir = path.dirname(srcPath);
  const tmpHtml = path.join(dir, '__render_tmp.html');

  let html = fs.readFileSync(srcPath, 'utf8');
  // Inject the stub before any extension script runs.
  html = html.replace(/<script /i, `${STUB}\n  <script `);
  fs.writeFileSync(tmpHtml, html, 'utf8');

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-render-'));
  try {
    execFileSync(findChrome(), [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-device-scale-factor=2',
      `--user-data-dir=${profile}`,
      `--window-size=${width},${height}`,
      `--screenshot=${outPng}`,
      'file:///' + tmpHtml.replace(/\\/g, '/')
    ], { stdio: 'pipe', timeout: 60000 });
  } finally {
    fs.rmSync(tmpHtml, { force: true });
    fs.rmSync(profile, { recursive: true, force: true });
  }
  const { size } = fs.statSync(outPng);
  console.log(`${path.relative(ROOT, outPng)}  (${(size / 1024).toFixed(0)} KB)`);
}

fs.mkdirSync(OUT, { recursive: true });
renderPage('popup/popup.html',     path.join(OUT, 'screenshot-popup.png'),   400, 520);
renderPage('options/options.html', path.join(OUT, 'screenshot-options.png'), 760, 1180);
console.log('Done. Now run: python scripts/make_store_screenshots.py');
