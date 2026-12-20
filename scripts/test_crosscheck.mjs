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
const gsBlock = ({ title, badge = '', href = 'https://example.org/p', meta = 'A Author - Venue, 2025 - site', anchor = true, order = 0 }) => {
  const badgeHtml = badge
    ? `<span class="gs_ctu"><span class="gs_ct1">[${badge}]</span><span class="gs_ct2">[${badge[0]}]</span></span> `
    : '';
  const a = anchor
    ? (order ? `<a data-clk="x" href="${href}" id="p1">${title}</a>` : `<a id="p1" href="${href}" data-clk="x">${title}</a>`)
    : `<span id="p1">${title}</span>`;
  const cls = order ? 'gs_or gs_scl gs_r' : 'gs_r gs_or gs_scl';
  return `<div data-cid="c" class="${cls}"><div class="gs_ri"><h3 class="gs_rt">${badgeHtml}${a}</h3>`
       + `<div class="gs_a">${meta}</div><div class="gs_rs">snippet</div></div></div>`;
};
const gsPage = (blocks, { total = '626', nextStarts = [] } = {}) =>
  `<html><body><div id="gs_ab_md"><div class="gs_ab_mdw">About ${total} results (0,03 sec)</div></div>`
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
  check('marked complete and calibrated', s.complete === true && s.calibrated === true);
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
  check('Russian: case and punctuation do not split a title',
    CC.citeKey('Большие Языковые Модели: обзор') === CC.citeKey('большие языковые модели - обзор'));
  check('Chinese: full-width punctuation does not split a title',
    CC.citeKey('基于大语言模型的心理咨询对话生成：综述') === CC.citeKey('基于大语言模型的心理咨询对话生成 综述'));
  check('Korean: spacing and punctuation do not split a title',
    CC.citeKey('대규모 언어 모델 기반 상담 대화 생성') === CC.citeKey('대규모언어모델기반상담대화생성.'));
  check('Greek: accents and case do not split a title',
    CC.citeKey('Νευρωνικά Δίκτυα για Πρόβλεψη') === CC.citeKey('νευρωνικα δικτυα για προβλεψη'));
}

// ---- 3. Scholar URLs & title cleaning ----
{
  say('[3] Scholar URL builder and title cleaning');
  const full0 = CC.buildGsPageUrl('11,12', 0);
  const full10 = CC.buildGsPageUrl('11,12', 10);
  const inc0 = CC.buildGsPageUrl('11,12', 0, { sortByDate: true });
  const inc10 = CC.buildGsPageUrl('11,12', 10, { sortByDate: true });
  check('full page 1 omits num=20 and start=0', full0 === 'https://scholar.google.com/scholar?oi=bibs&hl=en&cites=11,12', full0);
  check('full page 2 adds start=10 without num=', full10 === 'https://scholar.google.com/scholar?oi=bibs&hl=en&cites=11,12&start=10', full10);
  check('date-sorted page 1 uses scisbd=1 without num=', /scisbd=1/.test(inc0) && !/num=/.test(inc0) && !/start=/.test(inc0), inc0);
  check('date-sorted page 2 adds start=10', /scisbd=1/.test(inc10) && /&start=10$/.test(inc10), inc10);
  const detClean = CC.buildGsDetailUrl(
    'dcqk_mMAAAAJ:zYLM7Y9cAGgC',
    'https://scholar.google.com/citations?view_op=view_citation&hl=en&user=dcqk_mMAAAAJ&pagesize=100&citation_for_view=dcqk_mMAAAAJ:zYLM7Y9cAGgC&ntpr=&sgst=1796037863_ABC'
  );
  check('buildGsDetailUrl strips ephemeral sgst/ntpr tokens',
    !/sgst=|ntpr=/.test(detClean) && /user=dcqk_mMAAAAJ/.test(detClean) && /citation_for_view=dcqk_mMAAAAJ%3AzYLM7Y9cAGgC/.test(detClean),
    detClean);

  const badge = '<span class="gs_ctc"><span class="gs_ct1">[PDF]</span><span class="gs_ct2">[PDF]</span></span> ';
  check('badge spans removed', CC.cleanGsTitle(badge + '<a href="u">Time Series Models</a>') === 'Time Series Models');
  const realCit = '<span class="gs_ctu"><span class="gs_ct1">[CITATION]</span><span class="gs_ct2">[C]</span></span> <span id="feN72oiJDOwJ">Advancing Vision Without Human Supervision</span>';
  check('real [CITATION][C] markup cleaned cleanly', CC.cleanGsTitle(realCit) === 'Advancing Vision Without Human Supervision', CC.cleanGsTitle(realCit));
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
    gsBlock({ title: 'Citation Only Work', badge: 'CITATION', anchor: false, meta: 'Q - 2019' })
  ], { total: '24.300', nextStarts: [10, 20] });
  const r = CC.parseCitesPage(page, 0);
  check('classified as results', r.kind === 'results');
  check('three items', r.items.length === 3, JSON.stringify(r.items));
  check('titles parsed', eq(r.items.map(i => i.title), ['First Work', 'Second Work', 'Citation Only Work']));
  check('attribute order does not matter (href after id)', r.items[0].url === 'https://a.example/1');
  check('attribute order does not matter (href before id, class reordered)', r.items[1].url === 'https://b.example/2');
  check('citation-only entry has no url but keeps its title', r.items[2].url === '' && r.items[2].title === 'Citation Only Work');
  check('year from the author line', eq(r.items.map(i => i.year), [2024, 2023, 2019]));
  check('dot thousands separator parsed (24.300 -> 24300)', r.total === 24300, `total=${r.total}`);
  check('comma thousands separator parsed (1,234 -> 1234)', CC.parseCitesPage(gsPage([gsBlock({ title: 'A Work' })], { total: '1,234' }), 0).total === 1234);
  check('next offset is the first one past the current', r.nextStart === 10, `next=${r.nextStart}`);
  check('next offset moves on', CC.parseCitesPage(page, 10).nextStart === 20);
  check('no next offset on the last page', CC.parseCitesPage(page, 20).nextStart === null);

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

