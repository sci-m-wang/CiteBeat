// background.js — service worker
// Supports four sources: Google Scholar, Semantic Scholar, OpenAlex, and
// CiteBeat Combined (deduplicated union of Google Scholar and Semantic Scholar).
// Tracks per-paper citations and surfaces papers with growth since baseline.

const DEFAULT_SETTINGS = {
  source: 'scholar',          // 'scholar' | 'semanticscholar' | 'openalex' | 'combined'
  scholarId: '',              // Google Scholar user id (user must set in options)
  semanticScholarId: '',      // Semantic Scholar author id (user must set in options)
  openAlexIds: '',            // OpenAlex author id(s), comma separated: profiles are often split
  openAlexOrcid: '',          // optional ORCID; its works are unioned with the ids above
  openAlexMailto: '',         // optional contact email for OpenAlex (mailto=); empty = not sent
  periodMinutes: 30,
  baselineMode: 'manual',     // 'manual' | 'weekly' | 'monthly' | 'interval'
  baselineIntervalDays: 10,
  // --- Optional homepage/endpoint reporting ---
  endpointEnabled: false,     // master switch; off by default
  endpointMode: 'generic',    // 'generic' (plain POST) | 'github' (Contents API)
  endpointUrl: '',            // generic mode: user-provided absolute http(s) URL
  endpointIntervalDays: 1,    // how often the snapshot is pushed
  endpointAuthType: 'none',   // generic mode: 'none' | 'bearer'
  endpointIncludeCitedBy: false, // add per-paper citing-work lists to reports (bigger payload)
  // GitHub Pages target (github mode). The token lives under its own key.
  githubOwner: '',
  githubRepo: '',
  githubBranch: 'main',
  githubPath: 'data/citations.json',
  githubCommitMessage: 'chore(citebeat): update citation snapshot'
};

const HISTORY_LIMIT = 1000;
const HISTORY_CHANGE_LIMIT = 10;
const STORAGE_SCHEMA_VERSION = 2;
const PAPER_COUNT_DROP_MIN = 20;
const PAPER_COUNT_DROP_RATIO = 0.7;

// --- Endpoint reporting ---
const SNAPSHOT_SCHEMA = 'citation.snapshot';
const SNAPSHOT_SCHEMA_VERSION = 1;
const SNAPSHOT_PAPER_LIMIT = 200;
const SNAPSHOT_TREND_LIMIT = 60;
const SNAPSHOT_CITED_BY_LIMIT = 1000;         // citing works per paper, newest first
const ENDPOINT_TIMEOUT_MS = 15000;
const ENDPOINT_MAX_ATTEMPTS = 3;
const ENDPOINT_RETRY_BASE_MS = 1500;
const ENDPOINT_CHECK_ALARM = 'endpointReport';
const ENDPOINT_CHECK_MINUTES = 60;

// --- GitHub Contents API (for GitHub Pages homepages) ---
const GITHUB_API = 'https://api.github.com';
const GITHUB_ORIGIN_PATTERN = 'https://api.github.com/*';
const GITHUB_API_VERSION = '2022-11-28';

// --- Cross-source verification (the pure logic is in crosscheck.js) ---
// A missing file must not take the whole worker down with it, so a failed load
// only disables this one feature.
try {
  importScripts('crosscheck.js');
} catch (err) {
  console.error('[crosscheck] module failed to load; feature disabled:', err);
}
const CC_STORAGE_KEY = 'crossCheck';
const CC_ALARM = 'crossCheckTick';
const CC_S2_JOBS_PER_TICK = 4;                 // Semantic Scholar is an API: cheap
const CC_GS_PAGES_PER_TICK = 1;                // Human-speed pacing: 1 Scholar page per tick
const CC_GS_PAGE_DELAY_MS = [4500, 9000];      // safety pause if budget > 1
const CC_S2_DELAY_MS = 1500;
const CC_S2_TICK_GAP_MS = 60 * 1000;           // cheap S2 batches: every minute
const CC_GS_TICK_GAP_MS = [5 * 60 * 1000, 8 * 60 * 1000]; // Scholar batches: 5-8 min jitter
const BOOT_REFRESH_SKIP_MS = 15 * 60 * 1000;   // don't re-hit Scholar right after reload
const CC_GS_BACKOFF_HOURS = [2, 6, 24];        // grows with each consecutive block
// A page we cannot read, an empty list for a paper that has citations, or a
// network timeout cools Scholar down briefly without escalating the block streak.
const CC_GS_ODD_PAGE_COOLDOWN_MS = 30 * 60 * 1000;
const CC_S2_BACKOFF_MS = 10 * 60 * 1000;
const CC_MAX_FAILURES = 3;
const CC_FAILURE_PARK_MS = 6 * 60 * 60 * 1000;

// --- OpenAlex (the pure logic is in openalex.js) ---
// Same rule as crosscheck.js: a missing file disables only this source.
try {
  importScripts('openalex.js');
} catch (err) {
  console.error('[openalex] module failed to load; source disabled:', err);
}
const OA_BACKOFF_KEY = 'openAlexBackoff';
const OA_CITES_KEY = 'openAlexCites';          // citing lists, kept only while reports include them
const OA_REQUEST_GAP_MS = 1000;                // OpenAlex requests are strictly sequential
const OA_TIMEOUT_MS = 20000;
const OA_MAX_ATTEMPTS = 3;
const OA_RETRY_BASE_MS = 2000;                 // 2s, then 4s; honours Retry-After up to the cap
const OA_RETRY_MAX_MS = 10000;
const OA_BACKOFF_MS = 30 * 60 * 1000;          // after retries are spent on a 429
const OA_WORKS_PAGE_CAP = 25;                  // 25 x 200 = 5,000 works per id group / ORCID
const OA_CITES_JOBS_PER_RUN = 10;              // citing lists fetched after one refresh
const OA_CITES_PAGE_CAP = 5;                   // 5 x 200 = 1,000 newest citing works per paper
const OA_CITES_DAILY_CAP = 200;                // citing-list requests per rolling 24h

// ---------- Storage helpers ----------
async function ensureStorageSchema() {
  const { storageSchemaVersion } = await chrome.storage.local.get('storageSchemaVersion');
  const current = Number(storageSchemaVersion);
  if (!Number.isFinite(current) || current < STORAGE_SCHEMA_VERSION) {
    await chrome.storage.local.set({ storageSchemaVersion: STORAGE_SCHEMA_VERSION });
  }
  await healPoisonedState();
}

// Up to 0.3.3, a rate-limited Scholar request (a captcha page served as HTTP
// 200) was parsed as an author with nothing and "0" was written over a good
// total. Undo that from data the bug never touched: the paper list and the
// history. Idempotent, and a no-op on healthy state.
async function healPoisonedState() {
  const stored = await chrome.storage.local.get([
    'citations', 'metrics', 'currentPapers', 'currentPapersKey', 'citationHistory'
  ]);
  const patch = {};

  const history = Array.isArray(stored.citationHistory) ? stored.citationHistory : [];
  const keysWithRealTotals = new Set(history.filter(h => h && h.total > 0).map(h => h.trackingKey));
  const cleaned = history.filter(h => !(
    h && h.total === 0 && !(h.paperCount > 0) && keysWithRealTotals.has(h.trackingKey)
  ));
  if (cleaned.length !== history.length) patch.citationHistory = cleaned;

  const papers = stored.currentPapers || {};
  const key = stored.currentPapersKey || '';
  const metrics = stored.metrics || null;
  const sameAuthor = !metrics || !metrics.trackingKey || metrics.trackingKey === key;
  if (key && sameAuthor && parseTotal(stored.citations) === 0 && sumCitations(papers) > 0) {
    // A total of 0 next to a paper list that still has citations is impossible.
    const lastReal = [...cleaned].reverse().find(h => h && h.trackingKey === key && h.total > 0);
    const restored = lastReal ? lastReal.total : sumCitations(papers);
    const wasZeroed = metrics && metrics.hIndex === 0 && metrics.i10Index === 0;
    patch.citations = String(restored);
    patch.metrics = {
      ...(metrics || {}),
      citations: restored,
      paperCount: Object.keys(papers).length,
      trackingKey: key,
      ...(wasZeroed || !metrics ? {
        hIndex: computeHIndex(papers),
        i10Index: computeI10Index(papers),
        hIndexSource: 'computed',
        i10IndexSource: 'computed'
      } : {})
    };
  }

  if (Object.keys(patch).length === 0) return false;
  await chrome.storage.local.set(patch);
  if (patch.citations) {
    chrome.action.setBadgeBackgroundColor({ color: '#1e4fc2' });
    chrome.action.setBadgeText({ text: trimBadge(patch.citations) });
  }
  console.warn('[heal] repaired data damaged by a blocked fetch:',
    patch.citations ? `total restored to ${patch.citations}` : '',
    cleaned.length !== history.length ? `${history.length - cleaned.length} bad history entr(y/ies) removed` : '');
  return true;
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

async function getState() {
  const data = await chrome.storage.local.get([
    'citations',
    'currentPapers',
    'currentPapersKey',
    'baselinePapers',
    'baselineAt',
    'baselineKey',
    'lastUpdatedAt',
    'lastError'
  ]);
  return {
    citations: data.citations || '',
    currentPapers: data.currentPapers || {},
    currentPapersKey: data.currentPapersKey || '',
    baselinePapers: data.baselinePapers || null,
    baselineAt: data.baselineAt || null,
    baselineKey: data.baselineKey || '',
    lastUpdatedAt: data.lastUpdatedAt || null,
    lastError: data.lastError || ''
  };
}

// ---------- Source: Google Scholar ----------

// A real profile page always carries at least one of these markers, even for an
// author with no papers. Captcha, rate-limit and error pages carry none of them
// yet still come back as HTTP 200, so the status code alone cannot be trusted.
function looksLikeScholarProfile(html) {
  return /id="gsc_prf_in"|id="gsc_rsb_st"|id="gsc_a_b"|class="gsc_a_tr"/i.test(html);
}

function looksLikeScholarBlock(html) {
  return /gs_captcha|g-recaptcha|recaptcha|not a robot|unusual traffic|sorry\/index/i.test(html);
}

function assertScholarProfile(html) {
  if (looksLikeScholarProfile(html)) return;
  if (looksLikeScholarBlock(html)) {
    throw new Error('Google Scholar 要求人机验证（请求被限流），已保留上次数据。请在浏览器中打开 scholar.google.com 完成验证后再刷新；若持续出现，建议调大刷新间隔');
  }
  throw new Error('Google Scholar 返回的页面不是作者主页（页面结构可能已变化，或作者 ID 无效），已保留上次数据');
}

// Scholar challenges anonymous clients far more readily than ones with an
// established session. A request without cookies is indistinguishable from a
// fresh private window, which is where verification gets demanded even though
// the user's normal browsing is fine. Carry the browser's own scholar.google.com
// cookies, exactly as when the user visits the page. The extension cannot read
// them. Only Scholar requests do this: the Semantic Scholar API and the
// reporting endpoint keep credentials 'omit'.
const SCHOLAR_FETCH_INIT = {
  credentials: 'include',
  headers: {
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
  }
};
const SCHOLAR_ORIGIN_ANCHOR = 'https://scholar.google.com/intl/en/scholar/about.html';
const PROFILE_FETCH_TIMEOUT_MS = 20000;

function canUseSameOriginTab() {
  return typeof chrome !== 'undefined'
    && !!(chrome.tabs && chrome.tabs.create && chrome.tabs.remove && chrome.tabs.onUpdated)
    && !!(chrome.scripting && chrome.scripting.executeScript);
}

function waitTabComplete(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch (_) {}
      try { chrome.tabs.onRemoved.removeListener(onRemoved); } catch (_) {}
      if (err) reject(err); else resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info && info.status === 'complete') finish();
    };
    const onRemoved = (id) => {
      if (id === tabId) finish(new Error('标签页已关闭'));
    };
    const timer = setTimeout(() => finish(new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    if (chrome.tabs.onRemoved) chrome.tabs.onRemoved.addListener(onRemoved);
    if (chrome.tabs.get) {
      chrome.tabs.get(tabId).then(t => {
        if (t && t.status === 'complete') finish();
      }).catch(() => {});
    }
  });
}

// Chrome MV3 service workers run on `chrome-extension://`, which is cross-site
// to scholar.google.com, so Chrome strips SameSite=Lax cookies (including SID,
// NID, GSP, and GOOGLE_ABUSE_EXEMPTION) even when credentials:'include' is set.
// Issuing the fetch from a brief inactive same-origin Scholar page lets Chrome
// attach the browser's normal session cookies without the extension ever reading
// or touching any cookie.
async function scholarFetchSameOrigin(targetUrl, timeoutMs = 25000) {
  if (!canUseSameOriginTab()) {
    return requestOnce(targetUrl, SCHOLAR_FETCH_INIT, timeoutMs);
  }
  let tab = null;
  try {
    tab = await chrome.tabs.create({ url: SCHOLAR_ORIGIN_ANCHOR, active: false });
    if (!tab || tab.id == null) {
      return requestOnce(targetUrl, SCHOLAR_FETCH_INIT, timeoutMs);
    }
    await waitTabComplete(tab.id, Math.min(15000, timeoutMs));
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [String(targetUrl), timeoutMs],
      func: async (u, ms) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ms);
        try {
          const res = await fetch(u, {
            credentials: 'include',
            headers: { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
            signal: controller.signal
          });
          const body = await res.text();
          return { ok: res.ok, status: res.status, url: res.url || u, body };
        } catch (err) {
          if (err && err.name === 'AbortError') {
            return { error: `请求超时（${Math.round(ms / 1000)}s）`, aborted: true };
          }
          return { error: `网络请求失败：${String(err && err.message || err)}` };
        } finally {
          clearTimeout(timer);
        }
      }
    });
    const out = results && results[0] && results[0].result;
    if (!out) throw new Error('未能从 Scholar 页面上下文获取响应');
    if (out.error) throw new Error(out.error);
    return out;
  } finally {
    if (tab && tab.id != null) {
      try { await chrome.tabs.remove(tab.id); } catch (_) {}
    }
  }
}

