#!/usr/bin/env node
// Tests for the OpenAlex data source: the pure helpers in openalex.js and the
// fetch/update pipeline in background.js, against a scripted OpenAlex API.
// No network is used.
//
// Usage: node scripts/test_openalex.mjs

import fs from 'fs';
import path from 'path';
import { ROOT, say, makeEnv } from './lib/harness.mjs';

const oaSrc = fs.readFileSync(path.join(ROOT, 'openalex.js'), 'utf8');
const { OpenAlex: OA } = await import(
  'data:text/javascript;base64,' + Buffer.from(oaSrc + '\nexport { OpenAlex };').toString('base64')
);

let passed = 0, failed = 0;
const failures = [];
function check(label, cond, detail = '') {
  if (cond) { passed++; say(`  PASS  ${label}`); }
  else { failed++; failures.push(label); say(`  FAIL  ${label}${detail ? '  -> ' + detail : ''}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The documented example ORCID (a fictional researcher), valid checksum.
const ORCID = '0000-0002-1825-0097';
const MAIL = 'example@example.com';

// ---- scripted OpenAlex API ----
const work = (id, title, n) => ({ id: `https://openalex.org/${id}`, title, cited_by_count: n });

function makeWorld(over = {}) {
  const w = {
    byAuthor: {
      A1: [work('W1', 'Paper One', 10), work('W2', 'Shared Paper Two', 5), work('W3', 'Paper Three', 0)],
      A2: [work('W2', 'Shared Paper Two', 5), work('W4', 'Paper Four From Split Profile', 3)]
    },
    byOrcid: { [ORCID]: [work('W2', 'Shared Paper Two', 5), work('W5', 'Paper Five Only Via ORCID', 2)] },
    citing: {},
    pageSize: 2,      // tiny pages so cursor paging is exercised
    mode: 'ok',       // ok | 429 | 429-once | 429-long | 500 | garbage
    log: { works: [], citing: [], other: 0 },
    hits: {}
  };
  Object.assign(w, over);
  w.handler = async (url) => {
    const u = new URL(url);
    if (u.hostname !== 'api.openalex.org') { w.log.other++; return { status: 404, body: '' }; }
    const filter = u.searchParams.get('filter') || '';
    const cursor = u.searchParams.get('cursor') || '*';
    const isCiting = filter.startsWith('cites:');
    (isCiting ? w.log.citing : w.log.works).push({ url, filter, cursor, params: Object.fromEntries(u.searchParams) });
    w.hits[url] = (w.hits[url] || 0) + 1;
    const mode = typeof w.mode === 'function' ? w.mode(u, isCiting) : w.mode;
    if (mode === '429') return { status: 429, body: '{"error":"rate limited"}' };
    if (mode === '429-long') return { status: 429, headers: { 'Retry-After': '7200' }, body: '{}' };
    if (mode === '429-once' && w.hits[url] === 1) return { status: 429, headers: { 'Retry-After': '1' }, body: '{}' };
    if (mode === '500') return { status: 500, body: 'oops' };
    if (mode === 'garbage') return { body: { error: 'Invalid query parameters' } };

    let all = [];
    if (filter.startsWith('author.id:')) {
      for (const id of filter.slice('author.id:'.length).split('|')) all.push(...(w.byAuthor[id] || []));
    } else if (filter.startsWith('author.orcid:')) {
      all = w.byOrcid[filter.slice('author.orcid:'.length)] || [];
    } else if (isCiting) {
      all = w.citing[filter.slice('cites:'.length)] || [];
    }
    // One OR query returns each work once, as OpenAlex does.
    const seen = new Set();
    all = all.filter(x => !seen.has(x.id) && seen.add(x.id));
    const start = cursor === '*' ? 0 : Number(cursor.slice(1));
    const end = start + w.pageSize;
    return { body: { meta: { count: all.length, next_cursor: end < all.length ? 'c' + end : null }, results: all.slice(start, end) } };
  };
  w.reset = () => { w.log = { works: [], citing: [], other: 0 }; w.hits = {}; };
  return w;
}

const oaSettings = (extra = {}) => ({
  settings: { source: 'openalex', openAlexIds: 'A1,A2', openAlexOrcid: ORCID, openAlexMailto: '', baselineMode: 'manual', ...extra }
});
const KEY = `openalex:A1,A2|${ORCID}`;

say('Testing: OpenAlex data source\n');

// ---- 1. pure helpers ----
{
  say('[1] id / ORCID / mailto parsing and request URLs');
  const p = OA.parseAuthorIds(' a2, https://openalex.org/A1 ;https://openalex.org/authors/A10 A1 | bogus');
  check('ids normalised, deduplicated and sorted', eq(p.ids, ['A1', 'A2', 'A10']), JSON.stringify(p));
  check('unrecognised token reported', eq(p.invalid, ['bogus']));
  check('empty input is fine', eq(OA.parseAuthorIds('').ids, []) && OA.parseAuthorIds(null).invalid.length === 0);

  check('ORCID URL form accepted', OA.parseOrcid(`https://orcid.org/${ORCID}`).orcid === ORCID);
  check('ORCID with a wrong check digit rejected', OA.parseOrcid('0000-0002-1825-0098').invalid === true);
  check('malformed ORCID rejected', OA.parseOrcid('1234').invalid === true && OA.parseOrcid('').invalid === false);
  // Find a 15-digit body whose check digit is X, to cover that branch.
  let xBody = null;
  for (let n = 0; n < 200 && !xBody; n++) {
    const b = String(100000000000000 + n);
    const id = `${b.slice(0, 4)}-${b.slice(4, 8)}-${b.slice(8, 12)}-${b.slice(12, 15)}X`;
    if (OA.orcidChecksumOk(id)) xBody = id;
  }
  check('check digit X accepted (lower-case x normalised)', !!xBody && OA.parseOrcid(xBody.toLowerCase()).orcid === xBody, String(xBody));

  check('authorKey joins sorted ids and ORCID', OA.authorKey({ openAlexIds: 'A2, A1', openAlexOrcid: ORCID }) === `A1,A2|${ORCID}`);
  check('authorKey with only an ORCID', OA.authorKey({ openAlexOrcid: ORCID }) === ORCID);
  check('authorKey empty when nothing usable', OA.authorKey({ openAlexIds: 'nope', openAlexOrcid: 'bad' }) === '');
  check('mailto validation', OA.validMailto(MAIL) && !OA.validMailto('not-an-email') && !OA.validMailto(''));
  check('invalid mailto never reaches the config', OA.readConfig({ openAlexMailto: 'x@' }).mailto === '');

  const many = Array.from({ length: 120 }, (_, i) => 'A' + (i + 1));
  const filters = OA.worksFilters(many, ORCID);
  check('ids chunked into OR groups of 50, ORCID queried separately',
    filters.length === 4 && filters[0].split('|').length === 50 && filters[2].split('|').length === 20
    && filters[3] === `author.orcid:${ORCID}`, JSON.stringify(filters.map(f => f.length)));

  const plain = OA.buildWorksUrl('author.id:A1|A2', '*', '');
  check('works URL: filter, 200 per page, select, cursor=*',
    plain.startsWith('https://api.openalex.org/works?filter=author.id:A1|A2&per-page=200&select=id,title,cited_by_count&cursor=*'), plain);
  check('no mailto parameter when the email is empty', !/mailto=/.test(plain));
  check('mailto encoded when set',
    OA.buildWorksUrl('author.id:A1', 'abc+/=', 'example+cb@example.com').endsWith('cursor=abc%2B%2F%3D&mailto=example%2Bcb%40example.com'));

  check('parsePage rejects non-lists', OA.parsePage(null) === null && OA.parsePage({ error: 'x' }) === null);
  const pg = OA.parsePage({ meta: { count: 3, next_cursor: 'abc' }, results: [] });
  check('parsePage reads next_cursor and count', pg.nextCursor === 'abc' && pg.count === 3);
  check('parsePage: last page has no cursor', OA.parsePage({ meta: { next_cursor: null }, results: [] }).nextCursor === null);

  const papers = {};
  OA.mergeWorks(papers, [work('W1', '  Spaced   Title ', 4), work('W1', 'Spaced Title', 6), { id: 'https://openalex.org/W9', title: null }, { id: 'junk' }]);
  check('mergeWorks dedupes on work id and keeps the larger count', papers.W1.citations === 6 && papers.W1.title === 'Spaced Title');
  check('mergeWorks: untitled work kept, junk id skipped', papers.W9.title === '(untitled)' && Object.keys(papers).length === 2);
  check('paper url is the OpenAlex work page', papers.W1.url === 'https://openalex.org/W1');
}

// ---- 1b. citing-list cache helpers ----
{
  say('[1b] citing-list cache helpers');
  const items = OA.citingItems([
    { id: 'https://openalex.org/W11', title: 'A', publication_year: 2025, doi: '10.1/a' },
    { id: 'https://openalex.org/W12', title: '', publication_year: 2024 },
    { id: 'https://openalex.org/W13', title: 'C', publication_year: null }
  ]);
  check('untitled citing works dropped; DOI preferred, OpenAlex page otherwise',
    eq(items.map(i => [i.id, i.url, i.year]), [['W11', 'https://doi.org/10.1/a', 2025], ['W13', 'https://openalex.org/W13', null]]));
  const cache = OA.newCache('K');
  OA.applyCiting(cache, 'W1', 2, [...items, items[0]], true, 5);
  check('a work served twice is kept once', cache.papers.W1.items.length === 2);
  check('normalizeCache resets on a different author key', Object.keys(OA.normalizeCache(cache, 'OTHER').papers).length === 0
    && Object.keys(OA.normalizeCache(JSON.parse(JSON.stringify(cache)), 'K').papers).length === 1);
  const papers = { W1: { id: 'W1', citations: 2 }, W2: { id: 'W2', citations: 9 }, W3: { id: 'W3', citations: 1 }, W4: { id: 'W4', citations: 0 } };
  cache.papers.W2 = { count: 8, at: 1, full: true, items: [] };
  check('jobs: never-fetched first (small first), then changed counts; fresh and uncited skipped',
    eq(OA.planCitingJobs(cache, papers).map(j => j.id), ['W3', 'W2']));
  OA.pruneCache(cache, { W2: papers.W2 });
  check('pruneCache forgets works no longer listed', eq(Object.keys(cache.papers), ['W2']));
  const t0 = Date.now();
  cache.reqLog = [t0 - 25 * 3600 * 1000, t0 - 1000];
  OA.recordRequest(cache, t0);
  check('daily request log rolls off entries older than 24h', OA.requestsToday(cache, t0) === 2 && cache.reqLog.length === 2);
  check('citedByFor: stale count is incomplete', OA.citedByFor(cache, 'W2', 9).complete === false
    && OA.citedByFor(cache, 'W2', 8).complete === true && OA.citedByFor(cache, 'W9', 3).complete === false);
}

// ---- 2. multi-id + ORCID union, cursor paging ----
let world, env;
{
  say('[2] union of split profiles and ORCID, paged with cursors');
  world = makeWorld();
  env = await makeEnv(oaSettings(), world.handler);
  const ok = await env.mod.updateCitations();
  check('refresh succeeds', ok === true, env.store.lastError);
  check('W1..W5 kept once each (W2 appears under A1, A2 and the ORCID)',
    eq(Object.keys(env.store.currentPapers).sort(), ['W1', 'W2', 'W3', 'W4', 'W5']), JSON.stringify(Object.keys(env.store.currentPapers)));
  check('total is the deduplicated sum 10+5+0+3+2 = 20', env.store.citations === '20', env.store.citations);
  check('h-index / i10 computed locally', env.store.metrics.hIndex === 3 && env.store.metrics.i10Index === 1
    && env.store.metrics.hIndexSource === 'computed', JSON.stringify(env.store.metrics));
  check('tracking key carries ids and ORCID', env.store.currentPapersKey === KEY, env.store.currentPapersKey);
  const filters = world.log.works.map(r => r.filter);
  check('one OR query for both ids and one for the ORCID',
    eq([...new Set(filters)], ['author.id:A1|A2', `author.orcid:${ORCID}`]), JSON.stringify(filters));
  check('id query followed next_cursor across 2 pages (4 works, 2 per page)',
    eq(world.log.works.filter(r => r.filter.startsWith('author.id')).map(r => r.cursor), ['*', 'c2']));
  check('every request asks for 200 per page and only the needed fields',
    world.log.works.every(r => r.params['per-page'] === '200' && r.params.select === 'id,title,cited_by_count'));
  check('no mailto sent while the email is empty', world.log.works.every(r => !('mailto' in r.params)));
  check('nothing but api.openalex.org was contacted', world.log.other === 0 && env.fetchLog.every(u => u.startsWith('https://api.openalex.org/')));
  check("OpenAlex requests keep credentials 'omit'", env.fetchInits.every(r => r.credentials === 'omit'));
  check('badge shows 20', env.badge.text === '20');
}

// ---- 3. mailto, ids only, ORCID only ----
{
  say('[3] polite-pool email and single identifiers');
  const w = makeWorld();
  const e = await makeEnv(oaSettings({ openAlexMailto: MAIL }), w.handler);
  await e.mod.updateCitations();
  check('mailto added to every request when set', w.log.works.length > 0 && w.log.works.every(r => r.params.mailto === MAIL));

  const w2 = makeWorld();
  const e2 = await makeEnv(oaSettings({ openAlexOrcid: '' }), w2.handler);
  await e2.mod.updateCitations();
  check('ids only: no ORCID query, key "A1,A2"', w2.log.works.every(r => r.filter.startsWith('author.id:'))
    && e2.store.currentPapersKey === 'openalex:A1,A2' && e2.store.citations === '18');

  const w3 = makeWorld();
  const e3 = await makeEnv(oaSettings({ openAlexIds: '' }), w3.handler);
  await e3.mod.updateCitations();
  check('ORCID only works on its own', w3.log.works.every(r => r.filter.startsWith('author.orcid:'))
    && e3.store.currentPapersKey === `openalex:${ORCID}` && e3.store.citations === '7');
}

// ---- 4. snapshot ----
{
  say('[4] snapshot source block');
  const res = await env.send({ type: 'previewSnapshot' });
  const snap = res && res.snapshot;
  check('preview succeeds', !!(res && res.ok && snap), JSON.stringify(res));
  check('provider openalex with ids, ORCID and profile url',
    snap.source.provider === 'openalex' && snap.source.authorId === `A1,A2|${ORCID}`
    && eq(snap.source.authorIds, { openalex: ['A1', 'A2'], orcid: ORCID })
    && snap.source.profileUrl === 'https://openalex.org/authors/A1', JSON.stringify(snap.source));
  check('schemaVersion unchanged (1)', snap.schemaVersion === 1);
  check('the contact email is never part of the snapshot', !JSON.stringify(snap).includes('@'));
}

// ---- 5. 429 / 5xx handling ----
{
  say('[5] rate limits and server errors');
  const w = makeWorld({ mode: '429-once' });
  const e = await makeEnv(oaSettings(), w.handler);
  const ok = await e.mod.updateCitations();
  check('a single 429 is retried and the refresh succeeds', ok === true && e.store.citations === '20', e.store.lastError);
  check('the throttled URL was asked exactly twice', Object.values(w.hits).every(n => n <= 2) && Object.values(w.hits).some(n => n === 2));

  const w429 = makeWorld();
  const e429 = await makeEnv(oaSettings(), w429.handler);
  await e429.mod.updateCitations();
  w429.reset(); w429.mode = '429';
  const ok2 = await e429.mod.updateCitations();
  check('persistent 429 fails the refresh after 3 attempts', ok2 === false && w429.log.works.length === 3, String(w429.log.works.length));
  check('previous total and papers kept', e429.store.citations === '20' && Object.keys(e429.store.currentPapers).length === 5);
  check('backoff recorded for about 30 minutes',
    e429.store.openAlexBackoff && e429.store.openAlexBackoff.until > Date.now() + 25 * 60 * 1000, JSON.stringify(e429.store.openAlexBackoff));
  w429.reset(); w429.mode = 'ok';
  const ok3 = await e429.mod.updateCitations();
  check('during backoff the next refresh sends no request', ok3 === false && w429.log.works.length === 0 && /限流/.test(e429.store.lastError));
  check('and the data is still intact', e429.store.citations === '20');

  const wLong = makeWorld({ mode: '429-long' });
  const eLong = await makeEnv(oaSettings(), wLong.handler);
  await eLong.mod.updateCitations();
  check('a long Retry-After is not waited out: one request, then backoff honours it',
    wLong.log.works.length === 1 && eLong.store.openAlexBackoff.until > Date.now() + 7000 * 1000,
    JSON.stringify({ n: wLong.log.works.length, b: eLong.store.openAlexBackoff }));

  const w500 = makeWorld({ mode: '500' });
  const e500 = await makeEnv(oaSettings(), w500.handler);
  const ok4 = await e500.mod.updateCitations();
  check('5xx retried 3 times then fails without a backoff',
    ok4 === false && w500.log.works.length === 3 && !e500.store.openAlexBackoff && /HTTP 500/.test(e500.store.lastError));

  const wBad = makeWorld();
  const eBad = await makeEnv(oaSettings(), wBad.handler);
  await eBad.mod.updateCitations();
  wBad.mode = 'garbage';
  const ok5 = await eBad.mod.updateCitations();
  check('a body that is not a works list fails and keeps the data', ok5 === false && eBad.store.citations === '20' && /无法识别/.test(eBad.store.lastError));
}

// ---- 6. configuration and module failures ----
{
  say('[6] missing configuration and missing module');
  const w = makeWorld();
  const e = await makeEnv(oaSettings({ openAlexIds: '', openAlexOrcid: '' }), w.handler);
  const ok = await e.mod.updateCitations();
  check('no ids: clear error, zero requests', ok === false && w.log.works.length === 0 && /OpenAlex/.test(e.store.lastError));

  const eNo = await makeEnv(oaSettings(), w.handler, { noOpenAlex: true });
  const okNo = await eNo.mod.updateCitations();
  check('openalex.js missing: only this source fails', okNo === false && /OpenAlex 模块未能加载/.test(eNo.store.lastError));
}

// ---- 7. settings listener ----
{
  say('[7] only identity changes refetch');
  const w = makeWorld();
  const base = oaSettings().settings;
  const e = await makeEnv({ settings: base }, w.handler);
  const fire = async (oldV, newV) => {
    w.reset();
    for (const fn of e.listeners.storageChanged) await fn({ settings: { oldValue: oldV, newValue: newV } }, 'local');
    await new Promise(r => setTimeout(r, 50));
    return w.log.works.length;
  };
  check('mailto edit -> no request', await fire(base, { ...base, openAlexMailto: MAIL }) === 0);
  check('ids change -> request', await fire(base, { ...base, openAlexIds: 'A1' }) > 0);
  check('ORCID change -> request', await fire(base, { ...base, openAlexOrcid: '' }) > 0);
}

// ---- 8. popup / share use the same tracking key ----
{
  say('[8] share card and popup agree with the worker');
  const shareSrc = fs.readFileSync(path.join(ROOT, 'share', 'share.js'), 'utf8');
  const load = async (withOa) => (await import('data:text/javascript;base64,' + Buffer.from(
    'const window = {}; const document = { addEventListener() {} };\n' + (withOa ? oaSrc : '') + shareSrc
    + '\nexport const Share = window.CiteBeatShare;'
  ).toString('base64') + `#${Math.random()}`)).Share;
  for (const withOa of [true, false]) {
    const model = (await load(withOa)).buildShareModel(env.store);
    check(`share card (${withOa ? 'with' : 'without'} openalex.js): label OpenAlex, same key, ready`,
      model.ready === true && model.source === 'OpenAlex' && model.trackingKey === KEY,
      JSON.stringify({ ready: model.ready, source: model.source, key: model.trackingKey }));
  }
  const popupSrc = fs.readFileSync(path.join(ROOT, 'popup', 'popup.js'), 'utf8');
  check('popup recognises the openalex source and builds the key from openAlexKey()',
    /src === 'openalex'\) return openAlexKey\(settings\)/.test(popupSrc) && /source === 'openalex' && !!openAlexKey/.test(popupSrc));
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  check('manifest grants api.openalex.org', manifest.host_permissions.includes('https://api.openalex.org/*'));
  for (const page of ['popup/popup.html', 'share/share.html', 'options/options.html']) {
    check(`${page} loads openalex.js`, fs.readFileSync(path.join(ROOT, page), 'utf8').includes('../openalex.js'));
  }
}

// ---- 9. citing-paper lists in snapshots ----
const citer = (id, title, year, doi) => ({ id: `https://openalex.org/${id}`, title, publication_year: year, doi: doi || null });
const citingWorld = (over = {}) => makeWorld({
  citing: {
    W1: [citer('W9001', 'Newest Citer', 2026, 'https://doi.org/10.1234/c1'), citer('W9002', 'Middle Citer', 2025), citer('W9003', 'Oldest Citer', 2024)],
    W2: [citer('W9009', 'Citer Of Two', 2025, '10.1234/c9')],
    W4: [citer('W9001', 'Newest Citer', 2026, 'https://doi.org/10.1234/c1')],
    W5: []
  },
  ...over
});
async function settleOa(e) {
  for (let i = 0; i < 4; i++) {
    await new Promise(r => setTimeout(r, 20));
    await e.mod.oaExclusive(async () => {});
  }
}
const paperOf = (snap, id) => snap.papers.find(p => p.id === id);

{
  say('[9] citedBy is off by default and costs nothing');
  const w = citingWorld();
  const e = await makeEnv(oaSettings(), w.handler);
  await e.mod.updateCitations(); await settleOa(e);
  const snap = await e.mod.buildSnapshot();
  check('no citing-list request while the option is off', w.log.citing.length === 0);
  check('no citedBy fields in the snapshot', snap.papers.every(p => !('citedBy' in p) && !('citedByComplete' in p)));
  check('no citing-list cache stored', !('openAlexCites' in e.store));
}

let cw, ce;
{
  say('[10] citedBy from OpenAlex citing lists');
  cw = citingWorld();
  ce = await makeEnv(oaSettings({ endpointIncludeCitedBy: true, openAlexMailto: MAIL }), cw.handler);
  const ok = await ce.mod.updateCitations(); await settleOa(ce);
  check('refresh succeeds', ok === true, ce.store.lastError);
  const asked = cw.log.citing.map(r => r.filter.slice('cites:'.length));
  check('lists fetched only for papers with citations (W3 has none), small lists first',
    eq([...new Set(asked)], ['W5', 'W4', 'W2', 'W1']), JSON.stringify(asked));
  check('W1 list (3 works, 2 per page) followed next_cursor', eq(cw.log.citing.filter(r => r.filter === 'cites:W1').map(r => r.cursor), ['*', 'c2']));
  check('citing requests: 200 per page, newest first, minimal fields, mailto',
    cw.log.citing.every(r => r.params['per-page'] === '200' && r.params.sort === 'publication_date:desc'
      && r.params.select === 'id,title,publication_year,doi' && r.params.mailto === MAIL));
  check('only OpenAlex was contacted', ce.fetchLog.every(u => u.startsWith('https://api.openalex.org/')));

  const snap = await ce.mod.buildSnapshot();
  const p1 = paperOf(snap, 'W1');
  check('citedBy items carry title, year, url and sources, in the served (newest first) order',
    eq(p1.citedBy, [
      { title: 'Newest Citer', year: 2026, url: 'https://doi.org/10.1234/c1', sources: ['openalex'] },
      { title: 'Middle Citer', year: 2025, url: 'https://openalex.org/W9002', sources: ['openalex'] },
      { title: 'Oldest Citer', year: 2024, url: 'https://openalex.org/W9003', sources: ['openalex'] }
    ]), JSON.stringify(p1.citedBy));
  check('W1 marked complete', p1.citedByComplete === true);
  check('bare DOI turned into a doi.org link', paperOf(snap, 'W2').citedBy[0].url === 'https://doi.org/10.1234/c9');
  check('paper with no citations: empty and complete', eq(paperOf(snap, 'W3').citedBy, []) && paperOf(snap, 'W3').citedByComplete === true);
  check('the other snapshot fields are unchanged', p1.citations === 10 && p1.url === 'https://openalex.org/W1' && snap.schemaVersion === 1);
}

{
  say('[11] unchanged counts cost no citing request; a changed count refetches only that paper');
  cw.reset();
  await ce.mod.updateCitations(); await settleOa(ce);
  check('second refresh: zero citing requests', cw.log.citing.length === 0, JSON.stringify(cw.log.citing.map(r => r.filter)));
  cw.reset();
  cw.byAuthor.A1 = cw.byAuthor.A1.map(x => x.id.endsWith('W1') ? { ...x, cited_by_count: 11 } : x);
  cw.citing.W1 = [citer('W9000', 'Brand New Citer', 2026), ...cw.citing.W1];
  await ce.mod.updateCitations(); await settleOa(ce);
  check('only W1 refetched', eq([...new Set(cw.log.citing.map(r => r.filter))], ['cites:W1']));
  const snap = await ce.mod.buildSnapshot();
  check('W1 now lists 4 works and is complete at count 11',
    paperOf(snap, 'W1').citedBy.length === 4 && paperOf(snap, 'W1').citedByComplete === true && paperOf(snap, 'W1').citations === 11);
}

{
  say('[12] per-refresh cap, page cap and snapshot cap');
  const works = Array.from({ length: 15 }, (_, i) => work('W' + (100 + i), 'Bulk Paper ' + i, i + 1));
  const citing = {};
  for (const x of works) citing[x.id.split('/').pop()] = [citer('W8' + x.id.slice(-3), 'Citer of ' + x.title, 2025)];
  citing.W114 = Array.from({ length: 13 }, (_, k) => citer('W7' + String(k).padStart(3, '0'), 'Many Citer ' + k, 2025));
  const w = makeWorld({ byAuthor: { A1: works }, byOrcid: {}, citing });
  const e = await makeEnv(oaSettings({ endpointIncludeCitedBy: true, openAlexIds: 'A1', openAlexOrcid: '' }), w.handler);
  await e.mod.updateCitations(); await settleOa(e);
  const first = new Set(w.log.citing.map(r => r.filter));
  check('first refresh fetches 10 lists', first.size === 10, String(first.size));
  let snap = await e.mod.buildSnapshot();
  const pending = snap.papers.filter(p => p.citedByComplete === false);
  check('the 5 not yet fetched are empty and marked incomplete', pending.length === 5 && pending.every(p => p.citedBy.length === 0));
  w.reset();
  await e.mod.updateCitations(); await settleOa(e);
  check('next refresh fetches the remaining 5', new Set(w.log.citing.map(r => r.filter)).size === 5);
  snap = await e.mod.buildSnapshot();
  const big = paperOf(snap, 'W114');
  check('a list longer than the page cap keeps 5 pages (newest first) and is incomplete',
    w.log.citing.filter(r => r.filter === 'cites:W114').length === 5 && big.citedBy.length === 10 && big.citedByComplete === false,
    JSON.stringify({ n: big.citedBy.length, c: big.citedByComplete }));
  check('everything else is complete now', snap.papers.filter(p => p.id !== 'W114').every(p => p.citedByComplete === true));
  w.reset();
  await e.mod.updateCitations(); await settleOa(e);
  check('the truncated list is not refetched while its count is unchanged', w.log.citing.length === 0);

  const cache = e.store.openAlexCites;
  cache.papers.W100.items = Array.from({ length: 1005 }, (_, k) => ({ t: 'T' + k, y: 2025, u: '' }));
  e.store.openAlexCites = cache;
  snap = await e.mod.buildSnapshot();
  check('snapshot keeps at most 1000 citing works per paper and marks the cut',
    paperOf(snap, 'W100').citedBy.length === 1000 && paperOf(snap, 'W100').citedByComplete === false);
}

{
  say('[13] rate limits and the daily budget for citing lists');
  const w = citingWorld({ mode: (u, isCiting) => (isCiting ? '429' : 'ok') });
  const e = await makeEnv(oaSettings({ endpointIncludeCitedBy: true }), w.handler);
  const ok = await e.mod.updateCitations(); await settleOa(e);
  check('the refresh itself still succeeds', ok === true && e.store.citations === '20');
  check('a persistent 429 stops after 3 attempts on the first list', w.log.citing.length === 3, String(w.log.citing.length));
  check('backoff recorded and the reason kept in the cache',
    e.store.openAlexBackoff.until > Date.now() + 25 * 60 * 1000 && /429/.test(e.store.openAlexCites.lastError));
  const snap = await e.mod.buildSnapshot();
  check('snapshot still builds, lists marked incomplete', snap.papers.filter(p => p.citations > 0).every(p => p.citedByComplete === false));

  const w2 = citingWorld();
  const e2 = await makeEnv({ ...oaSettings({ endpointIncludeCitedBy: true }),
    openAlexCites: { version: 1, key: `A1,A2|${ORCID}`, papers: {}, reqLog: Array.from({ length: 200 }, () => Date.now() - 1000) } }, w2.handler);
  await e2.mod.updateCitations(); await settleOa(e2);
  check('daily cap reached: zero citing requests, reason recorded',
    w2.log.citing.length === 0 && /上限/.test(e2.store.openAlexCites.lastError), JSON.stringify(e2.store.openAlexCites.lastError));
}

{
  say('[14] switching the option on and off');
  const w = citingWorld();
  const e = await makeEnv(oaSettings(), w.handler);
  await e.mod.updateCitations();
  w.reset();
  const before = e.store.settings;
  const after = { ...before, endpointIncludeCitedBy: true };
  e.store.settings = after;
  for (const fn of e.listeners.storageChanged) await fn({ settings: { oldValue: before, newValue: after } }, 'local');
  await settleOa(e);
  check('turning it on fetches citing lists without refreshing the works list',
    w.log.citing.length > 0 && w.log.works.length === 0, JSON.stringify({ c: w.log.citing.length, w: w.log.works.length }));
  check('cache stored', !!e.store.openAlexCites && Object.keys(e.store.openAlexCites.papers).length === 4);

  e.store.settings = { ...after, endpointIncludeCitedBy: false };
  w.reset();
  await e.mod.updateCitations(); await settleOa(e);
  check('turning it off drops the cache at the next refresh and fetches no list',
    !('openAlexCites' in e.store) && w.log.citing.length === 0);
}

{
  say('[15] sources without local lists');
  const s = {
    settings: { source: 'semanticscholar', semanticScholarId: '123', endpointIncludeCitedBy: true },
    citations: '5', metrics: { trackingKey: 'semanticscholar:123' }, lastUpdatedAt: 1,
    currentPapers: { x: { id: 'x', title: 'Cited', citations: 5, url: 'u' }, y: { id: 'y', title: 'Uncited', citations: 0, url: 'u' } },
    currentPapersKey: 'semanticscholar:123'
  };
  const e = await makeEnv(s, async () => { throw new Error('no network expected'); });
  const snap = await e.mod.buildSnapshot();
  check('Semantic Scholar alone: empty lists, incomplete unless uncited',
    eq(paperOf(snap, 'x').citedBy, []) && paperOf(snap, 'x').citedByComplete === false && paperOf(snap, 'y').citedByComplete === true);
  check('building the snapshot made no request', e.fetchLog.length === 0);
}

say(`\n${passed} passed, ${failed} failed`);
if (failed) { say('Failed:\n  - ' + failures.join('\n  - ')); process.exit(1); }
