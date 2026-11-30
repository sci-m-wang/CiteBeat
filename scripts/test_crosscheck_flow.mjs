#!/usr/bin/env node
// End-to-end tests for the cross-source verification flow in background.js:
// planning, pacing, resuming, backing off, and what must NOT be requested.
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

// ---- a scripted Scholar + Semantic Scholar ----
const EMPTY_PAGE = '<html><body><div id="gs_res_ccl_mid"></div></body></html>';

function gsPage(items, next, total) {
  const blocks = items.map(t =>
    `<div class="gs_r gs_or gs_scl"><div class="gs_ri"><h3 class="gs_rt"><a href="https://x.example/${encodeURIComponent(t)}">${t}</a></h3>`
    + `<div class="gs_a">Some Author - Venue, 2025 - site</div></div></div>`).join('');
  const nav = next == null ? '' : `<div id="gs_n"><a href="/scholar?start=${next}&amp;hl=en&amp;cites=1">Next</a></div>`;
  return `<html><body><div id="gs_ab_md"><div class="gs_ab_mdw">About ${total} results (0.05 sec)</div></div>`
       + `<div id="gs_res_ccl_mid">${blocks}</div>${nav}</body></html>`;
}

function makeWorld(over = {}) {
  const w = {
    gsPapers: [
      { id: 'a', title: 'Alpha Paper On Citation Verification', n: 4, cites: '11,12' },
      { id: 'b', title: 'Beta Paper On Cross Source Matching', n: 2, cites: '21' }
    ],
    s2Papers: [
      { paperId: 'sa', title: 'Alpha Paper On Citation Verification', citationCount: 3 },
      { paperId: 'sb', title: 'Beta Paper On Cross Source Matching', citationCount: 2 }
    ],
    // The motivating example: Semantic Scholar {A,B,C}, Scholar {B,C,D,E}.
    s2Cites: { sa: ['Work A', 'Work B', 'Work C'], sb: ['Work X', 'Work Y'] },
    gsCites: {
      '11,12': { 0: { items: ['Work B', 'Work C', 'Work D'], next: 3 }, 3: { items: ['Work E'], next: null } },
      '21': { 0: { items: ['Work Y', 'Work Z'], next: null } }
    },
    gsMode: 'ok',   // ok | captcha | sorry429 | throw | unknown | empty | repeat
    s2Mode: 'ok',   // ok | 429
    profileMode: 'ok',
    log: { gsPages: [], s2Cites: [], profile: 0, s2Author: 0 }
  };
  Object.assign(w, over);

  w.handler = async (url) => {
    if (/scholar\.google\.com\/citations\?/.test(url)) {
      w.log.profile++;
      if (w.profileMode === 'captcha') return { body: CAPTCHA };
      const total = w.gsPapers.reduce((a, p) => a + p.n, 0);
      const rows = w.gsPapers.map(p => ROW(p.id, p.title, p.n, p.cites)).join('');
      return { body: PROFILE(rows, { c: total, h: 1, i: 1 }) };
    }
    if (/scholar\.google\.com\/scholar\?/.test(url)) {
      const cites = /cites=([\d,]+)/.exec(url)[1];
      const start = Number(/start=(\d+)/.exec(url)[1]);
      w.log.gsPages.push({ cites, start });
      switch (w.gsMode) {
        case 'captcha': return { body: CAPTCHA };
        case 'sorry429': return { status: 429, body: SORRY };
        case 'throw': throw new TypeError('Failed to fetch');
        case 'unknown': return { body: UNKNOWN };
        case 'empty': return { body: EMPTY_PAGE };
        case 'repeat': return { body: gsPage(['Work B', 'Work C'], start + 2, 99) };
        default: break;
      }
      const pages = w.gsCites[cites] || {};
      const page = pages[start];
      if (!page) return { body: EMPTY_PAGE };
      const total = Object.values(pages).reduce((a, p) => a + p.items.length, 0);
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
      return { body: { data: w.s2Papers, next: null } };
    }
    if (/semanticscholar\.org\/graph\/v1\/author\/[^/?]+\?/.test(url)) {
      w.log.s2Author++;
      const sum = w.s2Papers.reduce((a, p) => a + p.citationCount, 0);
      return { body: { citationCount: sum, paperCount: w.s2Papers.length, hIndex: 1 } };
    }
    return { status: 404, body: '' };
  };
  w.reset = () => { w.log = { gsPages: [], s2Cites: [], profile: 0, s2Author: 0 }; };
  return w;
}