// ---- 6. pairing & stable keys ----
{
  say('[6] pairing papers and keeping keys stable');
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
  check('case/punctuation differences pair', pairs.find(p => p.gs && p.gs.id === 'g1').s2.id === 's1');
  check('truncated title pairs on prefix', pairs.find(p => p.gs && p.gs.id === 'g2').s2.id === 's2');
  check('short title never prefix-matches a longer one',
    CC.pairPapers([{ id: 'a', title: 'Deep Learning', citations: 1 }],
                  [{ id: 'b', title: 'Deep Learning for Graphs and Beyond Applications', citations: 1 }])
      .filter(p => p.gs && p.s2).length === 0);

  const gsFirst = CC.buildTargets(CC.pairPapers([{ id: 'g7', title: 'Another Paper With A Long Enough Title', citations: 3, citesId: '2' }], []), {});
  const gpk = Object.keys(gsFirst)[0];
  const paired = CC.buildTargets(CC.pairPapers(
    [{ id: 'g7', title: 'Another Paper With A Long Enough Title', citations: 3, citesId: '2' }],
    [{ id: 's7', title: 'Another paper with a long enough title', citations: 2 }]), gsFirst);
  check('key survives a Semantic Scholar match appearing', Object.keys(paired).length === 1 && Object.keys(paired)[0] === gpk);
}

// ---- 7. Strategy 1: single-source papers cost zero requests ----
{
  say('[7] Strategy 1: single-source papers skip citing-list jobs completely');
  const st = CC.newState('k');
  CC.reconcile(st, {
    gsOnly: { title: 'Only On Scholar', gs: { id: 'g1', citesId: '1', count: 15 }, s2: null },
    s2Zero: { title: 'Zero On S2', gs: { id: 'g2', citesId: '2', count: 8 }, s2: { id: 's2', count: 0 } },
    s2Only: { title: 'Only On S2', gs: null, s2: { id: 's3', count: 6 } },
    paired: { title: 'On Both Sources', gs: { id: 'g4', citesId: '4', count: 10 }, s2: { id: 's4', count: 7 } }
  }, 100);
  const jobs = CC.pendingJobs(st, 100);
  check('only the paired paper gets queued (2 jobs: s2 + gs)', jobs.length === 2 && jobs.every(j => j.pk === 'paired'), JSON.stringify(jobs));
  const sum = CC.summarize(st, 100);
  check('immediate lower bound = 15 + 8 + 6 + max(10, 7) = 39', sum.union === 39, JSON.stringify(sum));
  check('3 single-source papers counted as already verified', sum.singleSourcePapers === 3 && sum.verifiedPapers === 3 && sum.dedupPapers === 1 && sum.verifiedDedupPapers === 0);
  check('single-source citations included in gsOnly/s2Only breakdown', sum.gsOnly === 23 && sum.s2Only === 6 && sum.both === 0, JSON.stringify(sum));
}

