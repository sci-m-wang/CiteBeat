const DEFAULTS = {
  source: 'scholar',
  scholarId: '',
  semanticScholarId: '',
  openAlexIds: '',
  openAlexOrcid: '',
  openAlexMailto: '',
  periodMinutes: 30,
  baselineMode: 'manual',
  baselineIntervalDays: 10,
  endpointEnabled: false,
  endpointMode: 'generic',
  endpointUrl: '',
  endpointIntervalDays: 1,
  endpointAuthType: 'none',
  endpointIncludeCitedBy: false,
  githubOwner: '',
  githubRepo: '',
  githubBranch: 'main',
  githubPath: 'data/citations.json',
  githubCommitMessage: 'chore(citebeat): update citation snapshot'
};

const GITHUB_ORIGIN_PATTERN = 'https://api.github.com/*';
const SOURCES = ['scholar', 'semanticscholar', 'openalex', 'combined'];

const BACKUP_VERSION = 1;
const STORAGE_SCHEMA_VERSION = 2;
const HISTORY_LIMIT = 1000;
// NOTE: `endpointSecret` and `githubToken` are deliberately NOT part of the
// backup payload — they are credentials and must never leave the machine.
const BACKUP_DATA_KEYS = [
  'settings',
  'citations',
  'metrics',
  'currentPapers',
  'currentPapersKey',
  'baselinePapers',
  'baselineAt',
  'baselineKey',
  'lastBaselineReset',
  'citationHistory',
  'crossCheck',
  'lastUpdatedAt'
];

const $ = (id) => document.getElementById(id);

async function load() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULTS, ...(settings || {}) };
  const baselineMode = ['manual', 'weekly', 'monthly', 'interval'].includes(s.baselineMode)
    ? s.baselineMode
    : 'manual';
  const source = SOURCES.includes(s.source)
    ? s.source
    : 'scholar';
  document.querySelectorAll('input[name=source]').forEach(el => {
    el.checked = (el.value === source);
  });
  $('scholarId').value = s.scholarId || '';
  $('semanticScholarId').value = s.semanticScholarId || '';
  $('openAlexIds').value = String(s.openAlexIds || '').split(',').filter(Boolean).join(', ');
  $('openAlexOrcid').value = s.openAlexOrcid || '';
  $('openAlexMailto').value = s.openAlexMailto || '';
  $('periodMinutes').value = s.periodMinutes || 30;
  document.querySelectorAll('input[name=baselineMode]').forEach(el => {
    el.checked = (el.value === baselineMode);
  });
  $('baselineIntervalDays').value = s.baselineIntervalDays || 10;
  updateBaselineIntervalVisibility();
  updateCombinedPanelVisibility();

  $('endpointEnabled').checked = !!s.endpointEnabled;
  $('endpointIncludeCitedBy').checked = !!s.endpointIncludeCitedBy;
  await renderCrossCheckStatus();
  const endpointMode = s.endpointMode === 'github' ? 'github' : 'generic';
  document.querySelectorAll('input[name=endpointMode]').forEach(el => {
    el.checked = (el.value === endpointMode);
  });
  $('endpointUrl').value = s.endpointUrl || '';
  $('endpointIntervalDays').value = s.endpointIntervalDays || 1;
  $('endpointAuthType').value = ['none', 'bearer'].includes(s.endpointAuthType)
    ? s.endpointAuthType
    : 'none';
  $('githubOwner').value = s.githubOwner || '';
  $('githubRepo').value = s.githubRepo || '';
  $('githubBranch').value = s.githubBranch || 'main';
  $('githubPath').value = s.githubPath || 'data/citations.json';
  $('githubCommitMessage').value = s.githubCommitMessage || DEFAULTS.githubCommitMessage;
  // Never echo stored credentials back into the DOM; blank means "keep current".
  $('endpointSecret').value = '';
  $('githubToken').value = '';
  updateEndpointModeVisibility();
  updateEndpointSecretVisibility();
  await renderEndpointStatus();

  // Show welcome banner if nothing configured yet.
  if (!s.scholarId && !s.semanticScholarId && !s.openAlexIds && !s.openAlexOrcid) {
    $('welcome').classList.add('show');
  }
}

function setEndpointStatus(msg, kind = '') {
  const el = $('endpointStatus');
  el.textContent = msg;
  el.className = 'hint' + (kind ? ' ' + kind : '');
}

function fmtTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return new Date(n).toLocaleString();
}

