// The unified Scry Sync dashboard (phase 3): one page, one table, a tab per
// enabled+signed-in source (Claude always on; ChatGPT only when enabled in
// Options AND not signed out of chatgpt.com). Replaces the old Claude-only
// "Browse" page + the retired standalone ChatGPT page (chrome/chatgpt.html,
// deleted this phase).
//
// Claude enumeration goes through the credentialed direct fetch
// (listClaudeConversations / detectClaudeOrgId in chrome/scry_client.js) —
// NOT the claude.ai tab-relay (sendMessageToClaudeTab) the old page used.
// content.js (the tab-relay's other half) is kept only for the in-page
// Claude buttons; this page no longer depends on it, or on an open claude.ai
// tab at all.

// Helper function to escape HTML to prevent XSS
function escapeHtml(str) {
  if (!str) return '';
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// Theme management
function initTheme() {
  const savedTheme = localStorage.getItem('theme');
  if (savedTheme) {
    document.documentElement.setAttribute('data-theme', savedTheme);
  } else {
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.setAttribute('data-theme', prefersDark ? 'dark' : 'light');
  }
}

function toggleTheme() {
  const currentTheme = document.documentElement.getAttribute('data-theme') || 'dark';
  const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', newTheme);
  localStorage.setItem('theme', newTheme);
}

// ===== State =====

// Which source tab is showing. Remembered in chrome.storage.local
// (scryActiveSourceTab) so a reload/reopen returns to where the user left off.
let activeSource = 'claude';

// The 'scry' settings blob (url/token/chatgptEnabled/...), loaded once at
// page load. A settings change made in Options takes effect on next load —
// same as every other preference this page reads (see the pageshow listener
// below), not live.
let scrySettingsCache = {};

// Tri-state per source: null = not yet checked (or not applicable), true/false
// once known. Only chatgpt currently has a signed-out concept.
const signedIn = { chatgpt: null };

// Per-source sync context — exactly what chrome/sources.js's SOURCES entries
// need as their `ctx` argument. sourceCtx.chatgpt.token is populated as a
// SIDE EFFECT of SOURCES.chatgpt.enumerate(ctx) (it sets ctx.token itself),
// which is also how "one auth/session call per page load, cached in ctx" is
// satisfied without a separate token-fetch step here.
const sourceCtx = { claude: {}, chatgpt: { wantImages: true } };

// Per-source enumerated items — Claude: raw chat_conversations objects (each
// with `.model` overwritten to inferModel(conv), matching the old page's
// behavior) — ChatGPT: normalizeChatGptListItem-shaped {uuid, updated_at, title}.
const sourceItems = { claude: [], chatgpt: [] };
const sourceLoaded = { claude: false, chatgpt: false };
const sourceLoadError = { claude: null, chatgpt: null };

let filteredConversations = []; // rows (dashboard_model.toRow shape + _modelInfo/_synced) for the ACTIVE source, filtered+sorted
let allRowsForActiveSource = []; // unfiltered rows for the active source (stats)
let currentSort = 'updated_desc';
let sortStack = []; // multi-level sort: [{field, direction}, ...]
let selectedConversations = new Set(); // uuids selected in the ACTIVE source's table; cleared on tab switch
let lastCheckedIndex = null;
// Server truth for the Synced badge: the merged reconcile report per source
// (null = no answer yet / failed). exportTimestamps below is a tooltip hint only.
const reconcileReports = { claude: null, chatgpt: null };
const reconcileStatusError = { claude: null, chatgpt: null };
let exportTimestamps = {}; // scrySyncedMap: uuid -> last-synced source updated_at (both sources share this map; uuids don't collide across sources)
let modelSnapshots = {}; // Claude only, written by content.js
let statusFilter = 'all'; // 'all' | 'new' | 'synced'
let dateFormat = 'mdy';
let timeFormat = '12h';
let modelDisplay = 'original';

// ===== preference loaders (unchanged from the pre-phase-3 page) =====

async function loadExportTimestamps() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['scrySyncedMap'], (result) => {
      exportTimestamps = result.scrySyncedMap || {};
      resolve();
    });
  });
}

async function loadModelSnapshots() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['modelSnapshots'], (result) => {
      modelSnapshots = result.modelSnapshots || {};
      resolve();
    });
  });
}

// Resolve which model to show for a Claude conversation. Honors the
// modelDisplay preference ('original' default, or 'current'). When the chat
// has been bounced (current differs from first-seen), `bounced` is true and
// the `*` marker shows the "other" model in its tooltip. Claude only — the
// dashboard has no cheap per-conversation model for ChatGPT (only the full
// conversation body carries model_slug, not the list endpoint), so the
// ChatGPT tab's Model column shows an em dash instead (documented in
// modelCellHtml below).
function getDisplayModel(conv) {
  const snap = modelSnapshots[conv.uuid];
  if (snap && snap.firstSeen) {
    const original = snap.firstSeen;
    const current = snap.current || snap.firstSeen;
    const bounced = !!snap.current && snap.current !== snap.firstSeen;
    const useCurrent = modelDisplay === 'current';
    return {
      model: useCurrent ? current : original,
      other: useCurrent ? original : current,
      otherLabel: useCurrent ? 'Originally' : 'Currently',
      bounced,
    };
  }
  return { model: conv.model, other: conv.model, otherLabel: '', bounced: false };
}

async function loadDateTimePrefs() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['dateFormat', 'timeFormat'], (result) => {
      dateFormat = result.dateFormat || 'mdy';
      timeFormat = result.timeFormat || '12h';
      resolve();
    });
  });
}

async function loadModelDisplayPref() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['modelDisplay'], (result) => {
      modelDisplay = result.modelDisplay === 'current' ? 'current' : 'original';
      resolve();
    });
  });
}

async function loadActiveSourceTabPref() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['scryActiveSourceTab'], (result) => resolve(result.scryActiveSourceTab || 'claude'));
  });
}

function saveActiveSourceTabPref(source) {
  return new Promise((resolve) => chrome.storage.local.set({ scryActiveSourceTab: source }, resolve));
}

function formatDate(dt) {
  const m = dt.getMonth() + 1;
  const d = dt.getDate();
  const y = dt.getFullYear();
  return dateFormat === 'dmy' ? `${d}/${m}/${y}` : `${m}/${d}/${y}`;
}