const base = (extra = {}, source = 'scholar') => ({
  settings: { source, scholarId: 'U', semanticScholarId: '123', crossCheckEnabled: true, baselineMode: 'manual', ...extra }
});

// Let the fire-and-forget chain (refresh -> plan -> tick) finish.
async function settle(env) {
  for (let i = 0; i < 6; i++) {
    await new Promise(r => setTimeout(r, 20));
    await env.mod.ccExclusive(async () => {});
  }
}
const cc = (env) => env.store.crossCheck;
const rowOf = (env, prefix) => cc(env).summary.rows.find(r => r.title.startsWith(prefix));
const ago = (env) => { cc(env).lastTickAt = 0; };   // pretend the previous batch was long ago
const HOUR = 3600 * 1000;

say('Testing: cross-source verification flow\n');

// ---- 1. first run verifies everything ----
let world, env;
{
  say('[1] first run: S2 {A,B,C} + Scholar {B,C,D,E}');
  world = makeWorld();
  env = await makeEnv(base(), world.handler);
  const ok = await env.mod.updateCitations({ crossCheckForce: true });
  await settle(env);
  const s = cc(env).summary;
  check('main refresh succeeded', ok === true);
  check('the example paper unions to 5', rowOf(env, 'Alpha').union === 5, JSON.stringify(rowOf(env, 'Alpha')));
  check('shared / Scholar-only / Semantic-Scholar-only = 2 / 2 / 1',
    rowOf(env, 'Alpha').both === 2 && rowOf(env, 'Alpha').gsOnly === 2 && rowOf(env, 'Alpha').s2Only === 1);
  check('headline union is the sum over papers (5 + 3)', s.union === 8, `union=${s.union}`);
  check('marked complete and idle', s.complete === true && cc(env).status.state === 'idle');
  const firstGs = env.fetchLog.findIndex(u => /scholar\?/.test(u));
  const lastS2 = env.fetchLog.map((u, i) => /\/citations\?/.test(u) ? i : -1).reduce((a, b) => Math.max(a, b), -1);
  check('cheap Semantic Scholar lists are fetched before any Scholar page', lastS2 >= 0 && firstGs > lastS2, `lastS2=${lastS2} firstGs=${firstGs}`);
  check('Scholar requests carry the browser session', env.fetchInits.filter(r => /scholar\.google\.com/.test(r.url)).every(r => r.credentials === 'include'));
  check('Semantic Scholar requests carry none', env.fetchInits.filter(r => /semanticscholar\.org/.test(r.url)).every(r => r.credentials === 'omit'));
  check('the alarm is cleared once nothing is pending', env.alarms.cleared.includes('crossCheckTick'));
}

// ---- 2. nothing changed: no listing requests at all ----
{
  say('[2] unchanged counts cost no listing requests');
  world.reset();
  const before = env.fetchLog.length;
  ago(env);
  await env.mod.updateCitations();
  await settle(env);
  const added = env.fetchLog.slice(before);
  check('no Scholar cited-by pages', world.log.gsPages.length === 0, JSON.stringify(world.log.gsPages));
  check('no Semantic Scholar citation lists', world.log.s2Cites.length === 0);
  check('Semantic Scholar counts are reused from the short cache, not re-requested', world.log.s2Author === 0, `author requests=${world.log.s2Author}`);
  check('only the cheap profile refresh was made', added.every(u => /citations\?user=/.test(u)), added.join(' | '));
  check('result is unchanged', cc(env).summary.union === 8);
}