// ---- 8. Strategy 2 + 4: date-sorted incremental (scisbd=1) & early stop & cooldown ----
{
  say('[8] Strategy 2 & 4: incremental scisbd=1 planning, early stop, and 6h cooldown');
  const t0 = 1_700_000_000_000;
  const st = CC.newState('k');
  CC.reconcile(st, {
    p: { title: 'High Cite Paper', gs: { id: 'g', citesId: '9', count: 4 }, s2: { id: 's', count: 3 } }
  }, t0);
  CC.applyList(st, 'p', 's2', ['Work A', 'Work B', 'Work C'].map(t => cite(t)), 3, t0);
  CC.applyList(st, 'p', 'gs', ['Work B', 'Work C', 'Work D', 'Work E'].map(t => cite(t)), 4, t0, { full: true });
  check('initial baseline verified (union = 5, s2Only = 1)', CC.summarize(st, t0).union === 5 && CC.summarize(st, t0).s2Only === 1);

  // GS count rises 4 -> 6 (+2). Since s2Only === 1 (> 0), we plan an incremental job with 6h cooldown.
  CC.reconcile(st, {
    p: { title: 'High Cite Paper', gs: { id: 'g', citesId: '9', count: 6 }, s2: { id: 's', count: 3 } }
  }, t0 + 1000);
  const jobs = CC.pendingJobs(st, t0 + 1000);
  check('plans incremental mode (not full)', jobs.length === 1 && jobs[0].src === 'gs' && jobs[0].mode === 'incremental' && jobs[0].delta === 2, JSON.stringify(jobs));
  check('incremental job carries 6h cooldown readyAt', jobs[0].readyAt === t0 + CC.GS_INC_COOLDOWN_MS, `${jobs[0].readyAt}`);
  check('coolingPapers reported while inside cooldown', CC.summarize(st, t0 + 1000).coolingPapers === 1);

  // stepGsIncremental: 1 brand-new item ('Work F') + 1 item that was s2Only ('Work A') -> found 2 == delta -> stop!
  const step1 = CC.stepGsIncremental(st.papers.p, [
    cite('Work F', 2026),
    cite('Work A', 2025),
    cite('Work E', 2025)
  ], 2, {});
  check('stepGsIncremental stops once added >= delta', step1.stop === true && step1.added.length === 2, JSON.stringify(step1));

  // Merge incremental: 'Work A' flips from s2Only -> both; 'Work F' becomes gsOnly; old GS titles kept!
  const merged = CC.mergeIncremental(st, 'p', 'gs', step1.added, 6, t0 + CC.GS_INC_COOLDOWN_MS);
  check('mergeIncremental added 2 items, total gsList = 6', merged.added === 2 && merged.listSize === 6, JSON.stringify(merged));
  const after = CC.summarize(st, t0 + CC.GS_INC_COOLDOWN_MS);
  check('union is now 6 (Work A moved to both, Work F added)', after.union === 6 && after.both === 3 && after.s2Only === 0 && after.gsOnly === 3 && after.complete === true, JSON.stringify(after));

  // Early-stop on 5 consecutive already-known titles even if delta wasn't met.
  const stepKnown = CC.stepGsIncremental(st.papers.p, [
    cite('Work F'), cite('Work A'), cite('Work E'), cite('Work D'), cite('Work C'), cite('Work B')
  ], 5, {});
  check('stops after 5 consecutive already-known works', stepKnown.stop === true && stepKnown.added.length === 0 && stepKnown.consecutiveKnown >= 5);
}

// ---- 9. Strategy 3: s2Only === 0 mathematical short-circuit ----
{
  say('[9] Strategy 3: s2Only === 0 skips Scholar requests completely');
  const t0 = 1_700_000_000_000;
  const st = CC.newState('k');
  CC.reconcile(st, { p: { title: 'P', gs: { id: 'g', citesId: '1', count: 4 }, s2: { id: 's', count: 2 } } }, t0);
  CC.applyList(st, 'p', 's2', [cite('Work B'), cite('Work C')], 2, t0);
  CC.applyList(st, 'p', 'gs', [cite('Work A'), cite('Work B'), cite('Work C'), cite('Work D')], 4, t0, { full: true });
  check('baseline has s2Only = 0', CC.summarize(st, t0).s2Only === 0);

  // GS grows 4 -> 6 while S2 stays 2.
  CC.reconcile(st, { p: { title: 'P', gs: { id: 'g', citesId: '1', count: 6 }, s2: { id: 's', count: 2 } } }, t0 + 1000);
  check('0 pending jobs (Scholar skipped by math)', CC.pendingJobs(st, t0 + 1000).length === 0, JSON.stringify(CC.pendingJobs(st, t0 + 1000)));
  const s1 = CC.summarize(st, t0 + 1000);
  check('exact union immediately updates to 6 and stays complete', s1.union === 6 && s1.complete === true && s1.deferredPapers === 1 && s1.gsOnly === 4, JSON.stringify(s1));

  // Later S2 grows 2 -> 3 and adds a new paper not in stored GS -> unlocks incremental GS job!
  CC.reconcile(st, { p: { title: 'P', gs: { id: 'g', citesId: '1', count: 6 }, s2: { id: 's', count: 3 } } }, t0 + 2000);
  CC.applyList(st, 'p', 's2', [cite('Work B'), cite('Work C'), cite('Work Brand New')], 3, t0 + 2000);
  const jobsAfterS2 = CC.pendingJobs(st, t0 + 2000);
  check('once S2 adds an unmatched work, incremental GS job activates',
    jobsAfterS2.length === 1 && jobsAfterS2[0].src === 'gs' && jobsAfterS2[0].mode === 'incremental' && jobsAfterS2[0].delta === 2,
    JSON.stringify(jobsAfterS2));
}