async function fetchWithTimeout(url, init, timeoutMs = PROFILE_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...(init || {}), signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchScholarHtml(url) {
  let firstErr = null;
  let firstFallback = null;
  try {
    const res = await fetchWithTimeout(url, SCHOLAR_FETCH_INIT);
    if (res.ok) {
      const html = await res.text();
      if (!looksLikeScholarBlock(html)) return { ok: true, status: res.status, html };
      firstFallback = { ok: true, status: res.status, html };
    } else if (res.status !== 429 && res.status !== 503) {
      throw new Error(`Google Scholar HTTP ${res.status}`);
    } else {
      firstErr = new Error(`Google Scholar HTTP ${res.status}`);
    }
  } catch (err) {
    if (/Google Scholar HTTP /.test(String(err && err.message || ''))) throw err;
    firstErr = err;
  }
  if (canUseSameOriginTab()) {
    const tabRes = await scholarFetchSameOrigin(url, PROFILE_FETCH_TIMEOUT_MS);
    if (!tabRes.ok) throw new Error(`Google Scholar HTTP ${tabRes.status}`);
    return { ok: true, status: tabRes.status, html: tabRes.body };
  }
  if (firstFallback) return firstFallback;
  throw firstErr || new Error('Google Scholar 请求失败');
}

async function fetchScholar(userId) {
  // Total citations from the first page; papers paginated via cstart.
  const firstUrl = `https://scholar.google.com/citations?user=${encodeURIComponent(userId)}&hl=en&cstart=0&pagesize=100`;
  const { html: firstHtml } = await fetchScholarHtml(firstUrl);
  assertScholarProfile(firstHtml);

  // The right-hand stats table lists, in order:
  //   Citations(all, since) / h-index(all, since) / i10-index(all, since)
  const stats = parseScholarStats(firstHtml);
  const total = stats.citations == null ? null : String(stats.citations);

  const papers = {};
  parseScholarRows(firstHtml, papers);

  // Paginate remaining pages while a page returns close to a full window.
  // Scholar caps pagesize at 100; loop until a page returns < 100 rows.
  let cstart = 100;
  const hardCap = 2000;
  let lastCount = Object.keys(papers).length;
  while (lastCount >= cstart && cstart < hardCap) {
    const url = `https://scholar.google.com/citations?user=${encodeURIComponent(userId)}&hl=en&cstart=${cstart}&pagesize=100`;
    const res = await fetchWithTimeout(url, SCHOLAR_FETCH_INIT);
    if (!res.ok) break;
    const html = await res.text();
    const before = Object.keys(papers).length;
    parseScholarRows(html, papers);
    const after = Object.keys(papers).length;
    if (after === before) break; // no new rows; done
    cstart += 100;
    lastCount = after;
  }

  const fetched = Object.keys(papers).length;
  const summed = sumCitations(papers);
  // Fall back to locally computed indices when the profile markup changes.
  const metrics = {
    hIndex: stats.hIndex != null ? stats.hIndex : computeHIndex(papers),
    i10Index: stats.i10Index != null ? stats.i10Index : computeI10Index(papers),
    hIndexSource: stats.hIndex != null ? 'profile' : 'computed',
    i10IndexSource: stats.i10Index != null ? 'profile' : 'computed'
  };
  console.log('[Scholar] total=%s, sum(papers)=%s, papers fetched=%s, h=%s, i10=%s',
    total, summed, fetched, metrics.hIndex, metrics.i10Index);

  return { total: total ?? String(summed), papers, metrics };
}

function parseScholarStats(html) {
  // Grab the stats table first so unrelated numbers elsewhere on the page
  // cannot shift the cell ordering.
  const table = html.match(/<table[^>]*id="gsc_rsb_st"[^>]*>([\s\S]*?)<\/table>/i);
  const scope = table ? table[1] : html;
  const cells = [];
  const cellRe = /<td[^>]*class="[^"]*gsc_rsb_std[^"]*"[^>]*>([\s\S]*?)<\/td>/gi;
  let m;
  while ((m = cellRe.exec(scope)) !== null) {
    cells.push(parseTotal(stripTags(decodeHtml(m[1])).trim()));
  }
  // Columns are [all, since-YYYY] per row, so all-time values are even indices.
  return {
    citations: cells.length > 0 ? cells[0] : null,
    hIndex: cells.length > 2 ? cells[2] : null,
    i10Index: cells.length > 4 ? cells[4] : null
  };
}

function parseScholarRows(html, papers) {
  const rowRe = /<tr[^>]*class="gsc_a_tr"[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = rowRe.exec(html)) !== null) {
    const row = m[1];
    // The title <a> carries class="gsc_a_at" and an href to the citation
    // detail page; attribute order on the tag is not guaranteed, so match
    // href and class independently and the <a> as a whole separately.
    const titleAnchor = row.match(/<a\b[^>]*\bclass="gsc_a_at"[^>]*>([\s\S]*?)<\/a>/i);
    const hrefMatch = titleAnchor && titleAnchor[0].match(/\bhref="([^"]+)"/i);
    const citeMatch = row.match(/<a[^>]*class="gsc_a_ac[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    if (!titleAnchor || !hrefMatch) continue;
    const href = decodeHtml(hrefMatch[1]);
    const title = stripTags(decodeHtml(titleAnchor[1])).trim();
    const citeText = citeMatch ? stripTags(decodeHtml(citeMatch[1])).trim() : '';
    const citations = /^\d+$/.test(citeText) ? parseInt(citeText, 10) : 0;
    const idMatch = href.match(/citation_for_view=([^&]+)/);
    const id = idMatch ? decodeURIComponent(idMatch[1]) : href;
    // Strip ephemeral &sgst= / &ntpr= session tokens that return HTTP 404 later.
    let cleanUrl = href.startsWith('http') ? href : `https://scholar.google.com${href}`;
    if (id && id.includes(':')) {
      const uPart = id.split(':')[0];
      cleanUrl = `https://scholar.google.com/citations?view_op=view_citation&hl=en&user=${encodeURIComponent(uPart)}&citation_for_view=${encodeURIComponent(id)}`;
    } else {
      try {
        const parsed = new URL(cleanUrl);
        parsed.searchParams.delete('sgst');
        parsed.searchParams.delete('ntpr');
        cleanUrl = parsed.toString();
      } catch (_) {}
    }
    // The count is a link to the "cited by" list. Attribute order is not
    // guaranteed, and zero-citation rows carry an empty href="".
    const citeTag = row.match(/<a\b[^>]*\bclass="gsc_a_ac[^"]*"[^>]*>/i);
    const citeHref = citeTag && citeTag[0].match(/\bhref="([^"]*)"/i);
    const citesMatch = citeHref && decodeHtml(citeHref[1]).match(/[?&]cites=([\d,]+)/);
    papers[id] = {
      id,
      title,
      citations,
      citesId: citesMatch ? citesMatch[1] : '',
      url: cleanUrl
    };
  }
}

// ---------- Source: Semantic Scholar ----------
async function fetchSemanticScholar(authorId) {
  const base = `https://api.semanticscholar.org/graph/v1/author/${encodeURIComponent(authorId)}`;
  // Author metadata for total & expected paperCount
  const authorRes = await fetchWithTimeout(`${base}?fields=citationCount,paperCount,hIndex,name`, { credentials: 'omit' });
  if (!authorRes.ok) throw new Error(`Semantic Scholar author HTTP ${authorRes.status}`);
  const author = await authorRes.json();
  const expectedPaperCount = Number.isFinite(author.paperCount) ? author.paperCount : null;
  const authorCitationCount = Number.isFinite(author.citationCount) ? author.citationCount : null;
  const authorHIndex = Number.isFinite(author.hIndex) ? author.hIndex : null;

  // Papers — paginate until exhausted; follow API's `next` where available.
  const papers = {};
  let offset = 0;
  const limit = 100;
  // Safety cap grows with expected paperCount.
  const hardCap = Math.max(2000, (expectedPaperCount || 0) + 200);
  while (true) {
    const url = `${base}/papers?fields=title,citationCount,externalIds,url&limit=${limit}&offset=${offset}`;
    const res = await fetchWithTimeout(url, { credentials: 'omit' });
    if (!res.ok) throw new Error(`Semantic Scholar papers HTTP ${res.status}`);
    const data = await res.json();
    const items = Array.isArray(data.data) ? data.data : [];
    for (const p of items) {
      const id = p.paperId;
      if (!id) continue;
      papers[id] = {
        id,
        title: p.title || '(untitled)',
        citations: Number.isFinite(p.citationCount) ? p.citationCount : 0,
        url: p.url || `https://www.semanticscholar.org/paper/${id}`
      };
    }
    // Prefer API-provided `next`; fall back to short-page detection.
    if (Number.isFinite(data.next)) {
      if (data.next === offset) break; // prevent infinite loop
      offset = data.next;
    } else if (items.length < limit) {
      break;
    } else {
      offset += limit;
    }
    if (offset >= hardCap) break;
  }

  const fetched = Object.keys(papers).length;
  const summed = sumCitations(papers);
  // Prefer the larger of the two signals; S2 author.citationCount often lags or
  // under-counts vs the author page which sums the paper list.
  const totalNum = Math.max(authorCitationCount || 0, summed);
  const total = String(totalNum);

  console.log('[S2] author.citationCount=%s, sum(papers.citationCount)=%s, chosen=%s, papers fetched=%s / expected=%s',
    authorCitationCount, summed, total, fetched, expectedPaperCount);
  if (expectedPaperCount != null && fetched < expectedPaperCount) {
    console.warn('[S2] fetched fewer papers than paperCount; total may undercount.');
  }

  // S2 exposes hIndex directly but has no i10-index field, so derive it.
  const metrics = {
    hIndex: authorHIndex != null ? authorHIndex : computeHIndex(papers),
    i10Index: computeI10Index(papers),
    hIndexSource: authorHIndex != null ? 'api' : 'computed',
    i10IndexSource: 'computed'
  };

  return { total, papers, metrics };
}

// ---------- Source: OpenAlex ----------
// A free JSON API. Requests go one at a time with a pause between them, a 429
// is retried twice (honouring Retry-After up to a short cap) and then backs the
// whole source off.

class OaRateLimited extends Error {
  constructor(message, retryAfterMs) { super(message); this.retryAfterMs = retryAfterMs || 0; }
}

function oaAvailable() { return typeof OpenAlex !== 'undefined'; }

function oaRetryAfterMs(res) {
  const raw = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('Retry-After') : null;
  const secs = Number(raw);
  return Number.isFinite(secs) && secs > 0 ? secs * 1000 : 0;
}

async function oaGetJson(url) {
  let status = 0;
  let retryAfter = 0;
  for (let attempt = 1; attempt <= OA_MAX_ATTEMPTS; attempt++) {
    const res = await fetchWithTimeout(url, { credentials: 'omit', headers: { 'Accept': 'application/json' } }, OA_TIMEOUT_MS);
    if (res.ok) {
      try { return await res.json(); } catch (_) { throw new Error('OpenAlex 返回的不是 JSON'); }
    }
    status = res.status;
    retryAfter = oaRetryAfterMs(res);
    if (status !== 429 && status < 500) break;
    // A long Retry-After (the daily budget is spent) is not worth waiting out here.
    if (retryAfter > OA_RETRY_MAX_MS) break;
    if (attempt < OA_MAX_ATTEMPTS) await ccSleep(retryAfter || OA_RETRY_BASE_MS * attempt);
  }
  if (status === 429) throw new OaRateLimited('OpenAlex 限流（HTTP 429）', retryAfter);
  throw new Error(`OpenAlex HTTP ${status}`);
}

async function oaBackoffUntil() {
  const stored = await chrome.storage.local.get(OA_BACKOFF_KEY);
  const b = stored[OA_BACKOFF_KEY];
  return b && Number(b.until) > Date.now() ? Number(b.until) : 0;
}

async function oaApplyBackoff(err) {
  const until = Date.now() + Math.max(OA_BACKOFF_MS, err.retryAfterMs || 0);
  await chrome.storage.local.set({ [OA_BACKOFF_KEY]: { until, reason: String(err.message || err).slice(0, 200) } });
  return until;
}