function formatTime(dt) {
  if (timeFormat === '24h') {
    return dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
}

// When user navigates back to this page from the options page (bfcache hit),
// reload so changed preferences (model display, date/time format, sources
// enabled, etc.) take effect without a manual refresh.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});

// ===== init =====

document.addEventListener('DOMContentLoaded', async () => {
  initTheme();
  // Wire up UI listeners immediately so the chrome stays interactive while
  // sources are still loading.
  setupEventListeners();

  await loadExportTimestamps();
  await loadModelSnapshots();
  await loadDateTimePrefs();
  await loadModelDisplayPref();
  scrySettingsCache = await loadScrySettings();
  renderConnStatus();
  renderContinuousFooter();

  const preferredSource = await loadActiveSourceTabPref();
  const initialTabs = computeVisibleTabs();
  if (initialTabs.length === 0) {
    // No source enabled: plain empty state, and NOTHING touches the network
    // (no org-id detection, no enumeration, no reconcile status pass).
    renderNoSourcesState();
    return;
  }
  activeSource = pickActiveSource(initialTabs, preferredSource);
  renderTabs();
  showLoadingTable();

  // Load every currently-visible source in parallel — the mockup keeps real
  // counts on EVERY tab, not just the active one, and this also means
  // switching tabs afterward is instant (already cached) rather than a
  // second network round trip.
  await Promise.allSettled(initialTabs.map((s) => loadSourceWithErrorHandling(s)));

  // ChatGPT may have just been discovered signed-out — recompute visibility
  // and fall back to Claude if the active tab disappeared out from under it.
  const finalTabs = computeVisibleTabs();
  if (finalTabs.length === 0) {
    renderNoSourcesState();
    return;
  }
  activeSource = pickActiveSource(finalTabs, activeSource);
  renderTabs();
  renderActiveSource();
});

// Shown when no source is enabled (e.g. Claude switched off and ChatGPT never
// enabled, or signed out). Static copy only — no network.
function renderNoSourcesState() {
  const tabsEl = document.getElementById('sourceTabs');
  if (tabsEl) { tabsEl.style.display = 'none'; tabsEl.innerHTML = ''; }
  const stats = document.getElementById('stats');
  if (stats) stats.textContent = '';
  const tableContent = document.getElementById('tableContent');
  if (tableContent) {
    tableContent.innerHTML = '<div class="loading"><div>No sources are enabled. Enable Claude.ai or ChatGPT in <a href="#" id="noSourcesOpenOptions">Options</a> to see conversations here.</div></div>';
    const link = document.getElementById('noSourcesOpenOptions');
    if (link) link.addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
  }
}

// ===== source tabs =====

function computeVisibleTabs() {
  return visibleSourceTabs({ scry: scrySettingsCache, signedIn });
}

function renderConnStatus() {
  const el = document.getElementById('scryConnStatus');
  if (!el) return;
  // Reflects whether Scry is CONFIGURED (a URL is set), not a live health
  // ping — Options → Test Connection already covers actual reachability, and
  // pinging Scry on every dashboard load just to light a dot felt like an
  // unwarranted extra round trip for the same answer.
  const configured = Boolean(scrySettingsCache && scrySettingsCache.url);
  el.innerHTML = configured
    ? 'Scry: connected <span class="conn-dot connected">●</span>'
    : 'Scry: not configured <span class="conn-dot">●</span>';
}

async function renderContinuousFooter() {
  const el = document.getElementById('continuousFooter');
  if (!el) return;
  const scry = scrySettingsCache || {};
  const states = await getContinuousSyncStates();
  const parts = continuousStatusParts(scry, states, formatSourceStatus);
  el.textContent = parts.length ? `Continuous: ${parts.join(' · ')}` : '';
}

function renderTabs() {
  const container = document.getElementById('sourceTabs');
  if (!container) return;
  const tabs = computeVisibleTabs();
  if (tabs.length > 0 && !tabs.includes(activeSource)) activeSource = pickActiveSource(tabs, activeSource);

  // A single visible source means no switcher at all.
  if (tabs.length <= 1) {
    container.style.display = 'none';
    container.innerHTML = '';
    updateActionControlsForSource();
    return;
  }

  container.style.display = 'flex';
  container.innerHTML = tabs.map((s) => {
    const count = sourceLoaded[s] ? (sourceItems[s] || []).length : null;
    const label = tabLabel(s, count);
    return `<button type="button" class="source-tab${s === activeSource ? ' active' : ''}" data-source="${escapeHtml(s)}">${escapeHtml(label)}</button>`;
  }).join('');
  container.querySelectorAll('.source-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchSourceTab(btn.dataset.source));
  });
  updateActionControlsForSource();
}

// Delete-from-source: Claude was the original owner ruling; ChatGPT was
// enabled client-side by owner ruling 2026-10-31. The server half (the
// ChatGPT-aware verify-deletable in mbrichman/scry, PR #363) is live and
// server-authoritative: an id is deleted only if Scry clears it.
// Each source opts in via SOURCES[s].delete.
// The search placeholder names the active source for clarity.
function sourceSupportsDelete(source) {
  return Boolean(SOURCES[source] && SOURCES[source].delete);
}
function updateActionControlsForSource() {
  const deleteBtn = document.getElementById('deleteFromClaudeBtn');
  if (deleteBtn) {
    deleteBtn.style.display = sourceSupportsDelete(activeSource) ? '' : 'none';
    deleteBtn.textContent = `Delete selected from ${activeSource === 'chatgpt' ? 'ChatGPT' : 'Claude'}`;
  }
  const checkBtn = document.getElementById('checkChatGptBtn');
  if (checkBtn) checkBtn.style.display = activeSource === 'chatgpt' ? '' : 'none';
  const searchInput = document.getElementById('searchInput');
  if (searchInput) {
    searchInput.placeholder = `Search ${activeSource === 'claude' ? 'Claude' : 'ChatGPT'} conversations by title...`;
  }
}

function showLoadingTable() {
  const tableContent = document.getElementById('tableContent');
  if (!tableContent) return;
  tableContent.innerHTML = '<div class="loading"><div class="spinner"></div><div>Loading conversations…</div></div>';
}

async function switchSourceTab(source) {
  if (source === activeSource) return;
  const tabs = computeVisibleTabs();
  if (!tabs.includes(source)) return;

  activeSource = source;
  selectedConversations.clear();
  lastCheckedIndex = null;
  saveActiveSourceTabPref(source);
  renderTabs();

  if (!sourceLoaded[source]) {
    showLoadingTable();
    await loadSourceWithErrorHandling(source);
  } else {
    renderActiveSource();
  }
}

// ===== enumeration (no tab relay) =====

// Auto-detect first (no claude.ai tab needed — chrome/scry_client.js's
// detectClaudeOrgId is a direct credentialed fetch), fall back to whatever is
// already stored, and only then surface a friendly error. Cached on
// sourceCtx.claude for the life of the page.
async function ensureOrgId() {
  if (sourceCtx.claude.orgId) return sourceCtx.claude.orgId;
  const stored = await readOrgIdFromStorage();
  if (stored) {
    sourceCtx.claude.orgId = stored;
    return stored;
  }
  try {
    const detected = await detectClaudeOrgId();
    sourceCtx.claude.orgId = detected;
    return detected;
  } catch (e) {
    throw new Error(`Could not detect your Claude organization ID (${e.message}). Make sure you're signed in to claude.ai, or set it manually in Options.`);
  }
}

async function loadSource(source) {
  if (source === 'claude') {
    // Defensive: a disabled Claude must never reach org-id detection or any
    // claude.ai request (the tab is hidden, but a stale call must stay inert).
    if (scrySettingsCache && scrySettingsCache.claudeEnabled === false) { sourceItems.claude = []; return; }
    const orgId = await ensureOrgId();
    const raw = await SOURCES.claude.enumerate({ orgId });
    sourceItems.claude = raw.map((conv) => ({ ...conv, model: inferModel(conv) }));
    return;
  }
  if (source === 'chatgpt') {
    try {
      // SOURCES.chatgpt.enumerate sets sourceCtx.chatgpt.token as a side
      // effect — "one auth/session call per page load, cached in ctx".
      const raw = await SOURCES.chatgpt.enumerate(sourceCtx.chatgpt);
      signedIn.chatgpt = true;
      sourceItems.chatgpt = raw;
    } catch (e) {
      if (isChatGptSignedOutError(e)) {
        // Not a failure — an everyday state. Hide the tab (visibleSourceTabs
        // reacts to signedIn.chatgpt === false) rather than show an error.
        signedIn.chatgpt = false;
        sourceItems.chatgpt = [];
        return;
      }
      throw e;
    }
    return;
  }
}