// ---- 10. Drop tolerance & 1000-cap floor ----
{
  say('[10] tiny flicker drops on big papers and 1000-result cap floor');
  const t0 = 1_700_000_000_000;
  const big = CC.newState('k');
  CC.reconcile(big, { p: { title: 'Big', gs: { id: 'g', citesId: '1', count: 626 }, s2: { id: 's', count: 10 } } }, t0);
  CC.applyList(big, 'p', 's2', Array.from({ length: 10 }, (_, i) => cite('S2 Work ' + i)), 10, t0);
  CC.applyList(big, 'p', 'gs', Array.from({ length: 620 }, (_, i) => cite('GS Work ' + i)), 626, t0, { full: true });
  // Flicker drop 626 -> 624 (-2 on a 626-cite paper): tolerated, 0 jobs!
  CC.reconcile(big, { p: { title: 'Big', gs: { id: 'g', citesId: '1', count: 624 }, s2: { id: 's', count: 10 } } }, t0 + 1000);
  check('tiny -2 flicker on 626-cite paper spawns 0 Scholar jobs', CC.pendingJobs(big, t0 + 1000).length === 0);
  // Real major drop 626 -> 580 (-46 > 5%): triggers full refresh.
  CC.reconcile(big, { p: { title: 'Big', gs: { id: 'g', citesId: '1', count: 580 }, s2: { id: 's', count: 10 } } }, t0 + 2000);
  const bigJobs = CC.pendingJobs(big, t0 + 2000);
  check('major >=5% drop triggers full re-fetch', bigJobs.length === 1 && bigJobs[0].mode === 'full', JSON.stringify(bigJobs));

  // Small paper (<= 30): even a -1 drop triggers full refresh (only 1-3 pages).
  const small = CC.newState('k');
  CC.reconcile(small, { p: { title: 'Small', gs: { id: 'g', citesId: '1', count: 5 }, s2: { id: 's', count: 2 } } }, t0);
  CC.applyList(small, 'p', 's2', [cite('W1'), cite('W2')], 2, t0);
  CC.applyList(small, 'p', 'gs', [cite('W1'), cite('W2'), cite('W3'), cite('W4'), cite('W5')], 5, t0, { full: true });
  CC.reconcile(small, { p: { title: 'Small', gs: { id: 'g', citesId: '1', count: 4 }, s2: { id: 's', count: 2 } } }, t0 + 1000);
  check('small paper drop triggers full refresh', CC.pendingJobs(small, t0 + 1000).length === 1 && CC.pendingJobs(small, t0 + 1000)[0].mode === 'full');

  // Capped paper (> 1000 on GS): union never dips below gsCount!
  const cap = CC.newState('k');
  CC.reconcile(cap, { p: { title: 'Huge', gs: { id: 'g', citesId: '1', count: 1500 }, s2: { id: 's', count: 900 } } }, t0);
  CC.applyList(cap, 'p', 's2', Array.from({ length: 100 }, (_, i) => cite('Work ' + i)), 900, t0);
  CC.applyList(cap, 'p', 'gs', Array.from({ length: 1000 }, (_, i) => cite('GS ' + i)), 1500, t0, { full: true });
  const cs = CC.summarize(cap, t0);
  check('capped >1000 paper keeps union >= gsCount (1500, not 1100)', cs.union === 1500 && cs.rows[0].capped === true, JSON.stringify(cs.rows[0]));
}