async function renderEndpointStatus() {
  const stored = await chrome.storage.local.get([
    'endpointLastSentAt',
    'endpointLastAttemptAt',
    'endpointLastStatus',
    'endpointLastError',
    'endpointLastHttpStatus',
    'endpointLastDetail',
    'endpointSecret',
    'githubToken'
  ]);
  const mode = getSelectedMode();
  const hasSecret = mode === 'github'
    ? (typeof stored.githubToken === 'string' && stored.githubToken.length > 0)
    : (typeof stored.endpointSecret === 'string' && stored.endpointSecret.length > 0);
  const parts = [];
  parts.push(`上次成功：${fmtTime(stored.endpointLastSentAt)}`);
  if (stored.endpointLastDetail) parts.push(stored.endpointLastDetail);
  else if (stored.endpointLastHttpStatus) parts.push(`HTTP ${stored.endpointLastHttpStatus}`);
  parts.push(hasSecret ? 'Token：已保存' : 'Token：未设置');
  if (stored.endpointLastStatus === 'error' && stored.endpointLastError) {
    parts.push(`上次错误（${fmtTime(stored.endpointLastAttemptAt)}）：${stored.endpointLastError}`);
    setEndpointStatus(parts.join(' · '), 'err');
    return;
  }
  setEndpointStatus(parts.join(' · '), stored.endpointLastStatus === 'ok' ? 'ok' : '');
}

function getSelectedMode() {
  return document.querySelector('input[name=endpointMode]:checked')?.value === 'github'
    ? 'github'
    : 'generic';
}

function updateEndpointModeVisibility() {
  const mode = getSelectedMode();
  $('genericPanel').classList.toggle('hidden', mode !== 'generic');
  $('githubPanel').classList.toggle('hidden', mode !== 'github');
}

function updateEndpointSecretVisibility() {
  const type = $('endpointAuthType').value;
  $('endpointSecretRow').classList.toggle('hidden', type !== 'bearer');
}

// Collect endpoint settings from the form, validating the active mode only.
function readEndpointForm() {
  const mode = getSelectedMode();
  const values = {
    endpointEnabled: $('endpointEnabled').checked,
    endpointMode: mode,
    endpointUrl: $('endpointUrl').value.trim(),
    endpointIntervalDays: Math.max(1, parseInt($('endpointIntervalDays').value, 10) || 1),
    endpointAuthType: $('endpointAuthType').value === 'bearer' ? 'bearer' : 'none',
    endpointIncludeCitedBy: $('endpointIncludeCitedBy').checked,
    githubOwner: $('githubOwner').value.trim(),
    githubRepo: $('githubRepo').value.trim(),
    githubBranch: $('githubBranch').value.trim() || 'main',
    githubPath: $('githubPath').value.trim().replace(/^\/+/, ''),
    githubCommitMessage: $('githubCommitMessage').value.trim() || DEFAULTS.githubCommitMessage
  };

  if (mode === 'github') {
    if (!values.githubOwner) throw new Error('请填写 GitHub 用户名/组织');
    if (!values.githubRepo) throw new Error('请填写 GitHub 仓库名');
    if (!values.githubPath) throw new Error('请填写目标文件路径');
    if (values.githubPath.endsWith('/')) throw new Error('目标路径必须是文件，不能以 / 结尾');
    if (!/^[\w.-]+$/.test(values.githubOwner)) throw new Error('GitHub 用户名/组织含非法字符');
    if (!/^[\w.-]+$/.test(values.githubRepo)) throw new Error('GitHub 仓库名含非法字符');
  } else if (values.endpointUrl) {
    originPatternFromUrl(values.endpointUrl); // throws on invalid URL
  } else if (values.endpointEnabled) {
    throw new Error('启用上报时必须填写节点地址');
  }
  return values;
}

// Credentials go to their own top-level keys, never into `settings`.
function readCredentialPatch(mode) {
  const patch = {};
  if (mode === 'github') {
    const token = $('githubToken').value;
    if (token) patch.githubToken = token;
  } else {
    const secret = $('endpointSecret').value;
    if ($('endpointAuthType').value === 'bearer' && secret) patch.endpointSecret = secret;
  }
  return patch;
}

function clearCredentialInputs() {
  $('endpointSecret').value = '';
  $('githubToken').value = '';
}

function requiredOriginPattern(values) {
  return values.endpointMode === 'github'
    ? GITHUB_ORIGIN_PATTERN
    : originPatternFromUrl(values.endpointUrl);
}