// ---- 3. one Scholar count changes: only that list is re-fetched ----
{
  say('[3] a changed Scholar count re-fetches only that paper');
  world.reset();
  world.gsPapers[0].n = 5;
  world.gsCites['11,12'][3].items = ['Work E', 'Work F'];
  ago(env);
  await env.mod.updateCitations();
  await settle(env);
  check('only the changed paper was listed on Scholar', world.log.gsPages.length === 2 && world.log.gsPages.every(p => p.cites === '11,12'), JSON.stringify(world.log.gsPages));
  check('the other paper was not touched', !world.log.gsPages.some(p => p.cites === '21'));
  check('no Semantic Scholar lists were re-fetched', world.log.s2Cites.length === 0);
  check('the new citing work is picked up', rowOf(env, 'Alpha').union === 6 && rowOf(env, 'Alpha').gsOnly === 3, JSON.stringify(rowOf(env, 'Alpha')));
  check('the unchanged paper keeps its result', rowOf(env, 'Beta').union === 3);
}

// ---- 4. one Semantic Scholar count changes ----
{
  say('[4] a changed Semantic Scholar count re-fetches only that source');
  world.reset();
  world.s2Papers[1].citationCount = 3;
  world.s2Cites.sb = ['Work X', 'Work Y', 'Work W'];
  ago(env);
  await env.mod.updateCitations({ crossCheckForce: true });   // force: bypass the 10 minute cache of S2 counts
  await settle(env);
  check('exactly one Semantic Scholar list', eq(world.log.s2Cites, ['sb']), JSON.stringify(world.log.s2Cites));
  check('no Scholar pages at all', world.log.gsPages.length === 0);
  check('the paper gained its new work', rowOf(env, 'Beta').union === 4 && rowOf(env, 'Beta').s2Only === 2, JSON.stringify(rowOf(env, 'Beta')));
}
function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

// ---- 5. long Scholar lists resume across a restart ----
{
  say('[5] a long list is fetched in batches and resumes after a restart');
  const w = makeWorld({
    gsPapers: [{ id: 'a', title: 'Alpha Paper On Citation Verification', n: 10, cites: '11,12' }],
    s2Papers: [{ paperId: 'sa', title: 'Alpha Paper On Citation Verification', citationCount: 1 }],
    s2Cites: { sa: ['Work S'] },
    gsCites: { '11,12': {
      0: { items: ['W1', 'W2'], next: 2 }, 2: { items: ['W3', 'W4'], next: 4 },
      4: { items: ['W5', 'W6'], next: 6 }, 6: { items: ['W7', 'W8'], next: 8 },
      8: { items: ['W9', 'W10'], next: null } } }
  });
  const e1 = await makeEnv(base(), w.handler);
  await e1.mod.updateCitations();
  await settle(e1);
  check('one batch is capped at 3 Scholar pages', w.log.gsPages.length === 3, JSON.stringify(w.log.gsPages));
  check('progress is saved, not applied yet', cc(e1).cursor && cc(e1).cursor.start === 6 && !cc(e1).papers[Object.keys(cc(e1).papers)[0]].gs);
  check('status says it is still running', cc(e1).status.state === 'running');
  check('the next batch is scheduled', e1.alarms.created.some(a => a.name === 'crossCheckTick'));

  // A new worker, same storage: the service worker was stopped and restarted.
  const e2 = await makeEnv(e1.store, w.handler);
  w.reset();
  cc(e2).lastTickAt = 0;
  await e2.mod.ccTick();
  check('resumes from the saved offset, not from the start', eq(w.log.gsPages.map(p => p.start), [6, 8]), JSON.stringify(w.log.gsPages));
  const row = cc(e2).summary.rows[0];
  check('the finished list has all ten works', row.gsList === 10 && row.union === 11, JSON.stringify(row));
  check('the cursor is cleared afterwards', cc(e2).cursor === null);
}

