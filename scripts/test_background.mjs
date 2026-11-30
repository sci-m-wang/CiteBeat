#!/usr/bin/env node
// Regression tests for the fetch/update pipeline in background.js.
//
// Loads the real service worker source with a chrome.* stub and a scripted
// fetch(), so the actual parsing and storage logic runs end to end.
//
// Usage: node scripts/test_background.mjs [path/to/background.js]

import path from 'path';
import { ROOT, SRC_PATH, say, KEY, ROW, PROFILE, CAPTCHA, UNKNOWN, GOOD_ROWS, goodState, makeEnv } from './lib/harness.mjs';

// ---- Tiny runner ----
let passed = 0, failed = 0;
const failures = [];
function check(label, cond, detail = '') {
  if (cond) { passed++; say(`  PASS  ${label}`); }
  else { failed++; failures.push(label); say(`  FAIL  ${label}${detail ? '  -> ' + detail : ''}`); }
}
const scholar = (html) => async () => ({ body: html });

say(`Testing: ${path.relative(ROOT, SRC_PATH)}\n`);

// 1. The reported bug: captcha page (HTTP 200) must not overwrite a good total.
{
  say('[1] captcha page, previous data present');
  const env = await makeEnv(goodState(), scholar(CAPTCHA));
  const ok = await env.mod.updateCitations();
  check('update reports failure', ok === false);
  check("total still '571' (not overwritten with 0)", env.store.citations === '571', `citations=${JSON.stringify(env.store.citations)}`);
  check('metrics untouched', env.store.metrics.citations === 571 && env.store.metrics.hIndex === 12,
        JSON.stringify(env.store.metrics));
  check('history not polluted', env.store.citationHistory.length === 2 && env.store.citationHistory.every(h => h.total > 0),
        JSON.stringify(env.store.citationHistory.map(h => h.total)));
  check('error mentions the verification page', /人机验证|验证码/.test(env.store.lastError || ''), `lastError=${JSON.stringify(env.store.lastError)}`);
  check('papers + baseline untouched', Object.keys(env.store.currentPapers).length === 3 && Object.keys(env.store.baselinePapers).length === 3);
}

// 2. Unrecognised page (markup change / bad id) must also fail loudly.
{
  say('[2] unrecognised page, previous data present');
  const env = await makeEnv(goodState(), scholar(UNKNOWN));
  const ok = await env.mod.updateCitations();
  check('update reports failure', ok === false);
  check("total still '571'", env.store.citations === '571', `citations=${JSON.stringify(env.store.citations)}`);
  check('error says it is not a profile page', /不是作者主页|未能识别/.test(env.store.lastError || ''), `lastError=${JSON.stringify(env.store.lastError)}`);
}

// 3. Normal path must keep working.
{
  say('[3] normal profile page');
  const rows = ROW('a', 'Paper A', 302) + ROW('b', 'Paper B', 202) + ROW('c', 'Paper C', 71);
  const env = await makeEnv(goodState(), scholar(PROFILE(rows, { c: 575, h: 13, i: 16 })));
  const ok = await env.mod.updateCitations();
  check('update succeeds', ok === true, `lastError=${env.store.lastError}`);
  check("total updated to '575'", env.store.citations === '575', `citations=${env.store.citations}`);
  check('h-index / i10 parsed from profile', env.store.metrics.hIndex === 13 && env.store.metrics.i10Index === 16);
  check('history appended with correct delta', env.store.citationHistory.length === 3
        && env.store.citationHistory[2].deltaFromPrevious === 4,
        JSON.stringify(env.store.citationHistory[2]));
  check('badge shows 575', env.badge.text === '575', `badge=${env.badge.text}`);
}

// 4. Profile structure present but completely empty, while we hold real data.
{
  say('[4] empty-looking profile while previous data exists');
  const env = await makeEnv(goodState(), scholar(PROFILE('', { c: 0, h: 0, i: 0 })));
  const ok = await env.mod.updateCitations();
  check('treated as failure', ok === false);
  check("total still '571'", env.store.citations === '571', `citations=${env.store.citations}`);
}

// 5. A genuinely new author with zero papers must still be accepted.
{
  say('[5] genuine empty profile, no previous data');
  const env = await makeEnv({ settings: { source: 'scholar', scholarId: 'U' } }, scholar(PROFILE('', { c: 0, h: 0, i: 0 })));
  const ok = await env.mod.updateCitations();
  check('accepted', ok === true, `lastError=${env.store.lastError}`);
  check("total is '0'", env.store.citations === '0');
}

// 6. Semantic Scholar returning an empty body must be guarded the same way.
{
  say('[6] Semantic Scholar empty response, previous data present');
  const s = goodState();
  s.settings = { source: 'semanticscholar', semanticScholarId: '123' };
  s.currentPapersKey = s.baselineKey = s.metrics.trackingKey = 'semanticscholar:123';
  s.citationHistory.forEach(h => { h.trackingKey = 'semanticscholar:123'; });
  const env = await makeEnv(s, async (url) => (
    /\/papers\?/.test(url) ? { body: { data: [] } } : { body: { citationCount: 0, paperCount: 0, hIndex: 0 } }
  ));
  const ok = await env.mod.updateCitations();
  check('treated as failure', ok === false);
  check("total still '571'", env.store.citations === '571', `citations=${env.store.citations}`);
}