// ---- 11. buildCombinedSnapshot & v1 -> v2 upgrade ----
{
  say('[11] buildCombinedSnapshot & defensive/v1 state upgrade');
  const st = CC.newState('k');
  CC.reconcile(st, {
    a: { title: 'Paired A', gs: { id: 'g1', citesId: '1', count: 4, url: 'https://gs/1' }, s2: { id: 's1', count: 3, url: 'https://s2/1' } },
    b: { title: 'Only S2 B', gs: null, s2: { id: 's2', count: 5, url: 'https://s2/2' } }
  }, 1);
  CC.applyList(st, 'a', 's2', ['Paper A', 'Paper B', 'Paper C'].map(t => cite(t)), 3, 1);
  CC.applyList(st, 'a', 'gs', ['Paper B', 'Paper C', 'Paper D', 'Paper E'].map(t => cite(t)), 4, 1);
  const snap = CC.buildCombinedSnapshot(st, 1);
  check('combined snapshot total is 10 (5 + 5)', snap.total === '10' && snap.totalNum === 10);
  check('paired paper keeps gs url and breakdown', snap.papers.a.citations === 5 && snap.papers.a.url === 'https://gs/1' && snap.papers.a.both === 2);
  check('single-source S2 paper keeps s2 url', snap.papers.b.citations === 5 && snap.papers.b.url === 'https://s2/2' && snap.papers.b.verified === true);

  check('garbage becomes fresh state', CC.normalizeState('nope', 'k').key === 'k');
  check('another author pair is discarded', CC.normalizeState({ version: 2, key: 'other', papers: { x: {} } }, 'k').papers.x === undefined);
  const upgraded = CC.normalizeState({
    version: 1,
    key: 'k',
    plannedAt: 9,
    targets: {
      p: { title: 'Paired', gs: { id: 'g', citesId: '1', count: 10 }, s2: { id: 's', count: 6 } },
      q: { title: 'S2 Only', gs: null, s2: { id: 's2', count: 4 } }
    },
    papers: { p: { cites: {}, gs: { count: 10, at: 5, listSize: 10 } } },
    // Old v1 summary missing totalGsCount, totalS2Count, dedupPapers, calibrated
    summary: { union: 4, both: 0, gsOnly: 0, s2Only: 4, papers: 2, verifiedPapers: 1, complete: false }
  }, 'k');
  check('v1 state upgrades seamlessly to v2 with fullAt preserved', upgraded.version === 2 && upgraded.papers.p.gs.fullAt === 5, JSON.stringify(upgraded.papers.p));
  check('v1 upgrade recomputes summary so totalGsCount/totalS2Count/dedupPapers are never undefined',
    upgraded.summary && upgraded.summary.totalGsCount === 10 && upgraded.summary.totalS2Count === 10 && upgraded.summary.dedupPapers === 1 && upgraded.summary.union === 14,
    JSON.stringify(upgraded.summary));
}

// ---- 12. status text ----
{
  say('[12] status text');
  const now = Date.now();
  check('no state yet', CC.describeStatus(null).level === 'info' && /尚未开始/.test(CC.describeStatus(null).text));
  check('failed planning is error', CC.describeStatus({ summary: null, lastError: '无法读取' }).level === 'error');

  const done = CC.newState('k');
  CC.reconcile(done, { a: { title: 'a', gs: null, s2: { id: 's', count: 1 } } }, 1);
  done.summary = CC.summarize(done, now); done.status = { state: 'idle', at: now };
  check('complete reads as ok', CC.describeStatus(done, now).level === 'ok' && /已完成/.test(CC.describeStatus(done, now).text));

  const cool = CC.newState('k');
  CC.reconcile(cool, { p: { title: 'P', gs: { id: 'g', citesId: '1', count: 4 }, s2: { id: 's', count: 3 } } }, now - 1000);
  CC.applyList(cool, 'p', 's2', [cite('A'), cite('B'), cite('C')], 3, now - 1000);
  CC.applyList(cool, 'p', 'gs', [cite('B'), cite('C'), cite('D'), cite('E')], 4, now - 1000, { full: true });
  CC.reconcile(cool, { p: { title: 'P', gs: { id: 'g', citesId: '1', count: 5 }, s2: { id: 's', count: 3 } } }, now);
  cool.summary = CC.summarize(cool, now); cool.status = { state: 'cooling', at: now };
  const cd = CC.describeStatus(cool, now);
  check('cooling state explains batched incremental check', cd.level === 'info' && /合并核对/.test(cd.text), cd.text);

  const blocked = CC.newState('k');
  CC.reconcile(blocked, { p: { title: 'P', gs: { id: 'g', citesId: '1', count: 4 }, s2: { id: 's', count: 3 } } }, now);
  blocked.summary = CC.summarize(blocked, now);
  blocked.status = { state: 'blocked', at: now };
  blocked.blocked.gs = now + 90 * 60 * 1000;
  const bd = CC.describeStatus(blocked, now);
  check('blocked is warn and mentions scholar.google.com', bd.level === 'warn' && /scholar\.google\.com/.test(bd.text), bd.text);
}