async function loadSourceWithErrorHandling(source) {
  sourceLoadError[source] = null;
  try {
    await loadSource(source);
  } catch (e) {
    console.error(`Scry Sync: failed to load ${source} conversations`, e);
    sourceLoadError[source] = e.message || String(e);
  }
  sourceLoaded[source] = true;
  renderTabs();
  if (!sourceLoadError[source]) refreshReconcileStatus(source);
  if (source === activeSource) renderActiveSource();
}

function renderActiveSource() {
  renderStatusError();
  if (sourceLoadError[activeSource]) {
    showError(`Failed to load ${activeSource === 'claude' ? 'Claude' : 'ChatGPT'} conversations: ${sourceLoadError[activeSource]}`);
    updateStats();
    return;
  }
  applyFiltersAndSort();
}

// ===== rows, filtering, sorting =====

// Map the active source's raw enumerated items onto table rows
// (dashboard_model.toRow), attaching the Claude-only rich model info and the
// synced-status classification every row needs.
function buildActiveRows() {
  const raw = sourceItems[activeSource] || [];
  return raw.map((it) => {
    const row = toRow(activeSource, it);
    if (activeSource === 'claude') {
      const modelInfo = getDisplayModel(it);
      row.model = modelInfo.model;
      row._modelInfo = modelInfo;
    }
    row._synced = badgeFromReconcile(row.uuid, reconcileReports[activeSource]);
    return row;
  });
}

function applyFiltersAndSort() {
  const searchInput = document.getElementById('searchInput');
  const searchTerm = (searchInput ? searchInput.value : '').toLowerCase();

  const rows = buildActiveRows();
  allRowsForActiveSource = rows;

  filteredConversations = rows.filter((row) => {
    const matchesSearch = !searchTerm || row.title.toLowerCase().includes(searchTerm);
    let matchesStatus = true;
    if (statusFilter === 'new') matchesStatus = badgeNeedsSync(row._synced);
    else if (statusFilter === 'synced') matchesStatus = row._synced === 'synced';
    return matchesSearch && matchesStatus;
  });

  sortConversations();
  lastCheckedIndex = null;
  displayConversations();
  updateStats();
}

function sortConversations() {
  if (sortStack.length === 0) {
    const [field, direction] = currentSort.split('_');
    sortStack = [{ field, direction }];
  }

  filteredConversations.sort((a, b) => {
    for (const { field, direction } of sortStack) {
      let aVal, bVal;
      switch (field) {
        case 'name':
          aVal = a.title.toLowerCase();
          bVal = b.title.toLowerCase();
          break;
        case 'updated':
          aVal = a.updated_at ? new Date(a.updated_at) : new Date(0);
          bVal = b.updated_at ? new Date(b.updated_at) : new Date(0);
          break;
        case 'model':
          aVal = formatModelName(a.model || '').toLowerCase();
          bVal = formatModelName(b.model || '').toLowerCase();
          break;
        default:
          continue;
      }
      let comparison = 0;
      if (aVal > bVal) comparison = 1;
      else if (aVal < bVal) comparison = -1;
      if (comparison !== 0) return direction === 'asc' ? comparison : -comparison;
    }
    return 0;
  });
}

function handleColumnSort(field) {
  const existingIndex = sortStack.findIndex((s) => s.field === field);
  if (existingIndex === 0) {
    sortStack[0].direction = sortStack[0].direction === 'asc' ? 'desc' : 'asc';
  } else if (existingIndex > 0) {
    const [sortCriterion] = sortStack.splice(existingIndex, 1);
    sortStack.unshift(sortCriterion);
  } else {
    sortStack.unshift({ field, direction: 'asc' });
  }
  applyFiltersAndSort();
}

function getSortIndicator(field) {
  const sortIndex = sortStack.findIndex((s) => s.field === field);
  if (sortIndex !== 0) return '';
  const { direction } = sortStack[sortIndex];
  const primaryArrow = direction === 'asc' ? '↑' : '↓';
  const secondaryArrow = direction === 'asc' ? '↓' : '↑';
  return ` <span class="sort-indicator">${primaryArrow}<sub>${secondaryArrow}</sub></span>`;
}

// ===== table rendering =====

function syncedCellHtml(row) {
  const status = row._synced;
  const pushed = exportTimestamps[row.uuid];
  const hint = pushed ? `last pushed from this browser: ${formatRelativeTime(Date.parse(pushed))}` : '';
  const tip = (base) => ` title="${escapeHtml(hint ? `${base} — ${hint}` : base)}"`;
  if (status === 'synced') return `<span class="synced-badge synced"${tip('Scry holds this conversation')}>✓</span>`;
  if (status === 'missing') return `<span class="synced-badge missing"${tip('Scry does not have this conversation')}>missing</span>`;
  if (status === 'incomplete') return `<span class="synced-badge incomplete"${tip('Scry has an incomplete capture')}>incomplete</span>`;
  if (status === 'stale') return `<span class="synced-badge stale"${tip('Scry has an older version')}>! stale</span>`;
  if (status === 'needs-sync') return `<span class="synced-badge needs-sync"${tip('Scry reports this needs syncing')}>needs sync</span>`;
  if (status === 'tombstoned') return `<span class="synced-badge tombstoned"${tip('Deleted in Scry on purpose; will not re-sync')}>deleted in Scry</span>`;
  return `<span class="synced-badge unknown"${tip('no answer from Scry')}>?</span>`;
}

// Claude gets the rich badge + bounced-model tooltip (unchanged from the
// pre-phase-3 page); ChatGPT has no cheap per-conversation model at
// enumeration time (only the full conversation body carries model_slug — see
// chatgpt_adapter.js's extractChatGptModelSlug — and fetching every body just
// to populate a table column isn't worth the cost), so its Model column
// renders an em dash.
function modelCellHtml(row) {
  if (activeSource !== 'claude') {
    return '<span class="model-none">—</span>';
  }
  const info = row._modelInfo || { model: row.model, other: row.model, otherLabel: '', bounced: false };
  if (!info.model) return '<span class="model-none">—</span>';
  const badgeClass = getModelBadgeClass(info.model);
  if (info.bounced) {
    return `<span class="model-cell" title="${escapeHtml(info.otherLabel)} ${escapeHtml(formatModelName(info.other))}"><span class="model-badge ${badgeClass}">${escapeHtml(formatModelName(info.model))}</span><span class="model-bounced ${badgeClass}">*</span></span>`;
  }
  return `<span class="model-badge ${badgeClass}">${escapeHtml(formatModelName(info.model))}</span>`;
}