// ---- 6. Scholar blocks: stop, keep data, back off, recover ----
{
  say('[6] a verification page stops Scholar work and backs off');
  const w = makeWorld({ gsMode: 'captcha' });
  const e = await makeEnv(base(), w.handler);
  await e.mod.updateCitations();
  await settle(e);
  const st = cc(e);
  check('exactly one Scholar page was requested, then it stopped', w.log.gsPages.length === 1, JSON.stringify(w.log.gsPages));
  check('Semantic Scholar work still completed', w.log.s2Cites.length === 2 && rowOf(e, 'Alpha').s2List === 3);
  check('backoff is about two hours', st.blocked.gs - Date.now() > 1.9 * HOUR && st.blocked.gs - Date.now() < 2.1 * HOUR, `${(st.blocked.gs - Date.now()) / HOUR}h`);
  check('status is blocked', st.status.state === 'blocked');
  const next = e.alarms.created.filter(a => a.name === 'crossCheckTick').pop();
  check('the next attempt is scheduled after the backoff, not in a minute', next && next.info.when >= st.blocked.gs, JSON.stringify(next));

  w.reset(); ago(e);
  await e.mod.ccTick();
  check('while backing off, no Scholar request is made', w.log.gsPages.length === 0);

  w.gsMode = 'captcha'; w.reset(); ago(e);
  cc(e).blocked.gs = Date.now() - 1;           // the wait is over...
  await e.mod.ccTick();                         // ...but it blocks again
  check('a second consecutive block waits longer (about six hours)', cc(e).blockStreak.gs === 2 && cc(e).blocked.gs - Date.now() > 5.9 * HOUR, `${cc(e).blockStreak.gs} / ${(cc(e).blocked.gs - Date.now()) / HOUR}h`);

  w.gsMode = 'ok'; w.reset(); ago(e);
  cc(e).blocked.gs = Date.now() - 1;
  await e.mod.ccTick();
  await e.mod.ccTick({ force: true });
  check('recovers and finishes once Scholar lets it through', cc(e).summary.complete === true && rowOf(e, 'Alpha').union === 5);
  check('the block streak resets after a success', cc(e).blockStreak.gs === 0);
}

// ---- 7. a block never erases what was already verified ----
{
  say('[7] a block keeps the previous result');
  world.reset();
  world.gsPapers[1].n = 3;
  world.gsCites['21'][0].items = ['Work Y', 'Work Z', 'Work Q'];
  world.gsMode = 'captcha';
  ago(env);
  await env.mod.updateCitations();
  await settle(env);
  const beta = rowOf(env, 'Beta');
  check('the old Scholar list is still there', beta.gsList === 2 && beta.gsOnly === 1, JSON.stringify(beta));
  check('the paper is reported as not yet re-verified', beta.verified === false, JSON.stringify(beta));
  check('the headline is not claimed complete', cc(env).summary.complete === false);
  world.gsMode = 'ok';
}

// ---- 8. other ways of being turned away ----
{
  say('[8] other failure modes');
  const redirect = makeWorld({ gsMode: 'throw' });
  const e1 = await makeEnv(base(), redirect.handler);
  await e1.mod.updateCitations(); await settle(e1);
  check('a fetch that fails outright (redirect to the verification page) counts as a block', cc(e1).blocked.gs > Date.now() && redirect.log.gsPages.length === 1);

  const s429 = makeWorld({ gsMode: 'sorry429' });
  const e2 = await makeEnv(base(), s429.handler);
  await e2.mod.updateCitations(); await settle(e2);
  check('HTTP 429 counts as a block', cc(e2).blocked.gs > Date.now() && s429.log.gsPages.length === 1);

  const s2 = makeWorld({ s2Mode: '429' });
  const e3 = await makeEnv(base(), s2.handler);
  await e3.mod.updateCitations(); await settle(e3);
  check('Semantic Scholar 429 backs off for about ten minutes', cc(e3).blocked.s2 - Date.now() > 9 * 60 * 1000 && cc(e3).blocked.s2 - Date.now() < 11 * 60 * 1000);
  check('it stops asking Semantic Scholar after the first 429', s2.log.s2Cites.length === 1, JSON.stringify(s2.log.s2Cites));
  check('Scholar work is not held up by a Semantic Scholar block', s2.log.gsPages.length > 0);
}