async function fetchOpenAlex(settings) {
  const cfg = OpenAlex.readConfig(settings);
  const until = await oaBackoffUntil();
  if (until) {
    throw new Error(`OpenAlex 暂时限流，约 ${ccClock(until)} 后恢复，已保留上次数据`);
  }
  const papers = {};
  let requests = 0;
  let truncated = false;
  try {
    for (const filter of OpenAlex.worksFilters(cfg.ids, cfg.orcid)) {
      let cursor = '*';
      for (let page = 0; ; page++) {
        if (page >= OA_WORKS_PAGE_CAP) { truncated = true; break; }
        if (requests++ > 0) await ccSleep(OA_REQUEST_GAP_MS);
        const parsed = OpenAlex.parsePage(await oaGetJson(OpenAlex.buildWorksUrl(filter, cursor, cfg.mailto)));
        if (!parsed) throw new Error('OpenAlex 返回的作品列表无法识别，已保留上次数据');
        OpenAlex.mergeWorks(papers, parsed.results);
        if (!parsed.nextCursor || parsed.results.length === 0) break;
        cursor = parsed.nextCursor;
      }
    }
  } catch (err) {
    if (err instanceof OaRateLimited) await oaApplyBackoff(err);
    throw err;
  }

  const summed = sumCitations(papers);
  const metrics = {
    hIndex: computeHIndex(papers),
    i10Index: computeI10Index(papers),
    hIndexSource: 'computed',
    i10IndexSource: 'computed'
  };
  console.log('[OpenAlex] works=%s (ids=%s, orcid=%s), total=%s, requests=%s',
    Object.keys(papers).length, cfg.ids.length, cfg.orcid ? 'yes' : 'no', summed, requests);
  const limit = OA_WORKS_PAGE_CAP * OpenAlex.PER_PAGE;
  return {
    total: String(summed),
    papers,
    metrics,
    partialWarning: truncated ? `OpenAlex 单个作者条目超过 ${limit} 篇作品，只统计了前 ${limit} 篇` : ''
  };
}

// Citing-work lists for reports. Runs only while the OpenAlex source is active
// and reports include citing lists, after a successful refresh. A paper's list
// is fetched again only when its cited_by_count changed; each run does at most
// OA_CITES_JOBS_PER_RUN papers, and a rolling daily cap bounds the total, so a
// large profile fills in over several refreshes rather than in one burst.
let oaQueue = Promise.resolve();
function oaExclusive(fn) {
  const run = oaQueue.then(fn, fn);
  oaQueue = run.catch(() => {});
  return run;
}

async function oaSaveCites(cache) {
  try {
    await chrome.storage.local.set({ [OA_CITES_KEY]: cache });
  } catch (err) {
    // Storage full: the lists are a convenience; the counts are unaffected.
    console.warn('[openalex] could not store citing lists:', err);
  }
}

function oaSyncCitingLists(settings, papers) {
  return oaExclusive(async () => {
    const active = await getSettings();
    if (!oaAvailable() || active.source !== 'openalex' || !active.endpointIncludeCitedBy) return;
    const key = OpenAlex.authorKey(active);
    if (!key || key !== OpenAlex.authorKey(settings)) return;
    const cfg = OpenAlex.readConfig(active);
    const stored = await chrome.storage.local.get(OA_CITES_KEY);
    const cache = OpenAlex.normalizeCache(stored[OA_CITES_KEY], key);
    OpenAlex.pruneCache(cache, papers);
    const jobs = OpenAlex.planCitingJobs(cache, papers).slice(0, OA_CITES_JOBS_PER_RUN);
    if (jobs.length && !(await oaBackoffUntil())) {
      cache.lastError = '';
      for (const job of jobs) {
        try {
          const items = [];
          let cursor = '*';
          let full = false;
          for (let page = 0; page < OA_CITES_PAGE_CAP; page++) {
            if (OpenAlex.requestsToday(cache, Date.now()) >= OA_CITES_DAILY_CAP) {
              throw new Error(`今日 OpenAlex 施引列表请求已达上限（${OA_CITES_DAILY_CAP} 次），明天继续`);
            }
            await ccSleep(OA_REQUEST_GAP_MS);
            OpenAlex.recordRequest(cache, Date.now());
            const parsed = OpenAlex.parsePage(await oaGetJson(OpenAlex.buildCitingUrl(job.id, cursor, cfg.mailto)));
            if (!parsed) throw new Error('OpenAlex 返回的施引列表无法识别');
            items.push(...OpenAlex.citingItems(parsed.results));
            if (!parsed.nextCursor || parsed.results.length === 0) { full = true; break; }
            cursor = parsed.nextCursor;
          }
          OpenAlex.applyCiting(cache, job.id, job.count, items, full, Date.now());
          await oaSaveCites(cache);
        } catch (err) {
          if (err instanceof OaRateLimited) await oaApplyBackoff(err);
          cache.lastError = String(err && err.message || err).slice(0, 200);
          break;
        }
      }
    }
    cache.lastRunAt = Date.now();
    await oaSaveCites(cache);
  });
}