function originPatternFromUrl(rawUrl) {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('节点地址必须以 http:// 或 https:// 开头');
  }
  return `${url.protocol}//${url.hostname}${url.port ? ':' + url.port : ''}/*`;
}

// Host permission must be requested from a user gesture, so it happens here
// in the options page rather than in the service worker.
async function ensureOriginPermission(pattern) {
  if (await chrome.permissions.contains({ origins: [pattern] })) return pattern;
  const granted = await chrome.permissions.request({ origins: [pattern] });
  if (!granted) throw new Error(`未授权访问 ${pattern}，无法上报`);
  return pattern;
}

// Persist endpoint settings before any send so the worker reads current values.
async function saveEndpointSettings() {
  const values = readEndpointForm();
  const { settings } = await chrome.storage.local.get('settings');
  const current = { ...DEFAULTS, ...(settings || {}) };
  const patch = { settings: { ...current, ...values }, ...readCredentialPatch(values.endpointMode) };
  await chrome.storage.local.set(patch);
  clearCredentialInputs();
  return values;
}

function setStatus(msg, isErr = false) {
  const el = $('status');
  el.textContent = msg;
  el.className = 'status' + (isErr ? ' err' : '');
  if (msg) setTimeout(() => { el.textContent = ''; }, 3000);
}

function updateBaselineIntervalVisibility() {
  const mode = document.querySelector('input[name=baselineMode]:checked')?.value || 'manual';
  $('baselineIntervalRow').classList.toggle('hidden', mode !== 'interval');
}

function fmtBackupDate(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function buildBackupData(stored) {
  const data = {};
  for (const key of BACKUP_DATA_KEYS) {
    data[key] = Object.prototype.hasOwnProperty.call(stored, key) ? stored[key] : null;
  }
  data.settings = stored.settings && typeof stored.settings === 'object' ? stored.settings : null;
  data.citationHistory = Array.isArray(stored.citationHistory)
    ? stored.citationHistory.slice(-HISTORY_LIMIT)
    : [];
  return data;
}

function downloadJson(filename, payload) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

async function exportBackup() {
  const stored = await chrome.storage.local.get([...BACKUP_DATA_KEYS, 'storageSchemaVersion']);
  const exportedAt = Date.now();
  const backup = {
    app: 'CiteBeat',
    backupVersion: BACKUP_VERSION,
    extensionVersion: chrome.runtime.getManifest().version,
    exportedAt,
    storageSchemaVersion: STORAGE_SCHEMA_VERSION,
    data: buildBackupData(stored)
  };
  downloadJson(`citebeat-backup-${fmtBackupDate(exportedAt)}.json`, backup);
  setStatus('已导出备份');
}

function validateBackupSettings(settings) {
  if (settings == null) return;
  if (typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('备份中的设置格式不正确');
  }
  const source = settings.source || DEFAULTS.source;
  if (!SOURCES.includes(source)) {
    throw new Error('备份中的数据来源不受支持');
  }
  const baselineMode = settings.baselineMode || DEFAULTS.baselineMode;
  if (!['manual', 'weekly', 'monthly', 'interval'].includes(baselineMode)) {
    throw new Error('备份中的统计周期不受支持');
  }
  if (settings.periodMinutes != null && (!Number.isFinite(Number(settings.periodMinutes)) || Number(settings.periodMinutes) < 1)) {
    throw new Error('备份中的刷新间隔不正确');
  }
  if (settings.baselineIntervalDays != null
    && (!Number.isFinite(Number(settings.baselineIntervalDays)) || Number(settings.baselineIntervalDays) < 1)) {
    throw new Error('备份中的自动周期天数不正确');
  }
  const endpointAuthType = settings.endpointAuthType || DEFAULTS.endpointAuthType;
  if (!['none', 'bearer'].includes(endpointAuthType)) {
    throw new Error('备份中的鉴权方式不受支持');
  }
  const endpointMode = settings.endpointMode || DEFAULTS.endpointMode;
  if (!['generic', 'github'].includes(endpointMode)) {
    throw new Error('备份中的上报方式不受支持');
  }
  for (const [key, label] of [['githubOwner', '用户名/组织'], ['githubRepo', '仓库名']]) {
    if (settings[key] && !/^[\w.-]+$/.test(String(settings[key]))) {
      throw new Error(`备份中的 GitHub ${label}含非法字符`);
    }
  }
  if (settings.endpointIntervalDays != null
    && (!Number.isFinite(Number(settings.endpointIntervalDays)) || Number(settings.endpointIntervalDays) < 1)) {
    throw new Error('备份中的上报周期不正确');
  }
  if (settings.endpointUrl) {
    try {
      originPatternFromUrl(String(settings.endpointUrl));
    } catch (_) {
      throw new Error('备份中的节点地址不是合法 URL');
    }
  }
}

function parseCiteBeatBackup(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('备份文件格式不正确');
  }
  if (raw.app !== 'CiteBeat') {
    throw new Error('这不是 CiteBeat 备份文件');
  }
  if (raw.backupVersion !== BACKUP_VERSION) {
    throw new Error('不支持的备份版本');
  }
  const data = raw.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('备份数据缺失或格式不正确');
  }
  const history = data.citationHistory == null ? [] : data.citationHistory;
  if (!Array.isArray(history)) {
    throw new Error('备份中的历史记录格式不正确');
  }
  validateBackupSettings(data.settings);

  const restored = {};
  for (const key of BACKUP_DATA_KEYS) {
    restored[key] = Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
  }
  restored.citationHistory = history.slice(-HISTORY_LIMIT);
  restored.storageSchemaVersion = STORAGE_SCHEMA_VERSION;
  restored.lastError = '';
  restored.restoreInProgress = true;
  return restored;
}