// ---- 9. unrecognised or empty pages are failures, never "empty" ----
{
  say('[9] unrecognised and empty pages');
  const w = makeWorld({ gsMode: 'unknown' });
  const e = await makeEnv(base(), w.handler);
  await e.mod.updateCitations(); await settle(e);
  check('an unrecognised page is a failure, not an escalating block', cc(e).blockStreak.gs === 0 && Object.keys(cc(e).failures).length > 0);
  const cool = cc(e).blocked.gs - Date.now();
  check('...but it cools Scholar down for about half an hour', cool > 25 * 60 * 1000 && cool < 35 * 60 * 1000, `${cool / 60000} min`);
  check('only one Scholar page was tried, not one per paper', w.log.gsPages.length === 1, JSON.stringify(w.log.gsPages));
  check('nothing was recorded for Scholar', rowOf(e, 'Alpha').gsList === null);

  w.reset(); ago(e);
  await e.mod.ccTick();
  check('while cooling down, no Scholar request is made', w.log.gsPages.length === 0);

  // Let the cooldown lapse twice more: the same job fails a third time.
  for (let i = 0; i < 2; i++) { cc(e).blocked.gs = 0; ago(e); await e.mod.ccTick(); }
  const parked = Object.entries(cc(e).failures).find(([k, f]) => k.endsWith('|gs') && f.n >= 3);
  check('three failures of one job park it', !!parked, JSON.stringify(cc(e).failures));

  w.reset(); cc(e).blocked.gs = 0; ago(e);
  await e.mod.ccTick();
  check('a parked job is not retried, but the next paper is tried', w.log.gsPages.length === 1 && w.log.gsPages[0].cites === '11,12', JSON.stringify(w.log.gsPages));

  const em = makeWorld({ gsMode: 'empty' });
  const e2 = await makeEnv(base(), em.handler);
  await e2.mod.updateCitations(); await settle(e2);
  check('an empty list for a paper that has citations is a failure', Object.keys(cc(e2).failures).some(k => k.endsWith('|gs')) && rowOf(e2, 'Alpha').gsList === null);
  check('...and cools Scholar down as well', cc(e2).blocked.gs > Date.now() && em.log.gsPages.length === 1, `${em.log.gsPages.length} pages`);

  world.reset(); world.gsPapers[0].n = 6; world.gsMode = 'empty'; ago(env);
  await env.mod.updateCitations(); await settle(env);
  const keep = rowOf(env, 'Alpha');
  check('...and an empty answer does not wipe a good list', keep.gsList === 5 && keep.union === 6, JSON.stringify(keep));
  check('...while the paper is reported as not re-verified', keep.verified === false);
  world.gsMode = 'ok'; world.gsPapers[0].n = 5; cc(env).blocked.gs = 0;
}

// ---- 10. a repeating page cannot loop forever ----
{
  say('[10] a page that keeps repeating');
  const w = makeWorld({ gsMode: 'repeat', gsPapers: [{ id: 'a', title: 'Alpha Paper On Citation Verification', n: 50, cites: '11,12' }],
                        s2Papers: [], s2Cites: {} });
  const e = await makeEnv(base(), w.handler);
  await e.mod.updateCitations(); await settle(e);
  check('stops after the page adds nothing new', w.log.gsPages.length <= 2, `${w.log.gsPages.length} pages`);
}

// ---- 11. off means off ----
{
  say('[11] disabled or incomplete setup makes no listing requests');
  for (const [label, extra] of [['disabled', { crossCheckEnabled: false }], ['no Semantic Scholar id', { semanticScholarId: '' }], ['no Scholar id', { scholarId: '' }]]) {
    const w = makeWorld();
    const e = await makeEnv(base(extra), w.handler);
    await e.mod.updateCitations(); await settle(e);
    check(`${label}: nothing cross-checked`, w.log.gsPages.length === 0 && w.log.s2Cites.length === 0 && cc(e) === undefined, JSON.stringify(w.log));
  }
  const w = makeWorld();
  const e = await makeEnv(base(), w.handler, { noCrossCheck: true });
  const ok = await e.mod.updateCitations(); await settle(e);
  check('a missing module only disables the feature; the refresh still works', ok === true && w.log.gsPages.length === 0 && cc(e) === undefined && e.store.citations !== undefined);
}