// 7. State already damaged by the old bug must self-heal without a network call.
{
  say('[7] heal state poisoned by the old bug');
  const s = goodState();
  s.citations = '0';
  s.metrics = { citations: 0, hIndex: 0, i10Index: 0, hIndexSource: 'computed', i10IndexSource: 'computed',
                paperCount: 0, trackingKey: KEY, updatedAt: 3 };
  s.citationHistory.push({ ts: 3, total: 0, trackingKey: KEY, paperCount: 0, deltaFromPrevious: -571 });
  const env = await makeEnv(s, scholar(CAPTCHA));
  if (typeof env.mod.healPoisonedState !== 'function') {
    check('healPoisonedState exists', false);
  } else {
    await env.mod.healPoisonedState();
    check("total restored to '571'", env.store.citations === '571', `citations=${env.store.citations}`);
    check('poisoned history entry removed', env.store.citationHistory.length === 2
          && env.store.citationHistory.every(h => h.total > 0), JSON.stringify(env.store.citationHistory.map(h => h.total)));
    check('metrics repaired from intact paper list', env.store.metrics.citations === 571 && env.store.metrics.hIndex === 3,
          JSON.stringify(env.store.metrics));
    check('badge restored', env.badge.text === '571', `badge=${env.badge.text}`);
    const before = JSON.stringify(env.store);
    await env.mod.healPoisonedState();
    check('idempotent', JSON.stringify(env.store) === before);
    check('no network used', env.fetchLog.length === 0);
  }
}

// 8. Healthy state must be left strictly alone by the heal step.
{
  say('[8] heal leaves healthy state untouched');
  const env = await makeEnv(goodState(), scholar(CAPTCHA));
  if (typeof env.mod.healPoisonedState === 'function') {
    const before = JSON.stringify(env.store);
    await env.mod.healPoisonedState();
    check('unchanged', JSON.stringify(env.store) === before);
  } else {
    check('healPoisonedState exists', false);
  }
}

// 9. Editing endpoint settings must not trigger a Scholar request.
{
  say('[9] settings listener only refetches when the data source changes');
  const base = { source: 'scholar', scholarId: 'U', periodMinutes: 30, endpointEnabled: false, endpointUrl: '' };
  const env = await makeEnv(goodState(), scholar(PROFILE(GOOD_ROWS)));
  const fire = async (oldV, newV) => {
    env.fetchLog.length = 0;
    for (const fn of env.listeners.storageChanged) await fn({ settings: { oldValue: oldV, newValue: newV } }, 'local');
    await new Promise(r => setTimeout(r, 50));
    return env.fetchLog.length;
  };
  check('endpoint edit -> no Scholar request', await fire(base, { ...base, endpointUrl: 'https://x.test/a', endpointEnabled: true }) === 0);
  check('refresh interval edit -> no request', await fire(base, { ...base, periodMinutes: 60 }) === 0);
  check('scholarId change -> request', await fire(base, { ...base, scholarId: 'V' }) > 0);
  check('source change -> request', await fire(base, { ...base, source: 'semanticscholar' }) > 0);
  check('first save (no previous value) -> request', await fire(undefined, base) > 0);
}

// 10. Scholar needs the browser's session; nothing else may receive cookies.
{
  say('[10] cookies go to Scholar only');
  const env = await makeEnv(goodState(), scholar(PROFILE(GOOD_ROWS)));
  await env.mod.updateCitations();
  const sch = env.fetchInits.filter(r => /scholar\.google\.com/.test(r.url));
  check('made Scholar requests', sch.length > 0);
  check("every Scholar request uses credentials 'include'",
        sch.every(r => r.credentials === 'include'), JSON.stringify(sch));

  const s2 = await makeEnv({ settings: { source: 'semanticscholar', semanticScholarId: '123' } }, async (url) => (
    /\/papers\?/.test(url)
      ? { body: { data: [{ paperId: 'x', title: 'T', citationCount: 5 }] } }
      : { body: { citationCount: 5, paperCount: 1, hIndex: 1 } }
  ));
  await s2.mod.updateCitations();
  const sem = s2.fetchInits.filter(r => /semanticscholar\.org/.test(r.url));
  check('made Semantic Scholar requests', sem.length > 0);
  check("Semantic Scholar requests keep credentials 'omit'",
        sem.every(r => r.credentials === 'omit'), JSON.stringify(sem));

  // The reporting target is the user's own server (or GitHub). It must never
  // receive the browser's Google cookies.
  const st = goodState();
  st.settings = { ...st.settings, endpointEnabled: true, endpointMode: 'generic',
                  endpointUrl: 'https://node.example/api', endpointAuthType: 'none' };
  const rep = await makeEnv(st, async () => ({ body: { ok: true } }), { permit: true });
  if (typeof rep.mod.maybeReportSnapshot === 'function') {
    await rep.mod.maybeReportSnapshot({ reason: 'test', force: true });
    const out = rep.fetchInits.filter(r => /node\.example/.test(r.url));
    check('reporting request was made', out.length > 0);
    check("reporting request keeps credentials 'omit'",
          out.every(r => r.credentials === 'omit'), JSON.stringify(out));
  } else {
    check('maybeReportSnapshot exists', false);
  }
}

say(`\n${passed} passed, ${failed} failed`);
if (failed) { say('Failed:\n  - ' + failures.join('\n  - ')); process.exit(1); }