async function importBackupFile(file) {
  let raw;
  try {
    raw = JSON.parse(await file.text());
  } catch (_) {
    throw new Error('无法解析备份 JSON');
  }
  const restored = parseCiteBeatBackup(raw);
  const historyCount = restored.citationHistory.length;
  const ok = confirm(`将用备份数据覆盖当前本地数据。当前设置、统计周期和历史记录都会被替换，确定继续？`);
  if (!ok) {
    setStatus('已取消导入');
    return;
  }
  await chrome.storage.local.set(restored);
  await chrome.storage.local.remove('restoreInProgress');
  await load();
  setStatus(`已导入备份（${historyCount} 条历史）`);
}

// Validate and normalise the OpenAlex fields. The ids are saved sorted and
// comma-joined, which is the exact form the tracking key uses.
function readOpenAlexForm() {
  const rawIds = $('openAlexIds').value.trim();
  const rawOrcid = $('openAlexOrcid').value.trim();
  const mailto = $('openAlexMailto').value.trim();
  let openAlexIds = '';
  let openAlexOrcid = '';
  if (typeof OpenAlex === 'undefined') {
    if (rawIds || rawOrcid) throw new Error('OpenAlex 模块未能加载');
  } else {
    const parsed = OpenAlex.parseAuthorIds(rawIds);
    if (parsed.invalid.length) throw new Error(`无法识别的 OpenAlex author id：${parsed.invalid.slice(0, 3).join('、')}（应形如 A5000000001）`);
    openAlexIds = parsed.ids.join(',');
    const orcid = OpenAlex.parseOrcid(rawOrcid);
    if (orcid.invalid) throw new Error('ORCID 格式或校验位不正确（应形如 0000-0002-1825-0097）');
    openAlexOrcid = orcid.orcid;
    if (mailto && !OpenAlex.validMailto(mailto)) throw new Error('OpenAlex 联系邮箱格式不正确');
  }
  $('openAlexIds').value = openAlexIds.split(',').filter(Boolean).join(', ');
  $('openAlexOrcid').value = openAlexOrcid;
  return { openAlexIds, openAlexOrcid, openAlexMailto: mailto };
}

function updateCombinedPanelVisibility() {
  const source = document.querySelector('input[name=source]:checked')?.value || 'scholar';
  $('combinedPanel').classList.toggle('hidden', source !== 'combined');
}

document.querySelectorAll('input[name=source]').forEach(el => {
  el.addEventListener('change', async () => {
    updateCombinedPanelVisibility();
    await renderCrossCheckStatus();
  });
});

document.querySelectorAll('input[name=baselineMode]').forEach(el => {
  el.addEventListener('change', updateBaselineIntervalVisibility);
});