function displayConversations() {
  const tableContent = document.getElementById('tableContent');

  if (filteredConversations.length === 0) {
    tableContent.innerHTML = '<div class="no-results">No conversations found</div>';
    return;
  }

  let html = `
    <table>
      <thead>
        <tr>
          <th class="sortable" data-sort="name">Title${getSortIndicator('name')}</th>
          <th class="sortable" data-sort="updated">Updated${getSortIndicator('updated')}</th>
          <th>Synced</th>
          <th class="sortable" data-sort="model">Model${getSortIndicator('model')}</th>
          <th>Actions</th>
          <th class="checkbox-col">
            <input type="checkbox" id="selectAll" class="select-all-checkbox" ${selectedConversations.size > 0 ? 'checked' : ''}>
          </th>
        </tr>
      </thead>
      <tbody>
  `;

  filteredConversations.forEach((row, index) => {
    const updatedDt = row.updated_at ? new Date(row.updated_at) : null;
    const updatedDate = updatedDt ? formatDate(updatedDt) : '';
    const updatedTime = updatedDt ? formatTime(updatedDt) : '';

    html += `
      <tr data-id="${escapeHtml(row.uuid || '')}">
        <td>
          <div class="conversation-name">
            <a href="${escapeHtml(row.openUrl || '#')}" target="_blank" title="${escapeHtml(row.title)}">
              ${escapeHtml(row.title)}
            </a>
          </div>
        </td>
        <td class="date">${escapeHtml(updatedDate)}${updatedTime ? `<br><span class="time">${escapeHtml(updatedTime)}</span>` : ''}</td>
        <td>${syncedCellHtml(row)}</td>
        <td>${modelCellHtml(row)}</td>
        <td>
          <div class="actions">
            <button class="btn-small btn-sync" data-id="${escapeHtml(row.uuid || '')}" data-name="${escapeHtml(row.title)}">
              Sync
            </button>
          </div>
        </td>
        <td class="checkbox-col">
          <input type="checkbox" class="conversation-checkbox" data-id="${escapeHtml(row.uuid || '')}" data-index="${index}" ${selectedConversations.has(row.uuid) ? 'checked' : ''}>
        </td>
      </tr>
    `;
  });

  html += `
      </tbody>
    </table>
  `;

  // Security: all user-provided data above is escaped with escapeHtml(); the
  // HTML structure itself is static/trusted template code.
  tableContent.innerHTML = html;

  document.querySelectorAll('.btn-sync').forEach((btn) => {
    btn.addEventListener('click', (e) => syncOneRow(e.target.dataset.id, e.target.dataset.name));
  });
  document.querySelectorAll('.conversation-checkbox').forEach((checkbox) => {
    checkbox.addEventListener('click', handleCheckboxChange);
  });
  const selectAllCheckbox = document.getElementById('selectAll');
  if (selectAllCheckbox) selectAllCheckbox.addEventListener('click', handleSelectAll);
  document.querySelectorAll('.sortable').forEach((header) => {
    header.addEventListener('click', () => handleColumnSort(header.dataset.sort));
  });

  const syncSelected = document.getElementById('syncSelectedBtn');
  const syncRecent = document.getElementById('syncRecentBtn');
  const reconcile = document.getElementById('reconcileBtn');
  const deleteFromClaude = document.getElementById('deleteFromClaudeBtn');
  if (syncSelected) syncSelected.disabled = false;
  if (syncRecent) syncRecent.disabled = false;
  if (reconcile) reconcile.disabled = false;
  if (deleteFromClaude) deleteFromClaude.disabled = !sourceSupportsDelete(activeSource);
}

// ===== selection =====

function handleCheckboxChange(e) {
  const checkbox = e.target;
  const conversationId = checkbox.dataset.id;
  const currentIndex = parseInt(checkbox.dataset.index);

  if (e.shiftKey && lastCheckedIndex !== null) {
    const start = Math.min(lastCheckedIndex, currentIndex);
    const end = Math.max(lastCheckedIndex, currentIndex);
    const checkboxes = document.querySelectorAll('.conversation-checkbox');
    const isChecking = checkbox.checked;
    for (let i = start; i <= end; i++) {
      const cb = checkboxes[i];
      if (cb) {
        cb.checked = isChecking;
        const id = cb.dataset.id;
        if (isChecking) selectedConversations.add(id);
        else selectedConversations.delete(id);
      }
    }
  } else if (checkbox.checked) {
    selectedConversations.add(conversationId);
  } else {
    selectedConversations.delete(conversationId);
  }

  lastCheckedIndex = currentIndex;
  updateSelectAllCheckbox();
}

function handleSelectAll(e) {
  const checkboxes = document.querySelectorAll('.conversation-checkbox');
  if (e.target.checked) {
    checkboxes.forEach((checkbox) => {
      checkbox.checked = true;
      selectedConversations.add(checkbox.dataset.id);
    });
  } else {
    checkboxes.forEach((checkbox) => { checkbox.checked = false; });
    selectedConversations.clear();
  }
  lastCheckedIndex = null;
}

function updateSelectAllCheckbox() {
  const selectAllCheckbox = document.getElementById('selectAll');
  if (!selectAllCheckbox) return;
  selectAllCheckbox.checked = selectedConversations.size > 0;
}

function updateStats() {
  const stats = document.getElementById('stats');
  if (!stats) return;
  const total = allRowsForActiveSource.length;
  const newCount = allRowsForActiveSource.filter((r) => badgeNeedsSync(r._synced)).length;
  stats.textContent = `Showing ${filteredConversations.length} of ${total} (${newCount} new/updated)`;
}

// Auto-select every not-yet-synced row in the active source (used after
// "Mark all as new").
function autoSelectNewUpdated() {
  selectedConversations.clear();
  filteredConversations.forEach((row) => {
    if (badgeNeedsSync(row._synced) && row.uuid) selectedConversations.add(row.uuid);
  });
  displayConversations();
}

function showError(message) {
  const tableContent = document.getElementById('tableContent');
  const errorDiv = document.createElement('div');
  errorDiv.className = 'error';
  errorDiv.textContent = message;
  tableContent.innerHTML = '';
  tableContent.appendChild(errorDiv);
}

function showToast(message, isError = false) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.style.background = isError ? '#d32f2f' : '#333';
  toast.classList.add('show');
  setTimeout(() => { toast.classList.remove('show'); }, 3000);
}

// ===== Scry sync =====

async function refreshSyncStatus() {
  await loadExportTimestamps();
  applyFiltersAndSort();
  refreshReconcileStatus(activeSource);
}

function renderStatusError() {
  const el = document.getElementById('statusError');
  if (!el) return;
  const msg = reconcileStatusError[activeSource];
  el.textContent = msg ? `Couldn't ask Scry which conversations it holds: ${msg}` : '';
  el.style.display = msg ? 'block' : 'none';
}

// READ-ONLY status pass: ask Scry which enumerated conversations it holds and
// keep the merged report in memory. Never syncs. A failure leaves the report
// null (badges read 'unknown') and surfaces the error under the toolbar.
const reconcileStatusTokens = {}; // per-source: only the newest in-flight pass may write its result
// `allowPrompt` is true only from a click (the Refresh status button): Chrome
// only lets permissions.request() prompt inside a user gesture. The page-load
// pass checks silently and, if access is missing, says how to grant it.
async function refreshReconcileStatus(source, { allowPrompt = false } = {}) {
  if (source === 'claude' && scrySettingsCache && scrySettingsCache.claudeEnabled === false) return;
  const items = (sourceItems[source] || []).filter((c) => c && c.uuid);
  const myToken = (reconcileStatusTokens[source] || 0) + 1;
  reconcileStatusTokens[source] = myToken;
  reconcileStatusError[source] = null;
  let report = null;
  let error = null;
  try {
    const scry = await loadScrySettings();
    if (!scry.url) throw new Error('Scry URL not set in Options');
    const granted = allowPrompt ? await ensureScryPermission(scry.url) : await hasScryPermission(scry.url);
    if (!granted) {
      throw new Error(allowPrompt
        ? 'access to Scry was declined'
        : `this browser has not granted the extension access to ${new URL(scry.url).origin} yet — click Refresh status to grant it`);
    }
    report = await reconcileStatusWithScry(scry, items, source === 'chatgpt' ? 'chatgpt' : 'claude');
  } catch (e) {
    error = e.message || String(e);
  }
  // A newer pass started while this one was in flight: its answer wins.
  if (reconcileStatusTokens[source] !== myToken) return;
  reconcileReports[source] = report;
  reconcileStatusError[source] = error;
  if (source === activeSource && sourceLoaded[source]) {
    renderStatusError();
    applyFiltersAndSort();
  }
}

