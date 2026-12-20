// Shared test harness: loads the real service worker with a stubbed chrome.*
// and a scripted fetch(), so parsing, storage and scheduling run end to end.
//
// The code under test logs freely, and its error stacks embed the data: URL
// the module is loaded from. Console output is silenced on import unless
// VERBOSE=1, so a test run shows only results.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SRC_PATH = path.resolve(process.argv[2] || path.join(ROOT, 'background.js'));
export const SRC = fs.readFileSync(SRC_PATH, 'utf8');
const CC_PATH = path.join(ROOT, 'crosscheck.js');
const CC_SRC = fs.existsSync(CC_PATH) ? fs.readFileSync(CC_PATH, 'utf8') : '';
const OA_PATH = path.join(ROOT, 'openalex.js');
const OA_SRC = fs.existsSync(OA_PATH) ? fs.readFileSync(OA_PATH, 'utf8') : '';

export const say = console.log.bind(console);
if (!process.env.VERBOSE) {
  for (const m of ['log', 'warn', 'error']) console[m] = () => {};
}

// Pauses of a second or more (pacing between requests) would make the suite
// crawl. Shorten only those: request timeouts are 15s and up and are left alone.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms >= 1000 && ms <= 10000 ? 0 : ms, ...rest);

export const KEY = 'scholar:U';

// ---- Fixtures ----
// `cites` mirrors the real profile markup: the count is a link to the "cited
// by" list, with href BEFORE class, and an empty href="" when there are none.
export const ROW = (id, title, n, cites) => {
  const count = cites !== undefined
    ? `<a href="${cites ? 'https://scholar.google.com/scholar?oi=bibs&amp;hl=en&amp;cites=' + cites : ''}" class="gsc_a_ac gs_ibl">${n === 0 ? '' : n}</a>`
    : `<a class="gsc_a_ac gs_ibl">${n}</a>`;
  return `<tr class="gsc_a_tr"><td class="gsc_a_t"><a href="/citations?view_op=view_citation&amp;hl=en&amp;user=U&amp;citation_for_view=U:${id}" class="gsc_a_at">${title}</a></td>`
    + `<td class="gsc_a_c">${count}</td></tr>`;
};

export const PROFILE = (rows, s = { c: 571, h: 12, i: 15 }) => `<html><body>
<div id="gsc_prf_in">Test Author</div>
<table id="gsc_rsb_st"><tbody>
<tr><td class="gsc_rsb_sc1"><a>Citations</a></td><td class="gsc_rsb_std">${s.c}</td><td class="gsc_rsb_std">${s.c}</td></tr>
<tr><td class="gsc_rsb_sc1"><a>h-index</a></td><td class="gsc_rsb_std">${s.h}</td><td class="gsc_rsb_std">${s.h}</td></tr>
<tr><td class="gsc_rsb_sc1"><a>i10-index</a></td><td class="gsc_rsb_std">${s.i}</td><td class="gsc_rsb_std">${s.i}</td></tr>
</tbody></table>
<table><tbody id="gsc_a_b">${rows}</tbody></table></body></html>`;

// What Scholar actually serves to a rate-limited client: HTTP 200, no profile.
export const CAPTCHA = `<html><head><title>Google Scholar</title></head><body>
<div id="gs_captcha_c"></div>Please show you&#39;re not a robot<div class="g-recaptcha"></div></body></html>`;
export const SORRY = `<html><body>Our systems have detected unusual traffic from your computer network.</body></html>`;
export const UNKNOWN = `<html><head><title>Google Scholar</title></head><body><p>Something else entirely</p></body></html>`;

export const GOOD_ROWS = ROW('a', 'Paper A', 300) + ROW('b', 'Paper B', 200) + ROW('c', 'Paper C', 71);

export function goodState() {
  const papers = {
    a: { id: 'a', title: 'Paper A', citations: 300, url: 'u' },
    b: { id: 'b', title: 'Paper B', citations: 200, url: 'u' },
    c: { id: 'c', title: 'Paper C', citations: 71, url: 'u' }
  };
  return {
    settings: { source: 'scholar', scholarId: 'U', baselineMode: 'manual' },
    citations: '571',
    metrics: { citations: 571, hIndex: 12, i10Index: 15, hIndexSource: 'profile', i10IndexSource: 'profile',
               paperCount: 3, trackingKey: KEY, updatedAt: 2 },
    currentPapers: papers, currentPapersKey: KEY,
    baselinePapers: papers, baselineAt: 1, baselineKey: KEY,
    citationHistory: [
      { ts: 1, total: 560, trackingKey: KEY, paperCount: 3 },
      { ts: 2, total: 571, trackingKey: KEY, paperCount: 3 }
    ],
    lastUpdatedAt: 2
  };
}

