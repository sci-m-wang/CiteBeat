// openalex.js — pure helpers for CiteBeat's OpenAlex data source.
//
// Loaded into the service worker with importScripts(), into the popup, share
// and options pages via <script>, and directly by the test suite, so it must
// stay free of chrome.* and DOM access. Fetching, pacing and storage live in
// background.js.
//
// Model:
//   - A researcher is often split across several OpenAlex author profiles, so
//     the setting accepts several author ids and/or an ORCID. Each is queried
//     separately (OpenAlex cannot OR across different filter fields) and the
//     works are unioned on the OpenAlex work id.
//   - Citing-work lists are only fetched when the user asks for them in
//     reports. A list is re-fetched only when the paper's cited_by_count
//     differs from the count it was fetched at.

var OpenAlex = (function () {
  'use strict';

  const API = 'https://api.openalex.org';
  const SITE = 'https://openalex.org';
  const PER_PAGE = 200;                 // the largest page OpenAlex serves
  const OR_MAX = 50;                    // values per OR-ed filter, well under OpenAlex's limit
  const TITLE_KEEP = 160;
  const URL_KEEP = 300;
  const CACHE_VERSION = 1;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const WORK_FIELDS = 'id,title,cited_by_count';
  const CITING_FIELDS = 'id,title,publication_year,doi';

  function squash(s) { return String(s).replace(/\s+/g, ' ').trim(); }

  // ---------- settings ----------
  // Accepts "A123", "a123", "https://openalex.org/A123" and
  // "https://openalex.org/authors/A123", separated by commas, semicolons,
  // whitespace or "|". Returns the ids sorted so that reordering them does not
  // look like a different author.
  function parseAuthorIds(raw) {
    const ids = [];
    const invalid = [];
    for (const tok of String(raw || '').split(/[\s,;|，；、]+/)) {
      if (!tok) continue;
      const m = tok.match(/^(?:https?:\/\/(?:api\.)?openalex\.org\/(?:authors\/)?)?a(\d+)\/?$/i);
      if (!m) { invalid.push(tok); continue; }
      const id = 'A' + m[1].replace(/^0+(?=\d)/, '');
      if (!ids.includes(id)) ids.push(id);
    }
    ids.sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    return { ids, invalid };
  }

  // ISO 7064 11,2 check digit, as used by ORCID.
  function orcidChecksumOk(orcid) {
    const digits = orcid.replace(/-/g, '');
    let total = 0;
    for (let i = 0; i < 15; i++) total = (total + Number(digits[i])) * 2;
    const r = (12 - (total % 11)) % 11;
    return digits[15] === (r === 10 ? 'X' : String(r));
  }

  function parseOrcid(raw) {
    const s = String(raw || '').trim();
    if (!s) return { orcid: '', invalid: false };
    const m = s.match(/^(?:https?:\/\/(?:www\.)?orcid\.org\/)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])\/?$/i);
    if (!m) return { orcid: '', invalid: true };
    const orcid = m[1].toUpperCase();
    return orcidChecksumOk(orcid) ? { orcid, invalid: false } : { orcid: '', invalid: true };
  }

  function validMailto(raw) {
    const s = String(raw || '').trim();
    return s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
  }

  function readConfig(settings) {
    const s = settings || {};
    return {
      ids: parseAuthorIds(s.openAlexIds).ids,
      orcid: parseOrcid(s.openAlexOrcid).orcid,
      mailto: validMailto(s.openAlexMailto) ? String(s.openAlexMailto).trim() : ''
    };
  }

  // The author identity used in tracking keys and reports: "A1,A2|ORCID",
  // "A1" or just the ORCID. The options page saves the ids in exactly this
  // normalised form, so pages that do not load this file can rebuild the same
  // key from the raw setting strings.
  function authorKey(settings) {
    const c = readConfig(settings);
    return [c.ids.join(','), c.orcid].filter(Boolean).join('|');
  }

  function profileUrl(settings) {
    const c = readConfig(settings);
    if (c.ids.length) return `${SITE}/authors/${c.ids[0]}`;
    if (c.orcid) return `https://orcid.org/${c.orcid}`;
    return '';
  }

  // ---------- request URLs ----------
  function withMailto(url, mailto) {
    return mailto ? `${url}&mailto=${encodeURIComponent(mailto)}` : url;
  }

  function worksFilters(ids, orcid) {
    const out = [];
    for (let i = 0; i < (ids || []).length; i += OR_MAX) {
      out.push(`author.id:${ids.slice(i, i + OR_MAX).join('|')}`);
    }
    if (orcid) out.push(`author.orcid:${orcid}`);
    return out;
  }

  function buildWorksUrl(filter, cursor, mailto) {
    return withMailto(`${API}/works?filter=${filter}&per-page=${PER_PAGE}`
      + `&select=${WORK_FIELDS}&cursor=${encodeURIComponent(cursor || '*')}`, mailto);
  }

  // Newest first, so a list cut off at the page cap keeps the recent citers.
  function buildCitingUrl(workId, cursor, mailto) {
    return withMailto(`${API}/works?filter=cites:${workId}&per-page=${PER_PAGE}`
      + `&select=${CITING_FIELDS}&sort=publication_date:desc&cursor=${encodeURIComponent(cursor || '*')}`, mailto);
  }

  // ---------- responses ----------
  // null for anything that is not a works list, so callers never mistake an
  // error body for "no works".
  function parsePage(json) {
    if (!json || typeof json !== 'object' || !Array.isArray(json.results)) return null;
    const meta = json.meta && typeof json.meta === 'object' ? json.meta : {};
    return {
      results: json.results,
      nextCursor: typeof meta.next_cursor === 'string' && meta.next_cursor ? meta.next_cursor : null,
      count: Number.isFinite(meta.count) ? meta.count : null
    };
  }

  function shortId(id) {
    const m = String(id || '').match(/\b(W\d+)\/?$/i);
    return m ? 'W' + m[1].slice(1) : '';
  }

  function workUrl(id) { return `${SITE}/${id}`; }

  function doiUrl(doi) {
    const s = String(doi || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    return 'https://doi.org/' + s.replace(/^doi:\s*/i, '');
  }

  // Union one page of works into `papers` (keyed by work id). The same work
  // listed under two author profiles, or under an id and the ORCID, is kept once.
  function mergeWorks(papers, results) {
    let added = 0;
    for (const w of results || []) {
      const id = shortId(w && w.id);
      if (!id) continue;
      const citations = Number.isFinite(w.cited_by_count) ? w.cited_by_count : 0;
      if (papers[id]) {
        papers[id].citations = Math.max(papers[id].citations || 0, citations);
        continue;
      }
      papers[id] = {
        id,
        title: squash(w.title || w.display_name || '') || '(untitled)',
        citations,
        url: workUrl(id)
      };
      added++;
    }
    return added;
  }

  function citingItems(results) {
    const out = [];
    for (const w of results || []) {
      const id = shortId(w && w.id);
      const title = squash((w && (w.title || w.display_name)) || '');
      if (!id || !title) continue;
      out.push({
        id,
        title: title.slice(0, TITLE_KEEP),
        year: Number.isFinite(w.publication_year) ? w.publication_year : null,
        url: (doiUrl(w.doi) || workUrl(id)).slice(0, URL_KEEP)
      });
    }
    return out;
  }

  // ---------- citing-list cache ----------
  function newCache(key) {
    return { version: CACHE_VERSION, key: key || '', papers: {}, reqLog: [], lastError: '', lastRunAt: 0 };
  }

  function normalizeCache(raw, key) {
    if (!raw || typeof raw !== 'object' || raw.version !== CACHE_VERSION || raw.key !== key) return newCache(key);
    const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
    const papers = {};
    for (const [id, e] of Object.entries(isObj(raw.papers) ? raw.papers : {})) {
      if (isObj(e) && Array.isArray(e.items)) papers[id] = e;
    }
    return {
      ...newCache(key),
      papers,
      reqLog: Array.isArray(raw.reqLog) ? raw.reqLog.map(Number).filter(t => Number.isFinite(t) && t > 0) : [],
      lastError: typeof raw.lastError === 'string' ? raw.lastError : '',
      lastRunAt: Number(raw.lastRunAt) || 0
    };
  }

  // Forget works that are no longer in the author's list.
  function pruneCache(cache, papers) {
    for (const id of Object.keys(cache.papers)) if (!papers || !papers[id]) delete cache.papers[id];
  }

  // Papers whose citing list is missing or was fetched at a different count.
  // Never-fetched papers go first, then small lists, so progress shows early.
  function planCitingJobs(cache, papers) {
    const jobs = [];
    for (const p of Object.values(papers || {})) {
      const n = p.citations || 0;
      if (n <= 0) continue;
      const e = cache.papers[p.id];
      if (e && e.count === n) continue;
      jobs.push({ id: p.id, count: n, fresh: !e });
    }
    jobs.sort((a, b) => (a.fresh === b.fresh ? a.count - b.count : (a.fresh ? -1 : 1)));
    return jobs;
  }

  // `full` is true when paging reached the end of the list rather than the cap.
  function applyCiting(cache, id, count, items, full, now) {
    const seen = new Set();
    const kept = [];
    for (const it of items || []) {
      if (!it || !it.id || seen.has(it.id)) continue;
      seen.add(it.id);
      kept.push({ t: it.title, y: it.year == null ? null : it.year, u: it.url || '' });
    }
    cache.papers[id] = { count: count || 0, at: now || Date.now(), full: !!full, items: kept };
  }

  // Rolling 24h budget for citing-list requests.
  function requestsToday(cache, now) {
    const ts = now || Date.now();
    return (cache.reqLog || []).filter(t => t > ts - DAY_MS).length;
  }

  function recordRequest(cache, now) {
    const ts = now || Date.now();
    cache.reqLog = [...(cache.reqLog || []).filter(t => t > ts - DAY_MS), ts];
  }

  // { items, complete } for one paper. Complete means the whole list OpenAlex
  // serves was fetched at the paper's current count; OpenAlex may serve fewer
  // citing works than its cited_by_count, so the list can be shorter.
  function citedByFor(cache, id, citations) {
    const n = citations || 0;
    const e = cache && cache.papers ? cache.papers[id] : null;
    if (!e) return { items: [], complete: n === 0 };
    const items = e.items.map(it => ({
      title: it.t,
      year: Number.isFinite(it.y) ? it.y : null,
      url: it.u || null,
      sources: ['openalex']
    }));
    return { items, complete: e.count === n && !!e.full };
  }

  return {
    parseAuthorIds, parseOrcid, orcidChecksumOk, validMailto, readConfig, authorKey, profileUrl,
    worksFilters, buildWorksUrl, buildCitingUrl, parsePage, shortId, doiUrl, mergeWorks, citingItems,
    newCache, normalizeCache, pruneCache, planCitingJobs, applyCiting, requestsToday, recordRequest,
    citedByFor,
    API, PER_PAGE, OR_MAX
  };
})();
