// crosscheck.js — pure helpers for CiteBeat's combined (Google Scholar ∪
// Semantic Scholar) citation layer and incremental citing-list deduplication.
//
// Loaded into the service worker with importScripts(), into popup/options via
// <script>, and directly by the test suite, so it must stay free of chrome.*
// and DOM access. Everything stateful (fetching, storage, alarms) lives in
// background.js.
//
// Model:
//   - Single-source papers (only GS or only S2, or 0 on the other side) need
//     zero citing-list requests: their CiteBeat count is simply that source's
//     count.
//   - Paired papers (citations > 0 on both sides) merge citing works on a
//     normalised Unicode title: {A,B,C} ∪ {B,C,D,E} = {A,B,C,D,E}.
//   - A paper's CiteBeat count is max(gsCount, s2Count, |GS_list ∪ S2_list|),
//     so it is always an immediate lower bound (>= max(GS, S2)) during cold
//     start and never dips below Scholar's own count past the 1,000-hit cap.
//   - Once a paper's baseline GS list is stored locally:
//       * If s2Only === 0 and only GS grew, the new GS citations cannot overlap
//         with S2 — 0 GS requests needed until S2 later adds new items.
//       * Otherwise, positive GS growth uses Scholar's date-sorted view
//         (scisbd=1) and stops early once the delta is found or consecutive
//         already-known works appear, coalesced behind a per-paper cooldown.