// Sync a list of raw items (from sourceItems[activeSource]) via the shared
// sync core, with the bounded pool + progress modal. Returns
// { synced, failed, cancelled }. ctx.onStatus (wired through syncBatch's
// opts.onStatus) surfaces ChatGPT's "files N/M" / "rate limited — waiting
// Ns" sub-status as a transient suffix on the progress text, reverting to the
// base header once the in-flight item finishes.
async function syncCandidateList(candidates, scry, headerText) {
  const total = candidates.length;

  const progressModal = document.getElementById('progressModal');
  const progressBar = document.getElementById('progressBar');
  const progressText = document.getElementById('progressText');
  const progressStats = document.getElementById('progressStats');
  progressBar.style.width = '0%';
  progressStats.textContent = '';
  progressText.textContent = headerText;
  progressModal.style.display = 'block';

  const signal = { aborted: false };
  document.getElementById('cancelExport').onclick = () => {
    signal.aborted = true;
    progressModal.style.display = 'none';
    showToast('Sync cancelled', true);
  };

  const syncedMap = await getScrySyncedMap();
  let synced = 0, failed = 0;
  const source = SOURCES[activeSource];
  const ctx = sourceCtx[activeSource];

  const result = await syncBatch(source, ctx, scry, candidates, {
    signal,
    onStatus: (text) => {
      progressText.textContent = text ? `${headerText} — ${text}` : headerText;
    },
    onProgress: async ({ done, item, ok }) => {
      if (ok) synced++; else failed++;
      syncedMap[item.uuid] = item.updated_at;
      progressBar.style.width = `${Math.round((done / total) * 100)}%`;
      progressText.textContent = headerText;
      progressStats.textContent = `${synced} synced, ${failed} failed of ${total}`;
      await setScrySyncedMap(syncedMap);
    },
  });

  for (const { item, result: r } of result.succeeded) {
    syncedMap[item.uuid] = (r && r.updatedAt) || item.updated_at;
  }
  await setScrySyncedMap(syncedMap);

  progressModal.style.display = 'none';
  await refreshSyncStatus();
  if (result.failed.length > 0) {
    console.warn('Scry sync failures:', result.failed.map(
      ({ item, error }) => `${item.title || item.name || item.uuid}: ${error.message}`));
  }
  return { synced, failed, cancelled: signal.aborted };
}

// "Sync selected" — the checkbox-driven bulk action. Replaces the old
// Claude-only "Sync all to Scry" button: select-all (the header checkbox) +
// Sync selected covers the same "sync everything" case without a second,
// redundant button.
async function syncSelectedToScry() {
  const scry = await loadScrySettings();
  if (!scry.url) { showToast('Set your Scry URL in Options first', true); return; }
  if (!(await ensureScryPermission(scry.url))) { showToast('Host permission for Scry was declined', true); return; }
  if (selectedConversations.size === 0) {
    showToast('Select conversation(s) to sync first (checkbox) — or use "Sync last N days"', true);
    return;
  }

  const raw = sourceItems[activeSource] || [];
  const candidates = raw.filter((it) => selectedConversations.has(it.uuid));
  const total = candidates.length;
  const r = await syncCandidateList(candidates, scry, `Syncing ${total} conversation${total === 1 ? '' : 's'} to Scry…`);
  if (r.cancelled) return;
  if (r.failed > 0) {
    showToast(`Synced ${r.synced}/${total} to Scry — ${r.failed} failed (see console)`, true);
  } else {
    showToast(`Synced ${r.synced} conversation${r.synced === 1 ? '' : 's'} to Scry ✓`);
  }
}

// "Sync last N days" — independent of the checkbox selection; syncs whatever
// in the active source's already-loaded list is new/changed in that window.
async function syncRecentToScry(days) {
  const scry = await loadScrySettings();
  if (!scry.url) { showToast('Set your Scry URL in Options first', true); return; }
  if (!(await ensureScryPermission(scry.url))) { showToast('Host permission for Scry was declined', true); return; }

  let candidates = (sourceItems[activeSource] || []).slice();
  candidates = selectConversationsSince(candidates, Date.now() - days * 86400000);
  const syncedMap = await getScrySyncedMap();
  candidates = filterUnsynced(candidates, syncedMap);

  const total = candidates.length;
  if (total === 0) { showToast('Nothing to sync — Scry is up to date'); return; }

  const r = await syncCandidateList(candidates, scry, `Syncing ${total} conversation${total === 1 ? '' : 's'} to Scry…`);
  if (r.cancelled) return;
  if (r.failed > 0) {
    showToast(`Synced ${r.synced}/${total} to Scry — ${r.failed} failed (see console)`, true);
  } else {
    showToast(`Synced ${r.synced} conversation${r.synced === 1 ? '' : 's'} to Scry ✓`);
  }
}

// Reconcile against Scry: ask which enumerated conversations are missing or
// incompletely captured, then re-sync exactly those. For Claude this is the
// completeness gate run before Delete; for ChatGPT it's just "catch me up".
async function reconcileAndSyncUI() {
  const scry = await loadScrySettings();
  if (!scry.url) { showToast('Set your Scry URL in Options first', true); return; }
  if (!(await ensureScryPermission(scry.url))) { showToast('Host permission for Scry was declined', true); return; }

  const source = SOURCES[activeSource];
  const ctx = sourceCtx[activeSource];
  const items = (sourceItems[activeSource] || []).filter((c) => c && c.uuid);
  if (items.length === 0) { showToast('Nothing to reconcile — load conversations first', true); return; }
  showToast(`Reconciling ${items.length} conversations with Scry…`);

  const progressModal = document.getElementById('progressModal');
  const progressBar = document.getElementById('progressBar');
  const progressText = document.getElementById('progressText');
  const progressStats = document.getElementById('progressStats');

  const signal = { aborted: false };
  document.getElementById('cancelExport').onclick = () => {
    signal.aborted = true;
    progressModal.style.display = 'none';
    showToast('Sync cancelled', true);
  };

  const syncedMap = await getScrySyncedMap();
  let synced = 0, failed = 0;
  let modalShown = false;

  let outcome;
  try {
    outcome = await reconcileAndSync(source, ctx, scry, items, {
      signal,
      onStatus: (text) => {
        if (modalShown) progressText.textContent = text ? `Reconcile: re-syncing… — ${text}` : 'Reconcile: re-syncing…';
      },
      onProgress: async ({ done, total, item, ok }) => {
        if (!modalShown) {
          modalShown = true;
          progressBar.style.width = '0%';
          progressStats.textContent = '';
          progressText.textContent = `Reconcile: re-syncing ${total}…`;
          progressModal.style.display = 'block';
        }
        if (ok) synced++; else failed++;
        syncedMap[item.uuid] = item.updated_at;
        progressBar.style.width = `${Math.round((done / total) * 100)}%`;
        progressText.textContent = `Reconcile: re-syncing ${total}…`;
        progressStats.textContent = `${synced} synced, ${failed} failed of ${total}`;
        await setScrySyncedMap(syncedMap);
      },
    });
  } catch (e) {
    console.error('Reconcile failed', e);
    showToast(`Reconcile failed: ${e.message}`, true);
    return;
  }

  const { report, toSync } = outcome;
  refreshReconcileStatus(activeSource); // re-run the read-only status pass now that the sync is done
  const s = report.summary || {};
  console.log('Scry reconcile:', s, 'extra(in Scry, not listed):', report.extra);

  if (modalShown) {
    for (const { item, result: r } of outcome.succeeded) {
      syncedMap[item.uuid] = (r && r.updatedAt) || item.updated_at;
    }
    await setScrySyncedMap(syncedMap);
    progressModal.style.display = 'none';
    await refreshSyncStatus();
  }

  if (toSync.length === 0) {
    showToast(`✓ Scry holds all ${s.complete || items.length} conversations with full fidelity`);
    return;
  }
  if (signal.aborted) return;

  const breakdown = `${s.missing || 0} missing + ${s.incomplete || 0} incomplete + ${s.stale || 0} stale`;
  showToast(
    outcome.failed.length > 0
      ? `Reconcile (${breakdown}): re-synced ${synced}/${toSync.length} — ${outcome.failed.length} failed (see console)`
      : `Reconciled (${breakdown}) ✓ re-synced ${synced}. Run again to confirm 0 remaining.`,
    outcome.failed.length > 0,
  );
}