// ---- 12b. Automatic GS merged-version detection (MM-InstructEval + MM-BigBench) ----
{
  say('[12b] view_citation merged-version parsing and multi-S2 pairing');
  const detailHtml = `<html><body>
    <div id="gsc_oci_title"><a class="gsc_oci_title_link" href="https://arxiv.org/abs/1">MM-InstructEval: Zero-Shot Evaluation</a></div>
    <div class="gs_scl"><div class="gsc_oci_field">Scholar articles</div><div class="gsc_oci_value">
      <div class="gsc_oci_merged_snippet"><div><a href="/scholar?cluster=11">MM-InstructEval: Zero-Shot Evaluation of Multimodal LLMs</a></div><div>Authors - 2025</div></div>
      <div class="gsc_oci_merged_snippet"><div><a href="/scholar?cluster=12">MM-BigBench: Evaluating Multimodal Models Comprehensively</a></div><div>Authors - 2024</div></div>
    </div></div>
  </body></html>`;
  const parsed = CC.parseCitationDetail(detailHtml);
  check('parseCitationDetail extracts both merged titles',
    parsed.kind === 'ok'
    && parsed.titles.some(t => /MM-InstructEval/.test(t))
    && parsed.titles.some(t => /MM-BigBench/.test(t)),
    JSON.stringify(parsed));
  const fallbackHtml = `<html><body><div id="gsc_oci_title">MM-InstructEval</div>
    <a href="/scholar?oi=bibs&amp;cluster=15914121643855921204&amp;btnI=1&amp;hl=en">MM-BigBench: Evaluating Multimodal Models</a>
    <a href="/scholar?cluster=15914121643855921204&amp;hl=en">All 4 versions</a></body></html>`;
  const parsedFallback = CC.parseCitationDetail(fallbackHtml);
  check('cluster= fallback extracts renamed version title while skipping "All 4 versions"',
    parsedFallback.kind === 'ok'
    && parsedFallback.titles.some(t => /MM-BigBench/.test(t))
    && !parsedFallback.titles.some(t => /All 4 versions/i.test(t)),
    JSON.stringify(parsedFallback));
  check('blocked detail page classified as blocked', CC.parseCitationDetail('<div id="gs_captcha_c"></div>').kind === 'blocked');
  check('unknown detail page classified as unknown', CC.parseCitationDetail('<html><body>hello</body></html>').kind === 'unknown');

  const gs = [{ id: 'U:mm', title: 'MM-InstructEval: Zero-Shot Evaluation', citations: 72, citesId: '8563194653570106404,15914121643855921204', url: 'https://scholar.google.com/citations?view_op=view_citation&citation_for_view=U:mm' }];
  const s2 = [
    { id: 's_inst', title: 'MM-InstructEval: Zero-Shot Evaluation of Multimodal LLMs', citations: 40 },
    { id: 's_big', title: 'MM-BigBench: Evaluating Multimodal Models Comprehensively', citations: 30 }
  ];

  // Before detail aliases: MM-BigBench is unmatched S2 -> pendingDetailJobs queues U:mm!
  const stBefore = CC.newState('k');
  CC.reconcile(stBefore, CC.buildTargets(CC.pairPapers(gs, s2), {}), 1);
  const dJobs = CC.pendingDetailJobs(stBefore);
  check('unmatched S2 + comma citesId schedules 1 detail job', dJobs.length === 1 && dJobs[0].gsId === 'U:mm' && dJobs[0].mode === 'detail', JSON.stringify(dJobs));

  // After detail aliases: BOTH S2 papers fold into the SINGLE GS entry!
  const gsAliases = { 'U:mm': { citesId: gs[0].citesId, titles: parsed.titles, at: 2 } };
  const mergedPairs = CC.pairPapers(gs, s2, gsAliases);
  check('both S2 versions fold into 1 single pair', mergedPairs.length === 1 && mergedPairs[0].s2List.length === 2, JSON.stringify(mergedPairs));
  const mergedTargets = CC.buildTargets(mergedPairs, stBefore.targets);
  const pk = Object.keys(mergedTargets)[0];
  check('merged target preserves existing GS key and tracks both S2 ids',
    Object.keys(mergedTargets).length === 1 && pk === Object.keys(stBefore.targets).find(k => stBefore.targets[k].gs) && mergedTargets[pk].s2.items.length === 2,
    JSON.stringify(mergedTargets));
  stBefore.gsAliases = gsAliases;
  CC.reconcile(stBefore, mergedTargets, 2);
  check('once merged, no unmatched S2 remains -> 0 detail jobs', CC.pendingDetailJobs(stBefore).length === 0);
  check('merged lower bound uses max(GS=72, maxItem=40)=72 instead of double-counting 72+30=102',
    CC.summarize(stBefore, 2).union === 72, JSON.stringify(CC.summarize(stBefore, 2)));

  // S2-only same-title duplicates (not on GS at all): group into 1 target and deduplicate via free S2 API only (0 GS jobs).
  const s2OnlyDups = [
    { id: 's_a', title: 'Same Title Only On S2 Preprint', citations: 4 },
    { id: 's_b', title: 'Same Title Only On S2 Preprint', citations: 3 }
  ];
  const dupPairs = CC.pairPapers([], s2OnlyDups);
  check('S2-only same-title duplicates fold into 1 pair', dupPairs.length === 1 && dupPairs[0].s2List.length === 2, JSON.stringify(dupPairs));
  const stDup = CC.newState('k');
  CC.reconcile(stDup, CC.buildTargets(dupPairs, {}), 1);
  const dupJobs = CC.pendingJobs(stDup, 1);
  check('S2-only duplicate queues 1 free S2 job and 0 GS jobs', dupJobs.length === 1 && dupJobs[0].src === 's2', JSON.stringify(dupJobs));
  const dpk = Object.keys(stDup.targets)[0];
  CC.applyList(stDup, dpk, 's2', [cite('C1'), cite('C2'), cite('C3'), cite('C4'), cite('C5')], 7, 2, { sig: stDup.targets[dpk].s2.sig });
  check('S2-only duplicate deduplicates overlapping citations to 5 (not 4+3=7)',
    CC.summarize(stDup, 2).union === 5 && CC.summarize(stDup, 2).complete === true,
    JSON.stringify(CC.summarize(stDup, 2)));
  // Rolling GS hourly (8/h) and daily (30/d) quota + paused status
  const tq = 1_700_000_000_000;
  const qSt = CC.newState('k');
  for (let i = 0; i < CC.GS_HOURLY_CAP; i++) CC.recordGsRequest(qSt, tq - 10 * 60000 + i * 1000);
  const q1 = CC.gsQuotaInfo(qSt, tq);
  check('hourly quota cap triggers at 8 requests/hour and computes roll-off time',
    q1.hourUsed === CC.GS_HOURLY_CAP && q1.readyAt === (tq - 10 * 60000) + 60 * 60000,
    JSON.stringify(q1));
  const qDay = CC.newState('k');
  for (let i = 0; i < CC.GS_DAILY_CAP; i++) CC.recordGsRequest(qDay, tq - (20 * 3600000) + i * 30 * 60000);
  const q2 = CC.gsQuotaInfo(qDay, tq);
  check('daily quota cap triggers at 30 requests/24h even when hourly < 8',
    q2.hourUsed < CC.GS_HOURLY_CAP && q2.dayUsed === CC.GS_DAILY_CAP && q2.readyAt === (tq - 20 * 3600000) + 24 * 3600000,
    JSON.stringify(q2));
  qSt.targets = { p: { title: 'P', gs: { id: 'g', citesId: '1', count: 4 }, s2: { id: 's', count: 3 } } };
  qSt.plannedAt = tq;
  qSt.summary = CC.summarize(qSt, tq);
  qSt.status = { state: 'quota', at: tq };
  check('quota status reports hourUsed/hourCap and dayUsed/dayCap',
    /8\/8/.test(CC.describeStatus(qSt, tq).text) && /8\/30/.test(CC.describeStatus(qSt, tq).text),
    CC.describeStatus(qSt, tq).text);
  qSt.paused = true;
  check('paused status overrides other states cleanly',
    /已暂停/.test(CC.describeStatus(qSt, tq).text),
    CC.describeStatus(qSt, tq).text);
}