// ---- 12. Semantic Scholar as the main source ----
{
  say('[12] Semantic Scholar main: Scholar counts come from its profile, cached');
  const w = makeWorld();
  const e = await makeEnv(base({}, 'semanticscholar'), w.handler);
  await e.mod.updateCitations(); await settle(e);
  check('Scholar profile read once for planning', w.log.profile === 1, `profile=${w.log.profile}`);
  check('the example still unions to 5', rowOf(e, 'Alpha') && rowOf(e, 'Alpha').union === 5, JSON.stringify(cc(e).summary.rows));
  w.reset(); ago(e);
  await e.mod.updateCitations(); await settle(e);
  check('a second refresh reuses the cached Scholar counts', w.log.profile === 0);
  w.reset(); ago(e);
  await e.mod.updateCitations({ crossCheckForce: true }); await settle(e);
  check('a manual run re-reads them', w.log.profile === 1);

  const blocked = makeWorld({ profileMode: 'captcha' });
  const e2 = await makeEnv(base({}, 'semanticscholar'), blocked.handler);
  const ok = await e2.mod.updateCitations(); await settle(e2);
  check('with no cached Scholar counts and Scholar blocking, it says so and does nothing else', ok === true && /无法读取两个来源/.test(cc(e2).lastError) && blocked.log.gsPages.length === 0, cc(e2).lastError);

  const e3 = await makeEnv(e.store, blocked.handler);
  cc(e3).gsSeenAt = 0; ago(e3);
  await e3.mod.updateCitations(); await settle(e3);
  check('with cached counts and Scholar blocking, it falls back to the cache', cc(e3).lastError === '' && cc(e3).summary.papers === 2);
}

// ---- 13. turning the setting on and off ----
{
  say('[13] the settings toggle');
  const w = makeWorld();
  const initial = base({ crossCheckEnabled: false });
  const e = await makeEnv(initial, w.handler);
  const fire = async (oldV, newV) => {
    for (const fn of e.listeners.storageChanged) await fn({ settings: { oldValue: oldV, newValue: newV } }, 'local');
    await settle(e);
  };
  const off = initial.settings, on = { ...initial.settings, crossCheckEnabled: true };
  await fire(off, { ...off, periodMinutes: 60 });
  check('editing an unrelated setting does nothing', w.log.profile === 0);
  e.store.settings = on;
  await fire(off, on);
  check('turning it on plans and verifies', cc(e) && cc(e).summary.union === 8, JSON.stringify(cc(e) && cc(e).summary.union));
  e.store.settings = off;
  e.alarms.cleared.length = 0; w.reset();
  await fire(on, off);
  check('turning it off clears the alarm and makes no requests', e.alarms.cleared.includes('crossCheckTick') && w.log.gsPages.length === 0);
}

// ---- 14. the profile page yields the "cited by" link ----
{
  say('[14] cited-by link parsed from the real profile markup');
  const cites6 = '9819285730160157010,10842095575768825123,2442796922018639455,13399556863463218792,3213804484388167360,17799148559171953022';
  const rows = ROW('a', 'Is mamba effective for time series forecasting?', 626, cites6)
             + ROW('b', 'MM-InstructEval', 72, '8563194653570106404,15914121643855921204')
             + ROW('z', 'Can Agents Keep Up with Time?', 0, '');
  const e = await makeEnv({ settings: { source: 'scholar', scholarId: 'U' } }, async () => ({ body: PROFILE(rows, { c: 698, h: 2, i: 2 }) }));
  await e.mod.updateCitations();
  const p = e.store.currentPapers;
  check('all six version ids are kept', p['U:a'] && p['U:a'].citesId === cites6, JSON.stringify(p['U:a']));
  check('a two-id link is kept whole', p['U:b'].citesId === '8563194653570106404,15914121643855921204');
  check('a zero-citation row has no link and a count of 0', p['U:z'].citesId === '' && p['U:z'].citations === 0);
  check('counts still parse', p['U:a'].citations === 626 && p['U:b'].citations === 72);
}