// Phase 3 — the gated delete. Claude was the original owner ruling; ChatGPT
// was enabled by owner ruling 2026-10-31 (deleteSelectedFromChatGpt below). The
// button is hidden on any source without SOURCES[s].delete and each flow
// guards itself. Claude logic is UNCHANGED from the pre-phase-3 page: fetch
// each selected conversation's body LIVE from Claude, ask Scry's
// verify-deletable gate which are cleared, confirm, then delete only the
// cleared ids.
function deleteSelected() {
  return activeSource === 'chatgpt' ? deleteSelectedFromChatGpt(chatGptEntryOptions('delete')) : deleteSelectedFromClaude();
}

async function deleteSelectedFromClaude() {
  if (activeSource !== 'claude') return;

  const scry = await loadScrySettings();
  if (!scry.url) { showToast('Set your Scry URL in Options first', true); return; }
  if (!(await ensureScryPermission(scry.url))) { showToast('Host permission for Scry was declined', true); return; }
  const orgId = sourceCtx.claude.orgId;
  if (!orgId) { showToast('Organization not detected yet — try again in a moment', true); return; }

  const selected = (sourceItems.claude || []).filter((c) => selectedConversations.has(c.uuid));
  if (selected.length === 0) {
    showToast('Select the conversation(s) to delete first (checkbox)', true);
    return;
  }

  const progressModal = document.getElementById('progressModal');
  const progressBar = document.getElementById('progressBar');
  const progressText = document.getElementById('progressText');
  const progressStats = document.getElementById('progressStats');
  progressBar.style.width = '0%';
  progressStats.textContent = '';
  progressText.textContent = `Verifying ${selected.length} conversation(s) live against Scry…`;
  progressModal.style.display = 'block';

  let cancelled = false;
  document.getElementById('cancelExport').onclick = () => {
    cancelled = true; progressModal.style.display = 'none'; showToast('Delete cancelled', true);
  };

  const concurrency = (scry.concurrency && scry.concurrency > 0) ? scry.concurrency : 4;
  const items = [];
  const fetchFailed = [];
  let done = 0;
  await runPool(selected, concurrency, async (conv) => {
    if (cancelled) return;
    try {
      const live = await fetchConversationBody(orgId, conv.uuid);
      items.push({ source_id: conv.uuid, live_body: live });
    } catch (e) {
      fetchFailed.push(`${conv.name || conv.uuid}: ${e.message}`);
    }
    done++;
    progressBar.style.width = `${Math.round((done / selected.length) * 100)}%`;
    progressStats.textContent = `${done}/${selected.length} fetched`;
  });
  if (cancelled) return;

  let report;
  try {
    report = await verifyDeletableWithScry(scry, items);
  } catch (e) {
    progressModal.style.display = 'none';
    console.error('verify-deletable failed', e);
    showToast(`Delete gate failed: ${e.message}`, true);
    return;
  }
  progressModal.style.display = 'none';

  const { cleared, blocked } = partitionDeletableReport(report);
  console.log('Delete gate summary:', report.summary,
              '\ncleared:', cleared, '\nblocked:', blocked, '\nfetch failures:', fetchFailed);

  if (cleared.length === 0) {
    showToast(`0 cleared for deletion — ${blocked.length} blocked, ${fetchFailed.length} fetch-failed (see console)`, true);
    return;
  }

  const skipped = blocked.length + fetchFailed.length;
  const msg =
    `Permanently delete ${cleared.length} conversation(s) from Claude?\n\n` +
    `Each is verified fully captured in Scry — its live body still matches the ` +
    `stored archive message-for-message.\n\n` +
    (skipped > 0
      ? `${skipped} selected were NOT cleared (${blocked.length} blocked, ` +
        `${fetchFailed.length} fetch-failed) and will be SKIPPED — see console.\n\n`
      : '') +
    `This CANNOT be undone at Claude. Scry keeps its copy.`;
  if (!window.confirm(msg)) { showToast('Delete cancelled'); return; }

  const clearedSet = new Set(cleared);
  const toDelete = selected.filter((c) => clearedSet.has(c.uuid));
  progressText.textContent = `Deleting ${toDelete.length} from Claude…`;
  progressBar.style.width = '0%';
  progressStats.textContent = '';
  progressModal.style.display = 'block';

  let deleted = 0, failed = 0, ddone = 0;
  const delFailures = [];
  for (const conv of toDelete) {
    if (cancelled) break;
    try {
      const r = await deleteClaudeConversation(orgId, conv.uuid);
      if (!r.ok) throw new Error(`DELETE ${r.status}`);
      deleted++;
      selectedConversations.delete(conv.uuid);
    } catch (e) {
      failed++;
      delFailures.push(`${conv.name || conv.uuid}: ${e.message}`);
      console.error('Claude delete failed for', conv.uuid, e);
    }
    ddone++;
    progressBar.style.width = `${Math.round((ddone / toDelete.length) * 100)}%`;
    progressStats.textContent = `${deleted} deleted, ${failed} failed of ${toDelete.length}`;
    await new Promise((r) => setTimeout(r, 300));
  }
  progressModal.style.display = 'none';
  if (delFailures.length) console.warn('Claude delete failures:', delFailures);
  if (deleted > 0) await loadSourceWithErrorHandling('claude');
  showToast(
    failed > 0
      ? `Deleted ${deleted}/${toDelete.length} from Claude — ${failed} failed (see console)`
      : `Deleted ${deleted} from Claude ✓ (Scry keeps the copy)`,
    failed > 0,
  );
}