// ---- 13. citing-work links kept in the ledger ----
{
  say('[13] citing-work links');
  const parsed = CC.parseS2Citations({ data: [{ citingPaper: { paperId: 'abc123', title: 'Linked Work', year: 2025 } },
                                              { citingPaper: { title: 'No Id Work' } }] });
  check('S2 citing paper gets its Semantic Scholar page as url',
    parsed.items[0].url === 'https://www.semanticscholar.org/paper/abc123' && parsed.items[1].url === '');

  const st = CC.newState('k');
  CC.applyList(st, 'p', 'gs', [{ title: 'Shared Work', url: 'https://gs.example/1' }, { title: 'GS Work', url: '' }], 2, 1);
  CC.applyList(st, 'p', 's2', [{ title: 'Shared Work', url: 'https://s2.example/1' }, { title: 'S2 Work', url: 'https://s2.example/2' }], 2, 1);
  const cites = st.papers.p.cites;
  check('first known url is kept, a later source does not overwrite it', cites[CC.citeKey('Shared Work')].u === 'https://gs.example/1');
  check('no url means no u field (ledger stays small)', !('u' in cites[CC.citeKey('GS Work')]));
  check('url from the second source fills its own works', cites[CC.citeKey('S2 Work')].u === 'https://s2.example/2');
  CC.applyList(st, 'p', 'gs', [{ title: 'Long Url Work', url: 'https://gs.example/' + 'x'.repeat(500) }], 1, 2);
  check('urls are capped at 300 characters', cites[CC.citeKey('Long Url Work')].u.length === 300);

  CC.mergeIncremental(st, 'p', 'gs', [{ title: 'Fresh Work', year: 2026, url: 'https://gs.example/new' }], 2, 3);
  check('incremental merge keeps the url too', st.papers.p.cites[CC.citeKey('Fresh Work')].u === 'https://gs.example/new');
  const step = CC.stepGsIncremental(st.papers.p, [{ title: 'Another New Work', year: 2026, url: 'https://gs.example/n2' }], 1, {});
  check('incremental step passes the url through', step.added[0].url === 'https://gs.example/n2');
}