var CrossCheck = (function () {
  'use strict';

  const BIT = { gs: 1, s2: 2 };
  const SOURCES = ['s2', 'gs'];          // cheap API first, Scholar last
  const KEY_MAX = 100;
  const TITLE_KEEP = 160;
  const URL_KEEP = 300;
  const PREFIX_MIN = 30;
  const STATE_VERSION = 2;
  const GS_RESULT_CAP = 1000;            // Scholar never serves past the first 1000 hits

  // Request-reduction & human-speed quota thresholds for Scholar sync.
  const HOUR_MS = 60 * 60 * 1000;
  const DAY_MS = 24 * HOUR_MS;
  const GS_HOURLY_CAP = 8;                            // max GS citing/detail requests per rolling hour
  const GS_DAILY_CAP = 30;                            // max GS citing/detail requests per rolling 24h
  const GS_INC_MAX_DELTA = 50;
  const GS_INC_MAX_AGE_MS = 300 * DAY_MS;             // scisbd=1 spans ~1 year
  const GS_INC_COOLDOWN_MS = 6 * HOUR_MS;             // coalesce +1 jitters per paper
  const GS_INC_STOP_KNOWN = 5;                        // consecutive known hits => stop
  const GS_INC_MAX_PAGES = 3;                         // hard page cap per incremental check
  const GS_SMALL_PAPER_MAX = 30;                      // <=3 pages: cheap to re-fetch on drop
  const GS_DROP_MIN = 5;
  const GS_DROP_RATIO = 0.05;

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

  // ---------- Google Scholar URL builders ----------
  // Never pass num=20: Scholar serves 10 results/page by default and flags
  // non-default num= parameters aggressively with /sorry/index captchas.
  function buildGsPageUrl(citesId, start, opts) {
    const s = Math.max(0, Number(start) || 0);
    const tail = s > 0 ? `&start=${s}` : '';
    if (opts && opts.sortByDate) {
      return `https://scholar.google.com/scholar?hl=en&as_sdt=2005&sciodt=0,5&cites=${citesId}&scisbd=1${tail}`;
    }
    return `https://scholar.google.com/scholar?oi=bibs&hl=en&cites=${citesId}${tail}`;
  }

  function buildGsDetailUrl(gsId, url) {
    // Strip ephemeral &sgst= / &ntpr= tokens (Scholar appends them on logged-in
    // profile links and returns HTTP 404 once they expire) and build a clean
    // canonical view_citation URL.
    const cid = String(gsId || '').trim();
    if (cid && cid.includes(':')) {
      const user = cid.split(':')[0];
      return `https://scholar.google.com/citations?view_op=view_citation&hl=en&user=${encodeURIComponent(user)}&citation_for_view=${encodeURIComponent(cid)}`;
    }
    if (url && /^https:\/\/scholar\.google\.com\/citations\?/i.test(url)) {
      try {
        const u = new URL(url);
        u.searchParams.delete('sgst');
        u.searchParams.delete('ntpr');
        u.searchParams.delete('pagesize');
        if (!u.searchParams.has('hl')) u.searchParams.set('hl', 'en');
        return u.toString();
      } catch (_) {}
    }
    return `https://scholar.google.com/citations?view_op=view_citation&hl=en&citation_for_view=${encodeURIComponent(cid)}`;
  }

  // Parse a Google Scholar citation detail page (view_op=view_citation) to
  // extract all titles of versions merged into this entry. Scholar renders each
  // merged version under "Scholar articles" inside a .gsc_oci_merged_snippet
  // (or older .gsc_vcd_merged_snippet) whose first inner <div> is its full title.
  function parseCitationDetail(html) {
    const h = String(html || '');
    if (looksBlocked(h)) return { kind: 'blocked', titles: [] };
    const hasChrome = /id=["']gsc_(?:oci|vcd)_title["']|class=["'][^"']*\bgsc_(?:oci|vcd)_(?:field|value|merged_snippet|title)\b/i.test(h);
    if (!hasChrome) return { kind: 'unknown', titles: [] };

    const titles = [];
    const seen = new Set();
    const pushTitle = (raw) => {
      const t = cleanGsTitle(raw);
      const k = citeKey(t);
      if (t && k && !seen.has(k)) {
        seen.add(k);
        titles.push(t);
      }
    };

    const mainM = h.match(/<div\b[^>]*\bid=["']gsc_(?:oci|vcd)_title["'][^>]*>([\s\S]*?)<\/div>/i);
    if (mainM) pushTitle(mainM[1]);

    const snipRe = /<div\b[^>]*\bclass=["'][^"']*\bgsc_(?:oci|vcd)_merged_snippet\b[^"']*["'][^>]*>/gi;
    const starts = [];
    let m;
    while ((m = snipRe.exec(h)) !== null) starts.push(m.index + m[0].length);
    for (let i = 0; i < starts.length; i++) {
      const chunk = h.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : Math.min(h.length, starts[i] + 3000));
      const firstDiv = chunk.match(/<div\b[^>]*>([\s\S]*?)<\/div>/i);
      const beforeDiv = firstDiv ? chunk.slice(0, firstDiv.index) : chunk;
      const directLink = beforeDiv.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i);
      if (directLink) {
        pushTitle(directLink[1]);
      } else if (firstDiv) {
        const innerLink = firstDiv[1].match(/<a\b[^>]*>([\s\S]*?)<\/a>/i);
        pushTitle(innerLink ? innerLink[1] : firstDiv[1]);
      }
    }

    // Fallback: also capture merged-version title links carrying cluster= in
    // case Scholar omits or renames .gsc_oci_merged_snippet (skipping chrome
    // links such as "All N versions", "Cited by N", "Related articles").
    const clusterRe = /<a\b[^>]*\bhref=["'][^"']*[?&;](?:amp;)?cluster=\d+[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
    const uiLinkRe = /^(?:all\s+\d+\s+versions?|所有\s*\d+\s*个版本|cited\s+by\b|被引用次数|related\s+articles?|相关文章)/i;
    while ((m = clusterRe.exec(h)) !== null) {
      const cleaned = cleanGsTitle(m[1]);
      if (cleaned && !uiLinkRe.test(cleaned)) pushTitle(cleaned);
    }
    return { kind: 'ok', titles };
  }

  // ---------- Google Scholar "cited by" page ----------
  function cleanGsTitle(inner) {
    let t = String(inner);
    // Type badges such as [PDF] / [HTML] / [CITATION][C] live in their own spans.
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
  // Scholar serves.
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
        url: p.paperId ? `https://www.semanticscholar.org/paper/${encodeURIComponent(p.paperId)}` : ''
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

  // Match Google Scholar papers against Semantic Scholar papers. When gsAliases
  // contains merged version titles fetched from Scholar's view_citation page
  // (e.g. MM-InstructEval + MM-BigBench), ALL matching S2 versions attach to the
  // same GS paper so renamed versions are never double-counted.
  function pairPapers(gsPapers, s2Papers, gsAliases) {
    const g = toArray(gsPapers);
    const s = toArray(s2Papers);
    const aliases = gsAliases && typeof gsAliases === 'object' ? gsAliases : {};
    const used = new Set();
    const pairs = [];
    for (const gp of g) {
      const candKeys = [];
      const addKey = (title) => {
        const k = citeKey(title);
        if (k && !candKeys.includes(k)) candKeys.push(k);
      };
      addKey(gp.title);
      const aliasEntry = gp.id ? aliases[gp.id] : null;
      if (aliasEntry && Array.isArray(aliasEntry.titles)) {
        for (const t of aliasEntry.titles) addKey(t);
      }

      const hits = [];
      for (const sp of s) {
        if (used.has(sp.id)) continue;
        const sk = citeKey(sp.title);
        if (candKeys.some(ck => sameTitle(ck, sk))) {
          used.add(sp.id);
          hits.push(sp);
        }
      }
      pairs.push({ title: gp.title, gs: gp, s2: hits[0] || null, s2List: hits });
    }
    const unmatched = [];
    for (const sp of s) {
      if (used.has(sp.id)) continue;
      const sk = citeKey(sp.title);
      const existing = unmatched.find(u => sameTitle(citeKey(u.title), sk));
      if (existing) {
        existing.s2List.push(sp);
      } else {
        unmatched.push({ title: sp.title, gs: null, s2: sp, s2List: [sp] });
      }
    }
    pairs.push(...unmatched);
    return pairs;
  }

  // Keys must survive the pairing changing between runs (a paper that used to
  // exist on only one side gains a match, or a second merged S2 version folds
  // into an existing GS paper), otherwise its fetched GS list would be lost.
  function buildTargets(pairs, prevTargets) {
    const byS2 = {};
    const byGs = {};
    for (const [pk, t] of Object.entries(prevTargets || {})) {
      if (t && t.gs) byGs[t.gs.id] = pk;
      if (t && t.s2) {
        if (t.s2.id) byS2[t.s2.id] = pk;
        if (Array.isArray(t.s2.items)) {
          for (const it of t.s2.items) if (it && it.id) byS2[it.id] = pk;
        }
      }
    }
    const out = {};
    for (const p of pairs) {
      const s2List = Array.isArray(p.s2List) && p.s2List.length
        ? p.s2List
        : (p.s2 ? [p.s2] : []);
      // Prefer the existing GS key first so folding another S2 version into a
      // GS paper never discards its already-fetched GS citing list.
      let pk = (p.gs && byGs[p.gs.id]) || '';
      if (!pk) {
        for (const sp of s2List) {
          if (sp && byS2[sp.id]) { pk = byS2[sp.id]; break; }
        }
      }
      if (!pk || out[pk]) pk = s2List[0] ? 's:' + s2List[0].id : 'g:' + p.gs.id;

      let s2Target = null;
      if (s2List.length > 0) {
        const items = s2List.map(sp => ({
          id: sp.id,
          title: sp.title || '',
          count: sp.citations || 0,
          url: sp.url || ''
        }));
        const totalCount = items.reduce((acc, x) => acc + x.count, 0);
        const maxItemCount = items.reduce((m, x) => Math.max(m, x.count), 0);
        const sig = items.map(x => `${x.id}:${x.count}`).sort().join('|');
        s2Target = {
          id: items[0].id,
          count: totalCount,
          maxItemCount,
          url: items[0].url,
          items,
          sig
        };
      }
      out[pk] = {
        title: p.title,
        gs: p.gs ? { id: p.gs.id, citesId: p.gs.citesId || '', count: p.gs.citations || 0, url: p.gs.url || '' } : null,
        s2: s2Target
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
      gsAliases: {},
      gsReqLog: [],
      paused: false,
      cursor: null,
      incCursor: null,
      blocked: { gs: 0, s2: 0 },
      blockStreak: { gs: 0, s2: 0 },
      failures: {},
      lastError: '',
      lastBlockedUrl: '',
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

  // Storage can hold anything (an older v1 build, a hand-edited backup), so
  // nothing downstream may assume the shape. v1 states are upgraded in place so
  // previously fetched citing lists are preserved.
  function normalizeState(raw, key) {
    const base = newState(key);
    if (!raw || typeof raw !== 'object' || raw.key !== key) return base;
    if (raw.version !== STATE_VERSION && raw.version !== 1) return base;
    const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
    const papers = isObj(raw.papers) ? raw.papers : {};
    if (raw.version === 1) {
      for (const e of Object.values(papers)) {
        if (e && e.gs && e.gs.at > 0 && !e.gs.fullAt) {
          e.gs = { ...e.gs, fullAt: e.gs.at };
        }
      }
    }
    const reqLog = Array.isArray(raw.gsReqLog)
      ? raw.gsReqLog.map(Number).filter(t => Number.isFinite(t) && t > 0)
      : [];
    const out = {
      ...base,
      ...raw,
      version: STATE_VERSION,
      targets: isObj(raw.targets) ? raw.targets : {},
      papers,
      gsAliases: isObj(raw.gsAliases) ? raw.gsAliases : {},
      gsReqLog: reqLog,
      paused: !!raw.paused,
      blocked: { ...base.blocked, ...(isObj(raw.blocked) ? raw.blocked : {}) },
      blockStreak: { ...base.blockStreak, ...(isObj(raw.blockStreak) ? raw.blockStreak : {}) },
      failures: isObj(raw.failures) ? raw.failures : {},
      status: isObj(raw.status) ? raw.status : base.status,
      cursor: isObj(raw.cursor) ? raw.cursor : null,
      incCursor: isObj(raw.incCursor) ? raw.incCursor : null
    };
    const staleSummary = raw.version !== STATE_VERSION
      || (out.summary && (!Number.isFinite(out.summary.totalGsCount) || !Number.isFinite(out.summary.dedupPapers)));
    if (staleSummary) {
      out.summary = out.plannedAt > 0 || Object.keys(out.targets).length > 0
        ? summarize(out)
        : null;
    }
    return out;
  }

  function entryOf(state, pk) {
    if (!state.papers[pk]) state.papers[pk] = { cites: {} };
    if (!state.papers[pk].cites) state.papers[pk].cites = {};
    return state.papers[pk];
  }

  function countCites(e) {
    let listUnion = 0, both = 0, gsOnly = 0, s2Only = 0, gsList = 0, s2List = 0;
    for (const c of Object.values((e && e.cites) || {})) {
      if (!c || !c.s) continue;
      listUnion++;
      if (c.s === 3) { both++; gsList++; s2List++; }
      else if (c.s === 1) { gsOnly++; gsList++; }
      else if (c.s === 2) { s2Only++; s2List++; }
    }
    return { listUnion, both, gsOnly, s2Only, gsList, s2List };
  }

  // Replace one source's contribution for one paper, leaving the other
  // source's untouched. This is what makes per-source refresh safe.
  function applyList(state, pk, src, items, count, now, opts) {
    const e = entryOf(state, pk);
    const bit = BIT[src];
    const ts = now || Date.now();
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
      if (!c.u && it.url) c.u = String(it.url).slice(0, URL_KEEP);
    }
    for (const k of Object.keys(e.cites)) if (!e.cites[k].s) delete e.cites[k];
    const meta = { count: count || 0, at: ts, listSize: seen.size };
    if (src === 'gs') {
      const prevFull = e.gs && e.gs.fullAt ? e.gs.fullAt : 0;
      meta.fullAt = opts && opts.full === false ? prevFull : ts;
    } else if (src === 's2' && opts && opts.sig) {
      meta.sig = opts.sig;
    }
    e[src] = meta;
  }

  // Merge newly discovered items from a date-sorted (scisbd=1) Scholar fetch
  // without discarding any previously stored GS citing titles.
  function mergeIncremental(state, pk, src, newItems, newCount, now) {
    const e = entryOf(state, pk);
    const bit = BIT[src];
    const ts = now || Date.now();
    let added = 0;
    for (const it of newItems || []) {
      const k = citeKey(it.title);
      if (!k) continue;
      const c = e.cites[k] || (e.cites[k] = { t: '', y: null, s: 0 });
      if ((c.s & bit) === 0) {
        c.s |= bit;
        added++;
      }
      if (!c.t) c.t = String(it.title).slice(0, TITLE_KEEP);
      if (!c.y && it.year) c.y = it.year;
      if (!c.u && it.url) c.u = String(it.url).slice(0, URL_KEEP);
    }
    let listSize = 0;
    for (const c of Object.values(e.cites)) if (c && (c.s & bit)) listSize++;
    const prev = e[src] || {};
    const meta = { count: newCount || 0, at: ts, listSize };
    if (src === 'gs') {
      meta.fullAt = prev.fullAt || ts;
      meta.lastIncAdded = added;
    }
    e[src] = meta;
    return { added, listSize };
  }

  // Evaluate one page of a date-sorted (scisbd=1) incremental GS fetch against
  // the already-stored citing set. Returns new items found on this page plus
  // whether the incremental scan should stop early.
  function stepGsIncremental(entry, pageItems, delta, acc) {
    const existing = (entry && entry.cites) || {};
    const seenNew = acc.seenNew || new Set();
    const added = acc.added || [];
    let consecutiveKnown = acc.consecutiveKnown || 0;
    let newOnPage = 0;

    for (const it of pageItems || []) {
      const k = citeKey(it.title);
      if (!k) continue;
      const alreadyGs = !!(existing[k] && (existing[k].s & BIT.gs));
      if (alreadyGs) {
        consecutiveKnown++;
      } else {
        consecutiveKnown = 0;
        if (!seenNew.has(k)) {
          seenNew.add(k);
          added.push({ title: it.title, year: it.year, url: it.url || '' });
          newOnPage++;
        }
      }
    }

    const pagesFetched = (acc.pagesFetched || 0) + 1;
    const stop = added.length >= delta
      || consecutiveKnown >= GS_INC_STOP_KNOWN
      || pagesFetched >= GS_INC_MAX_PAGES
      || (pageItems || []).length === 0;

    return { seenNew, added, consecutiveKnown, pagesFetched, newOnPage, stop };
  }

  function dropSource(state, pk, src) {
    const e = state.papers[pk];
    if (!e) return;
    applyList(state, pk, src, [], 0, 0, { full: false });
    delete e[src];
  }

  // Only papers with positive citations on BOTH sources can have overlapping
  // citing works across sources. Single-source papers need zero GS requests.
  function needsDedup(target) {
    return !!(target && target.gs && (target.gs.count || 0) > 0
      && target.s2 && (target.s2.count || 0) > 0);
  }

  // An S2-only paper that has multiple same-title duplicate records on S2
  // (both with citations > 0) still benefits from a free S2-only union (0 GS
  // requests) so citations appearing on both S2 records are not double-counted.
  function needsS2OnlyDedup(target) {
    if (!target || target.gs || !target.s2 || !Array.isArray(target.s2.items)) return false;
    return target.s2.items.filter(x => x && (x.count || 0) > 0).length > 1;
  }

  // Install the latest per-paper counts from both sources. Anything that needs
  // no network (a paper that dropped to zero, or vanished from a source) is
  // settled here; the rest becomes a pending job only when both sides > 0.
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

  function isS2Fresh(side, have) {
    if (!side || (side.count || 0) === 0) return true;
    if (!have || !(have.at > 0)) return false;
    if (side.items && side.items.length > 1) {
      return have.sig === side.sig;
    }
    return have.count === side.count && (!have.sig || !side.sig || have.sig === side.sig);
  }

  function s2LowerBound(side) {
    if (!side) return 0;
    if (side.items && side.items.length > 1 && Number.isFinite(side.maxItemCount)) {
      return side.maxItemCount;
    }
    return side.count || 0;
  }

  // Decide whether any Google Scholar merged-version detail page
  // (view_op=view_citation) needs to be fetched to resolve renamed versions
  // (e.g. MM-InstructEval + MM-BigBench). Only runs when there is at least one
  // unmatched S2 paper with citations > 0, and only for GS entries whose
  // comma-separated citesId (or truncated title) indicates merged versions.
  function pendingDetailJobs(state) {
    const hasUnmatchedS2 = Object.values(state.targets || {}).some(t =>
      t && !t.gs && t.s2 && (t.s2.count || 0) > 0
    );
    if (!hasUnmatchedS2) return [];
    const aliases = state.gsAliases || {};
    const jobs = [];
    for (const [pk, t] of Object.entries(state.targets || {})) {
      if (!t || !t.gs || !t.gs.id) continue;
      const citesId = String(t.gs.citesId || '');
      const maybeMerged = citesId.includes(',') || /(?:…|\.\.\.)\s*$/.test(t.title || '');
      if (!maybeMerged) continue;
      const cached = aliases[t.gs.id];
      if (cached && cached.citesId === citesId && cached.at > 0) continue;
      jobs.push({
        pk,
        src: 'gs',
        mode: 'detail',
        gsId: t.gs.id,
        citesId,
        url: t.gs.url || '',
        count: t.gs.count || 0,
        delta: 0,
        readyAt: 0
      });
    }
    jobs.sort((a, b) => b.count - a.count); // check high-citation merged papers first
    return jobs;
  }

  // Decide what (if anything) needs to be fetched from Google Scholar for one
  // paper, implementing all 5 request-reduction rules:
  //   1. Single-source paper => 'none' (0 requests)
  //   2. Missing baseline => 'full' (gentle cold-start build)
  //   3. Positive delta + fresh S2 with s2Only === 0 => 'deferred_exact' (0 requests)
  //   4. Positive delta <= GS_INC_MAX_DELTA => 'incremental' (scisbd=1 + 6h cooldown)
  //   5. Tiny flicker drop on a big paper => 'tolerated_drop' (0 requests)
  function planGsSide(target, entry, now) {
    if (!needsDedup(target)) return { state: 'none', delta: 0, readyAt: 0 };
    if (!target.gs.citesId) return { state: 'missing_link', delta: 0, readyAt: 0 };

    const have = entry && entry.gs;
    const count = target.gs.count || 0;
    if (!have || !have.fullAt) {
      return { state: 'full', delta: count, readyAt: 0 };
    }
    const delta = count - (have.count || 0);
    if (delta === 0) return { state: 'fresh', delta: 0, readyAt: 0 };

    if (delta > 0) {
      if (isS2Fresh(target.s2, entry && entry.s2) && countCites(entry).s2Only === 0) {
        return { state: 'deferred_exact', delta, readyAt: 0 };
      }
      const ageOk = !now || !have.at || (now - have.at) < GS_INC_MAX_AGE_MS;
      if (delta <= GS_INC_MAX_DELTA && ageOk) {
        return {
          state: 'incremental',
          delta,
          readyAt: have.at ? have.at + GS_INC_COOLDOWN_MS : 0
        };
      }
      return { state: 'full', delta, readyAt: 0 };
    }

    // delta < 0: small papers re-fetch cheaply; big papers ignore tiny flickers.
    const drop = -delta;
    if (have.count <= GS_SMALL_PAPER_MAX || drop >= Math.max(GS_DROP_MIN, Math.ceil(have.count * GS_DROP_RATIO))) {
      return { state: 'full', delta, readyAt: 0 };
    }
    return { state: 'tolerated_drop', delta, readyAt: 0 };
  }

  const GS_MODE_ORDER = { detail: 0, incremental: 1, full: 2 };

  function pendingJobs(state, now) {
    const ts = now || Date.now();
    const jobs = pendingDetailJobs(state);
    for (const [pk, t] of Object.entries(state.targets)) {
      const dedup = needsDedup(t);
      const s2OnlyDup = !dedup && needsS2OnlyDedup(t);
      if (!dedup && !s2OnlyDup) continue;
      const e = state.papers[pk] || {};
      if (!isS2Fresh(t.s2, e.s2)) {
        jobs.push({
          pk,
          src: 's2',
          mode: 'full',
          count: t.s2.count || 0,
          delta: (t.s2.count || 0) - ((e.s2 && e.s2.count) || 0),
          readyAt: 0
        });
      }
      if (!dedup) continue;
      const gsPlan = planGsSide(t, e, ts);
      if (gsPlan.state === 'full' || gsPlan.state === 'incremental') {
        jobs.push({
          pk,
          src: 'gs',
          mode: gsPlan.state,
          count: t.gs.count || 0,
          delta: gsPlan.delta,
          readyAt: gsPlan.readyAt || 0
        });
      }
    }
    const activeFullPk = state.cursor && state.cursor.mode === 'full' ? state.cursor.pk : '';
    jobs.sort((a, b) => {
      if (a.src !== b.src) return a.src === 's2' ? -1 : 1;
      const oa = GS_MODE_ORDER[a.mode] ?? 9;
      const ob = GS_MODE_ORDER[b.mode] ?? 9;
      if (oa !== ob) return oa - ob;
      if (a.mode === 'detail') return b.count - a.count;
      // Finish an in-progress full scan before starting another full scan so
      // its multi-day cursor is never evicted.
      if (a.mode === 'full' && activeFullPk && (a.pk === activeFullPk) !== (b.pk === activeFullPk)) {
        return a.pk === activeFullPk ? -1 : 1;
      }
      return a.count - b.count;   // small lists first so progress shows early
    });
    return jobs;
  }

  function missingLinks(state) {
    let n = 0;
    for (const t of Object.values(state.targets)) {
      if (needsDedup(t) && !t.gs.citesId) n++;
    }
    return n;
  }

  function summarize(state, now) {
    const ts = now || Date.now();
    const all = { union: 0, totalGsCount: 0, totalS2Count: 0 };
    const ver = { union: 0, both: 0, gsOnly: 0, s2Only: 0, gsCount: 0, s2Count: 0, gsList: 0, s2List: 0 };
    const rows = [];
    let verified = 0;
    let dedupPapers = 0;
    let verifiedDedupPapers = 0;
    let singleSourcePapers = 0;
    let deferredPapers = 0;
    let coolingPapers = 0;
    let calibratedCount = 0;

    for (const [pk, t] of Object.entries(state.targets)) {
      const e = state.papers[pk];
      const g = t.gs ? (t.gs.count || 0) : 0;
      const s = t.s2 ? (t.s2.count || 0) : 0;
      all.totalGsCount += g;
      all.totalS2Count += s;

      const dedup = needsDedup(t);
      const s2OnlyDup = !dedup && needsS2OnlyDedup(t);
      const sBound = s2LowerBound(t.s2);
      const mergedS2Count = t.s2 && Array.isArray(t.s2.items) ? t.s2.items.length : (t.s2 ? 1 : 0);
      let union, both, gsOnly, s2Only, gsList, s2List, fresh, calibrated, gsState;

      if (!dedup && !s2OnlyDup) {
        singleSourcePapers++;
        union = g + sBound;
        both = 0;
        gsOnly = g;
        s2Only = sBound;
        gsList = null;
        s2List = null;
        fresh = true;
        calibrated = true;
        gsState = 'none';
      } else if (s2OnlyDup) {
        singleSourcePapers++;
        const c = countCites(e);
        const s2Ok = isS2Fresh(t.s2, e && e.s2);
        union = Math.max(sBound, c.s2List);
        both = 0;
        gsOnly = 0;
        s2Only = union;
        gsList = null;
        s2List = e && e.s2 ? e.s2.listSize : null;
        fresh = s2Ok;
        calibrated = !!(e && e.s2 && e.s2.at > 0);
        gsState = 'none';
      } else {
        dedupPapers++;
        const c = countCites(e);
        const gsPlan = planGsSide(t, e, ts);
        const s2Ok = isS2Fresh(t.s2, e && e.s2);
        gsState = gsPlan.state;
        const gsOk = gsState === 'fresh' || gsState === 'deferred_exact' || gsState === 'tolerated_drop';
        if (gsState === 'deferred_exact') deferredPapers++;
        if (gsState === 'incremental' && gsPlan.readyAt > ts) coolingPapers++;

        union = Math.max(g, sBound, c.listUnion);
        both = c.both;
        s2Only = c.s2Only;
        gsOnly = gsState === 'deferred_exact' ? Math.max(c.gsOnly, union - c.both) : c.gsOnly;
        gsList = e && e.gs ? e.gs.listSize : null;
        s2List = e && e.s2 ? e.s2.listSize : null;
        fresh = s2Ok && gsOk;
        calibrated = !!(e && e.gs && e.gs.fullAt > 0 && e.s2 && e.s2.at > 0);
        if (fresh) verifiedDedupPapers++;
      }

      if (calibrated) calibratedCount++;
      const row = {
        pk,
        title: t.title,
        url: (t.gs && t.gs.url) || (t.s2 && t.s2.url) || '',
        gsCount: t.gs ? g : null,
        s2Count: t.s2 ? (mergedS2Count > 1 && s2List != null ? s2List : s) : null,
        mergedS2Count,
        gsList,
        s2List,
        both, gsOnly, s2Only, union,
        needsDedup: dedup,
        verified: fresh,
        calibrated,
        gsState,
        capped: !!(t.gs && g > GS_RESULT_CAP)
      };
      rows.push(row);
      all.union += union;
      if (fresh) {
        verified++;
        ver.union += union;
        ver.both += both;
        ver.gsOnly += gsOnly;
        ver.s2Only += s2Only;
        ver.gsCount += g;
        ver.s2Count += s;
        ver.gsList += gsList != null ? gsList : g;
        ver.s2List += s2List != null ? s2List : s;
      }
    }

    rows.sort((a, b) => b.union - a.union || (b.gsCount || 0) - (a.gsCount || 0));
    const detailCount = pendingDetailJobs(state).length;
    const jobs = pendingJobs(state, ts);
    const pending = jobs.length;
    const missing = missingLinks(state);
    return {
      union: all.union,
      totalGsCount: all.totalGsCount,
      totalS2Count: all.totalS2Count,
      verifiedUnion: ver.union,
      both: ver.both,
      gsOnly: ver.gsOnly,
      s2Only: ver.s2Only,
      gsCount: ver.gsCount,
      s2Count: ver.s2Count,
      gsList: ver.gsList,
      s2List: ver.s2List,
      papers: rows.length,
      verifiedPapers: verified,
      dedupPapers,
      verifiedDedupPapers,
      singleSourcePapers,
      deferredPapers,
      coolingPapers,
      detailJobs: detailCount,
      calibrated: state.plannedAt > 0 && missing === 0 && detailCount === 0 && calibratedCount === rows.length,
      pendingJobs: pending,
      missingLinks: missing,
      complete: state.plannedAt > 0 && pending === 0 && missing === 0,
      rows: rows.slice(0, 100),
      updatedAt: ts
    };
  }

  // Project the full combined state into CiteBeat's standard paper map + total,
  // covering every paper in state.targets (never truncated to 100).
  function buildCombinedSnapshot(state, now) {
    const ts = now || Date.now();
    const summary = summarize(state, ts);
    const papers = {};
    let total = 0;

    for (const [pk, t] of Object.entries(state.targets)) {
      const e = state.papers[pk];
      const g = t.gs ? (t.gs.count || 0) : 0;
      const s = t.s2 ? (t.s2.count || 0) : 0;
      const dedup = needsDedup(t);
      const s2OnlyDup = !dedup && needsS2OnlyDedup(t);
      const sBound = s2LowerBound(t.s2);
      const mergedS2Ids = t.s2 && Array.isArray(t.s2.items)
        ? t.s2.items.map(it => it.id).filter(Boolean)
        : (t.s2 && t.s2.id ? [t.s2.id] : []);
      let citations, both, gsOnly, s2Only, verified, calibrated;
      if (!dedup && !s2OnlyDup) {
        citations = g + sBound;
        both = 0;
        gsOnly = g;
        s2Only = sBound;
        verified = true;
        calibrated = true;
      } else if (s2OnlyDup) {
        const c = countCites(e);
        citations = Math.max(sBound, c.s2List);
        both = 0;
        gsOnly = 0;
        s2Only = citations;
        verified = isS2Fresh(t.s2, e && e.s2);
        calibrated = !!(e && e.s2 && e.s2.at > 0);
      } else {
        const c = countCites(e);
        const gsPlan = planGsSide(t, e, ts);
        const s2Ok = isS2Fresh(t.s2, e && e.s2);
        const gsOk = gsPlan.state === 'fresh' || gsPlan.state === 'deferred_exact' || gsPlan.state === 'tolerated_drop';
        citations = Math.max(g, sBound, c.listUnion);
        both = c.both;
        s2Only = c.s2Only;
        gsOnly = gsPlan.state === 'deferred_exact' ? Math.max(c.gsOnly, citations - c.both) : c.gsOnly;
        verified = s2Ok && gsOk;
        calibrated = !!(e && e.gs && e.gs.fullAt > 0 && e.s2 && e.s2.at > 0);
      }
      total += citations;
      papers[pk] = {
        id: pk,
        title: t.title,
        citations,
        url: (t.gs && t.gs.url) || (t.s2 && t.s2.url) || '',
        gsCitations: t.gs ? g : null,
        s2Citations: t.s2 ? sBound : null,
        mergedS2Ids,
        both,
        gsOnly,
        s2Only,
        needsDedup: dedup,
        verified,
        calibrated
      };
    }

    return {
      total: String(total),
      totalNum: total,
      papers,
      summary
    };
  }

  // The stored citing works of one paper as { items, complete }, for reports.
  // Built only from the local ledger, never from a request. Complete means
  // every source counted for the paper has a full list stored at its current
  // count (Scholar's 1,000-result cap and a pending Scholar increment both
  // leave it incomplete). Sources may list fewer works than they count, so a
  // complete list can still be shorter than the paper's citation count.
  // Single-source papers have no stored list.
  const SOURCE_NAMES = [[BIT.gs, 'scholar'], [BIT.s2, 'semanticscholar']];
  function citedByFor(state, pk, now) {
    const t = state && state.targets ? state.targets[pk] : null;
    if (!t) return { items: [], complete: false };
    const e = state.papers[pk];
    const items = [];
    for (const c of Object.values((e && e.cites) || {})) {
      if (!c || !c.s) continue;
      items.push({
        title: c.t,
        year: Number.isFinite(c.y) ? c.y : null,
        url: c.u || null,
        sources: SOURCE_NAMES.filter(([bit]) => c.s & bit).map(([, name]) => name)
      });
    }
    items.sort((a, b) => (b.year || 0) - (a.year || 0) || String(a.title).localeCompare(String(b.title)));

    const g = t.gs ? (t.gs.count || 0) : 0;
    let complete;
    if (needsDedup(t)) {
      const gsState = planGsSide(t, e, now || Date.now()).state;
      complete = isS2Fresh(t.s2, e && e.s2)
        && (gsState === 'fresh' || gsState === 'tolerated_drop')
        && g <= GS_RESULT_CAP;
    } else if (needsS2OnlyDedup(t)) {
      complete = isS2Fresh(t.s2, e && e.s2);
    } else {
      complete = g + s2LowerBound(t.s2) === 0;
    }
    return { items, complete };
  }

  // Rolling hourly/daily quota guard for Google Scholar citing/detail requests.
  function gsQuotaInfo(state, now) {
    const ts = now || Date.now();
    const raw = Array.isArray(state && state.gsReqLog) ? state.gsReqLog : [];
    const dayLog = raw.filter(t => t > ts - DAY_MS && t <= ts + 60000).sort((a, b) => a - b);
    const hourLog = dayLog.filter(t => t > ts - HOUR_MS);
    let readyAt = 0;
    if (dayLog.length >= GS_DAILY_CAP) {
      readyAt = Math.max(readyAt, dayLog[dayLog.length - GS_DAILY_CAP] + DAY_MS);
    }
    if (hourLog.length >= GS_HOURLY_CAP) {
      readyAt = Math.max(readyAt, hourLog[hourLog.length - GS_HOURLY_CAP] + HOUR_MS);
    }
    return {
      hourUsed: hourLog.length,
      hourCap: GS_HOURLY_CAP,
      dayUsed: dayLog.length,
      dayCap: GS_DAILY_CAP,
      readyAt
    };
  }

  function recordGsRequest(state, now) {
    const ts = now || Date.now();
    const prev = Array.isArray(state.gsReqLog) ? state.gsReqLog : [];
    state.gsReqLog = [...prev.filter(t => t > ts - DAY_MS), ts].slice(-GS_DAILY_CAP * 2);
  }

  // ---------- human-readable status, shared by the popup and the options page ----------
  function pad2(n) { return String(n).padStart(2, '0'); }
  function clock(ts) { const d = new Date(ts); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }

  // { level: 'ok' | 'info' | 'warn' | 'error', text } for a stored state.
  function describeStatus(state, now) {
    now = now || Date.now();
    if (state && state.paused) {
      const s0 = state.summary;
      const p0 = s0 && s0.dedupPapers > 0 ? `（已校准 ${s0.verifiedDedupPapers}/${s0.dedupPapers} 篇双源论文）` : '';
      return { level: 'info', text: `已暂停后台引文校准${p0}，暂停期间不再向 Google Scholar 抓取引文页` };
    }
    if (!state || !state.summary) {
      if (state && state.lastError) return { level: 'error', text: state.lastError };
      return { level: 'info', text: '尚未开始。填写两个作者 ID 并保存后，会立即出保底数并在后台缓慢校准。' };
    }
    const s = state.summary;
    const gsWait = state.blocked && state.blocked.gs > now;
    const s2Wait = state.blocked && state.blocked.s2 > now;
    const progress = s.dedupPapers > 0
      ? `双源论文 ${s.verifiedDedupPapers}/${s.dedupPapers} 篇已校准`
      : `已完成 ${s.verifiedPapers}/${s.papers} 篇`;

    switch (state.status && state.status.state) {
      case 'paused':
        return { level: 'info', text: `已暂停后台引文校准（${progress}），暂停期间不再抓取引文页` };
      case 'quota': {
        const q = gsQuotaInfo(state, now);
        const when = q.readyAt > now ? `约 ${clock(q.readyAt)} 后自动继续` : '稍后自动继续';
        return {
          level: 'info',
          text: `已达 Scholar 保护配额（本小时 ${q.hourUsed}/${q.hourCap} · 今日 ${q.dayUsed}/${q.dayCap}），${when}（${progress}）`
        };
      }
      case 'blocked': {
        const parts = [];
        if (gsWait) parts.push(`Google Scholar 暂时受限或要求验证，已暂停全部 Scholar 请求，约 ${clock(state.blocked.gs)} 后自动重试。可先在浏览器打开 scholar.google.com 检查`);
        if (s2Wait) parts.push(`Semantic Scholar 暂时限流，约 ${clock(state.blocked.s2)} 后重试`);
        const reason = state.lastError ? ` · ${state.lastError}` : '';
        return { level: 'warn', text: (parts.join('；') || '暂停中，稍后自动重试') + `（${progress}，期间已保留保底引用数${reason}）` };
      }
      case 'error':
        return { level: 'error', text: (state.lastError || '部分论文反复失败，已暂停重试') + `（${progress}）` };
      case 'waiting':
        return { level: 'info', text: `有 ${s.missingLinks} 篇论文还缺少 Scholar 引用链接，将在下一次刷新后补上（${progress}）` };
      case 'cooling': {
        const jobs = pendingJobs(state, now).filter(j => j.readyAt > now);
        const nextAt = jobs.length ? Math.min(...jobs.map(j => j.readyAt)) : 0;
        const when = nextAt ? `约 ${clock(nextAt)} ` : '稍后';
        return { level: 'info', text: `${s.coolingPapers || jobs.length} 篇论文的引用增量将在${when}合并核对（按时间倒序仅翻首页，可随时点“立即核对增量”）` };
      }
      case 'running': {
        const extras = [];
        if (s.detailJobs > 0) extras.push(`${s.detailJobs} 篇多版本合并待核对`);
        if (s.singleSourcePapers) extras.push(`已跳过 ${s.singleSourcePapers} 篇单源论文`);
        return { level: 'info', text: `后台慢速校准中：${progress}${extras.length ? `（${extras.join('，')}）` : ''}。每 5–8 分钟仅翻 1 页（每小时 ≤ ${GS_HOURLY_CAP} / 每天 ≤ ${GS_DAILY_CAP}），可随时暂停` };
      }
      default:
        if (s.papers === 0) return { level: 'info', text: '暂时没有可合并的论文' };
        if (s.complete) {
          const extras = [];
          if (s.singleSourcePapers) extras.push(`跳过 ${s.singleSourcePapers} 篇单源论文`);
          if (s.deferredPapers) extras.push(`${s.deferredPapers} 篇无 S2 独有项已免查 Scholar`);
          return {
            level: 'ok',
            text: `已完成去重校准（${progress}${extras.length ? ' · ' + extras.join('，') : ''}），后续仅按时间倒序增量核对`
          };
        }
        return { level: 'info', text: progress };
    }
  }

  return {
    citeKey, decodeEntities, cleanGsTitle, buildGsPageUrl, buildGsDetailUrl, parseCitationDetail,
    classifyCitesPage, parseCitesPage, parseS2Citations,
    pairPapers, buildTargets, needsDedup, countCites,
    newState, normalizeState, applyList, mergeIncremental, stepGsIncremental,
    reconcile, planGsSide, pendingDetailJobs, pendingJobs, summarize, buildCombinedSnapshot, citedByFor,
    gsQuotaInfo, recordGsRequest, describeStatus,
    GS_RESULT_CAP, GS_HOURLY_CAP, GS_DAILY_CAP, GS_INC_MAX_DELTA, GS_INC_COOLDOWN_MS,
    GS_INC_STOP_KNOWN, GS_INC_MAX_PAGES, GS_SMALL_PAPER_MAX, GS_DROP_MIN, GS_DROP_RATIO, SOURCES
  };
})();