// ---------- Utilities ----------
function stripTags(s) { return String(s).replace(/<[^>]*>/g, ''); }
function decodeHtml(s) {
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}
function sumCitations(papers) {
  return Object.values(papers).reduce((acc, p) => acc + (p.citations || 0), 0);
}
function parseTotal(text) {
  const n = parseInt(String(text || '').replace(/,/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}
function getActiveAuthorId(settings) {
  if (settings.source === 'semanticscholar') return settings.semanticScholarId;
  if (settings.source === 'openalex') return oaAvailable() ? OpenAlex.authorKey(settings) : '';
  if (settings.source === 'combined') {
    return (settings.scholarId && settings.semanticScholarId)
      ? `${settings.scholarId}|${settings.semanticScholarId}`
      : '';
  }
  return settings.scholarId;
}
function getProfileUrl(settings) {
  if (settings.source === 'openalex') return oaAvailable() ? OpenAlex.profileUrl(settings) : '';
  if (settings.source === 'semanticscholar') {
    return settings.semanticScholarId
      ? `https://www.semanticscholar.org/author/${encodeURIComponent(settings.semanticScholarId)}`
      : '';
  }
  return settings.scholarId
    ? `https://scholar.google.com/citations?user=${encodeURIComponent(settings.scholarId)}`
    : '';
}
function computeHIndex(papers) {
  const counts = Object.values(papers || {})
    .map(p => p.citations || 0)
    .sort((a, b) => b - a);
  let h = 0;
  for (let i = 0; i < counts.length; i++) {
    if (counts[i] >= i + 1) h = i + 1;
    else break;
  }
  return h;
}
function computeI10Index(papers) {
  return Object.values(papers || {}).filter(p => (p.citations || 0) >= 10).length;
}
function getTrackingKey(settings) {
  return `${settings.source}:${getActiveAuthorId(settings) || ''}`;
}
function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '').slice(0, 80);
}
function buildTitleIndex(papers) {
  const idx = {};
  for (const id of Object.keys(papers || {})) {
    const key = normTitle(papers[id].title);
    if (key) idx[key] = papers[id];
  }
  return idx;
}
function summarizePaper(paper, delta, kind) {
  const summary = {
    id: paper.id,
    title: paper.title,
    delta,
    citations: paper.citations || 0,
    url: paper.url
  };
  if (kind) summary.kind = kind;
  return summary;
}
function computePaperChanges(current, previous) {
  if (!previous || Object.keys(previous).length === 0) return null;

  const positive = [];
  const negative = [];
  const previousByTitle = buildTitleIndex(previous);
  const matchedPreviousIds = new Set();

  for (const id of Object.keys(current || {})) {
    const cur = current[id];
    let prev = previous[id];
    if (prev) {
      matchedPreviousIds.add(id);
    } else {
      prev = previousByTitle[normTitle(cur.title)];
      if (prev) matchedPreviousIds.add(prev.id);
    }

    const previousCitations = prev ? (prev.citations || 0) : 0;
    const delta = (cur.citations || 0) - previousCitations;
    if (delta > 0) {
      positive.push(summarizePaper(cur, delta));
    } else if (delta < 0) {
      negative.push(summarizePaper(cur, delta, 'dropped'));
    }
  }

  for (const id of Object.keys(previous || {})) {
    if (!matchedPreviousIds.has(id)) {
      const prev = previous[id];
      negative.push(summarizePaper({ ...prev, citations: 0 }, -(prev.citations || 0), 'removed'));
    }
  }

  positive.sort((a, b) => b.delta - a.delta);
  negative.sort((a, b) => a.delta - b.delta);

  const positiveCount = positive.length;
  const negativeCount = negative.length;
  if (positiveCount === 0 && negativeCount === 0) {
    return {
      positiveTop: [],
      negativeTop: [],
      positiveCount,
      negativeCount,
      netPaperDelta: 0
    };
  }

  const netPaperDelta = positive.reduce((acc, p) => acc + p.delta, 0)
    + negative.reduce((acc, p) => acc + p.delta, 0);
  return {
    positiveTop: positive.slice(0, HISTORY_CHANGE_LIMIT),
    negativeTop: negative.slice(0, HISTORY_CHANGE_LIMIT),
    positiveCount,
    negativeCount,
    netPaperDelta
  };
}
function isPaperListSuspicious(previousPapers, previousKey, trackingKey, paperCount) {
  if (previousKey !== trackingKey) return false;
  const previousCount = Object.keys(previousPapers || {}).length;
  if (previousCount < PAPER_COUNT_DROP_MIN || paperCount === 0) return false;
  return paperCount < previousCount * PAPER_COUNT_DROP_RATIO;
}
function trimBadge(text) {
  // Chrome badge supports ~4 chars; use k suffix for large numbers
  const n = parseInt(String(text).replace(/,/g, ''), 10);
  if (Number.isFinite(n)) {
    if (n >= 100000) return Math.round(n / 1000) + 'k';
    if (n >= 10000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(n);
  }
  return String(text).slice(0, 4);
}

function startOfLocalWeek(ts) {
  const d = new Date(ts);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const daysSinceMonday = (start.getDay() + 6) % 7;
  start.setDate(start.getDate() - daysSinceMonday);
  return start.getTime();
}

function startOfLocalMonth(ts) {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

function getAutomaticBaselineReason(settings, baselineAt, now) {
  if (!baselineAt) return '';
  if (settings.baselineMode === 'weekly') {
    return startOfLocalWeek(now) > startOfLocalWeek(baselineAt) ? 'weekly' : '';
  }
  if (settings.baselineMode === 'monthly') {
    return startOfLocalMonth(now) > startOfLocalMonth(baselineAt) ? 'monthly' : '';
  }
  if (settings.baselineMode === 'interval') {
    const days = Math.max(1, Number(settings.baselineIntervalDays) || 10);
    return now - Number(baselineAt) >= days * 24 * 60 * 60 * 1000 ? 'interval' : '';
  }
  return '';
}

function maybeAppendHistory(history, entry) {
  const items = Array.isArray(history) ? history : [];
  if (entry.total == null || !entry.trackingKey) return { items, changed: false };

  const last = items[items.length - 1];
  const previousForKey = [...items].reverse().find(item => item.trackingKey === entry.trackingKey);
  const hasPaperChanges = !!entry.changesSincePrevious
    && (entry.changesSincePrevious.positiveCount > 0 || entry.changesSincePrevious.negativeCount > 0);
  const shouldAppend = !last
    || last.trackingKey !== entry.trackingKey
    || !previousForKey
    || previousForKey.total !== entry.total
    || hasPaperChanges;

  if (!shouldAppend) return { items, changed: false };
  const previousTotal = previousForKey && Number.isFinite(previousForKey.total)
    ? previousForKey.total
    : null;
  const nextEntry = {
    ...entry,
    deltaFromPrevious: previousTotal == null ? null : entry.total - previousTotal
  };
  return { items: [...items, nextEntry].slice(-HISTORY_LIMIT), changed: true };
}

// ---------- Core update ----------
async function updateCitations(opts = {}) {
  await ensureStorageSchema();
  const settings = await getSettings();
  const trackingKey = getTrackingKey(settings);
  try {
    let result;
    if (settings.source === 'semanticscholar') {
      if (!settings.semanticScholarId) throw new Error('未设置 Semantic Scholar 作者 ID，请在扩展选项页填写');
      result = await fetchSemanticScholar(settings.semanticScholarId);
    } else if (settings.source === 'openalex') {
      if (!oaAvailable()) throw new Error('OpenAlex 模块未能加载');
      if (!OpenAlex.authorKey(settings)) throw new Error('未设置 OpenAlex 作者 ID 或 ORCID，请在扩展选项页填写');
      result = await fetchOpenAlex(settings);
    } else if (settings.source === 'combined') {
      if (!settings.scholarId || !settings.semanticScholarId) {
        throw new Error('“CiteBeat 综合”来源需要同时填写 Google Scholar 和 Semantic Scholar 作者 ID');
      }
      if (!ccAvailable()) throw new Error('综合聚合模块未能加载');
      result = await fetchCombined(settings, opts);
    } else {
      if (!settings.scholarId) throw new Error('未设置 Google Scholar user id，请在扩展选项页填写');
      result = await fetchScholar(settings.scholarId);
    }

    const total = result.total || String(sumCitations(result.papers));
    const now = Date.now();
    const paperCount = Object.keys(result.papers).length;
    const totalNum = parseTotal(total);

    // Don't poison the baseline with an empty paper map. If the fetch
    // somehow returned 0 parsed papers (Scholar markup change, partial
    // response, transient block), keep whatever we already have.
    const prev = await chrome.storage.local.get([
      'baselinePapers',
      'baselineAt',
      'baselineKey',
      'currentPapers',
      'currentPapersKey',
      'citationHistory',
      'citations'
    ]);

    // Refuse a result that looks like a failed fetch rather than real data.
    // "Could not parse" is not the same as "zero", and an author who had
    // citations last time does not suddenly have none and no papers.
    if (totalNum == null) {
      throw new Error('未能从数据源解析出总引用数，已保留上次数据');
    }
    const sameAuthor = (prev.currentPapersKey || prev.baselineKey || '') === trackingKey;
    const knownTotal = sameAuthor
      ? Math.max(parseTotal(prev.citations) || 0, sumCitations(prev.currentPapers || {}))
      : 0;
    if (paperCount === 0 && totalNum === 0 && knownTotal > 0) {
      throw new Error(`数据源返回了空结果（0 篇论文、0 次引用），而上次为 ${knownTotal}，疑似被限流或页面异常，已保留上次数据`);
    }
    const patch = {
      citations: total,
      metrics: {
        citations: totalNum,
        hIndex: result.metrics ? result.metrics.hIndex : null,
        i10Index: result.metrics ? result.metrics.i10Index : null,
        hIndexSource: result.metrics ? result.metrics.hIndexSource : null,
        i10IndexSource: result.metrics ? result.metrics.i10IndexSource : null,
        paperCount,
        trackingKey,
        updatedAt: now
      },
      lastUpdatedAt: now,
      lastError: result.partialWarning || ''
    };
    const previousKey = typeof prev.baselineKey === 'string' && prev.baselineKey.length > 0
      ? prev.baselineKey
      : '';
    const previousCurrentKey = typeof prev.currentPapersKey === 'string' && prev.currentPapersKey.length > 0
      ? prev.currentPapersKey
      : previousKey;
    const suspiciousPaperList = isPaperListSuspicious(
      prev.currentPapers,
      previousCurrentKey,
      trackingKey,
      paperCount
    );
    const canComparePapers = paperCount > 0
      && !suspiciousPaperList
      && previousCurrentKey === trackingKey
      && prev.currentPapers
      && Object.keys(prev.currentPapers).length > 0;
    const changesSincePrevious = canComparePapers
      ? computePaperChanges(result.papers, prev.currentPapers)
      : null;
    const historyEntry = {
      ts: now,
      total: totalNum,
      source: settings.source,
      authorId: getActiveAuthorId(settings),
      trackingKey,
      paperCount,
      changesSincePrevious
    };
    if (settings.source === 'combined') historyEntry.calibrated = !!result.calibrated;
    const nextHistory = maybeAppendHistory(prev.citationHistory, historyEntry);
    if (nextHistory.changed) {
      patch.citationHistory = nextHistory.items;
    }

    if (suspiciousPaperList) {
      const previousCount = Object.keys(prev.currentPapers || {}).length;
      patch.lastError = `本次只抓到 ${paperCount}/${previousCount} 篇论文，可能是数据源临时返回不完整；已保留上一份论文明细`;
      console.warn('[citations] suspicious paper list: fetched %s / previous %s; keeping previous currentPapers/baseline',
        paperCount, previousCount);
    } else if (paperCount > 0) {
      patch.currentPapers = result.papers;
      patch.currentPapersKey = trackingKey;
      // Seed the current statistics period only when we have real paper data
      // AND no previous period yet (or the existing one is empty).
      const baselineEmpty = !prev.baselinePapers
        || Object.keys(prev.baselinePapers).length === 0
        || !prev.baselineAt;
      const hasBaselineKey = previousKey.length > 0;
      const trackingChanged = hasBaselineKey && prev.baselineKey !== trackingKey;
      const automaticReason = !baselineEmpty && !trackingChanged
        ? getAutomaticBaselineReason(settings, prev.baselineAt, now)
        : '';

      if (baselineEmpty) {
        patch.baselinePapers = result.papers;
        patch.baselineAt = now;
        patch.baselineKey = trackingKey;
      } else if (!hasBaselineKey) {
        // Legacy v0.1.x users have a valid baseline but no key yet. Attach
        // the current key without losing their active comparison period.
        patch.baselineKey = trackingKey;
      } else if (trackingChanged) {
        patch.baselinePapers = result.papers;
        patch.baselineAt = now;
        patch.baselineKey = trackingKey;
      } else if (automaticReason) {
        patch.baselinePapers = result.papers;
        patch.baselineAt = now;
        patch.baselineKey = trackingKey;
        patch.lastBaselineReset = { ts: now, reason: automaticReason };
      } else if (settings.source === 'combined' && prev.baselinePapers) {
        const pruned = pruneAbsorbedBaseline(prev.baselinePapers, result.papers);
        if (pruned) patch.baselinePapers = pruned;
      }
    } else {
      console.warn('[citations] fetch returned 0 papers; keeping previous currentPapers/baseline');
    }
    await chrome.storage.local.set(patch);
    lastUpdateCompletedAt = Date.now();

    chrome.action.setBadgeBackgroundColor({ color: '#1e4fc2' });
    chrome.action.setBadgeText({ text: trimBadge(total) });
    console.log('[citations] updated:', total, 'papers:', Object.keys(result.papers).length);
    // OpenAlex citing lists exist only for reports that ask for them; fill
    // them in before a scheduled report so it carries what is available.
    let beforeReport = Promise.resolve();
    if (settings.source === 'openalex' && settings.endpointIncludeCitedBy) {
      if (paperCount > 0 && !suspiciousPaperList) {
        beforeReport = oaSyncCitingLists(settings, result.papers)
          .catch(err => console.warn('[openalex] citing lists failed:', err));
      }
    } else {
      chrome.storage.local.remove(OA_CITES_KEY).catch(() => {});
    }
    // Reporting is opt-in and must never break a successful refresh.
    beforeReport.then(() => maybeReportSnapshot({ reason: 'scheduled' })).catch(err => {
      console.warn('[endpoint] scheduled report failed:', err);
    });
    // In combined mode, kick the background deduplication worker whenever
    // paired papers still need citing-list calibration or incremental sync.
    if (paperCount > 0 && !suspiciousPaperList && ccConfigured(settings) && result.needTick) {
      const force = !!opts.crossCheckForce;
      ccTick({ force }).catch(err => console.warn('[crosscheck] tick failed:', err));
    }
    return true;
  } catch (err) {
    console.error('[citations] failed:', err);
    await chrome.storage.local.set({ lastError: String(err && err.message || err) });
    chrome.action.setBadgeBackgroundColor({ color: '#b00020' });
    chrome.action.setBadgeText({ text: 'ERR' });
    return false;
  }
}

// ---------- Endpoint reporting (opt-in) ----------
// Everything below only runs when the user has explicitly enabled reporting
// and granted host permission for their own endpoint origin.

function normalizeEndpointUrl(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) throw new Error('未填写节点地址');
  let url;
  try {
    url = new URL(value);
  } catch (_) {
    throw new Error('节点地址不是合法 URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('节点地址必须以 http:// 或 https:// 开头');
  }
  return url;
}

function originPatternFromUrl(url) {
  return `${url.protocol}//${url.hostname}${url.port ? ':' + url.port : ''}/*`;
}

async function getEndpointSecret() {
  const { endpointSecret } = await chrome.storage.local.get('endpointSecret');
  return typeof endpointSecret === 'string' ? endpointSecret : '';
}

function toIso(ts) {
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

// Build the standard `citation.snapshot` payload from local state only.
async function buildSnapshot() {
  const settings = await getSettings();
  const stored = await chrome.storage.local.get([
    'citations',
    'metrics',
    'currentPapers',
    'currentPapersKey',
    'baselinePapers',
    'baselineAt',
    'citationHistory',
    'lastUpdatedAt',
    CC_STORAGE_KEY,
    OA_CITES_KEY
  ]);

  const trackingKey = getTrackingKey(settings);
  const authorId = getActiveAuthorId(settings);
  if (!authorId) throw new Error('尚未配置作者 ID');

  const currentPapers = stored.currentPapers && stored.currentPapersKey === trackingKey
    ? stored.currentPapers
    : {};
  const totalNum = parseTotal(stored.citations);
  if (totalNum == null) throw new Error('尚无可上报的引用数据，请先成功刷新一次');

  const baselinePapers = stored.baselinePapers || null;
  const baselineSum = baselinePapers ? sumCitations(baselinePapers) : null;
  const baseByTitle = baselinePapers ? buildTitleIndex(baselinePapers) : null;

  const papers = Object.values(currentPapers)
    .map(p => {
      let base = baselinePapers ? baselinePapers[p.id] : null;
      if (!base && baseByTitle) base = baseByTitle[normTitle(p.title)];
      const delta = base ? (p.citations || 0) - (base.citations || 0) : null;
      return {
        id: p.id,
        title: p.title,
        citations: p.citations || 0,
        delta,
        url: p.url
      };
    })
    .sort((a, b) => b.citations - a.citations)
    .slice(0, SNAPSHOT_PAPER_LIMIT);

  const trend = (Array.isArray(stored.citationHistory) ? stored.citationHistory : [])
    .filter(item => item && item.trackingKey === trackingKey && Number.isFinite(item.total))
    .slice(-SNAPSHOT_TREND_LIMIT)
    .map(item => ({ at: toIso(item.ts), citations: item.total }));

  const metrics = stored.metrics && stored.metrics.trackingKey === trackingKey
    ? stored.metrics
    : null;

  const provider = ['semanticscholar', 'openalex', 'combined'].includes(settings.source)
    ? settings.source
    : 'scholar';
  const sourceBlock = {
    provider,
    authorId,
    profileUrl: getProfileUrl(settings),
    fetchedAt: toIso(stored.lastUpdatedAt)
  };
  if (provider === 'combined') {
    sourceBlock.sources = ['scholar', 'semanticscholar'];
    sourceBlock.authorIds = {
      scholar: settings.scholarId,
      semanticscholar: settings.semanticScholarId
    };
    sourceBlock.profileUrls = {
      scholar: `https://scholar.google.com/citations?user=${encodeURIComponent(settings.scholarId)}`,
      semanticscholar: `https://www.semanticscholar.org/author/${encodeURIComponent(settings.semanticScholarId)}`
    };
  } else if (provider === 'openalex' && oaAvailable()) {
    const cfg = OpenAlex.readConfig(settings);
    sourceBlock.authorIds = { openalex: cfg.ids, orcid: cfg.orcid || null };
  }

  const metricsBlock = {
    citations: totalNum,
    hIndex: metrics ? metrics.hIndex : null,
    i10Index: metrics ? metrics.i10Index : null,
    paperCount: Object.keys(currentPapers).length
  };
  if (settings.endpointIncludeCitedBy) {
    attachCitedBy(papers, settings, provider, stored);
  }

  if (provider === 'combined' && ccAvailable() && stored[CC_STORAGE_KEY]) {
    const cc = CrossCheck.normalizeState(stored[CC_STORAGE_KEY], ccKey(settings));
    if (cc.summary && cc.summary.papers > 0) {
      metricsBlock.breakdown = {
        scholar: cc.summary.totalGsCount,
        semanticscholar: cc.summary.totalS2Count,
        shared: cc.summary.both,
        scholarOnly: cc.summary.gsOnly,
        semanticscholarOnly: cc.summary.s2Only,
        complete: cc.summary.complete
      };
    }
  }

  return {
    schema: SNAPSHOT_SCHEMA,
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    generator: {
      name: 'CiteBeat',
      version: chrome.runtime.getManifest().version
    },
    source: sourceBlock,
    metrics: metricsBlock,
    period: {
      mode: settings.baselineMode,
      startedAt: toIso(stored.baselineAt),
      citationDelta: baselineSum == null ? null : totalNum - baselineSum
    },
    papers,
    trend
  };
}

// Optional per-paper citing-work lists, from data already held locally: the
// combined layer's ledger, or the OpenAlex citing-list cache. Sources without
// local lists still get the fields, with an empty list marked incomplete
// unless the paper has no citations.
function attachCitedBy(papers, settings, provider, stored) {
  const now = Date.now();
  let lookup = (p) => ({ items: [], complete: (p.citations || 0) === 0 });
  if (provider === 'combined' && ccAvailable()) {
    const cc = CrossCheck.normalizeState(stored[CC_STORAGE_KEY], ccKey(settings));
    lookup = (p) => CrossCheck.citedByFor(cc, p.id, now);
  } else if (provider === 'openalex' && oaAvailable()) {
    const cache = OpenAlex.normalizeCache(stored[OA_CITES_KEY], OpenAlex.authorKey(settings));
    lookup = (p) => OpenAlex.citedByFor(cache, p.id, p.citations);
  }
  for (const p of papers) {
    const { items, complete } = lookup(p);
    p.citedBy = items.slice(0, SNAPSHOT_CITED_BY_LIMIT);
    p.citedByComplete = !!complete && items.length <= SNAPSHOT_CITED_BY_LIMIT;
  }
}

function shouldRetryStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

// Single HTTP attempt with a hard timeout. Returns the full body so callers
// can parse it; error messages slice it down before display.
async function requestOnce(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(String(url), {
      credentials: 'omit',
      ...init,
      signal: controller.signal
    });
    let bodyText = '';
    try {
      bodyText = await res.text();
    } catch (_) { /* body is optional */ }
    return { status: res.status, ok: res.ok, body: bodyText };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`);
    }
    throw new Error(`网络请求失败：${String(err && err.message || err)}`);
  } finally {
    clearTimeout(timer);
  }
}

// Bounded retry wrapper. `describeError` turns a non-ok response into an Error.
async function requestWithRetry(url, init, describeError) {
  let lastError = null;
  for (let attempt = 1; attempt <= ENDPOINT_MAX_ATTEMPTS; attempt++) {
    try {
      const res = await requestOnce(url, init, ENDPOINT_TIMEOUT_MS);
      if (res.ok) return { ...res, attempts: attempt };
      // Let the caller inspect non-retryable statuses (e.g. 404/409) itself.
      if (!shouldRetryStatus(res.status)) return { ...res, attempts: attempt };
      lastError = describeError(res);
    } catch (err) {
      lastError = err;
    }
    if (attempt < ENDPOINT_MAX_ATTEMPTS) {
      await new Promise(r => setTimeout(r, ENDPOINT_RETRY_BASE_MS * attempt));
    }
  }
  throw lastError || new Error('请求失败');
}

// ---- Generic mode: plain JSON POST ----
async function deliverGeneric(payload, settings, secret) {
  const url = normalizeEndpointUrl(settings.endpointUrl);
  const headers = {
    'Content-Type': 'application/json',
    'X-CiteBeat-Schema': `${SNAPSHOT_SCHEMA}/${SNAPSHOT_SCHEMA_VERSION}`
  };
  if (settings.endpointAuthType === 'bearer' && secret) {
    headers.Authorization = `Bearer ${secret}`;
  }
  const describe = (res) => new Error(
    `节点返回 HTTP ${res.status}${res.body ? '：' + res.body.slice(0, 300) : ''}`
  );
  const res = await requestWithRetry(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  }, describe);
  if (!res.ok) throw describe(res);
  return { status: res.status, attempts: res.attempts, detail: `HTTP ${res.status}` };
}

// ---- GitHub mode: commit a JSON file via the Contents API ----

// btoa() only handles latin1; paper titles are frequently non-ASCII, so encode
// to UTF-8 bytes first and feed btoa a binary string.
function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// Each path segment must be encoded separately so "/" stays a separator.
function encodeContentPath(path) {
  return String(path)
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
}

function normalizeGitHubTarget(settings) {
  const owner = String(settings.githubOwner || '').trim();
  const repo = String(settings.githubRepo || '').trim();
  const branch = String(settings.githubBranch || '').trim() || 'main';
  const path = String(settings.githubPath || '').trim().replace(/^\/+/, '');
  if (!owner) throw new Error('未填写 GitHub 用户名/组织');
  if (!repo) throw new Error('未填写 GitHub 仓库名');
  if (!path) throw new Error('未填写目标文件路径');
  if (path.endsWith('/')) throw new Error('目标路径必须是文件，不能以 / 结尾');
  if (!/^[\w.-]+$/.test(owner)) throw new Error('GitHub 用户名/组织含非法字符');
  if (!/^[\w.-]+$/.test(repo)) throw new Error('GitHub 仓库名含非法字符');
  return { owner, repo, branch, path };
}

function githubHeaders(token) {
  return {
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
    'Authorization': `Bearer ${token}`
  };
}

function describeGitHubError(res) {
  let message = '';
  try {
    const parsed = JSON.parse(res.body);
    message = parsed && parsed.message ? parsed.message : '';
  } catch (_) { /* non-JSON error body */ }
  if (res.status === 401) return new Error('GitHub 拒绝了 Token（401），请检查是否过期或填错');
  if (res.status === 403) {
    return new Error(`GitHub 拒绝访问（403）${message ? '：' + message : '，可能是 Token 缺少 Contents 写权限或触发限流'}`);
  }
  if (res.status === 404) {
    return new Error('仓库或分支不存在（404），也可能是 Token 没有该私有仓库的权限');
  }
  if (res.status === 422) {
    return new Error(`GitHub 拒绝了提交（422）${message ? '：' + message : '，通常是文件 sha 不匹配'}`);
  }
  return new Error(`GitHub 返回 HTTP ${res.status}${message ? '：' + message : ''}`);
}

// Returns the blob sha of the existing file, or null when it does not exist yet.
async function getGitHubFileSha(target, token) {
  const url = `${GITHUB_API}/repos/${target.owner}/${target.repo}/contents/${encodeContentPath(target.path)}`
    + `?ref=${encodeURIComponent(target.branch)}`;
  const res = await requestWithRetry(url, {
    method: 'GET',
    headers: githubHeaders(token)
  }, describeGitHubError);

  if (res.status === 404) return null; // first commit of this file
  if (!res.ok) throw describeGitHubError(res);

  let data;
  try {
    data = JSON.parse(res.body);
  } catch (_) {
    throw new Error('无法解析 GitHub 返回的文件信息');
  }
  if (Array.isArray(data)) {
    throw new Error('目标路径是一个目录，请指定到具体文件，例如 data/citations.json');
  }
  return data && data.sha ? data.sha : null;
}

async function putGitHubFile(target, token, payload, sha, message) {
  const url = `${GITHUB_API}/repos/${target.owner}/${target.repo}/contents/${encodeContentPath(target.path)}`;
  const body = {
    message,
    content: utf8ToBase64(JSON.stringify(payload, null, 2) + '\n'),
    branch: target.branch
  };
  if (sha) body.sha = sha;
  return requestWithRetry(url, {
    method: 'PUT',
    headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }, describeGitHubError);
}

async function deliverGitHub(payload, settings, token) {
  if (!token) throw new Error('未填写 GitHub Token');
  const target = normalizeGitHubTarget(settings);
  const message = String(settings.githubCommitMessage || '').trim()
    || DEFAULT_SETTINGS.githubCommitMessage;

  let sha = await getGitHubFileSha(target, token);
  let res = await putGitHubFile(target, token, payload, sha, message);

  // 409 means someone else committed between our GET and PUT; refresh and retry once.
  if (res.status === 409) {
    sha = await getGitHubFileSha(target, token);
    res = await putGitHubFile(target, token, payload, sha, message);
  }
  if (!res.ok) throw describeGitHubError(res);

  let commitSha = '';
  try {
    const parsed = JSON.parse(res.body);
    commitSha = parsed && parsed.commit && parsed.commit.sha ? parsed.commit.sha.slice(0, 7) : '';
  } catch (_) { /* commit info is optional */ }

  const action = sha ? '更新' : '创建';
  return {
    status: res.status,
    attempts: res.attempts,
    detail: `已${action} ${target.owner}/${target.repo}@${target.branch}:${target.path}${commitSha ? ` (${commitSha})` : ''}`
  };
}

function isReportDue(settings, lastSentAt, now) {
  if (!lastSentAt) return true;
  const days = Math.max(1, Number(settings.endpointIntervalDays) || 1);
  return now - Number(lastSentAt) >= days * 24 * 60 * 60 * 1000;
}

function getEndpointMode(settings) {
  return settings.endpointMode === 'github' ? 'github' : 'generic';
}

// Resolve which origin we need permission for, and fail early on bad config.
function resolveEndpointTarget(settings) {
  if (getEndpointMode(settings) === 'github') {
    normalizeGitHubTarget(settings);
    return { mode: 'github', originPattern: GITHUB_ORIGIN_PATTERN };
  }
  const url = normalizeEndpointUrl(settings.endpointUrl);
  return { mode: 'generic', originPattern: originPatternFromUrl(url) };
}

async function hasOriginPermission(originPattern) {
  try {
    return await chrome.permissions.contains({ origins: [originPattern] });
  } catch (_) {
    return false;
  }
}

// Core entry point. `force` bypasses the interval check (manual send / test).
async function maybeReportSnapshot({ reason = 'scheduled', force = false } = {}) {
  const settings = await getSettings();
  if (!settings.endpointEnabled && !force) return { ok: false, skipped: 'disabled' };

  let target;
  try {
    target = resolveEndpointTarget(settings);
  } catch (err) {
    if (force) throw err;
    return { ok: false, skipped: 'no-target' };
  }

  const now = Date.now();
  const { endpointLastSentAt } = await chrome.storage.local.get('endpointLastSentAt');
  if (!force && !isReportDue(settings, endpointLastSentAt, now)) {
    return { ok: false, skipped: 'not-due' };
  }

  if (!(await hasOriginPermission(target.originPattern))) {
    const message = '尚未授权访问目标域名，请在设置页点击“测试”或“立即发送”完成授权';
    await chrome.storage.local.set({
      endpointLastStatus: 'error',
      endpointLastError: message,
      endpointLastAttemptAt: now
    });
    if (force) throw new Error(message);
    return { ok: false, skipped: 'no-permission' };
  }

  const payload = await buildSnapshot();
  try {
    let res;
    if (target.mode === 'github') {
      const { githubToken } = await chrome.storage.local.get('githubToken');
      res = await deliverGitHub(payload, settings, typeof githubToken === 'string' ? githubToken : '');
    } else {
      res = await deliverGeneric(payload, settings, await getEndpointSecret());
    }
    await chrome.storage.local.set({
      endpointLastSentAt: now,
      endpointLastAttemptAt: now,
      endpointLastStatus: 'ok',
      endpointLastError: '',
      endpointLastHttpStatus: res.status,
      endpointLastDetail: res.detail || ''
    });
    console.log('[endpoint] reported (%s/%s) %s', reason, target.mode, res.detail || res.status);
    return { ok: true, status: res.status, attempts: res.attempts, detail: res.detail || '' };
  } catch (err) {
    const message = String(err && err.message || err);
    await chrome.storage.local.set({
      endpointLastAttemptAt: now,
      endpointLastStatus: 'error',
      endpointLastError: message
    });
    console.warn('[endpoint] report failed:', message);
    if (force) throw err;
    return { ok: false, error: message };
  }
}

async function ensureEndpointAlarm() {
  const settings = await getSettings();
  await chrome.alarms.clear(ENDPOINT_CHECK_ALARM);
  if (!settings.endpointEnabled) return;
  chrome.alarms.create(ENDPOINT_CHECK_ALARM, { periodInMinutes: ENDPOINT_CHECK_MINUTES });
}

// ---------- Combined source & incremental deduplication ----------
// crosscheck.js holds the pure logic (parsing, matching, planning, projection).
// This part fetches, paces, persists, projects the CiteBeat combined count back
// into top-level storage, and schedules gentle background batches via alarms.

class CcBlocked extends Error {
  constructor(src, message, url) { super(message); this.src = src; this.url = url || ''; }
}

function ccAvailable() { return typeof CrossCheck !== 'undefined'; }
function ccConfigured(settings) {
  return ccAvailable() && settings.source === 'combined' && !!settings.scholarId && !!settings.semanticScholarId;
}
function ccKey(settings) { return `${settings.scholarId}|${settings.semanticScholarId}`; }
function ccSleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function ccJitter(range) { return range[0] + Math.floor(Math.random() * (range[1] - range[0])); }
function ccFailKey(job) { return `${job.pk}|${job.src}${job.mode === 'detail' ? '|detail' : ''}`; }

// Planning and ticking both read-modify-write the same stored state, so they
// must not interleave.
let ccQueue = Promise.resolve();
function ccExclusive(fn) {
  const run = ccQueue.then(fn, fn);
  ccQueue = run.catch(() => {});
  return run;
}

async function ccLoad(settings) {
  const stored = await chrome.storage.local.get(CC_STORAGE_KEY);
  return CrossCheck.normalizeState(stored[CC_STORAGE_KEY], ccKey(settings));
}
async function ccSave(st) {
  st.summary = CrossCheck.summarize(st, Date.now());
  await chrome.storage.local.set({ [CC_STORAGE_KEY]: st });
}

function ccSlimPapers(papers) {
  const out = {};
  for (const [id, p] of Object.entries(papers || {})) {
    out[id] = { id: p.id || id, title: p.title, citations: p.citations || 0, citesId: p.citesId || '', url: p.url || '' };
  }
  return out;
}

// When is a job allowed to run? Blocks, repeated failures, rolling Scholar
// hourly/daily quotas, and (unless forced) the per-paper incremental cooldown
// all push it into the future.
function ccJobReadyAt(st, job, force) {
  const now = Date.now();
  const f = st.failures[ccFailKey(job)];
  const parked = f && f.n >= CC_MAX_FAILURES ? f.at + CC_FAILURE_PARK_MS : 0;
  const cooldown = force ? 0 : (job.readyAt || 0);
  const quota = (!force && job.src === 'gs') ? CrossCheck.gsQuotaInfo(st, now).readyAt : 0;
  return Math.max(st.blocked[job.src] || 0, parked, cooldown, quota);
}

function ccNoteFailure(st, job, err) {
  const k = ccFailKey(job);
  const prev = st.failures[k] || { n: 0 };
  const msg = String(err && err.message || err).slice(0, 200);
  st.failures[k] = { n: prev.n + 1, at: Date.now(), msg };
  st.lastError = msg;
}

function ccApplyBlock(st, src, reason, url) {
  st.blockStreak[src] = (st.blockStreak[src] || 0) + 1;
  const ms = src === 'gs'
    ? CC_GS_BACKOFF_HOURS[Math.min(st.blockStreak.gs - 1, CC_GS_BACKOFF_HOURS.length - 1)] * 3600 * 1000
    : CC_S2_BACKOFF_MS;
  st.blocked[src] = Date.now() + ms;
  if (reason) st.lastError = String(reason).slice(0, 200);
  if (src === 'gs' && url) st.lastBlockedUrl = String(url);
}

function ccCooldown(st, src, ms) {
  st.blocked[src] = Math.max(st.blocked[src] || 0, Date.now() + ms);
}

function ccClock(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function ccFinalStatus(st) {
  const now = Date.now();
  if (st.paused) return { state: 'paused', at: now };
  const sum = CrossCheck.summarize(st, now);
  if (sum.complete) return { state: 'idle', at: now };
  const jobs = CrossCheck.pendingJobs(st, now);
  if (jobs.length && jobs.every(j => ccJobReadyAt(st, j, false) > now)) {
    const anyBlocked = jobs.some(j => st.blocked[j.src] > now);
    if (anyBlocked && jobs.every(j => st.blocked[j.src] > now)) {
      return { state: 'blocked', at: now };
    }
    const isParked = (j) => {
      const f = st.failures[ccFailKey(j)];
      return !!(f && f.n >= CC_MAX_FAILURES && f.at + CC_FAILURE_PARK_MS > now);
    };
    const coolingOnly = jobs.every(j => !(st.blocked[j.src] > now) && !isParked(j) && (j.readyAt || 0) > now);
    if (coolingOnly) return { state: 'cooling', at: now };
    const quotaAt = CrossCheck.gsQuotaInfo(st, now).readyAt;
    const quotaOnly = quotaAt > now && jobs.every(j =>
      !(st.blocked[j.src] > now) && !isParked(j) && ((j.src === 'gs' && quotaAt > now) || (j.readyAt || 0) > now)
    );
    if (quotaOnly) return { state: 'quota', at: now };
    return { state: anyBlocked ? 'blocked' : 'error', at: now };
  }
  if (jobs.length) return { state: 'running', at: now };
  if (sum.missingLinks) return { state: 'waiting', at: now };
  return { state: 'idle', at: now };
}

// --- fetchers ---
async function ccFetchS2Citations(paperId) {
  const items = [];
  let offset = 0;
  for (let guard = 0; guard < 12; guard++) {
    const url = `https://api.semanticscholar.org/graph/v1/paper/${encodeURIComponent(paperId)}/citations`
      + `?fields=title,year&limit=1000&offset=${offset}`;
    const res = await requestOnce(url, { credentials: 'omit' }, 45000);
    if (res.status === 429) throw new CcBlocked('s2', 'Semantic Scholar 限流（HTTP 429）');
    if (!res.ok) throw new Error(`Semantic Scholar 引用列表 HTTP ${res.status}`);
    let json;
    try { json = JSON.parse(res.body); } catch (_) { throw new Error('Semantic Scholar 返回的不是 JSON'); }
    const page = CrossCheck.parseS2Citations(json);
    items.push(...page.items);
    if (page.next == null || page.next <= offset) break;
    offset = page.next;
  }
  return items;
}

async function ccFetchGsPage(citesId, start, opts) {
  const url = CrossCheck.buildGsPageUrl(citesId, start, opts);
  let res;
  try {
    res = await scholarFetchSameOrigin(url, 30000);
  } catch (err) {
    // A timeout is usually a transient network/proxy hiccup, not a captcha.
    // Let callers cool down briefly without escalating the 2h/6h/24h streak.
    if (/请求超时/.test(String(err && err.message || ''))) throw err;
    // A redirect to the verification page leaves google.com, which the
    // extension has no permission for, so fetch fails outright instead of
    // returning the 429. Offline is the only other plausible cause.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw err;
    throw new CcBlocked('gs', `Scholar 引用列表无法读取，可能被重定向到人机验证页（${err.message}）`, url);
  }
  if (res.status === 429 || res.status === 503) throw new CcBlocked('gs', `Google Scholar 限流（HTTP ${res.status}）`, url);
  const parsed = CrossCheck.parseCitesPage(res.body, start);
  if (parsed.kind === 'blocked') throw new CcBlocked('gs', 'Google Scholar 要求人机验证', url);
  if (!res.ok) throw new Error(`Google Scholar 引用列表 HTTP ${res.status}`);
  return parsed;
}

async function ccFetchGsDetail(gsId, rawUrl) {
  const url = CrossCheck.buildGsDetailUrl(gsId, rawUrl);
  let res;
  try {
    res = await scholarFetchSameOrigin(url, 25000);
  } catch (err) {
    if (/请求超时/.test(String(err && err.message || ''))) throw err;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw err;
    throw new CcBlocked('gs', `Scholar 论文详情页无法读取，可能被重定向到人机验证页（${err.message}）`, url);
  }
  if (res.status === 429 || res.status === 503) throw new CcBlocked('gs', `Google Scholar 限流（HTTP ${res.status}）`, url);
  const parsed = CrossCheck.parseCitationDetail(res.body);
  if (parsed.kind === 'blocked') throw new CcBlocked('gs', 'Google Scholar 要求人机验证', url);
  if (!res.ok) throw new Error(`Google Scholar 论文详情页 HTTP ${res.status}`);
  return parsed;
}

// --- combined source fetch (called by updateCitations) ---
function fetchCombined(settings, opts) {
  return ccExclusive(async () => {
    const now = Date.now();
    const force = !!(opts && opts.crossCheckForce);
    const st = await ccLoad(settings);
    const hasGsCache = !!(st.gsSeen && Object.keys(st.gsSeen).length > 0);
    // Complete backoff silence: never poke Google Scholar's profile page during
    // an active GS backoff/cooldown when we already have cached GS counts.
    const skipGsForBackoff = !force && hasGsCache && st.blocked && st.blocked.gs > now;

    const [gsOutcome, s2Outcome] = await Promise.allSettled([
      skipGsForBackoff ? Promise.resolve({ cached: true, papers: st.gsSeen }) : fetchScholar(settings.scholarId),
      fetchSemanticScholar(settings.semanticScholarId)
    ]);

    let gsPapers = null;
    let s2Papers = null;
    const warnings = [];
    let gsErr = null;
    let s2Err = null;

    if (skipGsForBackoff) {
      gsPapers = st.gsSeen;
      warnings.push(`Google Scholar 正在冷却中（约 ${ccClock(st.blocked.gs)} 后恢复），本次仅更新 Semantic Scholar 并保留 GS 缓存`);
    } else if (gsOutcome.status === 'fulfilled') {
      const fetchedGs = gsOutcome.value.papers;
      const prevGsCount = Object.keys(st.gsSeen || {}).length;
      const newGsCount = Object.keys(fetchedGs || {}).length;
      if (prevGsCount >= PAPER_COUNT_DROP_MIN && newGsCount > 0 && newGsCount < prevGsCount * PAPER_COUNT_DROP_RATIO) {
        gsPapers = st.gsSeen;
        warnings.push(`Google Scholar 本次只抓到 ${newGsCount}/${prevGsCount} 篇论文（已保留上次缓存）`);
      } else {
        gsPapers = fetchedGs;
        st.gsSeen = ccSlimPapers(gsPapers);
        st.gsSeenAt = now;
        if (force) {
          st.blocked.gs = 0;
          st.blockStreak.gs = 0;
        }
      }
    } else {
      gsErr = gsOutcome.reason;
      const msg = String(gsErr && gsErr.message || gsErr);
      if (/人机验证|HTTP 429|HTTP 503/i.test(msg)) ccApplyBlock(st, 'gs', msg);
      else ccCooldown(st, 'gs', CC_GS_ODD_PAGE_COOLDOWN_MS);
      if (hasGsCache) {
        gsPapers = st.gsSeen;
        warnings.push(`Google Scholar 暂时无法读取（已保留上次缓存）：${msg}`);
      }
    }

    if (s2Outcome.status === 'fulfilled') {
      const fetchedS2 = s2Outcome.value.papers;
      const prevS2Count = Object.keys(st.s2Seen || {}).length;
      const newS2Count = Object.keys(fetchedS2 || {}).length;
      if (prevS2Count >= PAPER_COUNT_DROP_MIN && newS2Count > 0 && newS2Count < prevS2Count * PAPER_COUNT_DROP_RATIO) {
        s2Papers = st.s2Seen;
        warnings.push(`Semantic Scholar 本次只抓到 ${newS2Count}/${prevS2Count} 篇论文（已保留上次缓存）`);
      } else {
        s2Papers = fetchedS2;
        st.s2Seen = ccSlimPapers(s2Papers);
        st.s2SeenAt = now;
      }
    } else {
      s2Err = s2Outcome.reason;
      const msg = String(s2Err && s2Err.message || s2Err);
      if (/HTTP 429/i.test(msg)) ccApplyBlock(st, 's2');
      if (st.s2Seen && Object.keys(st.s2Seen).length > 0) {
        s2Papers = st.s2Seen;
        warnings.push(`Semantic Scholar 暂时无法读取（已保留上次缓存）：${msg}`);
      }
    }

    if (!gsPapers || !s2Papers) {
      const errs = [];
      if (!gsPapers && gsErr) errs.push(`Google Scholar：${gsErr.message || gsErr}`);
      if (!s2Papers && s2Err) errs.push(`Semantic Scholar：${s2Err.message || s2Err}`);
      st.lastError = errs.join('；');
      st.status = ccFinalStatus(st);
      await ccSave(st);
      throw new Error(st.lastError || '无法同时读取两个引用来源');
    }

    const pairs = CrossCheck.pairPapers(gsPapers, s2Papers, st.gsAliases);
    CrossCheck.reconcile(st, CrossCheck.buildTargets(pairs, st.targets), now);
    st.lastError = warnings.join('；');
    st.status = ccFinalStatus(st);
    await ccSave(st);
    await ccScheduleNext(st);

    const snap = CrossCheck.buildCombinedSnapshot(st, now);
    return {
      total: snap.total,
      papers: snap.papers,
      metrics: {
        hIndex: computeHIndex(snap.papers),
        i10Index: computeI10Index(snap.papers),
        hIndexSource: 'computed',
        i10IndexSource: 'computed'
      },
      partialWarning: warnings.join('；'),
      calibrated: snap.summary.calibrated,
      needTick: !st.paused && CrossCheck.pendingJobs(st, now).length > 0
    };
  });
}

// Remove stale standalone S2-only baseline entries once those S2 versions have
// been absorbed into a multi-version GS paper (either via exact title match or
// view_citation merged-version aliases), preventing spurious "removed" drops.
function pruneAbsorbedBaseline(baselinePapers, currentPapers) {
  if (!baselinePapers || !currentPapers) return null;
  let next = null;
  for (const [pk, cur] of Object.entries(currentPapers)) {
    const ids = Array.isArray(cur && cur.mergedS2Ids) ? cur.mergedS2Ids : [];
    for (const sid of ids) {
      const oldKey = 's:' + sid;
      if (oldKey !== pk && (next ? next[oldKey] : baselinePapers[oldKey])) {
        if (!next) next = { ...baselinePapers };
        delete next[oldKey];
      }
    }
  }
  return next;
}

// Project updated combined counts into top-level CiteBeat storage after a
// background batch finishes calibrating or incrementally verifying papers.
async function syncCombinedProjection(settings, st) {
  const active = await getSettings();
  if (!ccConfigured(active) || ccKey(active) !== st.key) return;
  const now = Date.now();
  const snap = CrossCheck.buildCombinedSnapshot(st, now);
  const paperCount = Object.keys(snap.papers).length;
  if (paperCount === 0) return;

  const trackingKey = getTrackingKey(active);
  const prev = await chrome.storage.local.get([
    'currentPapers',
    'currentPapersKey',
    'baselinePapers',
    'baselineKey',
    'baselineAt',
    'citationHistory',
    'citations'
  ]);
  const keyChanged = !!(prev.currentPapersKey && prev.currentPapersKey !== trackingKey);

  const patch = {
    citations: snap.total,
    currentPapers: snap.papers,
    currentPapersKey: trackingKey,
    metrics: {
      citations: snap.totalNum,
      hIndex: computeHIndex(snap.papers),
      i10Index: computeI10Index(snap.papers),
      hIndexSource: 'computed',
      i10IndexSource: 'computed',
      paperCount,
      trackingKey,
      updatedAt: now
    }
  };

  if (keyChanged || !prev.baselinePapers || !prev.baselineAt || prev.baselineKey !== trackingKey) {
    patch.baselinePapers = snap.papers;
    patch.baselineAt = now;
    patch.baselineKey = trackingKey;
  } else if (prev.baselineKey === trackingKey && prev.baselinePapers) {
    // Initial calibration & automatic merged-version guard:
    //   1. Remove any absorbed S2-only baseline entry (whether 1 or N S2
    //      versions folded into a GS paper) so no fake negative drop appears.
    //   2. When a paper moves from its initial max(GS, S2) lower bound to its
    //      first deduplicated union, lift its unverified baseline by the
    //      discovered historical overlap.
    const pruned = pruneAbsorbedBaseline(prev.baselinePapers, snap.papers);
    const nextBaseline = pruned || { ...prev.baselinePapers };
    let baselineChanged = !!pruned;
    for (const [pk, cur] of Object.entries(snap.papers)) {
      const base = nextBaseline[pk];
      if (base && !base.verified && cur.calibrated) {
        const maxUpstream = Math.max(cur.gsCitations || 0, cur.s2Citations || 0);
        const lift = Math.max(0, (cur.citations || 0) - maxUpstream);
        nextBaseline[pk] = {
          ...base,
          citations: (base.citations || 0) + lift,
          verified: true,
          calibrated: true
        };
        baselineChanged = true;
      }
    }
    if (baselineChanged) patch.baselinePapers = nextBaseline;
  }

  // Keep trend history clean: refine the initial uncalibrated cold-start point
  // in place until calibration completes; once calibrated, append normally.
  const history = Array.isArray(prev.citationHistory) ? prev.citationHistory : [];
  const last = history[history.length - 1];
  if (last && last.trackingKey === trackingKey && last.calibrated === false) {
    const updated = history.slice();
    const prevForKey = updated.slice(0, -1).reverse().find(h => h && h.trackingKey === trackingKey);
    const prevTotal = prevForKey && Number.isFinite(prevForKey.total) ? prevForKey.total : null;
    updated[updated.length - 1] = {
      ...last,
      ts: now,
      total: snap.totalNum,
      paperCount,
      calibrated: !!snap.summary.calibrated,
      deltaFromPrevious: prevTotal == null ? null : snap.totalNum - prevTotal
    };
    patch.citationHistory = updated;
  } else {
    const changesSincePrevious = prev.currentPapers && prev.currentPapersKey === trackingKey
      ? computePaperChanges(snap.papers, prev.currentPapers)
      : null;
    const nextHistory = maybeAppendHistory(history, {
      ts: now,
      total: snap.totalNum,
      source: settings.source,
      authorId: getActiveAuthorId(settings),
      trackingKey,
      paperCount,
      calibrated: !!snap.summary.calibrated,
      changesSincePrevious
    });
    if (nextHistory.changed) patch.citationHistory = nextHistory.items;
  }

  await chrome.storage.local.set(patch);
  chrome.action.setBadgeBackgroundColor({ color: '#1e4fc2' });
  chrome.action.setBadgeText({ text: trimBadge(snap.total) });
}

async function ccScheduleNext(st) {
  if (st.paused) { await chrome.alarms.clear(CC_ALARM); return; }
  const now = Date.now();
  const jobs = CrossCheck.pendingJobs(st, now);
  if (!jobs.length) { await chrome.alarms.clear(CC_ALARM); return; }
  const gsGap = ccJitter(CC_GS_TICK_GAP_MS);
  let when = Infinity;
  for (const j of jobs) {
    const gap = j.src === 's2' ? CC_S2_TICK_GAP_MS : gsGap;
    when = Math.min(when, Math.max(ccJobReadyAt(st, j, false), now + gap));
  }
  chrome.alarms.create(CC_ALARM, { when });
}

// --- doing the work ---
async function ccRunS2Job(st, job) {
  try {
    const s2Side = st.targets[job.pk] && st.targets[job.pk].s2;
    if (!s2Side) return false;
    const sources = Array.isArray(s2Side.items) && s2Side.items.length
      ? s2Side.items
      : [{ id: s2Side.id, count: s2Side.count }];
    const items = [];
    for (const srcItem of sources) {
      if (!srcItem || !srcItem.id || !(srcItem.count > 0)) continue;
      const part = await ccFetchS2Citations(srcItem.id);
      items.push(...part);
      if (sources.length > 1) await ccSleep(CC_S2_DELAY_MS);
    }
    CrossCheck.applyList(st, job.pk, 's2', items, job.count, Date.now(), { sig: s2Side.sig || '' });
    delete st.failures[ccFailKey(job)];
    st.blockStreak.s2 = 0;
    await ccSave(st);
    await ccSleep(CC_S2_DELAY_MS);
    return true;
  } catch (err) {
    // A block sets st.blocked.s2, which keeps every later S2 job from running.
    if (err instanceof CcBlocked) ccApplyBlock(st, 's2', err.message);
    else ccNoteFailure(st, job, err);
    return false;
  }
}

// Fetch a GS paper's view_citation detail page to discover merged version
// titles (e.g. MM-InstructEval + MM-BigBench), cache them permanently in
// st.gsAliases, and immediately re-pair so duplicate S2 versions fold in.
async function ccRunGsDetailJob(st, job, budget) {
  if (budget <= 0) return { budget: 0, progressed: false };
  if (budget < CC_GS_PAGES_PER_TICK) await ccSleep(ccJitter(CC_GS_PAGE_DELAY_MS));
  budget--;
  CrossCheck.recordGsRequest(st, Date.now());

  let parsed;
  try {
    parsed = await ccFetchGsDetail(job.gsId, job.url);
  } catch (err) {
    if (err instanceof CcBlocked) ccApplyBlock(st, 'gs', err.message, err.url);
    else {
      ccNoteFailure(st, job, err);
      if (/请求超时/.test(String(err && err.message || ''))) ccCooldown(st, 'gs', CC_GS_ODD_PAGE_COOLDOWN_MS);
    }
    return { budget: 0, progressed: false };
  }
  if (parsed.kind === 'unknown') {
    ccNoteFailure(st, job, new Error('Google Scholar 论文详情页结构无法识别'));
    ccCooldown(st, 'gs', CC_GS_ODD_PAGE_COOLDOWN_MS);
    return { budget: 0, progressed: false };
  }

  const now = Date.now();
  if (!st.gsAliases || typeof st.gsAliases !== 'object') st.gsAliases = {};
  st.gsAliases[job.gsId] = { citesId: job.citesId, titles: parsed.titles, at: now };
  delete st.failures[ccFailKey(job)];
  st.blockStreak.gs = 0;

  if (st.gsSeen && st.s2Seen) {
    const pairs = CrossCheck.pairPapers(st.gsSeen, st.s2Seen, st.gsAliases);
    CrossCheck.reconcile(st, CrossCheck.buildTargets(pairs, st.targets), now);
  }
  await ccSave(st);
  return { budget, progressed: true };
}

// Where the next page of a Scholar list starts, or null when it has ended.
function ccNextStart(page, cur) {
  if (page.items.length === 0) return null;
  let next = page.nextStart;
  if (next == null && cur.total != null) {
    // No pager link was found; fall back to counting what was served.
    const advanced = cur.start + page.items.length;
    if (advanced < Math.min(cur.total, CrossCheck.GS_RESULT_CAP)) next = advanced;
  }
  if (next == null || next <= cur.start || next >= CrossCheck.GS_RESULT_CAP) return null;
  return next;
}

// Incremental date-sorted (scisbd=1) Scholar fetch: pulls only recent additions
// and stops as soon as the delta is found or consecutive known works appear.
// Uses its own `st.incCursor` so an incremental check on one paper never wipes
// an in-progress multi-day full scan (`st.cursor`) on a high-citation paper.
async function ccRunGsIncrementalJob(st, job, budget) {
  const citesId = st.targets[job.pk].gs.citesId;
  let cur = st.incCursor;
  if (!(cur && cur.pk === job.pk && cur.mode === 'incremental' && cur.citesId === citesId)) {
    cur = {
      pk: job.pk,
      mode: 'incremental',
      count: job.count,
      delta: job.delta,
      citesId,
      start: 0,
      added: [],
      consecutiveKnown: 0,
      pagesFetched: 0
    };
  }
  const seenNew = new Set((cur.added || []).map(i => CrossCheck.citeKey(i.title)));
  while (budget > 0) {
    if (budget < CC_GS_PAGES_PER_TICK) await ccSleep(ccJitter(CC_GS_PAGE_DELAY_MS));
    budget--;
    CrossCheck.recordGsRequest(st, Date.now());

    let page;
    try {
      page = await ccFetchGsPage(citesId, cur.start, { sortByDate: true });
    } catch (err) {
      st.incCursor = cur;
      if (err instanceof CcBlocked) ccApplyBlock(st, 'gs', err.message, err.url);
      else {
        ccNoteFailure(st, job, err);
        if (/请求超时/.test(String(err && err.message || ''))) ccCooldown(st, 'gs', CC_GS_ODD_PAGE_COOLDOWN_MS);
      }
      return { budget: 0, progressed: false };
    }
    if (page.kind === 'unknown') {
      st.incCursor = cur;
      ccNoteFailure(st, job, new Error('Google Scholar 返回了无法识别的页面（页面结构可能已变化）'));
      ccCooldown(st, 'gs', CC_GS_ODD_PAGE_COOLDOWN_MS);
      return { budget: 0, progressed: false };
    }

    if (page.kind === 'empty') {
      // No hits within scisbd=1's recent window; settle with whatever was found.
      CrossCheck.mergeIncremental(st, job.pk, 'gs', cur.added, job.count, Date.now());
      st.incCursor = null;
      delete st.failures[ccFailKey(job)];
      st.blockStreak.gs = 0;
      await ccSave(st);
      return { budget, progressed: true };
    }

    const step = CrossCheck.stepGsIncremental(st.papers[job.pk], page.items, job.delta, {
      seenNew,
      added: cur.added,
      consecutiveKnown: cur.consecutiveKnown,
      pagesFetched: cur.pagesFetched
    });
    cur.added = step.added;
    cur.consecutiveKnown = step.consecutiveKnown;
    cur.pagesFetched = step.pagesFetched;

    const next = step.stop ? null : ccNextStart(page, { start: cur.start, total: page.total });
    if (next != null) {
      cur.start = next;
      st.incCursor = cur;
      await ccSave(st);
      continue;
    }

    CrossCheck.mergeIncremental(st, job.pk, 'gs', cur.added, job.count, Date.now());
    st.incCursor = null;
    delete st.failures[ccFailKey(job)];
    st.blockStreak.gs = 0;
    await ccSave(st);
    return { budget, progressed: true };
  }
  st.incCursor = cur;
  await ccSave(st);
  return { budget: 0, progressed: false };
}

// Fetch as many pages of one Scholar list as the budget allows, remembering
// where it stopped. Returns { budget, progressed }; every failure path returns
// budget: 0 after setting a block, cooldown or failure count.
async function ccRunGsJob(st, job, budget) {
  if (job.mode === 'detail') return ccRunGsDetailJob(st, job, budget);
  if (job.mode === 'incremental') return ccRunGsIncrementalJob(st, job, budget);

  const citesId = st.targets[job.pk].gs.citesId;
  let cur = st.cursor;
  // Do NOT require cur.count === job.count: a high-citation paper takes days to
  // scan and will gain +1/+2 citations mid-scan. Finish from the saved offset,
  // record `startCount` as the baseline count, and let the next scisbd=1
  // incremental pass sweep up any citations that arrived during the scan.
  if (!(cur && cur.pk === job.pk && cur.mode === 'full' && cur.citesId === citesId)) {
    cur = { pk: job.pk, mode: 'full', startCount: job.count, count: job.count, citesId, start: 0, total: null, items: [] };
  } else if (!Number.isFinite(cur.startCount)) {
    cur.startCount = cur.count || job.count;
  }
  while (budget > 0) {
    // The alarm already spaces batches apart; only pause between pages of one batch.
    if (budget < CC_GS_PAGES_PER_TICK) await ccSleep(ccJitter(CC_GS_PAGE_DELAY_MS));
    budget--;
    CrossCheck.recordGsRequest(st, Date.now());

    let page;
    try {
      page = await ccFetchGsPage(citesId, cur.start);
    } catch (err) {
      st.cursor = cur;
      if (err instanceof CcBlocked) ccApplyBlock(st, 'gs', err.message, err.url);
      else {
        ccNoteFailure(st, job, err);
        if (/请求超时/.test(String(err && err.message || ''))) ccCooldown(st, 'gs', CC_GS_ODD_PAGE_COOLDOWN_MS);
      }
      return { budget: 0, progressed: false };
    }
    if (page.kind === 'unknown') {
      st.cursor = cur;
      ccNoteFailure(st, job, new Error('Google Scholar 返回了无法识别的页面（页面结构可能已变化）'));
      ccCooldown(st, 'gs', CC_GS_ODD_PAGE_COOLDOWN_MS);
      return { budget: 0, progressed: false };
    }

    let fresh = [];
    if (page.kind === 'results') {
      const seen = new Set(cur.items.map(i => CrossCheck.citeKey(i.title)));
      fresh = page.items.filter(i => !seen.has(CrossCheck.citeKey(i.title)));
      cur.items.push(...fresh.map(i => ({ title: i.title, year: i.year, url: i.url || '' })));
      if (cur.total == null) cur.total = page.total;
    }
    // A page that adds nothing new means the list has ended (or is repeating).
    const next = fresh.length ? ccNextStart(page, cur) : null;
    if (next != null) {
      cur.start = next;
      st.cursor = cur;
      await ccSave(st);
      continue;
    }

    if (cur.items.length === 0) {
      st.cursor = null;
      ccNoteFailure(st, job, new Error('Google Scholar 返回了空的引用列表'));
      ccCooldown(st, 'gs', CC_GS_ODD_PAGE_COOLDOWN_MS);
      return { budget: 0, progressed: false };
    }
    const settledCount = cur.startCount <= job.count ? cur.startCount : job.count;
    CrossCheck.applyList(st, job.pk, 'gs', cur.items, settledCount, Date.now(), { full: true });
    st.cursor = null;
    delete st.failures[ccFailKey(job)];
    st.blockStreak.gs = 0;
    await ccSave(st);
    return { budget, progressed: true };
  }
  st.cursor = cur;
  await ccSave(st);
  return { budget: 0, progressed: false };
}

function ccTick(opts) {
  return ccExclusive(async () => {
    const force = !!(opts && opts.force);
    const settings = await getSettings();
    if (!ccConfigured(settings)) { await chrome.alarms.clear(CC_ALARM); return; }
    const st = await ccLoad(settings);
    if (st.paused) {
      st.status = ccFinalStatus(st);
      await ccSave(st);
      await chrome.alarms.clear(CC_ALARM);
      return;
    }
    const t0 = Date.now();
    const pendingNow = CrossCheck.pendingJobs(st, t0);
    const hasReadyS2 = pendingNow.some(j => j.src === 's2' && ccJobReadyAt(st, j, force) <= t0);
    const minGap = hasReadyS2 ? CC_S2_TICK_GAP_MS : CC_GS_TICK_GAP_MS[0];
    // Several triggers (alarm, refresh, button) can land together; one batch per gap.
    if (!force && t0 - (st.lastTickAt || 0) < minGap - 5000) { await ccScheduleNext(st); return; }
    if (force) { st.blocked = { gs: 0, s2: 0 }; st.failures = {}; }
    st.lastTickAt = t0;

    let progressed = false;

    // Phase 1: run cheap Semantic Scholar API jobs first so Strategy 3
    // (s2Only === 0) can immediately skip unnecessary Scholar fetches.
    let s2Budget = CC_S2_JOBS_PER_TICK;
    for (const job of CrossCheck.pendingJobs(st, Date.now())) {
      if (job.src !== 's2' || s2Budget <= 0) continue;
      if (ccJobReadyAt(st, job, force) > Date.now()) continue;
      s2Budget--;
      if (await ccRunS2Job(st, job)) progressed = true;
    }

    // Phase 2: re-evaluate pending jobs now that S2 lists are fresh, then spend
    // the small Scholar page budget (detail alias checks run first, then
    // incremental scisbd=1, then full baseline).
    let gsBudget = CC_GS_PAGES_PER_TICK;
    const gsAttempted = new Set();
    let detailMerged = false;
    while (gsBudget > 0) {
      const now = Date.now();
      const nextGs = CrossCheck.pendingJobs(st, now).find(j =>
        j.src === 'gs' && !gsAttempted.has(`${j.mode}:${j.pk}`) && ccJobReadyAt(st, j, force) <= now
      );
      if (!nextGs) break;
      gsAttempted.add(`${nextGs.mode}:${nextGs.pk}`);
      const res = await ccRunGsJob(st, nextGs, gsBudget);
      gsBudget = res.budget;
      if (res.progressed) {
        progressed = true;
        if (nextGs.mode === 'detail') detailMerged = true;
      }
    }

    // If a detail check folded an unmatched S2 version into a GS paper, pull
    // its free S2 citing list in the same tick while budget remains.
    if (detailMerged && s2Budget > 0) {
      for (const job of CrossCheck.pendingJobs(st, Date.now())) {
        if (job.src !== 's2' || s2Budget <= 0) continue;
        if (ccJobReadyAt(st, job, force) > Date.now()) continue;
        s2Budget--;
        if (await ccRunS2Job(st, job)) progressed = true;
      }
    }

    st.status = ccFinalStatus(st);
    await ccSave(st);
    if (progressed) await syncCombinedProjection(settings, st);
    await ccScheduleNext(st);
  });
}

async function restoreBadgeFromStorage() {
  const { citations, lastError } = await chrome.storage.local.get(['citations', 'lastError']);
  if (citations) {
    chrome.action.setBadgeBackgroundColor({ color: '#1e4fc2' });
    chrome.action.setBadgeText({ text: trimBadge(citations) });
  } else if (lastError) {
    chrome.action.setBadgeBackgroundColor({ color: '#b00020' });
    chrome.action.setBadgeText({ text: 'ERR' });
  }
}

async function ccBoot() {
  if (!ccAvailable()) return;
  const settings = await getSettings();
  if (!ccConfigured(settings)) return;
  const stored = await chrome.storage.local.get(CC_STORAGE_KEY);
  const raw = stored[CC_STORAGE_KEY];
  const st = CrossCheck.normalizeState(raw, ccKey(settings));
  const needsPersist = raw && (raw.version !== st.version || !raw.summary || !Number.isFinite(raw.summary.totalGsCount));
  if (needsPersist) {
    st.status = ccFinalStatus(st);
    await ccSave(st);
    if (st.summary && st.summary.papers > 0) {
      await syncCombinedProjection(settings, st);
    }
  }
  await ccScheduleNext(st);
}

// ---------- Delayed first run ----------
let lastUpdateCompletedAt = 0;

async function shouldSkipBootRefresh(now = Date.now()) {
  const settings = await getSettings();
  const trackingKey = getTrackingKey(settings);
  if (!trackingKey) return false;
  const { lastUpdatedAt, currentPapersKey } = await chrome.storage.local.get(['lastUpdatedAt', 'currentPapersKey']);
  return currentPapersKey === trackingKey
    && Number.isFinite(Number(lastUpdatedAt))
    && Number(lastUpdatedAt) > 0
    && (now - Number(lastUpdatedAt)) < BOOT_REFRESH_SKIP_MS;
}

async function delayedUpdateWithRetry() {
  const scheduledAt = Date.now();
  await new Promise(r => setTimeout(r, 5000));
  if (lastUpdateCompletedAt >= scheduledAt) return;
  if (await shouldSkipBootRefresh()) return;
  const ok = await updateCitations();
  if (!ok && lastUpdateCompletedAt < scheduledAt) {
    await new Promise(r => setTimeout(r, 15000));
    if (lastUpdateCompletedAt < scheduledAt && !(await shouldSkipBootRefresh())) {
      await updateCitations();
    }
  }
}

async function ensureAlarm() {
  const settings = await getSettings();
  const period = Math.max(1, Number(settings.periodMinutes) || 30);
  await chrome.alarms.clear('periodicUpdate');
  chrome.alarms.create('periodicUpdate', { periodInMinutes: period });
}

// ---------- Event listeners ----------
chrome.runtime.onInstalled.addListener(async (details) => {
  await ensureStorageSchema();
  await restoreBadgeFromStorage();
  await ensureAlarm();
  await ensureEndpointAlarm();
  await ccBoot();
  // First-time install with no ID: open options page so user can configure.
  if (details && details.reason === 'install') {
    const s = await getSettings();
    if (!s.scholarId && !s.semanticScholarId && !s.openAlexIds && !s.openAlexOrcid) {
      chrome.action.setBadgeBackgroundColor({ color: '#b00020' });
      chrome.action.setBadgeText({ text: 'SET' });
      try { chrome.runtime.openOptionsPage(); } catch (_) {}
      return;
    }
  }
  delayedUpdateWithRetry();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureStorageSchema();
  await restoreBadgeFromStorage();
  await ensureAlarm();
  await ensureEndpointAlarm();
  await ccBoot();
  delayedUpdateWithRetry();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'periodicUpdate') updateCitations();
  if (alarm.name === CC_ALARM && ccAvailable()) {
    ccTick().catch(err => console.warn('[crosscheck] tick failed:', err));
  }
  if (alarm.name === ENDPOINT_CHECK_ALARM) {
    maybeReportSnapshot({ reason: 'alarm' }).catch(err => {
      console.warn('[endpoint] alarm report failed:', err);
    });
  }
});

// Only the identity of the data source warrants a fresh fetch. Editing the
// refresh interval or the reporting target must not hit Scholar, which answers
// with a captcha page once it gets suspicious about request volume.
const FETCH_SETTING_KEYS = ['source', 'scholarId', 'semanticScholarId', 'openAlexIds', 'openAlexOrcid'];
function fetchSourceChanged(change) {
  const before = (change && change.oldValue) || {};
  const after = (change && change.newValue) || {};
  return FETCH_SETTING_KEYS.some(k => before[k] !== after[k]);
}

// React to settings changes: re-arm the alarms, and re-sync only when the
// data source itself changed.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (changes.settings) {
    await ensureAlarm();
    await ensureEndpointAlarm();
    const after = changes.settings.newValue || {};
    if (after.source !== 'combined') {
      await chrome.alarms.clear(CC_ALARM);
    }
    if (changes.restoreInProgress) return;
    const before = changes.settings.oldValue || {};
    if (!fetchSourceChanged(changes.settings) && after.source === 'openalex'
        && after.endpointIncludeCitedBy && !before.endpointIncludeCitedBy) {
      // Reports now want citing lists: fetch them from OpenAlex without
      // refreshing anything else.
      const { currentPapers, currentPapersKey } = await chrome.storage.local.get(['currentPapers', 'currentPapersKey']);
      if (currentPapers && currentPapersKey === getTrackingKey(after)) {
        oaSyncCitingLists(after, currentPapers).catch(err => console.warn('[openalex] citing lists failed:', err));
      }
    }
    if (fetchSourceChanged(changes.settings)) {
      if (after.source === 'combined' && ccConfigured(after)) {
        // Immediately upgrade & project any cached crossCheck targets so the
        // popup and badge reflect the combined count before network returns.
        const st = await ccLoad(after);
        if (st.summary && st.summary.papers > 0) {
          st.status = ccFinalStatus(st);
          await ccSave(st);
          await syncCombinedProjection(after, st);
        }
      }
      updateCitations();
    }
  }
});

