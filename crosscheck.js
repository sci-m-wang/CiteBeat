// crosscheck.js — pure helpers for cross-source citation verification.
//
// Loaded into the service worker with importScripts() and directly by the test
// suite, so it must stay free of chrome.* and DOM access. Everything stateful
// (fetching, storage, alarms) lives in background.js.
//
// Model: for every paper the user owns, each source (Google Scholar, Semantic
// Scholar) can list the works that cite it. The two lists are merged on a
// normalised title, so {A,B,C} from one source and {B,C,D,E} from the other
// give the union {A,B,C,D,E}. The headline figure is the sum of those per-paper
// unions, which matches how both sources count a total (a work citing two of
// your papers counts twice).

var CrossCheck = (function () {
  'use strict';

  const BIT = { gs: 1, s2: 2 };
  const SOURCES = ['s2', 'gs'];          // cheap API first, Scholar last
  const KEY_MAX = 100;
  const TITLE_KEEP = 160;
  const PREFIX_MIN = 30;
  const STATE_VERSION = 1;
  const GS_RESULT_CAP = 1000;            // Scholar never serves past the first 1000 hits

  // ---------- text helpers ----------
  function safeChr(n) {
    try { return String.fromCodePoint(n); } catch (_) { return ''; }
  }
  function decodeEntities(s) {
    // &amp; goes last so "&amp;lt;" is not decoded twice.
    return String(s)
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeChr(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => safeChr(parseInt(d, 10)))
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }
  function stripTags(s) { return String(s).replace(/<[^>]*>/g, ''); }
  function squash(s) { return String(s).replace(/\s+/g, ' ').trim(); }

  // Identity of a work across sources. Unicode-aware on purpose: keeping only
  // [a-z0-9] would reduce every Korean, Russian or Arabic title to an empty
  // string and merge them all into one.
  function citeKey(title) {
    const raw = squash(String(title || ''));
    if (!raw) return '';
    const k = raw.normalize('NFKD')
      .toLowerCase()
      // NFKD leaves accents as separate combining marks. They are neither
      // letters nor digits, so this step removes them along with punctuation.
      .replace(/[^\p{L}\p{N}]+/gu, '')
      .slice(0, KEY_MAX);
    // A very short or symbol-only title must stay distinguishable rather than
    // collapsing into an empty key shared by many different works.
    return k.length >= 4 ? k : '~' + raw.toLowerCase().slice(0, 60);
  }

  function trimEllipsis(t) {
    return String(t).replace(/\s*(?:…|\.\.\.)\s*$/, '').trim();
  }

  // ---------- Google Scholar "cited by" page ----------
  function cleanGsTitle(inner) {
    let t = String(inner);
    // Type badges such as [PDF] / [HTML] live in their own spans.
    t = t.replace(/<span\b[^>]*\bclass="[^"]*\bgs_ct[12]\b[^"]*"[^>]*>[\s\S]*?<\/span>/gi, ' ');
    t = squash(decodeEntities(stripTags(t)));
    t = t.replace(/^(?:\[(?:PDF|HTML|BOOK|B|CITATION|C|DOC|PS)\]\s*)+/i, '');
    return trimEllipsis(t);
  }

  function hasResultBlocks(html) {
    return /<h3\b[^>]*\bclass="[^"]*\bgs_rt\b/i.test(html);
  }

  function looksBlocked(html) {
    return /gs_captcha|g-recaptcha|recaptcha|not a robot|unusual traffic|google\.com\/sorry|\/sorry\/index/i.test(html);
  }

  // 'results' | 'empty' | 'blocked' | 'unknown'. An unrecognised page is never
  // treated as an empty list, so a markup change cannot silently erase data.
  function classifyCitesPage(html) {
    const h = String(html || '');
    if (hasResultBlocks(h)) return 'results';
    if (looksBlocked(h)) return 'blocked';
    if (/did not match any articles|No results found|no articles? (?:were )?found/i.test(h)) return 'empty';
    // A genuine results page that simply has no hits past the last one.
    if (/id="gs_res_ccl|id="gs_ab_md"|id="gs_top"/i.test(h)) return 'empty';
    return 'unknown';
  }

  function splitResultBlocks(html) {
    const re = /<div\b[^>]*\bclass="[^"]*\bgs_r\b[^"]*"[^>]*>/gi;
    const starts = [];
    let m;
    while ((m = re.exec(html)) !== null) starts.push(m.index);
    const blocks = [];
    for (let i = 0; i < starts.length; i++) {
      blocks.push(html.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : html.length));
    }
    // Only blocks that actually carry a result title count; this skips banners
    // and "related profiles" boxes that reuse the same wrapper class.
    return blocks.filter(b => /<h3\b[^>]*\bclass="[^"]*\bgs_rt\b/i.test(b));
  }

  function parseResultBlock(block) {
    const h3 = block.match(/<h3\b[^>]*\bclass="[^"]*\bgs_rt\b[^"]*"[^>]*>([\s\S]*?)<\/h3>/i);
    if (!h3) return null;
    const title = cleanGsTitle(h3[1]);
    if (!title) return null;
    const a = h3[1].match(/<a\b[^>]*>/i);
    const hrefM = a && a[0].match(/\bhref="([^"]*)"/i);
    const href = hrefM ? decodeEntities(hrefM[1]) : '';
    const url = /^https?:\/\//i.test(href) ? href : '';

    const meta = block.match(/<div\b[^>]*\bclass="[^"]*\bgs_a\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    let year = null;
    if (meta) {
      const text = squash(decodeEntities(stripTags(meta[1])));
      const years = text.match(/(?:^|[^\d])((?:19|20)\d{2})(?!\d)/g);
      if (years && years.length) year = parseInt(years[years.length - 1].replace(/\D/g, ''), 10);
    }
    return { title, year, url };
  }

  // The smallest `start=` offset on the page that lies beyond the current one.
  // Following the page's own links keeps this correct whatever page size
  // Scholar actually serves, instead of assuming that num=20 was honoured.
  function findNextStart(html, currentStart) {
    const re = /href="[^"]*[?&;](?:amp;)?start=(\d+)/gi;
    let best = null;
    let m;
    while ((m = re.exec(html)) !== null) {
      const n = parseInt(m[1], 10);
      if (n > currentStart && (best === null || n < best)) best = n;
    }
    return best;
  }

  function parseResultTotal(html) {
    const i = html.search(/id="gs_ab_md"/i);
    if (i < 0) return null;
    const text = squash(decodeEntities(stripTags(html.slice(i, i + 600))));
    const m = text.match(/([\d][\d,\s.]*)\s+results?\b/i);
    if (!m) return null;
    const n = parseInt(m[1].replace(/[^\d]/g, ''), 10);
    return Number.isFinite(n) ? n : null;
  }

  function parseCitesPage(html, currentStart) {
    const kind = classifyCitesPage(html);
    if (kind !== 'results') return { kind, items: [], total: null, nextStart: null };
    const items = splitResultBlocks(html).map(parseResultBlock).filter(Boolean);
    return {
      kind: items.length ? 'results' : 'empty',
      items,
      total: parseResultTotal(html),
      nextStart: findNextStart(html, currentStart || 0)
    };
  }

  // ---------- Semantic Scholar /citations ----------
  function parseS2Citations(json) {
    const data = json && Array.isArray(json.data) ? json.data : [];
    const items = [];
    for (const d of data) {
      const p = d && (d.citingPaper || d);
      if (!p || !p.title) continue;
      items.push({
        title: squash(String(p.title)),
        year: Number.isFinite(p.year) ? p.year : null,
        url: ''
      });
    }
    return { items, next: json && Number.isFinite(json.next) ? json.next : null };
  }

  // ---------- pairing the user's own papers across sources ----------
  function toArray(x) {
    if (!x) return [];
    return Array.isArray(x) ? x : Object.values(x);
  }

  // Google Scholar and Semantic Scholar spell the same title slightly
  // differently: case, punctuation, and sometimes a truncated tail.
  function sameTitle(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    return short.length >= PREFIX_MIN && long.startsWith(short);
  }

  function pairPapers(gsPapers, s2Papers) {
    const g = toArray(gsPapers);
    const s = toArray(s2Papers);
    const used = new Set();
    const pairs = [];
    for (const gp of g) {
      const gk = citeKey(gp.title);
      let hit = null;
      for (const sp of s) {
        if (used.has(sp.id)) continue;
        if (sameTitle(gk, citeKey(sp.title))) { hit = sp; break; }
      }
      if (hit) used.add(hit.id);
      pairs.push({ title: gp.title, gs: gp, s2: hit });
    }
    for (const sp of s) {
      if (!used.has(sp.id)) pairs.push({ title: sp.title, gs: null, s2: sp });
    }
    return pairs;
  }

  // Keys must survive the pairing changing between runs (a paper that used to
  // exist on only one side gains a match), otherwise its fetched list is lost.
  function buildTargets(pairs, prevTargets) {
    const byS2 = {};
    const byGs = {};
    for (const [pk, t] of Object.entries(prevTargets || {})) {
      if (t && t.s2) byS2[t.s2.id] = pk;
      if (t && t.gs) byGs[t.gs.id] = pk;
    }
    const out = {};
    for (const p of pairs) {
      let pk = (p.s2 && byS2[p.s2.id]) || (p.gs && byGs[p.gs.id]) || '';
      if (!pk || out[pk]) pk = p.s2 ? 's:' + p.s2.id : 'g:' + p.gs.id;
      out[pk] = {
        title: p.title,
        gs: p.gs ? { id: p.gs.id, citesId: p.gs.citesId || '', count: p.gs.citations || 0, url: p.gs.url || '' } : null,
        s2: p.s2 ? { id: p.s2.id, count: p.s2.citations || 0, url: p.s2.url || '' } : null
      };
    }
    return out;
  }

  // ---------- state ----------
  function newState(key) {
    return {
      version: STATE_VERSION,
      key: key || '',
      targets: {},
      papers: {},
      cursor: null,
      blocked: { gs: 0, s2: 0 },
      blockStreak: { gs: 0, s2: 0 },
      failures: {},
      lastError: '',
      lastTickAt: 0,
      status: { state: 'idle', message: '', at: 0 },
      summary: null,
      plannedAt: 0,
      gsSeen: null,
      gsSeenAt: 0,
      s2Seen: null,
      s2SeenAt: 0
    };
  }

  // Storage can hold anything (an old build, a hand-edited backup), so nothing
  // downstream may assume the shape.
  function normalizeState(raw, key) {
    const base = newState(key);
    if (!raw || typeof raw !== 'object' || raw.version !== STATE_VERSION || raw.key !== key) return base;
    const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
    return {
      ...base,
      ...raw,
      targets: isObj(raw.targets) ? raw.targets : {},
      papers: isObj(raw.papers) ? raw.papers : {},
      blocked: { ...base.blocked, ...(isObj(raw.blocked) ? raw.blocked : {}) },
      blockStreak: { ...base.blockStreak, ...(isObj(raw.blockStreak) ? raw.blockStreak : {}) },
      failures: isObj(raw.failures) ? raw.failures : {},
      status: isObj(raw.status) ? raw.status : base.status,
      cursor: isObj(raw.cursor) ? raw.cursor : null
    };
  }

  function entryOf(state, pk) {
    if (!state.papers[pk]) state.papers[pk] = { cites: {} };
    if (!state.papers[pk].cites) state.papers[pk].cites = {};
    return state.papers[pk];
  }

  // Replace one source's contribution for one paper, leaving the other
  // source's untouched. This is what makes per-source incremental refresh safe.
  function applyList(state, pk, src, items, count, now) {
    const e = entryOf(state, pk);
    const bit = BIT[src];
    for (const k of Object.keys(e.cites)) e.cites[k].s &= ~bit;
    const seen = new Set();
    for (const it of items || []) {
      const k = citeKey(it.title);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      const c = e.cites[k] || (e.cites[k] = { t: '', y: null, s: 0 });
      c.s |= bit;
      if (!c.t) c.t = String(it.title).slice(0, TITLE_KEEP);
      if (!c.y && it.year) c.y = it.year;
    }
    for (const k of Object.keys(e.cites)) if (!e.cites[k].s) delete e.cites[k];
    e[src] = { count: count || 0, at: now || Date.now(), listSize: seen.size };
  }

  function dropSource(state, pk, src) {
    const e = state.papers[pk];
    if (!e) return;
    applyList(state, pk, src, [], 0, 0);
    delete e[src];
  }

  // Install the latest per-paper counts from both sources. Anything that needs
  // no network (a paper that dropped to zero, or vanished from a source) is
  // settled here; the rest becomes a pending job.
  function reconcile(state, targets, now) {
    state.targets = targets;
    for (const pk of Object.keys(state.papers)) if (!targets[pk]) delete state.papers[pk];
    for (const [pk, t] of Object.entries(targets)) {
      for (const src of SOURCES) {
        const side = t[src];
        const have = state.papers[pk] && state.papers[pk][src];
        if (!side) { if (have) dropSource(state, pk, src); continue; }
        if ((side.count || 0) === 0 && (!have || have.count !== 0 || have.listSize > 0)) {
          applyList(state, pk, src, [], 0, now);
        }
      }
    }
    state.plannedAt = now;
  }

  function isFresh(side, have) {
    if (!side) return true;
    const count = side.count || 0;
    if (count === 0) return true;
    return !!have && have.count === count && have.at > 0;
  }

  // Papers whose list is missing or was fetched at a different count. The first
  // run therefore verifies everything, and later runs only touch what changed,
  // with no separate "first run" flag to get out of step.
  function pendingJobs(state) {
    const jobs = [];
    for (const [pk, t] of Object.entries(state.targets)) {
      const e = state.papers[pk] || {};
      for (const src of SOURCES) {
        const side = t[src];
        if (!side || (side.count || 0) === 0) continue;
        if (src === 'gs' && !side.citesId) continue;   // no link to follow yet
        if (!isFresh(side, e[src])) jobs.push({ pk, src, count: side.count });
      }
    }
    jobs.sort((a, b) => {
      if (a.src !== b.src) return a.src === 's2' ? -1 : 1;
      return a.count - b.count;   // small lists first so progress shows early
    });
    return jobs;
  }

  function missingLinks(state) {
    let n = 0;
    for (const t of Object.values(state.targets)) {
      if (t.gs && (t.gs.count || 0) > 0 && !t.gs.citesId) n++;
    }
    return n;
  }

  function summarize(state, now) {
    // The union counts every paper, so while some are still unverified it is a
    // lower bound. The breakdown (shared / only one side / list versus count)
    // only makes sense where BOTH sides are in: an unverified paper has only one
    // list, and counting it would show its whole list as "only on that source".
    const all = { union: 0 };
    const ver = { union: 0, both: 0, gsOnly: 0, s2Only: 0, gsCount: 0, s2Count: 0, gsList: 0, s2List: 0 };
    const rows = [];
    let verified = 0;
    for (const [pk, t] of Object.entries(state.targets)) {
      const e = state.papers[pk];
      let union = 0, both = 0, gsOnly = 0, s2Only = 0;
      for (const c of Object.values((e && e.cites) || {})) {
        union++;
        if (c.s === 3) both++;
        else if (c.s === 1) gsOnly++;
        else if (c.s === 2) s2Only++;
      }
      const fresh = isFresh(t.gs, e && e.gs) && isFresh(t.s2, e && e.s2)
        && !(t.gs && (t.gs.count || 0) > 0 && !t.gs.citesId);
      const row = {
        pk,
        title: t.title,
        gsCount: t.gs ? t.gs.count || 0 : null,
        s2Count: t.s2 ? t.s2.count || 0 : null,
        gsList: e && e.gs ? e.gs.listSize : null,
        s2List: e && e.s2 ? e.s2.listSize : null,
        both, gsOnly, s2Only, union,
        verified: fresh,
        capped: !!(t.gs && (t.gs.count || 0) > GS_RESULT_CAP)
      };
      rows.push(row);
      all.union += union;
      if (fresh) {
        verified++;
        ver.union += union; ver.both += both; ver.gsOnly += gsOnly; ver.s2Only += s2Only;
        ver.gsCount += row.gsCount || 0; ver.s2Count += row.s2Count || 0;
        ver.gsList += row.gsList || 0; ver.s2List += row.s2List || 0;
      }
    }
    rows.sort((a, b) => b.union - a.union || b.gsCount - a.gsCount);
    const pending = pendingJobs(state).length;
    const missing = missingLinks(state);
    return {
      union: all.union,
      verifiedUnion: ver.union,
      both: ver.both, gsOnly: ver.gsOnly, s2Only: ver.s2Only,
      gsCount: ver.gsCount, s2Count: ver.s2Count, gsList: ver.gsList, s2List: ver.s2List,
      papers: rows.length,
      verifiedPapers: verified,
      pendingJobs: pending,
      missingLinks: missing,
      complete: state.plannedAt > 0 && pending === 0 && missing === 0,
      rows: rows.slice(0, 100),
      updatedAt: now || Date.now()
    };
  }

  // ---------- human-readable status, shared by the popup and the options page ----------
  function pad2(n) { return String(n).padStart(2, '0'); }
  function clock(ts) { const d = new Date(ts); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }

  // { level: 'ok' | 'info' | 'warn' | 'error', text } for a stored state.
  function describeStatus(state, now) {
    now = now || Date.now();
    if (!state || !state.summary) {
      if (state && state.lastError) return { level: 'error', text: state.lastError };
      return { level: 'info', text: '尚未开始。启用并保存后，会自动开始首次全量验证。' };
    }
    const s = state.summary;
    const gsWait = state.blocked && state.blocked.gs > now;
    const s2Wait = state.blocked && state.blocked.s2 > now;
    switch (state.status && state.status.state) {
      case 'blocked': {
        const parts = [];
        if (gsWait) parts.push(`Google Scholar 要求人机验证，已暂停抓取其引用列表，约 ${clock(state.blocked.gs)} 后自动重试。请先在浏览器里打开 scholar.google.com 完成验证`);
        if (s2Wait) parts.push(`Semantic Scholar 暂时限流，约 ${clock(state.blocked.s2)} 后重试`);
        return { level: 'warn', text: (parts.join('；') || '暂停中，稍后自动重试') + `（已完成 ${s.verifiedPapers}/${s.papers} 篇）` };
      }
      case 'error':
        return { level: 'error', text: (state.lastError || '部分论文反复失败，已暂停重试') + `（已完成 ${s.verifiedPapers}/${s.papers} 篇）` };
      case 'waiting':
        return { level: 'info', text: `有 ${s.missingLinks} 篇论文还缺少 Scholar 的引用链接，将在下一次刷新后补上（已完成 ${s.verifiedPapers}/${s.papers} 篇）` };
      case 'running':
        return { level: 'info', text: `验证中：${s.verifiedPapers}/${s.papers} 篇已完成。后台每分钟处理一小批，可以关掉这个窗口` };
      default:
        if (s.papers === 0) return { level: 'info', text: '暂时没有可验证的论文' };
        if (s.complete) return { level: 'ok', text: `已完成：${s.verifiedPapers}/${s.papers} 篇论文的两端引用列表都已抓取并合并，之后只重新抓取引用数有变化的论文` };
        return { level: 'info', text: `${s.verifiedPapers}/${s.papers} 篇已完成` };
    }
  }

  return {
    citeKey, decodeEntities, cleanGsTitle,
    classifyCitesPage, parseCitesPage, parseS2Citations,
    pairPapers, buildTargets,
    newState, normalizeState, applyList, reconcile, pendingJobs, summarize, describeStatus,
    GS_RESULT_CAP, SOURCES
  };
})();