// ---- 14. citedByFor: stored citing lists for reports ----
{
  say('[14] citedByFor completeness');
  const t0 = 1_800_000_000_000;
  const mk = (gsCount, s2Count, extra = {}) => {
    const st = CC.newState('k');
    CC.reconcile(st, {
      p: { title: 'Paired', gs: { id: 'g', citesId: '1', count: gsCount, url: '' }, s2: { id: 's', count: s2Count, url: '' } },
      g: { title: 'GS Only', gs: { id: 'g2', citesId: '2', count: 7, url: '' }, s2: null },
      z: { title: 'Uncited', gs: { id: 'g3', citesId: '', count: 0, url: '' }, s2: null },
      ...extra
    }, t0);
    return st;
  };
  const st = mk(3, 2);
  CC.applyList(st, 'p', 'gs', [{ title: 'Work B', year: 2025, url: 'https://gs.example/b' }, { title: 'Work C', year: 2026 }, { title: 'Work D', year: 2024 }], 3, t0);
  CC.applyList(st, 'p', 's2', [{ title: 'Work A', year: 2023 }, { title: 'Work B', year: 2025, url: 'https://s2.example/b' }], 2, t0);
  const r = CC.citedByFor(st, 'p', t0);
  check('union of both lists, newest first, sources per work',
    eq(r.items.map(i => [i.title, i.year, i.sources.join('+')]),
      [['Work C', 2026, 'scholar'], ['Work B', 2025, 'scholar+semanticscholar'], ['Work D', 2024, 'scholar'], ['Work A', 2023, 'semanticscholar']]),
    JSON.stringify(r.items));
  check('known url kept, unknown url is null', r.items[1].url === 'https://gs.example/b' && r.items[0].url === null);
  check('fully listed paired paper is complete', r.complete === true);
  check('single-source paper with citations: no stored list, incomplete', eq(CC.citedByFor(st, 'g', t0), { items: [], complete: false }));
  check('uncited paper: empty and complete', CC.citedByFor(st, 'z', t0).complete === true);
  check('unknown paper: incomplete', CC.citedByFor(st, 'nope', t0).complete === false);

  // Scholar grew while S2 has no unique works: counted without a request
  // (deferred_exact) but the new citing work is not in the list.
  const st2 = mk(3, 2);
  CC.applyList(st2, 'p', 'gs', [{ title: 'Work A' }, { title: 'Work B' }, { title: 'Work C' }], 3, t0);
  CC.applyList(st2, 'p', 's2', [{ title: 'Work A' }, { title: 'Work B' }], 2, t0);
  st2.targets.p.gs.count = 4;
  check('deferred Scholar growth leaves the list incomplete', CC.planGsSide(st2.targets.p, st2.papers.p, t0).state === 'deferred_exact'
    && CC.citedByFor(st2, 'p', t0).complete === false);

  const st3 = mk(1500, 2);
  CC.applyList(st3, 'p', 'gs', [{ title: 'Work A' }], 1500, t0);
  CC.applyList(st3, 'p', 's2', [{ title: 'Work A' }, { title: 'Work Z' }], 2, t0);
  check('past Scholar\'s 1,000-result cap the list is incomplete', CC.citedByFor(st3, 'p', t0).complete === false);

  const st4 = mk(3, 2);
  check('paired paper not yet listed is incomplete', CC.citedByFor(st4, 'p', t0).complete === false && CC.citedByFor(st4, 'p', t0).items.length === 0);
}

say(`\n${passed} passed, ${failed} failed`);
if (failed) { say('Failed:\n  - ' + failures.join('\n  - ')); process.exit(1); }