// ---- Harness ----
// The handler receives (url, init) and returns { status?, body } or throws to
// simulate a network failure.
export async function makeEnv(initial, fetchHandler, opts = {}) {
  const store = JSON.parse(JSON.stringify(initial || {}));
  const listeners = { storageChanged: [], message: [], alarm: [] };
  const badge = { text: null, color: null };
  const alarms = { created: [], cleared: [] };
  const fetchLog = [];
  const fetchInits = [];
  const noop = () => {};

  const chromeStub = {
    runtime: { onInstalled: { addListener: noop }, onStartup: { addListener: noop },
               onMessage: { addListener: (fn) => listeners.message.push(fn) },
               getManifest: () => ({ version: 'test' }), openOptionsPage: noop },
    alarms: {
      onAlarm: { addListener: (fn) => listeners.alarm.push(fn) },
      create: (name, info) => { alarms.created.push({ name, info }); },
      clear: async (name) => { alarms.cleared.push(name); }
    },
    storage: {
      local: {
        get: async (k) => {
          const keys = Array.isArray(k) ? k : [k];
          const out = {};
          for (const key of keys) if (key in store) out[key] = JSON.parse(JSON.stringify(store[key]));
          return out;
        },
        set: async (patch) => { Object.assign(store, JSON.parse(JSON.stringify(patch))); },
        remove: async (k) => { delete store[k]; }
      },
      onChanged: { addListener: (fn) => listeners.storageChanged.push(fn) }
    },
    action: {
      setBadgeText: ({ text }) => { badge.text = text; },
      setBadgeBackgroundColor: ({ color }) => { badge.color = color; }
    },
    permissions: { contains: async () => !!opts.permit, request: async () => !!opts.permit }
  };
  if (opts.sameOriginTab) {
    let nextTabId = 100;
    const updListeners = [];
    const createdTabs = [];
    const removedTabs = [];
    chromeStub.tabs = {
      create: async (info) => {
        const id = nextTabId++;
        createdTabs.push({ id, ...info });
        setTimeout(() => { for (const fn of updListeners) fn(id, { status: 'complete' }); }, 0);
        return { id, status: 'loading' };
      },
      get: async (id) => ({ id, status: 'complete' }),
      remove: async (id) => { removedTabs.push(id); },
      onUpdated: {
        addListener: (fn) => updListeners.push(fn),
        removeListener: (fn) => { const i = updListeners.indexOf(fn); if (i >= 0) updListeners.splice(i, 1); }
      },
      onRemoved: { addListener: noop, removeListener: noop }
    };
    chromeStub.scripting = {
      executeScript: async ({ args }) => {
        const targetUrl = args && args[0];
        const r = await globalThis.__fetch(targetUrl, { credentials: 'include' });
        return [{ result: { ok: r.ok, status: r.status, url: targetUrl, body: await r.text() } }];
      }
    };
    chromeStub.__tabStats = { createdTabs, removedTabs };
  }

  globalThis.__chrome = chromeStub;
  // The real service worker has importScripts; a plain module does not.
  globalThis.importScripts = noop;
  // Each environment pins its OWN fetch into the module (see `code` below).
  // A shared global would send a later environment's requests to whichever
  // script was installed last.
  globalThis.__fetch = async (url, init) => {
    fetchLog.push(String(url));
    fetchInits.push({ url: String(url), credentials: init && init.credentials });
    const body = await fetchHandler(String(url), init);
    const status = body.status ?? 200;
    const text = typeof body.body === 'string' ? body.body : JSON.stringify(body.body ?? {});
    const headers = body.headers || {};
    return { status, ok: status >= 200 && status < 300, text: async () => text, json: async () => JSON.parse(text),
             headers: { get: (name) => headers[name] ?? headers[String(name).toLowerCase()] ?? null } };
  };

  const wanted = ['updateCitations', 'healPoisonedState', 'ensureStorageSchema', 'maybeReportSnapshot',
                  'restoreBadgeFromStorage', 'shouldSkipBootRefresh', 'ccTick', 'ccLoad', 'ccExclusive', 'ccBoot',
                  'buildSnapshot', 'oaSyncCitingLists', 'oaExclusive'];
  const exported = wanted.filter(n => new RegExp(`function ${n}\\b`).test(SRC));
  // opts.noCrossCheck / opts.noOpenAlex reproduce importScripts failing in the real worker.
  const cc = opts.noCrossCheck ? '' : CC_SRC;
  const oa = opts.noOpenAlex ? '' : OA_SRC;
  const code = `const chrome = globalThis.__chrome;\nconst fetch = globalThis.__fetch;\n${cc}\n${oa}\n${SRC}\nexport { ${exported.join(', ')} };`;
  const mod = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64') + `#${Math.random()}`);

  const send = (msg) => new Promise((resolve) => {
    let handled = false;
    for (const fn of listeners.message) { handled = fn(msg, {}, resolve) || handled; }
    if (!handled) resolve(undefined);
  });
  return { store, badge, alarms, fetchLog, fetchInits, listeners, mod, send, tabStats: chromeStub.__tabStats || null };
}
