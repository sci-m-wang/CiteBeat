#!/usr/bin/env node
// Tests for crosscheck.js (pure logic: no chrome.*, no network).
// Usage: node scripts/test_crosscheck.mjs

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(process.env.CC_SRC || path.join(ROOT, 'crosscheck.js'), 'utf8');
const { CrossCheck: CC } = await import(
  'data:text/javascript;base64,' + Buffer.from(src + '\nexport { CrossCheck };').toString('base64')
);

let passed = 0, failed = 0;
const failures = [];
const say = console.log.bind(console);
function check(label, cond, detail = '') {
  if (cond) { passed++; say(`  PASS  ${label}`); }
  else { failed++; failures.push(label); say(`  FAIL  ${label}${detail ? '  -> ' + detail : ''}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- fixtures ----
const cite = (title, year) => ({ title, year: year || null });
const S2PAGE = (titles) => ({ data: titles.map(t => ({ citingPaper: { paperId: 'x' + t, title: t, year: 2025 } })), next: null });

// A Scholar result block. Attribute order and badge markup vary on purpose.
const gsBlock = ({ title, badge = '', href = 'https://example.org/p', meta = 'A Author - Venue, 2025 - site', anchor = true, order = 0 }) => {
  const badgeHtml = badge
    ? `<span class="gs_ctc"><span class="gs_ct1">[${badge}]</span><span class="gs_ct2">[${badge}]</span></span> `
    : '';
  const a = anchor
    ? (order ? `<a data-clk="x" href="${href}" id="p1">${title}</a>` : `<a id="p1" href="${href}" data-clk="x">${title}</a>`)
    : `<span id="p1">${title}</span>`;
  const cls = order ? 'gs_or gs_scl gs_r' : 'gs_r gs_or gs_scl';
  return `<div data-cid="c" class="${cls}"><div class="gs_ri"><h3 class="gs_rt">${badgeHtml}${a}</h3>`
       + `<div class="gs_a">${meta}</div><div class="gs_rs">snippet</div></div></div>`;
};
const gsPage = (blocks, { total = 626, nextStarts = [] } = {}) =>
  `<html><body><div id="gs_ab_md"><div class="gs_ab_mdw">About ${total.toLocaleString('en-US')} results (0.05 sec)</div></div>`
  + `<div id="gs_res_ccl_mid">${blocks.join('')}</div>`
  + `<div id="gs_n"><table><tr>${nextStarts.map(n => `<td><a href="/scholar?start=${n}&amp;hl=en&amp;cites=1">${n / 10 + 1}</a></td>`).join('')}</tr></table></div></body></html>`;

// ---- 1. the motivating example ----
{
  say('[1] S2 {A,B,C} + Scholar {B,C,D,E} -> union of 5');
  const st = CC.newState('k');
  CC.reconcile(st, { p: { title: 'P', gs: { id: 'g', citesId: '1', count: 4 }, s2: { id: 's', count: 3 } } }, 1);
  CC.applyList(st, 'p', 's2', ['Paper A', 'Paper B', 'Paper C'].map(t => cite(t)), 3, 1);
  CC.applyList(st, 'p', 'gs', ['Paper B', 'Paper C', 'Paper D', 'Paper E'].map(t => cite(t)), 4, 1);
  const s = CC.summarize(st, 1);
  check('union is 5', s.union === 5, JSON.stringify(s));
  check('both = 2 (B, C)', s.both === 2);
  check('only Scholar = 2 (D, E)', s.gsOnly === 2);
  check('only Semantic Scholar = 1 (A)', s.s2Only === 1);
  check('marked complete', s.complete === true);
}

// ---- 2. identity of a work ----
{
  say('[2] title normalisation');
  check('case and punctuation ignored', CC.citeKey('Is Mamba Effective?') === CC.citeKey('is mamba effective'));
  check('accents ignored', CC.citeKey('Café Émotion Étude') === CC.citeKey('cafe emotion etude'));
  check('full-width forms folded', CC.citeKey('ＬＬＭ　Agents Survey') === CC.citeKey('LLM Agents Survey'));
  const ko = CC.citeKey('대규모 언어 모델 기반 상담 대화 생성');
  const ru = CC.citeKey('Большие языковые модели для психологического консультирования');
  const zh = CC.citeKey('基于大语言模型的心理咨询对话生成');
  check('Korean, Russian and Chinese keys are non-empty', ko.length > 4 && ru.length > 4 && zh.length > 4, `${ko}|${ru}|${zh}`);
  check('non-Latin titles do not collapse into one key', new Set([ko, ru, zh]).size === 3);
  check('very short titles stay distinct', CC.citeKey('AI') !== CC.citeKey('ML'));
  check('empty title gives empty key', CC.citeKey('') === '' && CC.citeKey(null) === '');
  // Distinctness alone is not enough: an un-normalised fallback is also
  // distinct, yet it would fail to match the same title spelled differently.
  check('Russian: case and punctuation do not split a title',
    CC.citeKey('Большие Языковые Модели: обзор') === CC.citeKey('большие языковые модели - обзор'));
  check('Chinese: full-width punctuation does not split a title',
    CC.citeKey('基于大语言模型的心理咨询对话生成：综述') === CC.citeKey('基于大语言模型的心理咨询对话生成 综述'));
  check('Korean: spacing and punctuation do not split a title',
    CC.citeKey('대규모 언어 모델 기반 상담 대화 생성') === CC.citeKey('대규모언어모델기반상담대화생성.'));
  check('Greek: accents and case do not split a title',
    CC.citeKey('Νευρωνικά Δίκτυα για Πρόβλεψη') === CC.citeKey('νευρωνικα δικτυα για προβλεψη'));
}

// ---- 3. Scholar title cleaning ----
{
  say('[3] Scholar title cleaning');
  const badge = '<span class="gs_ctc"><span class="gs_ct1">[PDF]</span><span class="gs_ct2">[PDF]</span></span> ';
  check('badge spans removed', CC.cleanGsTitle(badge + '<a href="u">Time Series Models</a>') === 'Time Series Models');
  check('stray [HTML] prefix removed', CC.cleanGsTitle('[HTML] Some Title') === 'Some Title');
  check('[CITATION] prefix removed', CC.cleanGsTitle('[CITATION][C] Old Book') === 'Old Book');
  check('entities decoded', CC.cleanGsTitle('R&amp;D &lt;b&gt; &#8220;quoted&#8221; &#x41;') === 'R&D <b> \u201cquoted\u201d A');
  check('bold markup stripped', CC.cleanGsTitle('<a>Deep <b>Mamba</b> Nets</a>') === 'Deep Mamba Nets');
  check('trailing ellipsis dropped', CC.cleanGsTitle('A very long title that was cut …') === 'A very long title that was cut');
  check('&amp;lt; not double decoded', CC.cleanGsTitle('a &amp;lt; b') === 'a &lt; b');
}

// ---- 4. Scholar page parsing ----
{
  say('[4] Scholar cited-by page');
  const page = gsPage([
    gsBlock({ title: 'First <b>Work</b>', badge: 'PDF', href: 'https://a.example/1', meta: 'X Y - Journal, 2024 - pub' }),
    gsBlock({ title: 'Second Work', order: 1, href: 'https://b.example/2', meta: 'Z - Conf, 2023 - arxiv.org' }),
    gsBlock({ title: 'Citation Only Work', anchor: false, meta: 'Q - 2019' })
  ], { total: 1234, nextStarts: [20, 40] });
  const r = CC.parseCitesPage(page, 0);
  check('classified as results', r.kind === 'results');
  check('three items', r.items.length === 3, JSON.stringify(r.items));
  check('titles parsed', eq(r.items.map(i => i.title), ['First Work', 'Second Work', 'Citation Only Work']));
  check('attribute order does not matter (href after id)', r.items[0].url === 'https://a.example/1');
  check('attribute order does not matter (href before id, class reordered)', r.items[1].url === 'https://b.example/2');
  check('citation-only entry has no url but keeps its title', r.items[2].url === '' && r.items[2].title === 'Citation Only Work');
  check('year from the author line', eq(r.items.map(i => i.year), [2024, 2023, 2019]));
  check('result total with thousands separator', r.total === 1234, `total=${r.total}`);
  check('next offset is the first one past the current', r.nextStart === 20, `next=${r.nextStart}`);
  check('next offset moves on', CC.parseCitesPage(page, 20).nextStart === 40);
  check('no next offset on the last page', CC.parseCitesPage(page, 40).nextStart === null);

  const banner = '<div class="gs_r gs_pda"><div class="gs_ri"><div class="gs_a">User profiles</div></div></div>';
  const withBanner = CC.parseCitesPage(gsPage([banner, gsBlock({ title: 'Only Real One' })]), 0);
  check('non-result gs_r wrappers are skipped', eq(withBanner.items.map(i => i.title), ['Only Real One']));

  const blocked = '<html><body>Our systems have detected unusual traffic from your computer network <div id="gs_captcha_c"></div></body></html>';
  check('captcha page is blocked, not empty', CC.parseCitesPage(blocked, 0).kind === 'blocked');
  check('sorry-page redirect text is blocked', CC.classifyCitesPage('<a href="https://www.google.com/sorry/index?continue=x">here</a>') === 'blocked');
  check('"did not match any articles" is empty', CC.classifyCitesPage('<p>Your search did not match any articles.</p>') === 'empty');
  check('results chrome with no hits is empty', CC.classifyCitesPage('<div id="gs_res_ccl_mid"></div>') === 'empty');
  check('unrecognised page is unknown, never empty', CC.classifyCitesPage('<html><body>Something else</body></html>') === 'unknown');
  check('empty string is unknown', CC.classifyCitesPage('') === 'unknown');
}

// ---- 5. Semantic Scholar page parsing ----
{
  say('[5] Semantic Scholar citations');
  const r = CC.parseS2Citations({ data: [
    { citingPaper: { paperId: '1', title: '  Spaced   Title ', year: 2025 } },
    { citingPaper: { paperId: '2', title: null } },
    { citingPaper: null },
    { citingPaper: { paperId: '3', title: 'No Year' } }
  ], next: 1000 });
  check('keeps only titled entries', eq(r.items.map(i => i.title), ['Spaced Title', 'No Year']));
  check('year parsed, missing year is null', r.items[0].year === 2025 && r.items[1].year === null);
  check('next offset passed through', r.next === 1000);
  check('empty / malformed input is safe', CC.parseS2Citations(null).items.length === 0 && CC.parseS2Citations({}).next === null);
}

// ---- 6. pairing the user's papers ----
{
  say('[6] pairing papers across sources');
  const gs = [
    { id: 'g1', title: 'Is mamba effective for time series forecasting?', citations: 626, citesId: '9,8' },
    { id: 'g2', title: 'Annaagent: Dynamic evolution agent system with multi-session memory for simulating', citations: 36, citesId: '7' },
    { id: 'g3', title: 'Only On Scholar', citations: 5, citesId: '6' }
  ];
  const s2 = [
    { id: 's1', title: 'Is Mamba Effective for Time Series Forecasting?', citations: 447 },
    { id: 's2', title: 'AnnaAgent: Dynamic Evolution Agent System with Multi-Session Memory for Simulating Seekers', citations: 33 },
    { id: 's3', title: 'Only On Semantic Scholar', citations: 2 }
  ];
  const pairs = CC.pairPapers(gs, s2);
  check('four pairs: two matched, one unmatched on each side', pairs.length === 4, `n=${pairs.length}`);
  const mamba = pairs.find(p => p.gs && p.gs.id === 'g1');
  check('case and punctuation differences still pair', mamba && mamba.s2 && mamba.s2.id === 's1');
  const anna = pairs.find(p => p.gs && p.gs.id === 'g2');
  check('a truncated title pairs on its prefix', anna && anna.s2 && anna.s2.id === 's2');
  check('Scholar-only paper kept', pairs.some(p => p.gs && p.gs.id === 'g3' && !p.s2));
  check('Semantic-Scholar-only paper kept', pairs.some(p => !p.gs && p.s2 && p.s2.id === 's3'));
  check('a source paper is paired at most once',
    pairPairsUnique(CC.pairPapers([{ id: 'a', title: 'Same Title Here Long Enough To Match', citations: 1 }, { id: 'b', title: 'Same Title Here Long Enough To Match', citations: 2 }],
                                  [{ id: 'z', title: 'Same Title Here Long Enough To Match', citations: 3 }])));
  check('a short title never prefix-matches a longer one', CC.pairPapers([{ id: 'a', title: 'Deep Learning', citations: 1 }], [{ id: 'b', title: 'Deep Learning for Graphs and Beyond Applications', citations: 1 }]).filter(p => p.gs && p.s2).length === 0);
}
function pairPairsUnique(pairs) {
  const used = pairs.map(p => p.s2 && p.s2.id).filter(Boolean);
  return new Set(used).size === used.length;
}

// ---- 7. stable keys ----
{
  say('[7] paper keys stay stable as pairing changes');
  const first = CC.buildTargets(CC.pairPapers([], [{ id: 's9', title: 'A Paper Whose Title Is Long Enough', citations: 4 }]), {});
  const pk = Object.keys(first)[0];
  const later = CC.buildTargets(CC.pairPapers([{ id: 'g9', title: 'A paper whose title is long enough', citations: 5, citesId: '1' }],
                                              [{ id: 's9', title: 'A Paper Whose Title Is Long Enough', citations: 4 }]), first);
  check('the key survives a Scholar match appearing', Object.keys(later).length === 1 && Object.keys(later)[0] === pk, JSON.stringify(Object.keys(later)));
  check('the new side is recorded', later[pk].gs && later[pk].gs.id === 'g9' && later[pk].gs.citesId === '1');

  // The opposite direction is the one that would lose data: the key is built
  // from the Scholar id, then a Semantic Scholar match appears and would
  // otherwise rename it, orphaning everything already fetched.
  const gsFirst = CC.buildTargets(CC.pairPapers([{ id: 'g7', title: 'Another Paper With A Long Enough Title', citations: 3, citesId: '2' }], []), {});
  const gpk = Object.keys(gsFirst)[0];
  const paired = CC.buildTargets(CC.pairPapers([{ id: 'g7', title: 'Another Paper With A Long Enough Title', citations: 3, citesId: '2' }],
                                               [{ id: 's7', title: 'Another paper with a long enough title', citations: 2 }]), gsFirst);
  check('the key survives a Semantic Scholar match appearing', Object.keys(paired).length === 1 && Object.keys(paired)[0] === gpk, `${gpk} -> ${JSON.stringify(Object.keys(paired))}`);
  check('...and the fetched list stays attached to it', (() => {
    const st = CC.newState('k');
    CC.reconcile(st, gsFirst, 1);
    CC.applyList(st, gpk, 'gs', [cite('A Citing Work')], 3, 1);
    CC.reconcile(st, paired, 2);
    return !!st.papers[gpk] && st.papers[gpk].gs.listSize === 1 && CC.pendingJobs(st).every(j => j.src === 's2');
  })());
}

// ---- 8. one source never disturbs the other ----
{
  say('[8] per-source replacement');
  const st = CC.newState('k');
  CC.reconcile(st, { p: { title: 'P', gs: { id: 'g', citesId: '1', count: 3 }, s2: { id: 's', count: 3 } } }, 1);
  CC.applyList(st, 'p', 's2', [cite('Alpha Work'), cite('Beta Work'), cite('Gamma Work')], 3, 1);
  CC.applyList(st, 'p', 'gs', [cite('Beta Work'), cite('Gamma Work'), cite('Delta Work')], 3, 1);
  CC.applyList(st, 'p', 'gs', [cite('Delta Work')], 1, 2);   // Scholar re-fetched, now smaller
  st.targets.p.gs.count = 1;                                  // ...which is what its profile now says
  const s = CC.summarize(st, 2);
  check('Semantic Scholar side untouched by a Scholar refresh', st.papers.p.s2.listSize === 3);
  check('entries only Scholar had are gone when it drops them', !Object.values(st.papers.p.cites).some(c => c.t === 'Beta Work' && (c.s & 1)));
  check('shared entry degrades to Semantic-Scholar-only', s.s2Only === 3 && s.gsOnly === 1 && s.both === 0, JSON.stringify(s));
  check('union is the 4 distinct works', s.union === 4);

  CC.applyList(st, 'p', 's2', [], 0, 3);
  st.targets.p.s2.count = 0;                                  // its count really did fall to zero
  const s2cleared = CC.summarize(st, 3);
  check('clearing a source leaves the other intact', s2cleared.union === 1 && s2cleared.gsOnly === 1);
  check('duplicate titles inside one list count once', (() => {
    const t = CC.newState('k'); CC.reconcile(t, { p: { title: 'P', s2: { id: 's', count: 3 }, gs: null } }, 1);
    CC.applyList(t, 'p', 's2', [cite('Same Work'), cite('same work!'), cite('SAME  WORK')], 3, 1);
    return CC.summarize(t, 1).union === 1 && t.papers.p.s2.listSize === 1;
  })());
}

// ---- 9. incremental planning ----
{
  say('[9] first run verifies everything, later runs only what changed');
  const T = (g, s) => ({
    gs: g == null ? null : { id: 'g', citesId: '1', count: g },
    s2: s == null ? null : { id: 's', count: s },
    title: 'x'
  });
  const st = CC.newState('k');
  CC.reconcile(st, { a: T(10, 8), b: T(500, 450), c: T(3, 3) }, 1);
  let jobs = CC.pendingJobs(st);
  check('first run: every paper on both sources (6 jobs)', jobs.length === 6, JSON.stringify(jobs));
  check('cheap Semantic Scholar jobs come first', jobs.slice(0, 3).every(j => j.src === 's2') && jobs.slice(3).every(j => j.src === 'gs'));
  check('small Scholar lists before the big one', eq(jobs.filter(j => j.src === 'gs').map(j => j.pk), ['c', 'a', 'b']));

  for (const j of jobs) CC.applyList(st, j.pk, j.src, [cite(j.pk + ' work ' + j.src)], j.count, 2);
  check('nothing pending once fetched', CC.pendingJobs(st).length === 0);

  CC.reconcile(st, { a: T(10, 8), b: T(500, 450), c: T(3, 3) }, 3);
  check('same counts again: still nothing to do', CC.pendingJobs(st).length === 0);

  CC.reconcile(st, { a: T(10, 8), b: T(503, 450), c: T(3, 3) }, 4);
  jobs = CC.pendingJobs(st);
  check('one Scholar count changed: exactly that one job', jobs.length === 1 && jobs[0].pk === 'b' && jobs[0].src === 'gs', JSON.stringify(jobs));

  CC.reconcile(st, { a: T(10, 9), b: T(503, 450), c: T(3, 3) }, 5);
  jobs = CC.pendingJobs(st);
  check('a Semantic Scholar change adds only its own job', jobs.length === 2 && jobs.some(j => j.pk === 'a' && j.src === 's2') && jobs.some(j => j.pk === 'b' && j.src === 'gs'));

  const clear = CC.newState('k');
  CC.reconcile(clear, { a: T(2, 2) }, 1);
  for (const j of CC.pendingJobs(clear)) CC.applyList(clear, j.pk, j.src, [cite('One Work ' + j.src), cite('Two Work')], 2, 2);
  CC.reconcile(clear, { a: T(0, 2) }, 3);
  check('a count falling to zero is settled locally, with no job', CC.pendingJobs(clear).length === 0 && clear.papers.a.gs.listSize === 0);
  check('...and its entries are removed', !Object.values(clear.papers.a.cites).some(c => c.s & 1));

  const gone = CC.newState('k');
  CC.reconcile(gone, { a: T(2, 2) }, 1);
  for (const j of CC.pendingJobs(gone)) CC.applyList(gone, j.pk, j.src, [cite('Only Work')], 2, 2);
  CC.reconcile(gone, { a: { title: 'x', gs: null, s2: { id: 's', count: 2 } } }, 3);
  check('a paper vanishing from a source drops that source', gone.papers.a.gs === undefined && gone.papers.a.s2.listSize === 1);
  CC.reconcile(gone, {}, 4);
  check('a paper vanishing from both is pruned', gone.papers.a === undefined);
}

// ---- 10. incomplete data is reported as incomplete ----
{
  say('[10] summary honesty');
  const st = CC.newState('k');
  CC.reconcile(st, { a: { title: 'x', gs: { id: 'g', citesId: '', count: 5 }, s2: { id: 's', count: 4 } } }, 1);
  CC.applyList(st, 'a', 's2', [cite('W One'), cite('W Two')], 4, 1);
  let s = CC.summarize(st, 1);
  check('missing Scholar link keeps it incomplete', s.complete === false && s.missingLinks === 1);
  check('and it is not queued, since there is nothing to follow', CC.pendingJobs(st).length === 0);
  check('partial union is still reported', s.union === 2 && s.verifiedPapers === 0);

  const st2 = CC.newState('k');
  CC.reconcile(st2, { a: { title: 'x', gs: { id: 'g', citesId: '1', count: 5 }, s2: { id: 's', count: 4 } } }, 1);
  s = CC.summarize(st2, 1);
  check('pending jobs keep it incomplete', s.complete === false && s.pendingJobs === 2);
  check('Scholar results past 1000 are flagged as capped', CC.summarize((() => {
    const t = CC.newState('k'); CC.reconcile(t, { a: { title: 'x', gs: { id: 'g', citesId: '1', count: 1500 }, s2: null } }, 1); return t;
  })(), 1).rows[0].capped === true);

  const sum = CC.newState('k');
  CC.reconcile(sum, { a: { title: 'a', gs: null, s2: { id: '1', count: 1 } }, b: { title: 'b', gs: null, s2: { id: '2', count: 1 } } }, 1);
  CC.applyList(sum, 'a', 's2', [cite('Shared Citing Work')], 1, 1);
  CC.applyList(sum, 'b', 's2', [cite('Shared Citing Work')], 1, 1);
  check('a work citing two of your papers counts twice, like the sources do', CC.summarize(sum, 1).union === 2);

  // Mid-run: paper a is in on both sides, paper b only has Semantic Scholar so far.
  const mid = CC.newState('k');
  CC.reconcile(mid, {
    a: { title: 'a', gs: { id: 'g1', citesId: '1', count: 2 }, s2: { id: 's1', count: 2 } },
    b: { title: 'b', gs: { id: 'g2', citesId: '2', count: 2 }, s2: { id: 's2', count: 2 } }
  }, 1);
  CC.applyList(mid, 'a', 's2', [cite('Work One'), cite('Work Two')], 2, 1);
  CC.applyList(mid, 'a', 'gs', [cite('Work Two'), cite('Work Three')], 2, 1);
  CC.applyList(mid, 'b', 's2', [cite('Other One'), cite('Other Two')], 2, 1);
  const m = CC.summarize(mid, 1);
  check('mid-run union counts everything seen, as a lower bound', m.union === 5 && m.complete === false, JSON.stringify(m));
  check('the breakdown covers only papers checked on both sides', m.both === 1 && m.gsOnly === 1 && m.s2Only === 1 && m.verifiedUnion === 3, JSON.stringify(m));
  check('...so an unfetched Scholar list is not shown as "only Semantic Scholar"', m.s2Only === 1);
  check('list totals cover verified papers only', m.s2List === 2 && m.gsList === 2 && m.gsCount === 2 && m.s2Count === 2);
  check('breakdown adds up to the verified union', m.both + m.gsOnly + m.s2Only === m.verifiedUnion);
}

// ---- 11. defensive state loading ----
{
  say('[11] untrusted stored state');
  check('garbage becomes a fresh state', CC.normalizeState('nope', 'k').key === 'k');
  check('a state for another author pair is discarded', CC.normalizeState({ version: 1, key: 'other', papers: { x: {} } }, 'k').papers.x === undefined);
  const n = CC.normalizeState({ version: 1, key: 'k', targets: [], papers: 7, blocked: null, status: 'x', cursor: [] }, 'k');
  check('wrong container types are replaced', eq(n.targets, {}) && eq(n.papers, {}) && n.blocked.gs === 0 && n.cursor === null);
  check('a valid state is kept', CC.normalizeState({ version: 1, key: 'k', plannedAt: 9, papers: { p: { cites: {} } } }, 'k').plannedAt === 9);
}

// ---- 12. what the user is told ----
{
  say('[12] status text');
  const now = Date.now();
  const base = () => CC.newState('k');
  check('no state yet', CC.describeStatus(null).level === 'info' && /尚未开始/.test(CC.describeStatus(null).text));
  check('a failed planning step is shown as an error', CC.describeStatus({ summary: null, lastError: '无法读取两个来源的论文列表：x' }).level === 'error');

  const done = base();
  CC.reconcile(done, { a: { title: 'a', gs: null, s2: { id: 's', count: 1 } } }, 1);
  CC.applyList(done, 'a', 's2', [cite('Only Work')], 1, 1);
  done.summary = CC.summarize(done, now); done.status = { state: 'idle', at: now };
  const d = CC.describeStatus(done, now);
  check('complete reads as ok', d.level === 'ok' && /已完成/.test(d.text), d.text);

  const run = base();
  CC.reconcile(run, { a: { title: 'a', gs: null, s2: { id: 's', count: 1 } }, b: { title: 'b', gs: null, s2: { id: 't', count: 1 } } }, 1);
  CC.applyList(run, 'a', 's2', [cite('Only Work')], 1, 1);
  run.summary = CC.summarize(run, now); run.status = { state: 'running', at: now };
  check('running shows progress', /1\/2/.test(CC.describeStatus(run, now).text), CC.describeStatus(run, now).text);

  const blocked = base();
  blocked.targets = run.targets; blocked.papers = run.papers;
  blocked.summary = CC.summarize(blocked, now);
  blocked.status = { state: 'blocked', at: now };
  blocked.blocked.gs = now + 90 * 60 * 1000;
  const b = CC.describeStatus(blocked, now);
  const clockText = `${String(new Date(blocked.blocked.gs).getHours()).padStart(2, '0')}:${String(new Date(blocked.blocked.gs).getMinutes()).padStart(2, '0')}`;
  check('blocked is a warning', b.level === 'warn');
  check('...says when it will retry', b.text.includes(clockText), b.text);
  check('...tells the user what to do about it', /scholar\.google\.com/.test(b.text));

  const waiting = base();
  CC.reconcile(waiting, { a: { title: 'a', gs: { id: 'g', citesId: '', count: 3 }, s2: null } }, 1);
  waiting.summary = CC.summarize(waiting, now); waiting.status = { state: 'waiting', at: now };
  check('missing links are explained', /缺少 Scholar 的引用链接/.test(CC.describeStatus(waiting, now).text));

  const err = base();
  err.targets = run.targets; err.papers = run.papers; err.summary = CC.summarize(err, now);
  err.status = { state: 'error', at: now }; err.lastError = 'Google Scholar 返回了空的引用列表';
  check('error carries the reason', CC.describeStatus(err, now).level === 'error' && /空的引用列表/.test(CC.describeStatus(err, now).text));
}

say(`\n${passed} passed, ${failed} failed`);
if (failed) { say('Failed:\n  - ' + failures.join('\n  - ')); process.exit(1); }
