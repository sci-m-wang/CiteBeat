#!/usr/bin/env node
// End-to-end tests for CiteBeat's combined source layer (GS ∪ S2) in
// background.js: unified headline/badge/history/snapshot, all 5 Scholar
// request-reduction strategies, cold-start calibration guard, backoff, and
// packaging/options parity.
//
// Usage: node scripts/test_crosscheck_flow.mjs

import fs from 'fs';
import path from 'path';
import { ROOT, say, ROW, PROFILE, CAPTCHA, SORRY, UNKNOWN, makeEnv } from './lib/harness.mjs';

let passed = 0, failed = 0;
const failures = [];
function check(label, cond, detail = '') {
  if (cond) { passed++; say(`  PASS  ${label}`); }
  else { failed++; failures.push(label); say(`  FAIL  ${label}${detail ? '  -> ' + detail : ''}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const EMPTY_PAGE = '<html><body><div id="gs_res_ccl_mid"></div></body></html>';

function gsPage(items, next, total) {
  const blocks = items.map(t =>
    `<div class="gs_r gs_or gs_scl"><div class="gs_ri"><h3 class="gs_rt"><a href="https://x.example/${encodeURIComponent(t)}">${t}</a></h3>`
    + `<div class="gs_a">Some Author - Venue, 2026 - site</div></div></div>`).join('');
  const nav = next == null ? '' : `<div id="gs_n"><a href="/scholar?start=${next}&amp;hl=en&amp;cites=1">Next</a></div>`;
  return `<html><body><div id="gs_ab_md"><div class="gs_ab_mdw">About ${total} results (0,03 sec)</div></div>`
       + `<div id="gs_res_ccl_mid">${blocks}</div>${nav}</body></html>`;
}

function makeWorld(over = {}) {
  const w = {
    gsPapers: [
      { id: 'a', title: 'Alpha Paper On Citation Verification', n: 4, cites: '11,12' },
      { id: 'b', title: 'Beta Paper On Cross Source Matching', n: 2, cites: '21' },
      { id: 'gonly', title: 'Gamma Paper Only On Google Scholar', n: 7, cites: '31' }
    ],
    s2Papers: [
      { paperId: 'sa', title: 'Alpha Paper On Citation Verification', citationCount: 3 },
      { paperId: 'sb', title: 'Beta Paper On Cross Source Matching', citationCount: 2 },
      { paperId: 'sonly', title: 'Delta Paper Only On Semantic Scholar', citationCount: 5 }
    ],
    // Alpha: S2 {A,B,C}, GS {B,C,D,E} -> union 5 (s2Only = 1: A)
    // Beta:  S2 {X,Y},   GS {Y,Z}     -> union 3 (s2Only = 1: X)
    // Gamma: GS-only 7 (0 requests)
    // Delta: S2-only 5 (0 requests)
    // Total combined = 5 + 3 + 7 + 5 = 20
    s2Cites: { sa: ['Work A', 'Work B', 'Work C'], sb: ['Work X', 'Work Y'] },
    gsCites: {
      '11,12': { 0: { items: ['Work B', 'Work C', 'Work D'], next: 3 }, 3: { items: ['Work E'], next: null } },
      '21': { 0: { items: ['Work Y', 'Work Z'], next: null } }
    },
    // Date-sorted (scisbd=1) pages keyed by citesId -> start -> { items, next }
    gsRecent: {},
    // view_citation detail pages keyed by citation_for_view id -> array of merged titles
    gsDetails: {},
    gsMode: 'ok',   // ok | captcha | sorry429 | throw | unknown | empty | repeat
    s2Mode: 'ok',   // ok | 429
    profileMode: 'ok',
    s2ProfileMode: 'ok',
    log: { gsPages: [], gsDetails: [], s2Cites: [], profile: 0, s2Author: 0 }
  };
  Object.assign(w, over);

  w.handler = async (url) => {
    if (/scholar\.google\.com\/citations\?.*view_op=view_citation/.test(url)) {
      const m = /citation_for_view=([^&]+)/.exec(url);
      const id = m ? decodeURIComponent(m[1]) : '';
      w.log.gsDetails.push(id);
      if (w.gsMode === 'captcha') return { body: CAPTCHA };
      if (w.gsMode === 'sorry429') return { status: 429, body: SORRY };
      if (w.gsMode === 'throw') throw new TypeError('Failed to fetch');
      if (w.gsMode === 'timeout') { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
      if (w.gsMode === 'unknown') return { body: UNKNOWN };
      const row = w.gsPapers.find(p => 'U:' + p.id === id);
      const titles = w.gsDetails[id] || (row ? [row.title] : ['Unknown Title']);
      const snips = titles.map(t => `<div class="gsc_oci_merged_snippet"><div><a href="/scholar?cluster=1">${t}</a></div><div>Authors</div></div>`).join('');
      return { body: `<html><body><div id="gsc_oci_title">${titles[0]}</div><div class="gsc_oci_value">${snips}</div></body></html>` };
    }
    if (/scholar\.google\.com\/citations\?/.test(url)) {
      w.log.profile++;
      if (w.profileMode === 'captcha') return { body: CAPTCHA };
      const total = w.gsPapers.reduce((a, p) => a + p.n, 0);
      const rows = w.gsPapers.map(p => ROW(p.id, p.title, p.n, p.cites)).join('');
      return { body: PROFILE(rows, { c: total, h: 2, i: 0 }) };
    }
    if (/scholar\.google\.com\/scholar\?/.test(url)) {
      const cites = /cites=([\d,]+)/.exec(url)[1];
      const sm = /start=(\d+)/.exec(url);
      const start = sm ? Number(sm[1]) : 0;
      const sortByDate = /scisbd=1/.test(url);
      const hasNum = /num=/.test(url);
      w.log.gsPages.push({ cites, start, sortByDate, hasNum, url });
      switch (w.gsMode) {
        case 'captcha': return { body: CAPTCHA };
        case 'sorry429': return { status: 429, body: SORRY };
        case 'throw': throw new TypeError('Failed to fetch');
        case 'timeout': { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
        case 'unknown': return { body: UNKNOWN };
        case 'empty': return { body: EMPTY_PAGE };
        case 'repeat': return { body: gsPage(['Work B', 'Work C'], start + 2, 99) };
        default: break;
      }
      const bank = sortByDate ? (w.gsRecent[cites] || w.gsCites[cites] || {}) : (w.gsCites[cites] || {});
      const page = bank[start];
      if (!page) return { body: EMPTY_PAGE };
      const total = Object.values(bank).reduce((a, p) => a + p.items.length, 0);
      return { body: gsPage(page.items, page.next, total) };
    }
    const cm = /semanticscholar\.org\/graph\/v1\/paper\/([^/]+)\/citations/.exec(url);
    if (cm) {
      const id = decodeURIComponent(cm[1]);
      w.log.s2Cites.push(id);
      if (w.s2Mode === '429') return { status: 429, body: '{}' };
      const titles = w.s2Cites[id] || [];
      return { body: { data: titles.map(t => ({ citingPaper: { paperId: 'c' + t, title: t, year: 2025 } })), next: null } };
    }
    if (/semanticscholar\.org\/graph\/v1\/author\/[^/?]+\/papers/.test(url)) {
      w.log.s2Author++;
      if (w.s2ProfileMode === '500') return { status: 500, body: '{}' };
      return { body: { data: w.s2Papers, next: null } };
    }
    if (/semanticscholar\.org\/graph\/v1\/author\/[^/?]+\?/.test(url)) {
      w.log.s2Author++;
      if (w.s2ProfileMode === '500') return { status: 500, body: '{}' };
      const sum = w.s2Papers.reduce((a, p) => a + p.citationCount, 0);
      return { body: { citationCount: sum, paperCount: w.s2Papers.length, hIndex: 2 } };
    }
    return { status: 404, body: '' };
  };
  w.reset = () => { w.log = { gsPages: [], gsDetails: [], s2Cites: [], profile: 0, s2Author: 0 }; };
  return w;
}

const base = (extra = {}, source = 'combined') => ({
  settings: { source, scholarId: 'U', semanticScholarId: '123', baselineMode: 'manual', ...extra }
});

async function settle(env) {
  for (let i = 0; i < 6; i++) {
    await new Promise(r => setTimeout(r, 20));
    await env.mod.ccExclusive(async () => {});
  }
}
const cc = (env) => env.store.crossCheck;
const rowOf = (env, prefix) => cc(env).summary.rows.find(r => r.title.startsWith(prefix));
const ago = (env) => { cc(env).lastTickAt = 0; };
const HOUR = 3600 * 1000;

say('Testing: CiteBeat combined source & incremental request-reduction flow\n');

// ---- 1. Combined cold start: Strategy 1 (skip single-source) + top-level CiteBeat count + calibration guard ----
let world, env;
{
  say('[1] combined mode cold start: immediate lower bound, single-source skipped, baseline calibrated');
  world = makeWorld();
  env = await makeEnv(base(), world.handler);
  const ok = await env.mod.updateCitations({ crossCheckForce: true });
  await settle(env);
  // With human-speed pacing (1 Scholar page/tick):
  //   Tick 1: detail(Alpha)
  //   Tick 2: Beta(1 page)
  //   Tick 3: Alpha(page 1)
  //   Tick 4: Alpha(page 2)
  for (let t = 0; t < 3; t++) { ago(env); await env.mod.ccTick({ force: true }); }
  const s = cc(env).summary;
  check('main refresh succeeded', ok === true);
  check('single-source Gamma (GS-only) was NEVER queried on Scholar', !world.log.gsPages.some(p => p.cites === '31'), JSON.stringify(world.log.gsPages));
  check('single-source Delta (S2-only) was NEVER queried on S2 citations', !world.log.s2Cites.includes('sonly'), JSON.stringify(world.log.s2Cites));
  check('no Scholar request ever sent num=20', world.log.gsPages.every(p => !p.hasNum), JSON.stringify(world.log.gsPages));
  check('Alpha unions to 5 (both=2, gsOnly=2, s2Only=1)',
    rowOf(env, 'Alpha').union === 5 && rowOf(env, 'Alpha').both === 2 && rowOf(env, 'Alpha').gsOnly === 2 && rowOf(env, 'Alpha').s2Only === 1);
  check('top-level CiteBeat citations = 5 + 3 + 7 + 5 = 20', env.store.citations === '20', `citations=${env.store.citations}`);
  check('browser badge displays combined total 20', env.badge.text === '20', `badge=${env.badge.text}`);
  check('trackingKey is combined:U|123', env.store.currentPapersKey === 'combined:U|123');
  check('h-index computed from combined counts (= 3: papers 7,5,5,3)', env.store.metrics.hIndex === 3, JSON.stringify(env.store.metrics));
  check('baseline calibrated silently so historical s2Only does NOT fake growth',
    Object.values(env.store.baselinePapers).reduce((a, p) => a + p.citations, 0) === 20,
    JSON.stringify(env.store.baselinePapers));
  check('history kept clean (1 calibrated point at 20, no fake cliff)',
    env.store.citationHistory.length === 1 && env.store.citationHistory[0].total === 20 && env.store.citationHistory[0].calibrated === true,
    JSON.stringify(env.store.citationHistory));
  check('marked complete and idle', s.complete === true && cc(env).status.state === 'idle');
  check('Scholar requests use credentials include, S2 uses omit',
    env.fetchInits.filter(r => /scholar\.google\.com/.test(r.url)).every(r => r.credentials === 'include')
    && env.fetchInits.filter(r => /semanticscholar\.org/.test(r.url)).every(r => r.credentials === 'omit'));
  check('alarm cleared once complete', env.alarms.cleared.includes('crossCheckTick'));
}

// ---- 2. Unchanged counts: 0 citing-list requests ----
{
  say('[2] unchanged counts cost zero citing-list requests');
  world.reset();
  ago(env);
  await env.mod.updateCitations();
  await settle(env);
  check('0 Scholar cited-by pages', world.log.gsPages.length === 0);
  check('0 S2 citation list calls', world.log.s2Cites.length === 0);
  check('total unchanged at 20', env.store.citations === '20');
}

// ---- 3. Strategy 2 + 4: GS +1 uses 6h cooldown then 1 single scisbd=1 page! ----
{
  say('[3] Strategy 2 & 4: GS +1 cools down 6h, then resolves in 1 scisbd=1 page');
  world.reset();
  world.gsPapers[0].n = 5; // Alpha 4 -> 5 (+1)
  // On scisbd=1, newest item 'Work F' is right at the top of page 1!
  world.gsRecent['11,12'] = { 0: { items: ['Work F', 'Work E', 'Work D'], next: 3 }, 3: { items: ['Work C', 'Work B'], next: null } };
  ago(env);
  await env.mod.updateCitations(); // normal scheduled refresh (not forced)
  await settle(env);
  check('inside 6h cooldown: 0 Scholar cited-by pages fetched yet', world.log.gsPages.length === 0, JSON.stringify(world.log.gsPages));
  check('status is cooling (waiting to coalesce)', cc(env).status.state === 'cooling', cc(env).status.state);
  const nextAlarm = env.alarms.created.filter(a => a.name === 'crossCheckTick').pop();
  check('alarm scheduled ~6 hours out', nextAlarm && nextAlarm.info.when - Date.now() > 5.5 * HOUR);

  // Now simulate 6 hours passing (or manual force): resolves in 1 single scisbd=1 page!
  world.reset(); ago(env);
  await env.mod.ccTick({ force: true });
  check('ONLY 1 Scholar page fetched (instead of full list)', world.log.gsPages.length === 1, JSON.stringify(world.log.gsPages));
  check('that page used scisbd=1 (sort by date)', world.log.gsPages[0].sortByDate === true && world.log.gsPages[0].start === 0, JSON.stringify(world.log.gsPages[0]));
  check('Alpha union grew to 6 and existing GS titles were preserved', rowOf(env, 'Alpha').union === 6 && rowOf(env, 'Alpha').gsList === 5, JSON.stringify(rowOf(env, 'Alpha')));
  check('top-level CiteBeat total & badge rose to 21', env.store.citations === '21' && env.badge.text === '21');
  check('real post-calibration +1 shows up in history (now 2 points: 20 -> 21)',
    env.store.citationHistory.length === 2 && env.store.citationHistory[1].total === 21,
    JSON.stringify(env.store.citationHistory));
  check('baseline stayed at 20 so period growth = +1',
    Object.values(env.store.baselinePapers).reduce((a, p) => a + p.citations, 0) === 20);
}

// ---- 4. Strategy 3: s2Only === 0 skips Scholar requests completely ----
{
  say('[4] Strategy 3: when s2Only === 0, GS growth costs 0 Scholar requests until S2 adds a new work');
  const w3 = makeWorld({
    gsPapers: [{ id: 'a', title: 'Paper Subset Test Long Title', n: 3, cites: '55' }],
    s2Papers: [{ paperId: 'sa', title: 'Paper Subset Test Long Title', citationCount: 2 }],
    s2Cites: { sa: ['Cite 1', 'Cite 2'] },
    gsCites: { '55': { 0: { items: ['Cite 1', 'Cite 2', 'Cite 3'], next: null } } }
  });
  const e3 = await makeEnv(base(), w3.handler);
  await e3.mod.updateCitations({ crossCheckForce: true });
  await settle(e3);
  check('initial sync complete with s2Only = 0', cc(e3).summary.complete === true && cc(e3).summary.s2Only === 0 && e3.store.citations === '3');

  // GS grows 3 -> 5 while S2 stays 2.
  w3.reset(); ago(e3);
  w3.gsPapers[0].n = 5;
  await e3.mod.updateCitations({ crossCheckForce: true });
  await settle(e3);
  check('0 Scholar cited-by requests made despite force!', w3.log.gsPages.length === 0, JSON.stringify(w3.log.gsPages));
  check('top-level CiteBeat total immediately jumped to 5', e3.store.citations === '5' && cc(e3).summary.deferredPapers === 1);

  // Now S2 grows 2 -> 3 adding 'Cite 4' (which is also one of the 2 new GS items!).
  w3.reset(); ago(e3);
  w3.s2Papers[0].citationCount = 3;
  w3.s2Cites.sa = ['Cite 1', 'Cite 2', 'Cite 4'];
  w3.gsRecent['55'] = { 0: { items: ['Cite 5', 'Cite 4', 'Cite 3'], next: null } };
  await e3.mod.updateCitations({ crossCheckForce: true });
  await settle(e3);
  check('S2 fetched first, then 1 scisbd=1 Scholar page resolved the overlap in the same tick',
    eq(w3.log.s2Cites, ['sa']) && w3.log.gsPages.length === 1 && w3.log.gsPages[0].sortByDate === true,
    JSON.stringify(w3.log));
  check('overlap deduplicated accurately: total is 5 (not 6)', e3.store.citations === '5' && cc(e3).summary.both === 3 && cc(e3).summary.s2Only === 0,
    JSON.stringify(cc(e3).summary));
}

// ---- 4b. Automatic GS merged-version resolution (MM-InstructEval + MM-BigBench) ----
{
  say('[4b] automatic GS merged-version detection eliminates renamed-version double counting');
  const wM = makeWorld({
    gsPapers: [
      { id: 'mm', title: 'MM-InstructEval: Zero-Shot Evaluation', n: 5, cites: '8563194653570106404,15914121643855921204' }
    ],
    s2Papers: [
      { paperId: 's_inst', title: 'MM-InstructEval: Zero-Shot Evaluation', citationCount: 3 },
      { paperId: 's_big', title: 'MM-BigBench: Earlier Preprint Version', citationCount: 3 }
    ],
    gsDetails: {
      'U:mm': ['MM-InstructEval: Zero-Shot Evaluation', 'MM-BigBench: Earlier Preprint Version']
    },
    // GS merged cites: {C1, C2, C3, C4, C5}
    // S2 MM-InstructEval: {C1, C2, C6}  (C6 is S2-only)
    // S2 MM-BigBench:     {C3, C4, C7}  (C7 is S2-only; C3/C4 already in GS!)
    // Exact deduplicated union = {C1..C7} = 7 (NOT 5+1 + 3 = 9!)
    gsCites: { '8563194653570106404,15914121643855921204': { 0: { items: ['Work C1', 'Work C2', 'Work C3', 'Work C4', 'Work C5'], next: null } } },
    s2Cites: {
      s_inst: ['Work C1', 'Work C2', 'Work C6'],
      s_big: ['Work C3', 'Work C4', 'Work C7']
    }
  });
  const eM = await makeEnv(base(), wM.handler);
  await eM.mod.updateCitations({ crossCheckForce: true });
  await settle(eM);
  // Tick 1 runs 1 detail page (folds s_big + pulls both S2 lists); Tick 2 runs 1 GS page to finish!
  ago(eM);
  await eM.mod.ccTick({ force: true });
  check('detail page fetched once for comma-citesId GS paper', eq(wM.log.gsDetails, ['U:mm']), JSON.stringify(wM.log.gsDetails));
  check('both S2 versions folded into 1 target (no orphan MM-BigBench)', Object.keys(cc(eM).targets).length === 1 && cc(eM).summary.rows[0].mergedS2Count === 2, JSON.stringify(cc(eM).summary.rows));
  check('exact deduplicated CiteBeat total is 7 (no double counting of C3/C4)', eM.store.citations === '7' && cc(eM).summary.both === 4 && cc(eM).summary.s2Only === 2 && cc(eM).summary.gsOnly === 1, JSON.stringify(cc(eM).summary));
  check('absorbed s_big entry was pruned from baselinePapers (no fake -3 drop)', !eM.store.baselinePapers['s:s_big'] && Object.keys(eM.store.baselinePapers).length === 1, JSON.stringify(eM.store.baselinePapers));

  // Subsequent refresh: gsAliases is cached -> 0 detail requests!
  wM.reset(); ago(eM);
  await eM.mod.updateCitations();
  await settle(eM);
  check('cached gsAliases costs 0 detail requests on subsequent refreshes', wM.log.gsDetails.length === 0 && wM.log.gsPages.length === 0);

  // Same-title S2 duplicates (like arXiv + EMNLP) folding during updateCitations()
  // must also prune the absorbed orphan from baselinePapers (no fake -1 drop).
  const wDup = makeWorld({
    gsPapers: [{ id: 'de', title: 'Language Models as Continuous Self-Evolving Data Engineers', n: 8, cites: '99' }],
    s2Papers: [
      { paperId: 's_arx', title: 'Language Models as Continuous Self-Evolving Data Engineers', citationCount: 7 },
      { paperId: 's_emnlp', title: 'Language Models as Continuous Self-Evolving Data Engineers', citationCount: 1 }
    ],
    gsCites: { '99': { 0: { items: ['W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'W7', 'W8'], next: null } } },
    s2Cites: { s_arx: ['W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'W7'], s_emnlp: ['W8'] }
  });
  const seedDup = {
    ...base(),
    citations: '9',
    currentPapersKey: 'combined:U|123',
    baselineKey: 'combined:U|123',
    baselineAt: 100,
    baselinePapers: {
      's:s_arx': { id: 's:s_arx', title: 'Language Models as Continuous Self-Evolving Data Engineers', citations: 8, verified: true },
      's:s_emnlp': { id: 's:s_emnlp', title: 'Language Models as Continuous Self-Evolving Data Engineers', citations: 1, verified: true }
    }
  };
  const eDup = await makeEnv(seedDup, wDup.handler);
  await eDup.mod.updateCitations();
  await settle(eDup);
  check('duplicate same-title S2 entry pruned from baselinePapers during updateCitations (no fake -1 drop)',
    !eDup.store.baselinePapers['s:s_emnlp'] && Object.keys(eDup.store.baselinePapers).length === 1 && eDup.store.citations === '8',
    JSON.stringify({ b: eDup.store.baselinePapers, c: eDup.store.citations }));
}

// ---- 5. Long Scholar list resumes across service-worker restart (capped at 1 page/tick) ----
{
  say('[5] long list batches at 1 Scholar page/tick and resumes cleanly across restarts');
  const w = makeWorld({
    gsPapers: [{ id: 'a', title: 'Alpha Paper On Citation Verification', n: 6, cites: '11' }],
    s2Papers: [{ paperId: 'sa', title: 'Alpha Paper On Citation Verification', citationCount: 1 }],
    s2Cites: { sa: ['Work S'] },
    gsCites: { '11': {
      0: { items: ['W1', 'W2'], next: 2 },
      2: { items: ['W3', 'W4'], next: 4 },
      4: { items: ['W5', 'W6'], next: null } } }
  });
  const e1 = await makeEnv(base(), w.handler);
  await e1.mod.updateCitations();
  await settle(e1);
  check('one batch is capped at 1 Scholar page', w.log.gsPages.length === 1, JSON.stringify(w.log.gsPages));
  check('immediate lower bound (6) already visible in citations & badge', e1.store.citations === '6' && e1.badge.text === '6');
  check('cursor saved at offset 2', cc(e1).cursor && cc(e1).cursor.start === 2 && cc(e1).cursor.mode === 'full');
  const nextAl = e1.alarms.created.filter(a => a.name === 'crossCheckTick').pop();
  check('next Scholar batch is spaced 5-8 minutes out', nextAl && (nextAl.info.when - Date.now()) >= 4.9 * 60000 && (nextAl.info.when - Date.now()) <= 8.2 * 60000);

  const e2 = await makeEnv(e1.store, w.handler);
  w.reset(); ago(e2);
  await e2.mod.ccTick();
  ago(e2);
  await e2.mod.ccTick();
  check('resumes from saved offsets [2, 4]', eq(w.log.gsPages.map(p => p.start), [2, 4]), JSON.stringify(w.log.gsPages));
  check('combined total upgrades to 7 (6 GS + 1 S2-only) and cursor cleared', e2.store.citations === '7' && cc(e2).cursor === null);
}

// ---- 5a. High-citation multi-day scan resilience: mid-scan +1 growth & incremental preemption ----
{
  say('[5a] multi-day full scan survives mid-scan +1 growth and incremental preemption on another paper');
  const wM = makeWorld({
    gsPapers: [
      { id: 'big', title: 'Big High Cite Paper Spanning Multiple Days', n: 6, cites: '91' },
      { id: 'small', title: 'Small Already Verified Paper Next Door', n: 2, cites: '92' }
    ],
    s2Papers: [
      { paperId: 'sbig', title: 'Big High Cite Paper Spanning Multiple Days', citationCount: 2 },
      { paperId: 'ssmall', title: 'Small Already Verified Paper Next Door', citationCount: 2 }
    ],
    s2Cites: { sbig: ['W1', 'S_Only_Big'], ssmall: ['S1', 'S_Only_Small'] },
    gsCites: {
      '91': { 0: { items: ['W1', 'W2'], next: 2 }, 2: { items: ['W3', 'W4'], next: 4 }, 4: { items: ['W5', 'W6'], next: null } },
      '92': { 0: { items: ['S1', 'S2'], next: null } }
    },
    gsRecent: {
      '91': { 0: { items: ['W7_MidScan', 'W6', 'W5'], next: null } },
      '92': { 0: { items: ['S3_New', 'S2', 'S1'], next: null } }
    }
  });
  const eM = await makeEnv(base(), wM.handler);
  await eM.mod.updateCitations({ crossCheckForce: true });
  await settle(eM);
  // Tick 1 finished small (count=2, 1 page). Now tick 2 starts big at page 1 (start=0 -> cursor at start=2).
  ago(eM); await eM.mod.ccTick({ force: true });
  check('big scan started and saved cursor at offset 2', cc(eM).cursor && cc(eM).cursor.pk === 's:sbig' && cc(eM).cursor.start === 2, JSON.stringify(cc(eM).cursor));

  // NOW two things happen mid-scan:
  //   1. big grows +1 (6 -> 7) while only 1/3 scanned!
  //   2. small ALSO grows +1 (2 -> 3) and schedules an incremental scisbd=1 job!
  wM.gsPapers[0].n = 7;
  wM.gsPapers[1].n = 3;
  wM.reset(); ago(eM);
  await eM.mod.updateCitations({ crossCheckForce: true });
  await settle(eM);
  // Incremental job on small ran first (using st.incCursor), leaving big's st.cursor intact at offset 2!
  check('incremental job on small did NOT wipe big full-scan cursor',
    wM.log.gsPages.some(p => p.cites === '92' && p.sortByDate)
    && cc(eM).cursor && cc(eM).cursor.pk === 's:sbig' && cc(eM).cursor.start === 2,
    JSON.stringify({ pages: wM.log.gsPages, cur: cc(eM).cursor }));

  // Next 2 ticks resume big from [2, 4] (NEVER restarting from 0 despite 6 -> 7!),
  // settle fullAt at startCount=6, then 1 final scisbd=1 tick catches W7_MidScan!
  wM.reset();
  ago(eM); await eM.mod.ccTick({ force: true });
  ago(eM); await eM.mod.ccTick({ force: true });
  check('big resumed from [2, 4] without restarting from 0 despite mid-scan +1',
    eq(wM.log.gsPages.map(p => ({ s: p.start, d: p.sortByDate })), [{ s: 2, d: false }, { s: 4, d: false }]),
    JSON.stringify(wM.log.gsPages));
  check('full scan settled at startCount=6 with fullAt > 0 and queued 1-page incremental sweep',
    cc(eM).cursor === null && cc(eM).papers['s:sbig'].gs.count === 6 && cc(eM).papers['s:sbig'].gs.fullAt > 0);

  wM.reset(); ago(eM); await eM.mod.ccTick({ force: true });
  check('mid-scan +1 arrival (W7_MidScan) swept up in 1 single scisbd=1 request',
    wM.log.gsPages.length === 1 && wM.log.gsPages[0].sortByDate === true && cc(eM).summary.complete === true && rowOf(eM, 'Big').union === 8,
    JSON.stringify({ pages: wM.log.gsPages, row: rowOf(eM, 'Big') }));
}

// ---- 5b. Hourly quota cap, backoff profile silence, pause toggle, and boot skip ----
{
  say('[5b] human-speed quota cap, backoff profile silence, pause/resume, and reload skip');
  const wQ = makeWorld({
    gsPapers: [{ id: 'a', title: 'Alpha Paper On Citation Verification', n: 4, cites: '11' }],
    s2Papers: [{ paperId: 'sa', title: 'Alpha Paper On Citation Verification', citationCount: 2 }],
    s2Cites: { sa: ['W1', 'W2'] },
    gsCites: { '11': { 0: { items: ['W1', 'W2', 'W3', 'W4'], next: null } } }
  });
  const eQ = await makeEnv(base(), wQ.handler);
  // Seed 8 GS requests in the past 10 minutes -> hourly quota exhausted!
  const now = Date.now();
  eQ.store.crossCheck = {
    version: 2,
    key: 'U|123',
    gsReqLog: Array.from({ length: 8 }, (_, i) => now - 10 * 60000 + i * 1000)
  };
  await eQ.mod.updateCitations();
  await settle(eQ);
  check('hourly quota reached: 0 Scholar citing pages requested', wQ.log.gsPages.length === 0, JSON.stringify(wQ.log.gsPages));
  check('status enters quota state (not error/blocked)', cc(eQ).status.state === 'quota', JSON.stringify(cc(eQ).status));

  // Complete backoff silence: while blocked.gs > now and gsSeen exists, updateCitations skips fetchScholar!
  wQ.reset();
  cc(eQ).blocked.gs = Date.now() + 2 * HOUR;
  const okSilent = await eQ.mod.updateCitations();
  await settle(eQ);
  check('during GS backoff, updateCitations makes 0 Scholar profile requests and uses gsSeen cache',
    okSilent === true && wQ.log.profile === 0 && /冷却中/.test(eQ.store.lastError || ''),
    JSON.stringify({ ok: okSilent, profile: wQ.log.profile, err: eQ.store.lastError }));

  // Pause / resume toggle
  cc(eQ).blocked.gs = 0;
  cc(eQ).gsReqLog = [];
  eQ.alarms.cleared.length = 0;
  const pRes = await eQ.send({ type: 'crossCheckTogglePause' });
  check('crossCheckTogglePause pauses and clears alarm',
    pRes && pRes.ok === true && pRes.paused === true && cc(eQ).paused === true && eQ.alarms.cleared.includes('crossCheckTick'));
  wQ.reset(); ago(eQ);
  await eQ.mod.ccTick();
  check('while paused, ccTick makes 0 Scholar requests', wQ.log.gsPages.length === 0);
  const runWhilePaused = await eQ.send({ type: 'crossCheckRun' });
  check('crossCheckRun refuses while paused', runWhilePaused && runWhilePaused.ok === false);
  const rRes = await eQ.send({ type: 'crossCheckTogglePause' });
  check('second toggle resumes calibration', rRes && rRes.ok === true && rRes.paused === false && cc(eQ).paused === false);

  // Boot refresh skip when refreshed within 15 minutes
  check('shouldSkipBootRefresh returns true right after a fresh update', await eQ.mod.shouldSkipBootRefresh(Date.now()) === true);
  check('shouldSkipBootRefresh returns false after 20 minutes', await eQ.mod.shouldSkipBootRefresh(Date.now() + 20 * 60000) === false);
}

// ---- 6. Scholar captcha/block backoff & partial upstream resilience ----
{
  say('[6] Scholar blocks: stop, back off, keep data, and survive profile captcha via cache');
  const w = makeWorld({ gsMode: 'captcha' });
  const e = await makeEnv(base(), w.handler);
  await e.mod.updateCitations();
  await settle(e);
  const st = cc(e);
  check('stopped after 1 blocked Scholar request', w.log.gsPages.length + w.log.gsDetails.length === 1, JSON.stringify({ p: w.log.gsPages, d: w.log.gsDetails }));
  check('immediate lower bound (4+2+7+5=18) preserved even while GS citing pages blocked', e.store.citations === '18', `citations=${e.store.citations}`);
  check('backoff is ~2 hours and status is blocked', st.blocked.gs - Date.now() > 1.9 * HOUR && st.status.state === 'blocked');

  // Escalates to ~6h on second consecutive block.
  w.reset(); ago(e); cc(e).blocked.gs = Date.now() - 1;
  await e.mod.ccTick();
  check('second consecutive block escalates to ~6 hours', cc(e).blockStreak.gs === 2 && cc(e).blocked.gs - Date.now() > 5.9 * HOUR);

  // If GS profile itself hits captcha (after backoff ended) while gsSeen cache exists, combined mode keeps working!
  cc(e).blocked.gs = 0;
  w.profileMode = 'captcha';
  w.s2Papers[2].citationCount = 6; // Delta S2-only grew 5 -> 6
  const okFallback = await e.mod.updateCitations();
  check('profile captcha falls back to gsSeen cache without failing or zeroing',
    okFallback === true && e.store.citations === '19' && /已保留上次缓存/.test(e.store.lastError || ''),
    `ok=${okFallback} c=${e.store.citations} err=${e.store.lastError}`);
}

// ---- 7. Other failure modes (redirect throw, 429, S2 429, unknown, empty, repeat) ----
{
  say('[7] failure modes: redirect throw, 429, S2 429, unknown, empty, repeat');
  const eThrow = await makeEnv(base(), makeWorld({ gsMode: 'throw' }).handler);
  await eThrow.mod.updateCitations(); await settle(eThrow);
  check('fetch throw counts as GS block', cc(eThrow).blocked.gs > Date.now());

  const e429 = await makeEnv(base(), makeWorld({ gsMode: 'sorry429' }).handler);
  await e429.mod.updateCitations(); await settle(e429);
  check('HTTP 429 counts as GS block and records reason in lastError', cc(e429).blocked.gs > Date.now() && /429/.test(cc(e429).lastError || ''), cc(e429).lastError);

  const eTo = await makeEnv(base(), makeWorld({ gsMode: 'timeout' }).handler);
  await eTo.mod.updateCitations(); await settle(eTo);
  check('timeout cools GS ~30m without escalating blockStreak to 6h/24h',
    cc(eTo).blockStreak.gs === 0 && cc(eTo).blocked.gs - Date.now() > 25 * 60000 && cc(eTo).blocked.gs - Date.now() < 35 * 60000 && /请求超时/.test(cc(eTo).lastError || ''),
    JSON.stringify({ streak: cc(eTo).blockStreak.gs, waitMin: (cc(eTo).blocked.gs - Date.now()) / 60000, err: cc(eTo).lastError }));

  // Same-origin background tab fetch: opens inactive anchor tab, executes script, always closes tab, records lastBlockedUrl on block.
  const wTab = makeWorld({
    gsPapers: [{ id: 'a', title: 'Alpha Paper On Citation Verification', n: 4, cites: '11' }],
    s2Papers: [{ paperId: 'sa', title: 'Alpha Paper On Citation Verification', citationCount: 2 }],
    s2Cites: { sa: ['W1', 'W2'] },
    gsCites: { '11': { 0: { items: ['W1', 'W2', 'W3', 'W4'], next: null } } }
  });
  const eTab = await makeEnv(base(), wTab.handler, { sameOriginTab: true });
  await eTab.mod.updateCitations({ crossCheckForce: true }); await settle(eTab);
  check('same-origin tab fetch opens inactive anchor tab and closes it cleanly',
    eTab.tabStats.createdTabs.length === 1
    && eTab.tabStats.createdTabs[0].active === false
    && /about\.html$/.test(eTab.tabStats.createdTabs[0].url)
    && eTab.tabStats.removedTabs.length === 1
    && cc(eTab).summary.complete === true,
    JSON.stringify(eTab.tabStats));

  const eTabBlk = await makeEnv(base(), makeWorld({ gsMode: 'captcha' }).handler, { sameOriginTab: true });
  await eTabBlk.mod.updateCitations({ crossCheckForce: true }); await settle(eTabBlk);
  check('same-origin tab still closes on captcha and saves lastBlockedUrl',
    eTabBlk.tabStats.createdTabs.length === eTabBlk.tabStats.removedTabs.length
    && eTabBlk.tabStats.createdTabs.length > 0
    && /^https:\/\/scholar\.google\.com\//.test(cc(eTabBlk).lastBlockedUrl || ''),
    JSON.stringify({ stats: eTabBlk.tabStats, url: cc(eTabBlk).lastBlockedUrl }));

  const wS2 = makeWorld({ s2Mode: '429' });
  const eS2 = await makeEnv(base(), wS2.handler);
  await eS2.mod.updateCitations(); await settle(eS2);
  check('S2 429 backs off ~10 min and stops after 1 call',
    cc(eS2).blocked.s2 - Date.now() > 9 * 60 * 1000 && wS2.log.s2Cites.length === 1);

  const wUnk = makeWorld({ gsMode: 'unknown' });
  const eUnk = await makeEnv(base(), wUnk.handler);
  await eUnk.mod.updateCitations(); await settle(eUnk);
  check('unknown page cools GS ~30m without escalating blockStreak',
    cc(eUnk).blockStreak.gs === 0 && cc(eUnk).blocked.gs - Date.now() > 25 * 60 * 1000 && (wUnk.log.gsPages.length + wUnk.log.gsDetails.length === 1));

  const wRep = makeWorld({
    gsMode: 'repeat',
    gsPapers: [{ id: 'a', title: 'Alpha Paper On Citation Verification', n: 50, cites: '11,12' }],
    s2Papers: [{ paperId: 'sa', title: 'Alpha Paper On Citation Verification', citationCount: 2 }],
    s2Cites: { sa: ['W1', 'W2'] }
  });
  const eRep = await makeEnv(base(), wRep.handler);
  await eRep.mod.updateCitations(); await settle(eRep);
  check('repeating page stops without looping', wRep.log.gsPages.length <= 2);
}

// ---- 8. Single-source modes do NOT run cross-check ----
{
  say('[8] single-source modes make zero citing-list requests');
  for (const src of ['scholar', 'semanticscholar']) {
    const w = makeWorld();
    const e = await makeEnv(base({}, src), w.handler);
    const ok = await e.mod.updateCitations(); await settle(e);
    check(`${src} mode: refresh works and makes 0 citing-list calls`,
      ok === true && w.log.gsPages.length === 0 && w.log.s2Cites.length === 0 && cc(e) === undefined);
  }
  const wMissing = makeWorld();
  const eMissing = await makeEnv(base({ semanticScholarId: '' }, 'combined'), wMissing.handler);
  const okMissing = await eMissing.mod.updateCitations();
  check('combined mode with missing S2 id fails clearly with 0 requests',
    okMissing === false && wMissing.log.profile === 0 && /同时填写/.test(eMissing.store.lastError || ''));
}

// ---- 9. Snapshot reporting & Share card in combined mode ----
{
  say('[9] homepage snapshot & share card support combined source');
  const snapRes = await env.send({ type: 'previewSnapshot' });
  const snap = snapRes && snapRes.snapshot;
  check('previewSnapshot succeeded', !!(snapRes && snapRes.ok && snap), JSON.stringify(snapRes));
  check('snapshot provider is combined with both upstream authorIds',
    snap.source.provider === 'combined' && snap.source.authorIds.scholar === 'U' && snap.source.authorIds.semanticscholar === '123',
    JSON.stringify(snap.source));
  check('snapshot metrics include total 21 and breakdown',
    snap.metrics.citations === 21 && snap.metrics.breakdown && snap.metrics.breakdown.complete === true,
    JSON.stringify(snap.metrics));

  const shareSrc = fs.readFileSync(path.join(ROOT, 'share', 'share.js'), 'utf8');
  const shareMod = await import('data:text/javascript;base64,' + Buffer.from(
    'const window = {}; const document = { addEventListener() {} };\n' + shareSrc + '\nexport const Share = window.CiteBeatShare;'
  ).toString('base64'));
  const model = shareMod.Share.buildShareModel(env.store);
  check('share card resolves combined label, trackingKey, and growth +1',
    model.ready === true && model.source === 'CiteBeat Combined' && model.trackingKey === 'combined:U|123' && model.periodDelta === 1,
    JSON.stringify({ ready: model.ready, source: model.source, trackingKey: model.trackingKey, periodDelta: model.periodDelta }));
}

// ---- 9b. Optional citing-paper lists in the snapshot come from the local ledger ----
{
  say('[9b] citedBy lists in combined mode use only the stored ledger');
  const runColdStart = async (extra) => {
    const w = makeWorld();
    const e = await makeEnv(base(extra), w.handler);
    await e.mod.updateCitations({ crossCheckForce: true });
    await settle(e);
    for (let t = 0; t < 3; t++) { ago(e); await e.mod.ccTick({ force: true }); }
    return { w, e };
  };
  const off = await runColdStart({});
  const on = await runColdStart({ endpointIncludeCitedBy: true });
  check('the option does not change how many Scholar / S2 requests are made',
    on.w.log.gsPages.length === off.w.log.gsPages.length && on.w.log.gsDetails.length === off.w.log.gsDetails.length
    && on.w.log.s2Cites.length === off.w.log.s2Cites.length && on.w.log.profile === off.w.log.profile,
    JSON.stringify({ on: on.w.log, off: off.w.log }));

  const offSnap = (await off.e.send({ type: 'previewSnapshot' })).snapshot;
  check('option off: no citedBy fields', offSnap.papers.every(p => !('citedBy' in p) && !('citedByComplete' in p)));

  const before = on.e.fetchLog.length;
  const snap = (await on.e.send({ type: 'previewSnapshot' })).snapshot;
  check('building the snapshot sends no request', on.e.fetchLog.length === before);
  const byTitle = (prefix) => snap.papers.find(p => p.title.startsWith(prefix));
  const alpha = byTitle('Alpha');
  const src = Object.fromEntries(alpha.citedBy.map(i => [i.title, i.sources.join('+')]));
  check('Alpha lists the deduplicated union A..E with the sources of each work',
    alpha.citedBy.length === 5 && src['Work A'] === 'semanticscholar' && src['Work B'] === 'scholar+semanticscholar'
    && src['Work C'] === 'scholar+semanticscholar' && src['Work D'] === 'scholar' && src['Work E'] === 'scholar',
    JSON.stringify(alpha.citedBy));
  check('Alpha is complete and its items carry year and the stored links',
    alpha.citedByComplete === true && alpha.citedBy.every(i => i.year === 2025 || i.year === 2026)
    && alpha.citedBy.find(i => i.title === 'Work D').url === 'https://x.example/Work%20D'
    && alpha.citedBy.find(i => i.title === 'Work A').url === 'https://www.semanticscholar.org/paper/cWork%20A',
    JSON.stringify(alpha.citedBy));
  check('Beta lists X, Y, Z', byTitle('Beta').citedBy.map(i => i.title).sort().join(',') === 'Work X,Work Y,Work Z');
  const gamma = byTitle('Gamma');
  const delta = byTitle('Delta');
  check('single-source papers have no stored list and say so',
    gamma.citedBy.length === 0 && gamma.citedByComplete === false && delta.citedBy.length === 0 && delta.citedByComplete === false);
  check('counts and schema version unchanged', alpha.citations === 5 && snap.metrics.citations === 20 && snap.schemaVersion === 1);
}

// ---- 10. Manual buttons & switching away clears alarm ----
{
  say('[10] manual run/reset and source switch cleanup');
  const w = makeWorld();
  const e = await makeEnv(base(), w.handler);
  const r1 = await e.send({ type: 'crossCheckRun' }); await settle(e);
  check('crossCheckRun succeeds', r1 && r1.ok === true);

  w.reset();
  const r2 = await e.send({ type: 'crossCheckReset' }); await settle(e);
  check('crossCheckReset clears cache and re-fetches paired lists', r2 && r2.ok === true && w.log.s2Cites.length === 2);

  const single = await makeEnv(base({}, 'scholar'), w.handler);
  const r3 = await single.send({ type: 'crossCheckReset' });
  check('crossCheckReset refuses outside combined mode', r3 && r3.ok === false);

  e.alarms.cleared.length = 0; w.reset();
  const oldS = e.store.settings;
  const newS = { ...oldS, source: 'scholar' };
  e.store.settings = newS;
  for (const fn of e.listeners.storageChanged) await fn({ settings: { oldValue: oldS, newValue: newS } }, 'local');
  await settle(e);
  check('switching from combined to scholar clears crossCheckTick alarm', e.alarms.cleared.includes('crossCheckTick'));
}

// ---- 10b. Reload / v1 upgrade restores badge and recomputes v2 summary without undefined ----
{
  say('[10b] v1 -> v2 upgrade on boot & badge restore on reload');
  const v1Store = {
    settings: { source: 'combined', scholarId: 'U', semanticScholarId: '123', baselineMode: 'manual' },
    citations: '907',
    currentPapersKey: 'scholar:U',
    crossCheck: {
      version: 1,
      key: 'U|123',
      plannedAt: 100,
      targets: {
        a: { title: 'Alpha', gs: { id: 'g1', citesId: '11', count: 10 }, s2: { id: 's1', count: 7 } },
        b: { title: 'S2 Only', gs: null, s2: { id: 's2', count: 5 } }
      },
      papers: {},
      blocked: { gs: Date.now() + 3600000, s2: 0 },
      status: { state: 'blocked', at: 100 },
      summary: { union: 5, both: 0, gsOnly: 0, s2Only: 5, papers: 2, verifiedPapers: 1, complete: false }
    }
  };
  const eBoot = await makeEnv(v1Store, async () => { throw new Error('no network expected on boot'); });
  await eBoot.mod.restoreBadgeFromStorage();
  check('restoreBadgeFromStorage immediately restores badge after reload', eBoot.badge.text === '907', `badge=${eBoot.badge.text}`);
  await eBoot.mod.ccBoot();
  check('ccBoot persists upgraded v2 summary with numeric totalGsCount & totalS2Count',
    eBoot.store.crossCheck.version === 2
    && eBoot.store.crossCheck.summary.totalGsCount === 10
    && eBoot.store.crossCheck.summary.totalS2Count === 12
    && eBoot.store.crossCheck.summary.dedupPapers === 1,
    JSON.stringify(eBoot.store.crossCheck.summary));
  check('ccBoot projects combined count (10 + 5 = 15) and updates badge & trackingKey',
    eBoot.store.citations === '15' && eBoot.badge.text === '15' && eBoot.store.currentPapersKey === 'combined:U|123',
    JSON.stringify({ c: eBoot.store.citations, b: eBoot.badge.text, k: eBoot.store.currentPapersKey }));
}

// ---- 11. Options DEFAULTS / save parity & packaging parity ----
{
  say('[11] options parity and packaging parity');
  const bg = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  const opt = fs.readFileSync(path.join(ROOT, 'options', 'options.js'), 'utf8');
  const keysOf = (src, re) => { const m = re.exec(src); return m ? [...m[1].matchAll(/^\s+(\w+)\s*(?::|,\s*$)/gm)].map(x => x[1]) : []; };

  const settingKeys = keysOf(bg, /const DEFAULT_SETTINGS = \{([\s\S]*?)\n\};/);
  const formDefaults = keysOf(opt, /const DEFAULTS = \{([\s\S]*?)\n\};/);
  check('found settings in background.js without legacy crossCheckEnabled', settingKeys.length > 10 && !settingKeys.includes('crossCheckEnabled'));
  const missingDefault = settingKeys.filter(k => !formDefaults.includes(k));
  check('options.js DEFAULTS covers every background setting', missingDefault.length === 0, missingDefault.join(', '));

  const saveHandler = /\$\('save'\)\.addEventListener\('click'[\s\S]*?\n\}\);/.exec(opt);
  const written = saveHandler ? keysOf(saveHandler[0], /settings: \{([\s\S]*?)\n    \},/) : [];
  const fromForm = keysOf(opt, /function readEndpointForm\(\) \{[\s\S]*?const values = \{([\s\S]*?)\n  \};/);
  const covered = new Set([...written, ...fromForm]);
  const dropped = settingKeys.filter(k => !covered.has(k));
  check('every setting is written by the save handler', dropped.length === 0, dropped.join(', '));

  const files = [...bg.matchAll(/importScripts\(\s*'([^']+)'/g)].map(m => m[1]);
  check('background.js imports crosscheck.js', files.includes('crosscheck.js'));
  for (const f of files) {
    for (const packer of ['pack.sh', 'pack.ps1']) {
      check(`${packer} ships ${f}`, fs.readFileSync(path.join(ROOT, packer), 'utf8').includes(f));
    }
  }
}

say(`\n${passed} passed, ${failed} failed`);
if (failed) { say('Failed:\n  - ' + failures.join('\n  - ')); process.exit(1); }