// ---- 15. papers without a link are reported, not guessed at ----
{
  say('[15] papers missing their cited-by link');
  const w = makeWorld({ gsPapers: [
    { id: 'a', title: 'Alpha Paper On Citation Verification', n: 4, cites: undefined },
    { id: 'b', title: 'Beta Paper On Cross Source Matching', n: 2, cites: '21' }] });
  const e = await makeEnv(base(), w.handler);
  await e.mod.updateCitations(); await settle(e);
  const s = cc(e).summary;
  check('no Scholar page is requested for the paper without a link', w.log.gsPages.every(p => p.cites === '21'), JSON.stringify(w.log.gsPages));
  check('it is flagged and the whole is not called complete', s.missingLinks === 1 && s.complete === false);
  check('its Semantic Scholar side is still verified', rowOf(e, 'Alpha').s2List === 3);
  check('status says it is waiting', cc(e).status.state === 'waiting');
  w.gsPapers[0].cites = '11,12'; w.reset(); ago(e);
  await e.mod.updateCitations(); await settle(e);
  check('once the link appears it is picked up', cc(e).summary.complete === true && rowOf(e, 'Alpha').union === 5);
}

// ---- 16. manual buttons ----
{
  say('[16] manual run and reset');
  const w = makeWorld();
  const e = await makeEnv(base(), w.handler);
  const r1 = await e.send({ type: 'crossCheckRun' }); await settle(e);
  check('"run" verifies', r1 && r1.ok === true && cc(e).summary.complete === true);

  w.gsPapers[0].n = 5; w.gsCites['11,12'][3].items = ['Work E', 'Work F'];
  cc(e).blocked.gs = Date.now() + 2 * HOUR; cc(e).blockStreak.gs = 1; ago(e);
  w.reset();
  await e.send({ type: 'crossCheckRun' }); await settle(e);
  check('"run" overrides a backoff once', w.log.gsPages.length > 0 && rowOf(e, 'Alpha').union === 6, JSON.stringify(w.log.gsPages));

  w.reset();
  const r2 = await e.send({ type: 'crossCheckReset' }); await settle(e);
  check('"reset" re-verifies every list from scratch', r2 && r2.ok === true && w.log.s2Cites.length === 2 && w.log.gsPages.length >= 2, JSON.stringify(w.log));
  check('...and ends with the same answer', cc(e).summary.union === 9, `union=${cc(e).summary.union}`);

  const off = await makeEnv(base({ crossCheckEnabled: false }), w.handler);
  const r3 = await off.send({ type: 'crossCheckReset' });
  check('"reset" refuses when the feature is off', r3 && r3.ok === false);
}

// ---- 17. one batch per gap ----
{
  say('[17] batches are spaced out');
  const w = makeWorld({ gsPapers: [{ id: 'a', title: 'Alpha Paper On Citation Verification', n: 10, cites: '11,12' }],
    s2Papers: [], s2Cites: {},
    gsCites: { '11,12': { 0: { items: ['W1', 'W2'], next: 2 }, 2: { items: ['W3', 'W4'], next: 4 }, 4: { items: ['W5', 'W6'], next: 6 }, 6: { items: ['W7', 'W8'], next: 8 }, 8: { items: ['W9'], next: null } } } });
  const e = await makeEnv(base(), w.handler);
  await e.mod.updateCitations(); await settle(e);
  const after = w.log.gsPages.length;
  await e.mod.ccTick(); await e.mod.ccTick();
  check('extra ticks inside the gap do no work', w.log.gsPages.length === after, `${after} -> ${w.log.gsPages.length}`);
}