$('save').addEventListener('click', async () => {
  const source = document.querySelector('input[name=source]:checked')?.value || 'scholar';
  const scholarId = $('scholarId').value.trim();
  const semanticScholarId = $('semanticScholarId').value.trim();
  let openAlex;
  try {
    openAlex = readOpenAlexForm();
  } catch (e) {
    setStatus(String(e && e.message || e), true); return;
  }
  const { openAlexIds, openAlexOrcid, openAlexMailto } = openAlex;
  const periodMinutes = Math.max(1, parseInt($('periodMinutes').value, 10) || 30);
  const baselineMode = document.querySelector('input[name=baselineMode]:checked')?.value || 'manual';
  const baselineIntervalDays = Math.max(1, parseInt($('baselineIntervalDays').value, 10) || 10);

  if (source === 'scholar' && !scholarId) {
    setStatus('请填写 Google Scholar user id', true); return;
  }
  if (source === 'semanticscholar' && !semanticScholarId) {
    setStatus('请填写 Semantic Scholar author id', true); return;
  }
  if (source === 'combined' && (!scholarId || !semanticScholarId)) {
    setStatus('选择“CiteBeat 综合”需要同时填写两个作者 ID', true); return;
  }
  if (source === 'openalex' && !openAlexIds && !openAlexOrcid) {
    setStatus('请填写 OpenAlex author id 或 ORCID', true); return;
  }

  let endpointValues;
  try {
    endpointValues = readEndpointForm();
  } catch (e) {
    setStatus(String(e && e.message || e), true); return;
  }
  // Requesting permission needs the click gesture, so do it during save.
  if (endpointValues.endpointEnabled) {
    try {
      await ensureOriginPermission(requiredOriginPattern(endpointValues));
    } catch (e) {
      setStatus(String(e && e.message || e), true); return;
    }
  }

  const { settings: previous } = await chrome.storage.local.get('settings');
  const sourceChanged = !previous
    || previous.source !== source
    || previous.scholarId !== scholarId
    || previous.semanticScholarId !== semanticScholarId
    || previous.openAlexIds !== openAlexIds
    || previous.openAlexOrcid !== openAlexOrcid;

  const patch = {
    settings: {
      source,
      scholarId,
      semanticScholarId,
      openAlexIds,
      openAlexOrcid,
      openAlexMailto,
      periodMinutes,
      baselineMode,
      baselineIntervalDays,
      ...endpointValues
    },
    ...readCredentialPatch(endpointValues.endpointMode)
  };
  await chrome.storage.local.set(patch);
  clearCredentialInputs();
  $('welcome').classList.remove('show');
  await renderEndpointStatus();
  await renderCrossCheckStatus();
  setStatus(sourceChanged ? '已保存，正在刷新…' : '已保存');
});

document.querySelectorAll('input[name=endpointMode]').forEach(el => {
  el.addEventListener('change', async () => {
    updateEndpointModeVisibility();
    await renderEndpointStatus();
  });
});

$('endpointAuthType').addEventListener('change', updateEndpointSecretVisibility);

// Shared path for the Test and Send-now buttons.
async function runManualSend(reason, labels) {
  setEndpointStatus(labels.busy);
  try {
    const values = readEndpointForm();
    await ensureOriginPermission(requiredOriginPattern(values));
    await saveEndpointSettings();
    const res = await chrome.runtime.sendMessage({ type: 'sendSnapshot', reason });
    if (res && res.ok) {
      setEndpointStatus(`${labels.ok}：${res.detail || 'HTTP ' + res.status}`, 'ok');
    } else {
      setEndpointStatus(`${labels.fail}: ` + (res && res.error || '未知错误'), 'err');
    }
  } catch (e) {
    setEndpointStatus(`${labels.fail}: ` + (e && e.message || e), 'err');
  } finally {
    await renderEndpointStatus();
  }
}

$('testEndpoint').addEventListener('click', () => {
  runManualSend('test', { busy: '测试中…', ok: '测试成功', fail: '测试失败' });
});

$('sendNow').addEventListener('click', () => {
  runManualSend('manual', { busy: '发送中…', ok: '发送成功', fail: '发送失败' });
});

$('previewSnapshot').addEventListener('click', async () => {
  const pre = $('snapshotPreview');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'previewSnapshot' });
    if (!res || !res.ok) throw new Error(res && res.error || '无法生成快照');
    pre.textContent = JSON.stringify(res.snapshot, null, 2);
    pre.classList.remove('hidden');
    setEndpointStatus('已生成本地预览，未发送任何数据', 'ok');
  } catch (e) {
    pre.classList.add('hidden');
    setEndpointStatus('预览失败: ' + (e && e.message || e), 'err');
  }
});

// ---- combined source calibration ----
function setCcMessage(text, isErr = false) {
  const el = $('ccStatus');
  el.textContent = text;
  el.className = 'hint' + (isErr ? ' err' : '');
}