// Messages from popup / options.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.type === 'refresh') {
        const ok = await updateCitations();
        sendResponse({ ok });
      } else if (msg?.type === 'resetBaseline') {
        await ensureStorageSchema();
        const settings = await getSettings();
        const { currentPapers, currentPapersKey } = await getState();
        const trackingKey = getTrackingKey(settings);
        if (currentPapersKey !== trackingKey) {
          sendResponse({ ok: false, error: '请先成功刷新当前作者数据后再开始新周期' });
          return;
        }
        if (!currentPapers || Object.keys(currentPapers).length === 0) {
          sendResponse({ ok: false, error: '当前没有可用的论文明细，请先刷新成功后再开始新周期' });
          return;
        }
        const now = Date.now();
        await chrome.storage.local.set({
          baselinePapers: currentPapers,
          baselineAt: now,
          baselineKey: trackingKey,
          lastBaselineReset: { ts: now, reason: 'manual' }
        });
        sendResponse({ ok: true });
      } else if (msg?.type === 'previewSnapshot') {
        const snapshot = await buildSnapshot();
        sendResponse({ ok: true, snapshot });
      } else if (msg?.type === 'sendSnapshot') {
        const res = await maybeReportSnapshot({ reason: msg.reason || 'manual', force: true });
        sendResponse({ ok: true, ...res });
      } else if (msg?.type === 'crossCheckRun') {
        const settings = await getSettings();
        if (!ccConfigured(settings)) {
          sendResponse({ ok: false, error: '请先选择“CiteBeat 综合”来源，并填写两个作者 ID' });
          return;
        }
        const stNow = await ccLoad(settings);
        if (stNow.paused) {
          sendResponse({ ok: false, error: '后台校准已暂停，请先点“恢复后台校准”' });
          return;
        }
        // Refresh first so the plan is built from current counts. If the
        // refresh itself fails (say Scholar is blocking), still work from the
        // last known plan rather than doing nothing.
        const ok = await updateCitations({ crossCheckForce: true });
        if (!ok) ccTick({ force: true }).catch(err => console.warn('[crosscheck] run failed:', err));
        sendResponse({ ok });
      } else if (msg?.type === 'crossCheckTogglePause') {
        const settings = await getSettings();
        if (!ccConfigured(settings)) {
          sendResponse({ ok: false, error: '请先选择“CiteBeat 综合”来源，并填写两个作者 ID' });
          return;
        }
        let nextPaused = false;
        await ccExclusive(async () => {
          const st = await ccLoad(settings);
          st.paused = !st.paused;
          nextPaused = st.paused;
          st.status = ccFinalStatus(st);
          await ccSave(st);
          await ccScheduleNext(st);
        });
        sendResponse({ ok: true, paused: nextPaused });
      } else if (msg?.type === 'crossCheckReset') {
        const settings = await getSettings();
        if (!ccConfigured(settings)) {
          sendResponse({ ok: false, error: '请先选择“CiteBeat 综合”来源，并填写两个作者 ID' });
          return;
        }
        await ccExclusive(async () => {
          const st = await ccLoad(settings);
          st.papers = {};
          st.gsAliases = {};
          st.cursor = null;
          st.incCursor = null;
          st.paused = false;
          st.blocked = { gs: 0, s2: 0 };
          st.blockStreak = { gs: 0, s2: 0 };
          st.failures = {};
          st.lastError = '';
          st.status = { state: 'running', at: Date.now() };
          await ccSave(st);
        });
        const ok = await updateCitations({ crossCheckForce: true });
        if (!ok) ccTick({ force: true }).catch(err => console.warn('[crosscheck] reset failed:', err));
        sendResponse({ ok });
      } else {
        sendResponse({ ok: false, error: 'unknown message' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e && e.message || e) });
    }
  })();
  return true; // keep channel open for async sendResponse
});