// ---- 17b. a partial-looking refresh must not drive planning ----
{
  say('[17b] a refresh that looks partial is not a basis for planning');
  // 25 papers known, but this fetch returns only 10: the main refresh keeps its
  // old paper list, and cross-checking must not treat the 10 as the truth.
  const known = {};
  for (let i = 1; i <= 25; i++) known['U:p' + i] = { id: 'U:p' + i, title: 'Known Paper Number ' + i, citations: 3, url: 'u' };
  const initial = { ...base(), currentPapers: known, currentPapersKey: 'scholar:U', baselinePapers: known, baselineAt: 1, baselineKey: 'scholar:U', citations: '75' };
  const rows = Array.from({ length: 10 }, (_, i) => ROW('p' + (i + 1), 'Known Paper Number ' + (i + 1), 3, String(100 + i))).join('');
  const seen = [];
  const e = await makeEnv(initial, async (url) => {
    seen.push(url);
    return /citations\?user=/.test(url) ? { body: PROFILE(rows, { c: 30, h: 3, i: 0 }) } : { status: 404, body: '' };
  });
  await e.mod.updateCitations(); await settle(e);
  check('the main refresh flags the short list', /本次只抓到/.test(e.store.lastError || ''), e.store.lastError);
  check('no cross-check plan was made from it', cc(e) === undefined, JSON.stringify(cc(e) && Object.keys(cc(e).targets)));
  check('and nothing beyond the profile page was requested', seen.every(u => /citations\?user=/.test(u)), seen.join(' | '));
}

// ---- 19. the options page must not silently drop a setting on save ----
{
  say('[19] every setting survives a save from the options page');
  const bg = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  const opt = fs.readFileSync(path.join(ROOT, 'options', 'options.js'), 'utf8');
  // Keys appear as `name: value` or, for shorthand properties, as `name,`.
  const keysOf = (src, re) => { const m = re.exec(src); return m ? [...m[1].matchAll(/^\s+(\w+)\s*(?::|,\s*$)/gm)].map(x => x[1]) : []; };

  const settingKeys = keysOf(bg, /const DEFAULT_SETTINGS = \{([\s\S]*?)\n\};/);
  const formDefaults = keysOf(opt, /const DEFAULTS = \{([\s\S]*?)\n\};/);
  check('found the settings in background.js', settingKeys.length > 10, String(settingKeys.length));
  const missingDefault = settingKeys.filter(k => !formDefaults.includes(k));
  check('options.js DEFAULTS covers every background setting', missingDefault.length === 0, missingDefault.join(', '));

  // The save handler rebuilds `settings` from scratch: a key it does not list is lost.
  const saveHandler = /\$\('save'\)\.addEventListener\('click'[\s\S]*?\n\}\);/.exec(opt);
  const written = saveHandler ? keysOf(saveHandler[0], /settings: \{([\s\S]*?)\n    \},/) : [];
  const fromForm = keysOf(opt, /function readEndpointForm\(\) \{[\s\S]*?const values = \{([\s\S]*?)\n  \};/);
  const covered = new Set([...written, ...fromForm]);
  const dropped = settingKeys.filter(k => !covered.has(k));
  check('every setting is written by the save handler', dropped.length === 0, dropped.join(', '));
  check('the cross-check switch is among them', covered.has('crossCheckEnabled'));
}

// ---- 18. the module must ship ----
{
  say('[18] every importScripts() file is packaged');
  const bg = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  const files = [...bg.matchAll(/importScripts\(\s*'([^']+)'/g)].map(m => m[1]);
  check('background.js imports at least one script', files.length > 0);
  for (const f of files) {
    check(`${f} exists`, fs.existsSync(path.join(ROOT, f)));
    for (const packer of ['pack.sh', 'pack.ps1']) {
      const p = path.join(ROOT, packer);
      if (!fs.existsSync(p)) { check(`${packer} exists`, false); continue; }
      check(`${packer} copies ${f}`, fs.readFileSync(p, 'utf8').includes(f));
    }
  }
}

say(`\n${passed} passed, ${failed} failed`);
if (failed) { say('Failed:\n  - ' + failures.join('\n  - ')); process.exit(1); }