// ChatGPT's gated delete (owner ruling 2026-10-31). The orchestration lives in
// chatgpt_adapter.js (runChatGptGatedDelete: sequential live body fetch through
// the 429-aware gate, Scry's verify-deletable gate with source_type chatgpt,
// delete + verify ONLY cleared ids). This function is just the page chrome.
async function deleteSelectedFromChatGpt({ checkOnly = false } = {}) {
  if (activeSource !== 'chatgpt') return;

  const scry = await loadScrySettings();
  if (!scry.url) { showToast('Set your Scry URL in Options first', true); return; }
  if (!(await ensureScryPermission(scry.url))) { showToast('Host permission for Scry was declined', true); return; }

  const selected = (sourceItems.chatgpt || []).filter((c) => selectedConversations.has(c.uuid));
  if (selected.length === 0) {
    showToast(`Select the conversation(s) to ${checkOnly ? 'check' : 'delete'} first (checkbox; the header checkbox selects every listed row)`, true);
    return;
  }

  const progressModal = document.getElementById('progressModal');
  const progressBar = document.getElementById('progressBar');
  const progressText = document.getElementById('progressText');
  const progressStats = document.getElementById('progressStats');
  progressBar.style.width = '0%';
  progressStats.textContent = '';
  progressText.textContent = `Verifying ${selected.length} conversation(s) live against Scry…`;
  progressModal.style.display = 'block';

  let cancelled = false;
  document.getElementById('cancelExport').onclick = () => {
    cancelled = true; progressModal.style.display = 'none'; showToast('Delete cancelled', true);
  };

  let out;
  try {
    const token = sourceCtx.chatgpt.token || await getChatGptAccessToken();
    sourceCtx.chatgpt.token = token;
    out = await runChatGptGatedDelete({
      token,
      selected: selected.map((c) => ({ uuid: c.uuid, name: c.name || c.title })),
      verifyWithScry: (items) => verifyDeletableWithScry(scry, items, 'chatgpt'),
      checkOnly,
      // Blocked only on files not held: re-sync through the NORMAL ChatGPT
      // ingest (fetches bytes, reports dead files as file_failures), then the
      // gate re-verifies those ids once.
      resync: (c) => SOURCES.chatgpt.syncOne({ ...sourceCtx.chatgpt, token }, { uuid: c.uuid, name: c.name }, scry),
      isCancelled: () => cancelled,
      onProgress: (phase, text, frac) => {
        progressText.textContent = phase === 'delete'
          ? 'Re-checking and deleting from ChatGPT…'
          : phase === 'resync' ? 'Re-syncing conversations with missing files…'
          : `Verifying ${selected.length} conversation(s) live against Scry…`;
        progressBar.style.width = `${Math.round(frac * 100)}%`;
        progressStats.textContent = text;
      },
      confirm: async (info) => {
        progressModal.style.display = 'none';
        const msg =
          `Permanently delete ${info.cleared} conversation(s) from ChatGPT?\n\n` +
          `Each is verified fully captured in Scry — its live body still matches the ` +
          `stored archive.\n\n` +
          (info.skipped > 0
            ? `${info.skipped} selected were NOT cleared (${info.blocked} blocked, ` +
              `${info.fetchFailed} fetch-failed, ${info.refused} refused id, ${info.notAttempted} not fetched) and will be SKIPPED — see console.\n\n`
            : '') +
          `This CANNOT be undone at ChatGPT. Scry keeps its copy.`;
        const ok = window.confirm(msg);
        if (ok) {
          progressText.textContent = `Deleting ${info.cleared} from ChatGPT…`;
          progressBar.style.width = '0%';
          progressStats.textContent = '';
          progressModal.style.display = 'block';
        }
        return ok;
      },
    });
  } catch (e) {
    progressModal.style.display = 'none';
    console.error('ChatGPT delete flow failed', e);
    showToast(`Delete failed: ${e.message}`, true);
    return;
  }
  progressModal.style.display = 'none';
  if (cancelled && checkOnly) return;

  if (checkOnly) {
    showChatGptCheckReport(out.report);
    return;
  }

  console.log('ChatGPT delete gate summary:', out.summary, '\ncleared:', out.cleared,
              '\nblocked:', out.blocked, '\nfetch failures:', out.fetchFailed, '\nrefused:', out.refused);
  if (out.failed.length) console.warn('ChatGPT delete failures:', out.failed);
  if (out.notAttempted.length) console.warn('ChatGPT delete not attempted (rate limited):', out.notAttempted);
  if (out.changedSinceCheck.length) console.warn('ChatGPT delete skipped, changed since the check:', out.changedSinceCheck);

  if (out.cleared.length === 0 && !cancelled) {
    showToast(`0 cleared for deletion — ${out.blocked.length} blocked, ${out.fetchFailed.length} fetch-failed, ${out.refused.length} refused (see console)`, true);
    return;
  }
  const wasCancelled = cancelled || out.cancelled;
  if (wasCancelled && out.deleted.length === 0 && out.failed.length === 0) { showToast('Delete cancelled'); return; }

  // Some ids may already be gone at ChatGPT: always refresh the list and
  // drop the selection when cancelled, then report counts like a normal finish.
  for (const id of out.deleted) selectedConversations.delete(id);
  if (wasCancelled) selectedConversations.clear();
  if (out.deleted.length > 0 || wasCancelled) await loadSourceWithErrorHandling('chatgpt');
  const bad = out.failed.length;
  const waiting = out.notAttempted.length;
  const changed = out.changedSinceCheck.length;
  const notRun = wasCancelled ? Math.max(0, out.cleared.length - out.deleted.length - bad - changed - waiting) : 0;
  if (wasCancelled) {
    showToast(`Cancelled — deleted ${out.deleted.length} from ChatGPT, ${bad} failed, ${waiting + notRun} not attempted` +
      (changed > 0 ? `, ${changed} changed since the check` : '') + ' (see console)', true);
    return;
  }
  showToast(
    bad > 0 || waiting > 0 || changed > 0
      ? `Deleted ${out.deleted.length}/${out.cleared.length} from ChatGPT — ${bad} failed` +
        (changed > 0 ? `, ${changed} changed since the check (skipped)` : '') +
        (waiting > 0 ? `, ${waiting} not attempted (rate limited — try again later)` : '') + ' (see console)'
      : `Deleted ${out.deleted.length} from ChatGPT ✓ (verified gone; Scry keeps the copy)`,
    bad > 0 || waiting > 0 || changed > 0,
  );
}

// Check-only result: counts by reason category + a per-conversation list the
// owner can copy. Pure text building lives in chatgpt_adapter.js.
let lastChatGptCheckText = '';
function showChatGptCheckReport(report) {
  const c = report.counts;
  const cats = Object.keys(c.byCategory).sort()
    .map((k) => `${CHATGPT_CATEGORY_LABELS[k] || k}: ${c.byCategory[k]}`).join(' · ');
  document.getElementById('checkReportCounts').textContent =
    `Would delete ${c.wouldDelete} · blocked ${c.blocked} · fetch failed ${c.fetchFailed} · refused ${c.refused}` +
    (c.notAttempted ? ` · not attempted ${c.notAttempted}` : '') + (cats ? `\nBlocked by: ${cats}` : '');
  lastChatGptCheckText = formatChatGptCheckReport(report);
  document.getElementById('checkReportList').textContent = lastChatGptCheckText;
  document.getElementById('checkReportModal').style.display = 'block';
}

// Sync a single conversation from its row's Sync button, via the shared sync
// core (so a Claude stub gets the same reconcile-based skip smarts as the
// bulk paths — one behavior improvement over the old page's direct
// syncOneConversation call).
async function syncOneRow(uuid, title) {
  const scry = await loadScrySettings();
  if (!scry.url) { showToast('Set your Scry URL in Options first', true); return; }
  if (!(await ensureScryPermission(scry.url))) { showToast('Host permission for Scry was declined', true); return; }

  const source = SOURCES[activeSource];
  const ctx = sourceCtx[activeSource];
  const item = (sourceItems[activeSource] || []).find((it) => it.uuid === uuid);
  if (!item) { showToast('Conversation not found — try reloading', true); return; }

  showToast(`Syncing ${title || uuid}…`);
  try {
    const result = await syncBatch(source, ctx, scry, [item]);
    if (result.failed.length > 0) throw result.failed[0].error;

    const syncedMap = await getScrySyncedMap();
    const succ = result.succeeded[0];
    syncedMap[uuid] = (succ && succ.result && succ.result.updatedAt) || item.updated_at;
    await setScrySyncedMap(syncedMap);
    await refreshSyncStatus();
    showToast('Synced to Scry ✓');
  } catch (e) {
    console.error('Scry sync failed for', uuid, e);
    showToast(`Sync failed: ${e.message}`, true);
  }
}