async function renderCrossCheckStatus() {
  const { settings, crossCheck } = await chrome.storage.local.get(['settings', 'crossCheck']);
  const s = { ...DEFAULTS, ...(settings || {}) };
  const el = $('ccStatus');
  const pauseBtn = $('ccPause');
  const selected = document.querySelector('input[name=source]:checked')?.value || s.source;
  if (selected !== 'combined') { setCcMessage(''); return; }
  if (s.source !== 'combined') {
    if (pauseBtn) pauseBtn.textContent = '暂停后台校准';
    setCcMessage('点击下方“保存”后即可启用 CiteBeat 综合来源。');
    return;
  }
  if (!s.scholarId || !s.semanticScholarId) { setCcMessage('需要同时填写两个来源的作者 ID', true); return; }
  if (typeof CrossCheck === 'undefined') { setCcMessage('综合聚合模块未能加载', true); return; }
  const st = CrossCheck.normalizeState(crossCheck, `${s.scholarId}|${s.semanticScholarId}`);
  if (pauseBtn) pauseBtn.textContent = st.paused ? '恢复后台校准' : '暂停后台校准';
  const d = CrossCheck.describeStatus(st);
  const tail = st.summary && st.summary.papers ? ` · 综合引用 ${st.summary.union}` : '';
  el.textContent = d.text + tail;
  if (st.status && st.status.state === 'blocked' && st.blocked && st.blocked.gs > Date.now()) {
    const verifyUrl = (st.lastBlockedUrl && /^https:\/\/scholar\.google\.com\/scholar\?/i.test(st.lastBlockedUrl))
      ? st.lastBlockedUrl
      : 'https://scholar.google.com/scholar?hl=en&q=scholar';
    const a = document.createElement('a');
    a.href = verifyUrl;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.style.marginLeft = '6px';
    a.textContent = '前往验证 ↗';
    el.appendChild(a);
  }
  el.className = 'hint' + (d.level === 'error' || d.level === 'warn' ? ' err' : d.level === 'ok' ? ' ok' : '');
}

async function runCrossCheck(type, busy) {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings || settings.source !== 'combined') { setCcMessage('请先选择“CiteBeat 综合”并点“保存”', true); return; }
  if (type === 'crossCheckReset' && !confirm('清空已存的本地引文底账并重新全量校准？会再次在后台缓慢抓取双源论文的引用列表。')) return;
  setCcMessage(busy);
  try {
    const res = await chrome.runtime.sendMessage({ type });
    if (res && res.ok === false && res.error) setCcMessage(res.error, true);
    else if (res && res.ok === false) setCcMessage('刷新失败，将用上次的论文列表继续核对', true);
  } catch (e) {
    setCcMessage('失败: ' + (e && e.message || e), true);
  }
  // The background keeps working after this returns; the storage listener below
  // keeps the line up to date.
  await renderCrossCheckStatus();
}

$('ccRun').addEventListener('click', () => runCrossCheck('crossCheckRun', '正在核对增量…'));
$('ccPause').addEventListener('click', () => runCrossCheck('crossCheckTogglePause', '正在切换状态…'));
$('ccReset').addEventListener('click', () => runCrossCheck('crossCheckReset', '正在重新校准…'));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.crossCheck || changes.settings)) renderCrossCheckStatus();
});

$('clearSecret').addEventListener('click', async () => {
  const mode = getSelectedMode();
  await chrome.storage.local.remove(mode === 'github' ? 'githubToken' : 'endpointSecret');
  clearCredentialInputs();
  await renderEndpointStatus();
  setEndpointStatus(mode === 'github' ? '已清除本地保存的 GitHub Token' : '已清除本地保存的 Token', 'ok');
});

$('refresh').addEventListener('click', async () => {
  setStatus('刷新中…');
  const res = await chrome.runtime.sendMessage({ type: 'refresh' });
  if (res && res.ok) setStatus('刷新完成');
  else setStatus('刷新失败: ' + (res && res.error || ''), true);
});

$('exportBackup').addEventListener('click', async () => {
  try {
    await exportBackup();
  } catch (e) {
    setStatus('导出失败: ' + (e && e.message || e), true);
  }
});

$('importBackup').addEventListener('click', () => {
  $('backupFile').value = '';
  $('backupFile').click();
});

$('backupFile').addEventListener('change', async () => {
  const file = $('backupFile').files && $('backupFile').files[0];
  if (!file) return;
  try {
    await importBackupFile(file);
  } catch (e) {
    setStatus('导入失败: ' + (e && e.message || e), true);
  } finally {
    $('backupFile').value = '';
  }
});

load();