// ===== event listeners =====

function setupEventListeners() {
  const settingsBtn = document.getElementById('settingsBtn');
  const settingsDropdown = document.getElementById('settingsDropdown');

  settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    settingsDropdown.classList.toggle('open');
    if (settingsDropdown.classList.contains('open')) {
      const orgDisplay = document.getElementById('orgIdDisplay');
      const orgId = sourceCtx.claude.orgId;
      if (orgId) {
        orgDisplay.textContent = orgId.substring(0, 8) + '...';
        orgDisplay.title = orgId;
      } else {
        orgDisplay.textContent = 'Not set';
      }
      const theme = document.documentElement.getAttribute('data-theme') || 'dark';
      document.getElementById('themeLabel').textContent = theme === 'dark' ? 'Dark' : 'Light';
    }
  });

  document.addEventListener('click', () => {
    settingsDropdown.classList.remove('open');
  });
  settingsDropdown.addEventListener('click', (e) => { e.stopPropagation(); });

  document.getElementById('themeToggle').addEventListener('click', () => {
    toggleTheme();
    const theme = document.documentElement.getAttribute('data-theme') || 'dark';
    document.getElementById('themeLabel').textContent = theme === 'dark' ? 'Dark' : 'Light';
  });

  document.getElementById('settingsOrgId').addEventListener('click', async () => {
    const orgId = sourceCtx.claude.orgId;
    if (!orgId) { showToast('No org ID set', true); return; }
    try {
      await navigator.clipboard.writeText(orgId);
      showToast('Org ID copied to clipboard');
    } catch (e) {
      showToast('Failed to copy org ID', true);
    }
    settingsDropdown.classList.remove('open');
  });

  document.getElementById('editOrgId').addEventListener('click', () => {
    window.location.href = chrome.runtime.getURL('options.html');
  });

  document.getElementById('advancedOptions').addEventListener('click', () => {
    window.location.href = chrome.runtime.getURL('options.html');
  });

  // Scoped to the ACTIVE source's conversations — a Claude-tab click doesn't
  // touch ChatGPT's sync state and vice versa.
  document.getElementById('markAllExported').addEventListener('click', async () => {
    const ids = (sourceItems[activeSource] || []).map((c) => c.uuid).filter(Boolean);
    const now = new Date().toISOString();
    for (const id of ids) exportTimestamps[id] = now;
    await setScrySyncedMap(exportTimestamps);
    applyFiltersAndSort();
    settingsDropdown.classList.remove('open');
    showToast(`Marked ${ids.length} conversations as exported`);
  });

  document.getElementById('markAllNew').addEventListener('click', async () => {
    const ids = (sourceItems[activeSource] || []).map((c) => c.uuid).filter(Boolean);
    for (const id of ids) delete exportTimestamps[id];
    await setScrySyncedMap(exportTimestamps);
    selectedConversations.clear();
    applyFiltersAndSort();
    autoSelectNewUpdated();
    settingsDropdown.classList.remove('open');
    showToast(`Marked ${ids.length} conversations as new`);
  });

  document.getElementById('backupData').addEventListener('click', () => {
    backupExtensionData((success, message) => showToast(message, !success));
    settingsDropdown.classList.remove('open');
  });

  let pendingImportMode = null;
  document.getElementById('restoreData').addEventListener('click', () => {
    settingsDropdown.classList.remove('open');
    showImportModeModal((mode) => {
      if (mode === null) return;
      pendingImportMode = mode;
      document.getElementById('restoreFileBrowse').click();
    });
  });

  document.getElementById('restoreFileBrowse').addEventListener('change', (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    const mode = pendingImportMode;
    pendingImportMode = null;
    if (!file || !mode) return;
    importBackup(file, mode, (success, message) => showToast(message, !success));
  });

  const searchInput = document.getElementById('searchInput');
  searchInput.addEventListener('input', (e) => {
    const searchBox = document.getElementById('searchBox');
    if (e.target.value) searchBox.classList.add('has-text');
    else searchBox.classList.remove('has-text');
    applyFiltersAndSort();
  });

  document.getElementById('clearSearch').addEventListener('click', () => {
    document.getElementById('searchInput').value = '';
    document.getElementById('searchBox').classList.remove('has-text');
    applyFiltersAndSort();
  });

  const filterBtn = document.getElementById('filterBtn');
  const filterDropdown = document.getElementById('filterDropdown');
  filterBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    filterDropdown.classList.toggle('open');
  });
  document.addEventListener('click', () => { filterDropdown.classList.remove('open'); });
  filterDropdown.addEventListener('click', (e) => { e.stopPropagation(); });

  document.querySelectorAll('.filter-option').forEach((option) => {
    option.addEventListener('click', () => {
      statusFilter = option.dataset.value;
      document.querySelectorAll('.filter-option').forEach((o) => o.classList.remove('selected'));
      option.classList.add('selected');
      filterBtn.classList.toggle('active', statusFilter !== 'all');
      filterDropdown.classList.remove('open');
      applyFiltersAndSort();
    });
  });
  document.querySelector('.filter-option[data-value="all"]').classList.add('selected');

  const syncSelectedBtn = document.getElementById('syncSelectedBtn');
  if (syncSelectedBtn) syncSelectedBtn.addEventListener('click', () => syncSelectedToScry());

  const syncRecentBtn = document.getElementById('syncRecentBtn');
  if (syncRecentBtn) {
    syncRecentBtn.addEventListener('click', () => {
      const days = parseInt(document.getElementById('syncRecentDays').value, 10);
      syncRecentToScry(Number.isFinite(days) && days > 0 ? days : 7);
    });
  }

  const refreshStatusBtn = document.getElementById('refreshStatusBtn');
  if (refreshStatusBtn) refreshStatusBtn.addEventListener('click', () => refreshReconcileStatus(activeSource, { allowPrompt: true }));

  const reconcileBtn = document.getElementById('reconcileBtn');
  if (reconcileBtn) reconcileBtn.addEventListener('click', () => reconcileAndSyncUI());

  const deleteFromClaudeBtn = document.getElementById('deleteFromClaudeBtn');
  if (deleteFromClaudeBtn) deleteFromClaudeBtn.addEventListener('click', () => deleteSelected());
  const checkBtn = document.getElementById('checkChatGptBtn');
  if (checkBtn) checkBtn.addEventListener('click', () => deleteSelectedFromChatGpt(chatGptEntryOptions('check')));
  const closeReport = document.getElementById('checkReportClose');
  if (closeReport) closeReport.addEventListener('click', () => { document.getElementById('checkReportModal').style.display = 'none'; });
  const copyReport = document.getElementById('checkReportCopy');
  if (copyReport) copyReport.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(lastChatGptCheckText); showToast('Report copied'); }
    catch (e) { showToast(`Copy failed: ${e.message}`, true); }
  });
}
