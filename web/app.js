"use strict";

/* ── DOM refs ─────────────────────────────────────────────────────── */
const $ = (id) => document.getElementById(id);
const queryInput     = $("query");
const resultsNode    = $("results");
const detailNode     = $("detail");
const metaNode       = $("meta");
const resultsCount   = $("results-count");
const isaSummary     = $("isa-summary");
const isaPanel       = $("isa-panel");
const isaFamiliesNode = $("isa-families");
const isaSubgroupsNode = $("isa-subgroups");
const themeToggle    = $("theme-toggle");
const themeIconLight = $("theme-icon-light");
const themeIconDark  = $("theme-icon-dark");
const shortcutsOverlay = $("shortcuts-overlay");

/* ── State ────────────────────────────────────────────────────────── */
let catalog = null;            // merged search-index-* shard payload
let searchEntries = [];
let searchTokenIndex = new Map();
let searchPrefixIndex = new Map();
let resultPool = [];
let activeKey = null;
let focusedIndex = -1;
let renderTimer = null;
let visibleSet = null;
let filterRenderScheduled = false;
let renderedCount = 0;
let loadMoreScheduled = false;
const INITIAL_RENDER_BATCH = 50;
const RENDER_BATCH_SIZE = 10;
const LOAD_MORE_THRESHOLD_PX = 600;

/* Viewport virtualisation — keep only rows inside the visible window
 * (plus a small buffer) in the DOM. Row height must match .result in
 * style.css. */
const ROW_HEIGHT_PX = 68;
const VIEWPORT_BUFFER_ROWS = 30;
let virtualWrap = null;
let virtualRange = { start: -1, end: -1 };

/* The data module (web/data.js) holds the search-index fetch, the detail
 * chunk caches, the schema check and the measurement rows, so other pages
 * can import it. app.js is a classic script, so it binds the exports for
 * its call sites and starts the bootstrap once the import settles. */
let fetchJson = null;
let chunkPrefix = null;
let loadChunk = null;
let loadIntrinsic = null;
let loadEncodingsShard = null;
let schemaCheck = null;
let prefetchIntrinsicChunks = null;
const dataReady = import("./data.js").then((m) => {
  fetchJson = m.fetchJson;
  chunkPrefix = m.chunkPrefix;
  loadChunk = m.loadChunk;
  loadIntrinsic = m.loadIntrinsic;
  loadEncodingsShard = m.loadEncodingsShard;
  schemaCheck = m.schemaCheck;
  prefetchIntrinsicChunks = m.prefetchIntrinsicChunks;
});

/* ISA state */
let defaultEnabledIsas = new Set(["SSE", "AVX", "AVX-512"]);
let availableIsas = [];
let enabledIsas = new Set();
let enableAllIsas = false;
let enabledSubIsas = new Map();

/* Kind (intrinsic vs instruction/asm) filter — both enabled by default. */
const enabledKinds = new Set(["intrinsic", "instruction"]);

/* Perf source-kind filter — toggle modeled vs measured perf tables.
   Persisted to localStorage like the theme so the choice survives reloads. */
const _storedPerfKinds = (() => {
  try {
    const raw = localStorage.getItem("simdref-perf-kinds");
    if (raw) return new Set(JSON.parse(raw));
  } catch (_) { /* ignore */ }
  return new Set(["measured", "modeled"]);
})();
const enabledPerfKinds = _storedPerfKinds;
function persistPerfKinds() {
  try {
    localStorage.setItem("simdref-perf-kinds", JSON.stringify([...enabledPerfKinds]));
  } catch (_) { /* ignore */ }
}

let FAMILY_SUB_ORDER = {};
let DEFAULT_SUBS = {};
let isaFamilyOrder = {};
let ARCH_PRESETS = {};
// chip_families from filter_spec.json: the families shown as chips, in
// order. Null keeps the old behavior (every available family is a chip).
let chipFamilies = null;
let enabledArmArch = null; // null = no filter; Set of "A32"|"A64"|"BOTH" when active
let activeCategory = null; // null = no filter; Intel intrinsic category when set

/* SM floor facet. smLevels comes from the export's FilterSpec.sm_levels
   (no hand list); the choice filters CUDA/PTX rows by their shard "sm"
   floor and persists in storage like the preset choice. */
let smLevels = [];
let activeSm = null; // null = no filter; one "sm_XX" string from sm_levels
function persistSm() {
  try {
    if (activeSm) localStorage.setItem("simdref-sm", activeSm);
    else localStorage.removeItem("simdref-sm");
  } catch (_) { /* ignore */ }
}

/* ── Theme ────────────────────────────────────────────────────────── */
function getEffectiveTheme() {
  const stored = localStorage.getItem("simdref-theme");
  if (stored) return stored;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("simdref-theme", theme);
  themeIconLight.style.display = theme === "dark" ? "none" : "";
  themeIconDark.style.display = theme === "dark" ? "" : "none";
  // Swap the hljs stylesheet if it's been loaded.
  const light = document.getElementById("hljs-theme-light");
  const dark  = document.getElementById("hljs-theme-dark");
  if (light) light.disabled = theme === "dark";
  if (dark)  dark.disabled  = theme !== "dark";
}

function toggleTheme() {
  applyTheme(getEffectiveTheme() === "dark" ? "light" : "dark");
}

applyTheme(getEffectiveTheme());

/* ── Helpers ──────────────────────────────────────────────────────── */
function esc(v) {
  return String(v ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function canonUrl(v) {
  if (!v) return "";
  if (String(v).startsWith("http")) return v;
  return "https://www." + String(v).replace(/^\/+/, "");
}

function displayInstr(v) {
  return String(v || "").trim();
}

function tokens(v) {
  return String(v || "").toLowerCase().match(/[a-z0-9]+/g) || [];
}

function displayIsa(values) {
  return Array.isArray(values) ? (values.join(", ") || "-") : String(values || "-");
}

// Arch and ISA badges: the second renders only when its text differs from
// the first, because a CUDA row names the same string on both.
function resultIsaBadges(item) {
  const arch = item.display_architecture || item.architecture || "-";
  const isa = item.display_isa || displayIsa(item.isa);
  return `<span class="result-isa">${esc(arch)}</span>`
    + (isa === arch ? "" : `<span class="result-isa">${esc(isa)}</span>`);
}

function kvArchIsa(item) {
  const arch = item.display_architecture || item.architecture;
  const isa = item.display_isa || displayIsa(item.isa);
  return kvChip("Arch", arch) + (isa === arch ? "" : kvChip("ISA", isa));
}

// Doc-sections heading: name the doc source the record carries. Arm doc
// sections come from the ACLE. A record with no doc source gets a plain
// heading.
function docSectionTitle(detail) {
  if (String(detail.architecture || "").toLowerCase() === "arm") return "ACLE documentation";
  const src = (detail.metadata || {}).doc_source;
  return src ? `${src.replaceAll("-", " ")} documentation` : "Documentation";
}

function defaultSubsForFamily(family) {
  const order = FAMILY_SUB_ORDER[family] || [];
  const defaults = DEFAULT_SUBS[family] || new Set(order);
  return new Set(order.filter(sub => defaults.has(sub)));
}

/* Every family the UI can name: the chip list plus the families the
   export holds. A chip_families entry stays listed with no rows (TUI
   parity). */
function listedIsas() {
  return chipFamilies ? [...new Set([...chipFamilies, ...availableIsas])] : [...availableIsas];
}

function initEnabledSubIsas() {
  enabledSubIsas = new Map();
  for (const family of availableIsas) {
    enabledSubIsas.set(family, FAMILY_SUB_ORDER[family] ? defaultSubsForFamily(family) : new Set());
  }
}

function ensureManualIsaState() {
  if (!enableAllIsas) return;
  enableAllIsas = false;
  enabledIsas = new Set(listedIsas());
  for (const family of availableIsas) {
    if (FAMILY_SUB_ORDER[family]) enabledSubIsas.set(family, new Set(FAMILY_SUB_ORDER[family]));
  }
}

function isaVisible(item) {
  if (enableAllIsas) return true;
  for (const family of (item.isa_families || [])) {
    if (!enabledIsas.has(family)) continue;
    if (!FAMILY_SUB_ORDER[family]) return true;
    const enabledSubs = enabledSubIsas.get(family);
    const entrySubs = item.isa_subs || [];
    if (entrySubs.some(subIsa => enabledSubs && enabledSubs.has(subIsa))) return true;
  }
  return false;
}

function armArchVisible(item) {
  if (!enabledArmArch) return true;
  if (!(item.isa_families || []).includes("Arm")) return true;
  // Rows without a bucket, such as all instructions, are A64.
  return enabledArmArch.has(item.arm_arch || "A64");
}

/* The numeric level of an "sm_XX" floor string. Same split-based parse
   as simdref filters.sm_number: a suffix letter stays in the label but
   not in the number ("sm_90a" is 90). A string with no digits reads as
   NaN and hides its row. */
function smNumber(value) {
  const text = String(value).trim().split("_").pop();
  let digits = "";
  for (const ch of text) {
    if (ch < "0" || ch > "9") break;
    digits += ch;
  }
  return digits ? parseInt(digits, 10) : NaN;
}

/* simdref filters.runs_on_sm, per family: a CUDA or PTX row passes its
   floor when the floor is null or at most the chosen level. Rows of
   other families are not filtered. */
function smRowVisible(item) {
  if (!activeSm) return true;
  const smRow = (item.isa_families || []).some((f) => {
    const lo = String(f).toLowerCase();
    return lo === "cuda" || lo === "ptx";
  });
  if (!smRow || !item.sm) return true;
  return smNumber(item.sm) <= smNumber(activeSm);
}

/* ── Bucket indexes (built once after load) ─────────────────────────
 * Filter toggles intersect small buckets instead of scanning ~140k
 * entries. Buckets:
 *   byKind:     "intrinsic" | "instruction"       -> entry indexes
 *   byFamily:   family name                        -> entry indexes
 *   byArmArch:  "A32" | "A64" | "BOTH" | "__none"  -> entry indexes
 */
let bucketsBuilt = false;
const byKind = new Map();
const byFamily = new Map();
const byArmArch = new Map();
const byCategory = new Map();

function _pushBucket(map, key, i) {
  let arr = map.get(key);
  if (!arr) { arr = []; map.set(key, arr); }
  arr.push(i);
}

function buildBuckets() {
  byKind.clear(); byFamily.clear(); byArmArch.clear(); byCategory.clear();
  extendBuckets(searchEntries, 0);
  bucketsBuilt = true;
}

/* Append ``entries`` to the kind/family/arm-arch/category buckets at
 * absolute positions ``baseIndex + offset``. Used by Phase-2 intrinsic
 * ingest so newly-arrived entries are reachable via the kind filter
 * without rebuilding from scratch. */
function extendBuckets(entries, baseIndex) {
  for (let k = 0; k < entries.length; k++) {
    const e = entries[k];
    const i = baseIndex + k;
    _pushBucket(byKind, e.kind, i);
    const fams = e.item.isa_families || [];
    if (fams.length === 0) _pushBucket(byFamily, "__none", i);
    for (const f of fams) _pushBucket(byFamily, f, i);
    const arch = e.item.arm_arch || "A64"; // as in armArchVisible
    _pushBucket(byArmArch, arch, i);
    _pushBucket(byCategory, e.item.category || "__none", i);
  }
}

function _unionKeys(map, keys) {
  const out = new Set();
  for (const k of keys) {
    const list = map.get(k);
    if (!list) continue;
    for (const i of list) out.add(i);
  }
  return out;
}

function rebuildVisibleSet() {
  if (!bucketsBuilt) buildBuckets();
  // Kind filter: union of enabled-kind buckets.
  let cand = _unionKeys(byKind, [...enabledKinds]);

  // ISA family/sub-family filter — keep the existing predicate for the
  // sub-ISA case (FAMILY_SUB_ORDER), but short-circuit at the family
  // bucket first to avoid scanning every row.
  if (!enableAllIsas) {
    const famCand = _unionKeys(byFamily, [...enabledIsas]);
    cand = _intersect(cand, famCand);
    // Sub-ISA filtering — may still require a per-entry check when
    // enabledSubIsas doesn't match the family default.
    const needsSubCheck = [...enabledIsas].some(f => FAMILY_SUB_ORDER[f]);
    if (needsSubCheck) {
      cand = _filterSet(cand, (i) => isaVisible(searchEntries[i].item));
    }
  }

  if (enabledArmArch) {
    // Non-Arm entries are never filtered out. Union of:
    //   * arm_arch bucket entries (Arm, bucketed by A32/A64/BOTH)
    //   * entries whose families don't include "Arm"
    const armCand = _unionKeys(byArmArch, [...enabledArmArch]);
    const nonArm = _filterSet(cand, (i) => !(searchEntries[i].item.isa_families || []).includes("Arm"));
    // armCand ∩ cand, ∪ nonArm
    const intersect = new Set();
    for (const i of armCand) if (cand.has(i)) intersect.add(i);
    for (const i of nonArm) intersect.add(i);
    cand = intersect;
  }

  if (activeCategory) {
    // Same shape as the arm_arch facet: entries with no category pass
    // through, only category-carrying rows get narrowed.
    const catCand = _unionKeys(byCategory, [activeCategory]);
    const passthrough = _filterSet(cand, (i) => !searchEntries[i].item.category);
    const intersect = new Set();
    for (const i of catCand) if (cand.has(i)) intersect.add(i);
    for (const i of passthrough) intersect.add(i);
    cand = intersect;
  }

  if (activeSm) {
    // SM floor gate: only CUDA/PTX rows with a too-high floor hide.
    cand = _filterSet(cand, (i) => smRowVisible(searchEntries[i].item));
  }

  visibleSet = cand;
}

function _intersect(a, b) {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  const out = new Set();
  for (const i of small) if (big.has(i)) out.add(i);
  return out;
}

function _filterSet(s, pred) {
  const out = new Set();
  for (const i of s) if (pred(i)) out.add(i);
  return out;
}

function resultMarkup(entries, offset = 0) {
  return entries.map((e, i) => `
    <article class="result ${e.kind}-kind ${e.key === activeKey ? "active" : ""} ${offset + i === focusedIndex ? "focused" : ""}" data-key="${esc(e.key)}" data-index="${offset + i}">
      <div class="result-top">
        <span class="result-kind ${e.kind}">${esc(e.kind)}</span>
        ${resultIsaBadges(e.item)}
      </div>
      <div class="result-title">${esc(e.title)}</div>
      <div class="result-meta">
        ${e.item.lat && e.item.lat !== "-" ? `<span class="result-perf">LAT ${esc(e.item.lat)}</span>` : ""}
        ${e.item.cpi && e.item.cpi !== "-" ? `<span class="result-perf">CPI ${esc(e.item.cpi)}</span>` : ""}
      </div>
      <div class="result-summary">${esc(e.subtitle || "")}</div>
    </article>
  `).join("");
}

function syncResultsCount(query) {
  const shown = Math.min(renderedCount, resultPool.length);
  if (query) {
    resultsCount.textContent = shown < resultPool.length
      ? `Showing ${shown} of ${resultPool.length} results for "${query}"`
      : `${resultPool.length} result${resultPool.length !== 1 ? "s" : ""} for "${query}"`;
  } else if (catalog && Array.isArray(catalog.intrinsics) && Array.isArray(catalog.instructions)) {
    // Empty-query hint: show the catalog size so visitors know the index loaded.
    const nI = catalog.intrinsics.length;
    const nA = catalog.instructions.length;
    resultsCount.textContent = shown < resultPool.length
      ? `Showing ${shown} of ${resultPool.length} (${nI} intrinsics · ${nA} instructions)`
      : `${nI} intrinsics · ${nA} instructions`;
  } else {
    resultsCount.textContent = shown < resultPool.length
      ? `Showing ${shown} of ${resultPool.length} results`
      : `${resultPool.length} results`;
  }
}

function _ensureVirtualWrap() {
  if (virtualWrap && virtualWrap.isConnected) return virtualWrap;
  resultsNode.innerHTML = '<div class="results-virtual"></div>';
  virtualWrap = resultsNode.firstElementChild;
  return virtualWrap;
}

function _visibleRowRange() {
  const top = resultsNode.scrollTop;
  const h = resultsNode.clientHeight;
  const first = Math.max(0, Math.floor(top / ROW_HEIGHT_PX) - VIEWPORT_BUFFER_ROWS);
  const last = Math.min(resultPool.length, Math.ceil((top + h) / ROW_HEIGHT_PX) + VIEWPORT_BUFFER_ROWS);
  return [first, last];
}

function _rowMarkup(entry, index) {
  return `<article class="result ${entry.kind}-kind ${entry.key === activeKey ? "active" : ""} ${index === focusedIndex ? "focused" : ""}" data-key="${esc(entry.key)}" data-index="${index}" style="top:${index * ROW_HEIGHT_PX}px">
      <div class="result-top">
        <span class="result-kind ${entry.kind}">${esc(entry.kind)}</span>
        ${resultIsaBadges(entry.item)}
      </div>
      <div class="result-title">${esc(entry.title)}</div>
      <div class="result-meta">
        ${entry.item.lat && entry.item.lat !== "-" ? `<span class="result-perf" title="best over cores">LAT ${esc(entry.item.lat)}</span>` : ""}
        ${entry.item.cpi && entry.item.cpi !== "-" ? `<span class="result-perf" title="best over cores">CPI ${esc(entry.item.cpi)}</span>` : ""}
      </div>
      <div class="result-summary">${esc(entry.subtitle || "")}</div>
    </article>`;
}

function renderVisibleResults(reset = false) {
  const wrap = _ensureVirtualWrap();
  wrap.style.height = (resultPool.length * ROW_HEIGHT_PX) + "px";
  const [first, last] = _visibleRowRange();
  if (reset || first !== virtualRange.start || last !== virtualRange.end) {
    let html = "";
    for (let i = first; i < last; i++) html += _rowMarkup(resultPool[i], i);
    wrap.innerHTML = html;
    virtualRange = { start: first, end: last };
  }
  renderedCount = last;
}

function loadMoreResults() {
  // With virtualisation there's no incremental "load more" — the
  // viewport already shows what's needed. Kept for API parity.
  renderVisibleResults(false);
  syncResultsCount(queryInput.value.trim());
}

function maybeLoadMoreResults() {
  renderVisibleResults(false);
}

/* ── ISA sort key (chronological) ─────────────────────────────────── */
const chronology = {
  "I86": [0,0], "MMX": [1,0],
  "SSE": [2,0], "SSE2": [2,1], "SSE3": [2,2], "SSSE3": [2,3], "SSE4A": [2,4], "SSE4.1": [2,5], "SSE4.2": [2,6], "AES": [2,7], "PCLMULQDQ": [2,8],
  "F16C": [3,0], "FMA": [3,1],
  "AVX": [4,0], "NEON": [4,1], "AVX2": [5,0],
  "AVX512F": [6,0], "AVX512DQ": [6,1], "AVX512IFMA": [6,2], "AVX512PF": [6,3], "AVX512ER": [6,4], "AVX512CD": [6,5], "AVX512BW": [6,6], "AVX512VL": [6,7],
  "AVX512VBMI": [6,8], "AVX512VBMI2": [6,9], "AVX512VNNI": [6,10], "AVX512BITALG": [6,11], "AVX512VPOPCNTDQ": [6,12],
  "AVX512FP16": [6,99], "AVX10": [7,0], "AMX": [7,0], "SVE": [8,0], "SVE2": [8,1], "APX": [9,0],
};
const chronologyEntries = Object.entries(chronology).sort((a, b) => b[0].length - a[0].length);

function isaSortKey(values) {
  const norms = (values && values.length ? values : ["-"]).map(v => String(Array.isArray(v) ? displayIsa(v) : v || "-").toUpperCase());
  function rank(v) {
    const c = v.replaceAll(" ", "");
    for (const [pfx, bucket] of chronologyEntries) { if (c.startsWith(pfx)) return bucket; }
    if (c.startsWith("AVX10")) return chronology["AVX10"];
    if (c.startsWith("AMX")) return chronology["AMX"];
    if (c.startsWith("APX")) return chronology["APX"];
    return [8, 0];
  }
  return norms.reduce((best, v) => {
    const cur = rank(v);
    if (!best) return cur;
    return cur[0] < best[0] || (cur[0] === best[0] && cur[1] < best[1]) ? cur : best;
  }, null) || [8, 0];
}

/* ── Search ranking ───────────────────────────────────────────────── */
function classifyQuery(q) {
  const lo = q.trim().toLowerCase();
  const norm = tokens(q).join(" ");
  if (lo.startsWith("_mm") || lo.startsWith("__m") || norm === "mm" || norm.startsWith("mm ")) return "intrinsic";
  if (lo.includes("_mm")) return "intrinsic";
  const parts = norm.split(" ").filter(Boolean);
  if (parts.length) {
    const f = parts[0];
    if (["add","sub","mul","div","mov","cmp","and","or","xor"].includes(f) || f.startsWith("v")) return "instruction";
  }
  return "neutral";
}

function tokenOverlapCount(qt, ct) {
  let n = 0;
  for (const t of qt) { if (ct.some(c => c === t || c.startsWith(t) || t.startsWith(c))) n++; }
  return n;
}

function meaningfulTokens(t) { return t.filter(x => !/^(mm|mm\d+|xmm|ymm|zmm)$/.test(x)); }

function hasOverlap(query, text) {
  const q = (query || "").trim().toLowerCase(), t = (text || "").trim().toLowerCase();
  if (!q || !t) return false;
  if (q === t || t.startsWith(q) || t.includes(q)) return true;
  const qt = tokens(query), ct = tokens(text);
  const m = meaningfulTokens(qt);
  return m.length ? tokenOverlapCount(m, ct) > 0 : tokenOverlapCount(qt, ct) > 0;
}

function scoreText(query, text) {
  const q = query.trim().toLowerCase(), t = (text || "").trim().toLowerCase();
  if (!q || !t) return 0;
  if (q === t) return 220;
  if (t.startsWith(q)) return 175;
  if (t.includes(q)) return 135;
  const qt = tokens(q), tt = tokens(t);
  if (!qt.length || !tt.length) return 0;
  const ov = tokenOverlapCount(qt, tt);
  return ov ? 100 * ov / qt.length + 40 : 0;
}

function rankEntry(query, entry) {
  const kind = classifyQuery(query);
  if (kind === "intrinsic" && !hasOverlap(query, entry.kind === "intrinsic" ? entry.item.name : entry.item.key)) return -Infinity;
  if (kind === "instruction" && !hasOverlap(query, entry.kind === "instruction" ? entry.item.key : entry.item.name)) return -Infinity;
  let score = Math.max(...entry.fields.map(f => scoreText(query, f)));
  // The name "fma" outranks the rows of the ISA "FMA".
  const name = entry.kind === "intrinsic" ? entry.item.name : entry.item.mnemonic;
  if (name.toLowerCase() === query.trim().toLowerCase()) score += 100;
  if (entry.kind === "intrinsic") {
    const wq = new Set(tokens(query).filter(t => /^mm\d+$|^xmm$|^ymm$|^zmm$/.test(t)));
    const wt = new Set(tokens(entry.title).filter(t => /^mm\d+$|^xmm$|^ymm$|^zmm$/.test(t)));
    if (wq.size && wt.size) score += [...wq].some(w => wt.has(w)) ? 22 : -22;
  }
  if (kind === "intrinsic") score += entry.kind === "intrinsic" ? 45 : -25;
  if (kind === "instruction") score += entry.kind === "instruction" ? 35 : -10;
  return score;
}

/* ── Search index ─────────────────────────────────────────────────── */
// The other names of each x86 condition: the catalog has JZ, not JE. The same table is in simdref storage.py.
const X86_CONDITION_NAMES = {
  b: ["c", "nae"], nb: ["nc", "ae"], z: ["e"], nz: ["ne"], be: ["na"], nbe: ["a"],
  p: ["pe"], np: ["po"], l: ["nge"], nl: ["ge"], le: ["ng"], nle: ["g"],
};
function x86ConditionNames(item) {
  const m = item.architecture === "x86" && /^(j|cmov|setzu|set|cfcmov|ccmp|ctest)(n?(?:be|le|[bzpl]))$/i.exec(item.mnemonic);
  return m ? X86_CONDITION_NAMES[m[2].toLowerCase()].map(c => m[1] + c.toUpperCase()) : [];
}

function buildSearchIndexes(entries) {
  searchTokenIndex = new Map();
  searchPrefixIndex = new Map();
  extendSearchIndexes(entries, 0);
}

/* Append ``entries`` to the existing token/prefix maps, treating their
 * absolute position in ``searchEntries`` as ``baseIndex + offset``. Used
 * by the Phase-2 batched intrinsic ingest to avoid the full-rebuild stall. */
const fieldTokens = new Map();  // field string -> tokens; 150k unique strings across 530k fields
function extendSearchIndexes(entries, baseIndex) {
  for (let k = 0; k < entries.length; k++) {
    const seen = new Set();
    for (const f of entries[k].fields) {
      let tk = fieldTokens.get(f);
      if (!tk) fieldTokens.set(f, tk = tokens(f));
      for (const t of tk) seen.add(t);
    }
    for (const t of seen) {
      let ids = searchTokenIndex.get(t);
      if (!ids) searchTokenIndex.set(t, ids = []);
      ids.push(baseIndex + k);
    }
  }
  searchPrefixIndex.clear();
}

/* Ascending ids of entries with a token starting with ``p`` (1-6 chars), built on first use. */
function prefixPostings(p) {
  if (p.length > 6) return undefined;
  let ids = searchPrefixIndex.get(p);
  if (ids) return ids;
  const mark = new Uint8Array(searchEntries.length);
  for (const [t, list] of searchTokenIndex) if (t.startsWith(p)) for (const i of list) mark[i] = 1;
  ids = [];
  for (let i = 0; i < mark.length; i++) if (mark[i]) ids.push(i);
  searchPrefixIndex.set(p, ids);
  return ids;
}

function candidateIndexes(query) {
  const qt = tokens(query);
  if (!qt.length) return null;
  const lists = qt.map(t => searchTokenIndex.get(t) || prefixPostings(t) || []);
  if (lists.some(l => !l.length)) return [];
  lists.sort((a, b) => a.length - b.length);
  let cur = new Set(lists[0]);
  for (const l of lists.slice(1)) {
    const allowed = new Set(l);
    const next = new Set();
    for (const i of cur) if (allowed.has(i)) next.add(i);
    cur = next;
    if (!cur.size) break;
  }
  return [...cur];
}

/* ── Natural sort ─────────────────────────────────────────────────── */
function naturalKey(v) { return (v || "").toLowerCase().match(/[a-z]+|\d+/g) || []; }
function naturalCmp(a, b) {
  const ak = naturalKey(a), bk = naturalKey(b);
  for (let i = 0; i < Math.max(ak.length, bk.length); i++) {
    if (ak[i] == null) return -1;
    if (bk[i] == null) return 1;
    const an = /^\d+$/.test(ak[i]), bn = /^\d+$/.test(bk[i]);
    if (an && bn) { const d = Number(ak[i]) - Number(bk[i]); if (d) return d; }
    else if (an !== bn) return an ? 1 : -1;
    else { const d = ak[i].localeCompare(bk[i]); if (d) return d; }
  }
  return 0;
}

/* ── Columnar search index (inverse of simdref.export._columnar_*) ──── */
function truncate80(t) { return t.length <= 80 ? t : t.slice(0, 79) + "…"; }

function decodeInstructions(s) {
  const c = s.cols, out = new Array(s.n);
  for (let i = 0; i < s.n; i++) {
    const [isa, display_isa, isa_families, isa_subs] = s.isa[c.isa[i]];
    const [architecture, display_architecture] = s.arch[c.arch[i]];
    const [lat, cpi] = s.perf[c.perf[i]];
    const display_key = c.dkey[i], display_form = c.dform[i] || display_key, form = c.form[i] || display_form;
    const display_mnemonic = c.dmn[i], mnemonic = c.mn[i] || display_mnemonic, full = c.sum[i];
    const e = {
      key: c.key[i] || architecture + ":" + form.toLowerCase(), mnemonic, form, architecture,
      summary: s.summaries[i] ?? truncate80(full), isa, lat, cpi, display_architecture, display_key, display_form,
      display_mnemonic, display_isa, isa_families, isa_subs,
      search_fields: s.fields[i] || [display_mnemonic, display_key, display_form, full, display_isa],
    };
    // Exports without the sm column predate the SM floor contract.
    if (c.sm && c.sm[i] >= 0) e.sm = s.sm[c.sm[i]];
    out[i] = e;
  }
  return out;
}

function decodeIntrinsics(s) {
  const c = s.cols, out = new Array(s.n);
  for (let i = 0; i < s.n; i++) {
    const [isa, display_isa, isa_families, isa_subs] = s.isa[c.isa[i]];
    const [architecture, display_architecture] = s.arch[c.arch[i]];
    const [lat, cpi] = s.perf[c.perf[i]];
    const name = c.name[i], desc = s.desc[c.desc[i]];
    const e = {
      name, subtitle: s.summaries[i] ?? truncate80(desc), architecture, isa, lat, cpi, display_architecture, display_isa,
      isa_families, isa_subs, search_fields: s.fields[i] || [name, desc, display_isa, s.ins[c.ins[i]]],
    };
    if (c.prim[i] >= 0) e.primary_instr = s.prim[c.prim[i]];
    if (c.arm[i] >= 0) e.arm_arch = s.arm[c.arm[i]];
    if (c.cat[i] >= 0) e.category = s.cat[c.cat[i]];
    if (c.sub && c.sub[i] >= 0) e.subcategory = s.sub[c.sub[i]];
    // Exports without the sm column predate the SM floor contract.
    if (c.sm && c.sm[i] >= 0) e.sm = s.sm[c.sm[i]];
    out[i] = e;
  }
  return out;
}

/* ── Render helpers ───────────────────────────────────────────────── */
function renderTable(headers, rows) {
  if (!rows.length) return `<div style="color:var(--text-muted);font-size:0.82rem">No data.</div>`;
  return `<table><thead><tr>${headers.map(h => `<th>${esc(h.label)}</th>`).join("")}</tr></thead><tbody>${
    rows.map(r => `<tr>${headers.map(h => {
      const cls = h.cls ? ` class="${h.cls}"` : "";
      return `<td${cls}>${h.render ? h.render(r) : esc(r[h.key] ?? "-")}</td>`;
    }).join("")}</tr>`).join("")
  }</tbody></table>`;
}

/* ── Measurement grouping ─────────────────────────────────────────── */
const uarchOrder = ["ARL-P","ARL-E","MTL-P","MTL-E","EMR","ADL-P","ADL-E","RKL","TGL","ICL","CLX","CNL","SKX","CFL","KBL","SKL","BDW","HSW","IVB","SNB","ZEN5","ZEN4","ZEN3","ZEN2","ZEN+"];

function uarchFamily(row) {
  /* Perf groups name the core's real vendor/family. The export labels
   * each row (perf_family_label in src/simdref/perf.py, from cores.py
   * core_architecture); the lists below cover rows from older exports,
   * which only own x86 codes. Unknown cores never take a vendor label. */
  if (row && row.family) return row.family;
  const u = row && typeof row === "object" ? row.uarch : row;
  if (["ZEN5","ZEN4","ZEN3","ZEN2","ZEN+"].includes(u)) return "AMD";
  if (["EMR","CLX","SKX","CNL"].includes(u)) return "Intel Server";
  if (uarchOrder.includes(u)) return "Intel Client";
  return "Other";
}

function groupMeasurements(rows) {
  const sorted = [...rows].sort((a, b) => {
    const ai = uarchOrder.indexOf(a.uarch), bi = uarchOrder.indexOf(b.uarch);
    return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi) || a.uarch.localeCompare(b.uarch);
  });
  const groups = new Map();
  for (const r of sorted) {
    const fam = uarchFamily(r);
    if (!groups.has(fam)) groups.set(fam, []);
    groups.get(fam).push(r);
  }
  return groups;
}

const uarchLabels = {
  "ARL-P": "Arrow Lake-P (2024)", "ARL-E": "Arrow Lake-E (2024)",
  "MTL-P": "Meteor Lake-P (2023)", "MTL-E": "Meteor Lake-E (2023)",
  "EMR": "Emerald Rapids (2023)",
  "ADL-P": "Alder Lake-P (2021)", "ADL-E": "Alder Lake-E (2021)",
  "RKL": "Rocket Lake (2021)", "TGL": "Tiger Lake (2020)", "ICL": "Ice Lake (2019)",
  "CLX": "Cascade Lake (2019)", "CNL": "Cannon Lake (2018)", "SKX": "Skylake-X (2017)",
  "CFL": "Coffee Lake (2017)", "KBL": "Kaby Lake (2016)", "SKL": "Skylake (2015)",
  "BDW": "Broadwell (2014)", "HSW": "Haswell (2013)", "IVB": "Ivy Bridge (2012)", "SNB": "Sandy Bridge (2011)",
  "ZEN5": "Zen 5 (2024)", "ZEN4": "Zen 4 (2022)", "ZEN3": "Zen 3 (2020)", "ZEN2": "Zen 2 (2019)", "ZEN+": "Zen+ (2018)",
};

const measHeaders = [
  {key: "uarch", label: "microarch", render: r => esc(uarchLabels[r.uarch] || r.uarch)},
  {key: "source", label: "src"},
  {key: "latency", label: "LAT", cls: "highlight"},
  {key: "tpLoop", label: "CPI", cls: "highlight"},
  {key: "tpPorts", label: "CPI ports"},
  {key: "uops", label: "uops"},
  {key: "ports", label: "ports"},
];

function splitMeasurements(measurements) {
  /* Bucket rows by sourceKind in a stable order (measured first).
     Mirrors split_perf_rows in src/simdref/display.py. */
  const buckets = new Map();
  for (const row of measurements) {
    const kind = row.sourceKind || "measured";
    if (!buckets.has(kind)) buckets.set(kind, []);
    buckets.get(kind).push(row);
  }
  const order = ["measured", "modeled"];
  const out = [];
  for (const kind of order) {
    if (buckets.has(kind)) out.push([kind, buckets.get(kind)]);
  }
  for (const [kind, rows] of buckets) {
    if (!order.includes(kind)) out.push([kind, rows]);
  }
  return out;
}

const perfKindLabels = {measured: "perf (measured)", modeled: "perf (modeled)"};
const perfKindBorders = {measured: "var(--accent-green, #2ea043)", modeled: "var(--accent-yellow, #bf8700)"};

function renderLatencyPairs(measurements) {
  /* Small table of latency per operand pair (uops.info start_op -> target_op),
     exported as latencyPairs on detail-chunk measurement rows. Rows without
     the field render nothing, never an empty pair column. */
  const rows = (measurements || []).filter(
    r => Array.isArray(r.latencyPairs) && r.latencyPairs.length
  );
  if (!rows.length) return "";
  const pairCell = r =>
    r.latencyPairs
      .map(p => `${esc(p.value)} (${esc(p.start)}->${esc(p.target)}${p.sameReg ? `, same reg ${esc(p.sameReg)}` : ""})`)
      .join(", ");
  return `<div class="perf-scroll">${renderTable(
    [
      {key: "uarch", label: "microarch", render: r => esc(uarchLabels[r.uarch] || r.uarch)},
      {key: "source", label: "src"},
      {key: "latencyPairs", label: "latency per operand pair", render: pairCell},
    ],
    rows
  )}</div>`;
}

function renderMeasurements(measurements) {
  if (!measurements || !measurements.length) return `<div style="color:var(--text-muted);font-size:0.82rem">No performance data.</div>`;
  const splits = splitMeasurements(measurements).filter(([kind]) => enabledPerfKinds.has(kind));
  if (!splits.length) return `<div style="color:var(--text-muted);font-size:0.82rem">All perf sources disabled.</div>`;
  let html = "";
  for (const [kind, rows] of splits) {
    const label = perfKindLabels[kind] || `perf (${kind})`;
    const color = perfKindBorders[kind] || "var(--accent-green, #2ea043)";
    const groups = groupMeasurements(rows);
    let inner = "";
    let gi = 0;
    for (const [family, frows] of groups) {
      const firstGroup = gi++ === 0 && kind === splits[0][0];
      inner += `<details class="meas-group" ${allExpanded || firstGroup ? "open" : ""}><summary>${esc(family)} (${frows.length})</summary><div class="perf-scroll">${renderTable(measHeaders, frows)}</div></details>`;
    }
    /* Provenance footnote: one "name version citation" line per distinct
       source in the panel. Rows without the fields add no line. */
    const provenance = new Map();
    for (const r of rows) {
      if (r.source && !provenance.has(r.source)) {
        provenance.set(r.source, {version: r.sourceVersion || "", url: r.citationUrl || ""});
      }
    }
    for (const [name, prov] of provenance) {
      const label = [name, prov.version].filter(Boolean).join(" ");
      const link = prov.url ? ` · <a href="${esc(prov.url)}" target="_blank" rel="noopener noreferrer">${esc(prov.url)}</a>` : "";
      inner += `<div class="perf-src" style="color:var(--text-muted);font-size:0.82rem">${esc(label)}${link}</div>`;
    }
    html += `<section class="perf-panel" style="border-left:3px solid ${color};padding-left:0.6rem;margin-bottom:0.8rem">
      <h4 style="margin:0 0 0.3rem 0;color:${color};font-size:0.85rem">${esc(label)} (${rows.length})</h4>
      ${inner}
    </section>`;
  }
  html += renderLatencyPairs(splits.flatMap(([, rows]) => rows));
  return html;
}

/* ── Description sections ────────────────────────────────────────── */
const codeSections = new Set(["Operation", "Intrinsic Equivalents"]);

/* TUI toggle_all parity: the flag survives entry switches, and new
   renders open or close their sections to match it. */
let allExpanded = false;
function toggleAllSections() {
  allExpanded = !allExpanded;
  for (const d of detailNode.querySelectorAll("details")) d.open = allExpanded;
}

/* The sections arrive as ordered [heading, text] pairs: simdref sorts
   JSON keys for deterministic bytes, so a plain object there would lose
   the doc page order. Older exports carry the object shape, and its key
   order is the render order there. */
function sectionEntries(description) {
  if (!description) return [];
  return Array.isArray(description) ? description : Object.entries(description);
}

function renderDescriptionSections(description) {
  const entries = sectionEntries(description);
  if (!entries.length) return "";
  let html = "";
  for (const [key, value] of entries) {
    const isCode = codeSections.has(key);
    html += `<details class="desc-section"${allExpanded ? " open" : ""}>
        <summary>${esc(key)}</summary>
        ${isCode ? `<pre class="desc-code">${esc(value)}</pre>` : `<div class="desc-body">${esc(value)}</div>`}
      </details>`;
  }
  return html;
}

/* ── Doc source groups ────────────────────────────────────────────── */
/* Doc text renders only from the ordered doc_sources blocks (the
   doc_sources contract in the simdref design). Every node is built with
   textContent, so doc text never passes through innerHTML. Block and
   group order is the stored list order; nothing is sorted here. Entry
   keys this renderer does not use (page, signature, signature_runs)
   stay ignored; the render never fails on them. */

const docNoteLabels = {note: "Note", seealso: "See also", hint: "Hint", warning: "Warning"};

/* Inline runs: [kind, text], ['link', text, href] and ['math', text,
   tex]. Only http(s) hrefs become links. A same-site function link runs
   a search for its name: the linked page is not on this site. */
function docRunsNodes(runs) {
  const out = [];
  for (const run of Array.isArray(runs) ? runs : []) {
    const kind = Array.isArray(run) ? run[0] : "text";
    const text = String((Array.isArray(run) ? run[1] : run) ?? "");
    let el = null;
    if (kind === "code" || kind === "em" || kind === "strong") {
      el = document.createElement(kind);
    } else if (kind === "link") {
      const href = String((Array.isArray(run) ? run[2] : "") ?? "");
      if (href.startsWith("http://") || href.startsWith("https://")) {
        el = document.createElement("a");
        el.href = href;
        el.target = "_blank";
        el.rel = "noreferrer";
        el.className = "doc-link";
      } else {
        el = document.createElement("button");
        el.type = "button";
        el.className = "doc-fnlink";
        el.addEventListener("click", () => {
          queryInput.value = text;
          queryInput.dispatchEvent(new Event("input"));
        });
      }
    } else if (kind === "math") {
      el = document.createElement("span");
      el.className = "doc-math-inline";
      const tex = Array.isArray(run) ? run[2] : "";
      if (tex) el.title = String(tex);
    }
    if (el) {
      el.textContent = text;
      out.push(el);
    } else {
      out.push(document.createTextNode(text));
    }
  }
  return out;
}

/* Inline content of a block or list item: the runs when they exist,
   the plain text otherwise. Old data keeps rendering. */
function docInline(el, src) {
  const runs = src && src.runs;
  if (Array.isArray(runs) && runs.length) {
    for (const node of docRunsNodes(runs)) el.append(node);
  } else {
    el.textContent = String((src && src.text) ?? src ?? "");
  }
}

/* Block lang to a highlight.js grammar: cuda and c++ mean cpp, bash
   means bash. ptx goes through the local tokenizer below, text stays
   plain. */
const docCodeLangs = {cuda: "cpp", "c++": "cpp", cpp: "cpp", bash: "bash"};

function ptxSpan(cls, text) {
  const s = document.createElement("span");
  s.className = cls;
  s.textContent = text;
  return s;
}

/* PTX highlight: walk each line's characters (no RegExp) and map the
   PTX token classes onto the hljs theme classes, so the light and dark
   hljs themes color ptx blocks like the hljs grammars. Word runs end
   at any character outside the PTX word set. A comment runs to the end
   of its line, the first content word of a line is the opcode (after
   any predicate guard), a leading dot word is a directive, a trailing
   colon word is a label, %reg and @p guards are variables and digit-led
   words are numbers. */
function ptxTokenNodes(text) {
  const frag = document.createDocumentFragment();
  const isWordChar = (c) => {
    const u = c.charCodeAt(0);
    return (
      (u >= 48 && u <= 57) || (u >= 65 && u <= 90) || (u >= 97 && u <= 122) ||
      c === "." || c === "_" || c === "$" || c === "%" || c === "@" || c === "!" || c === ":"
    );
  };
  const lines = String(text).split("\n");
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    let i = 0;
    let plain = "";
    let wantOpcode = true;
    let guard = false;
    const flush = () => {
      if (plain) {
        frag.append(document.createTextNode(plain));
        plain = "";
      }
    };
    while (i < line.length) {
      const c = line[i];
      if (c === "/" && line[i + 1] === "/") {
        flush();
        frag.append(ptxSpan("hljs-comment", line.slice(i)));
        i = line.length;
        break;
      }
      if (!isWordChar(c)) {
        plain += c;
        i++;
        continue;
      }
      let j = i;
      while (j < line.length && isWordChar(line[j])) j++;
      const w = line.slice(i, j);
      i = j;
      let cls = null;
      if (w[w.length - 1] === ":") {
        cls = "hljs-title";
      } else if (w[0] === "%") {
        cls = "hljs-variable";
      } else if (w[0] === "@") {
        cls = "hljs-variable";
        guard = true;
      } else if (w[0] === "." && wantOpcode && !guard) {
        cls = "hljs-meta";
        wantOpcode = false;
      } else if (wantOpcode || guard) {
        cls = "hljs-keyword";
        wantOpcode = false;
        guard = false;
      } else if (w[0] >= "0" && w[0] <= "9") {
        cls = "hljs-number";
      }
      flush();
      if (cls) frag.append(ptxSpan(cls, w));
      else frag.append(document.createTextNode(w));
    }
    flush();
    if (li + 1 < lines.length) frag.append(document.createTextNode("\n"));
  }
  return frag;
}

function docCodeEl(b) {
  const pre = document.createElement("pre");
  pre.className = "desc-code";
  const code = document.createElement("code");
  const lang = String(b.lang ?? "").toLowerCase();
  const hlLang = docCodeLangs[lang];
  if (lang) code.dataset.lang = lang;
  if (hlLang) {
    code.className = "language-" + hlLang;
    code.dataset.hl = hlLang;
  }
  if (lang === "ptx") {
    // The hljs theme classes give the colors; spans are plain DOM text.
    code.className = "hljs";
    code.append(ptxTokenNodes(b.text ?? ""));
  } else {
    code.textContent = String(b.text ?? "");
  }
  pre.append(code);
  if (!b.caption) return pre;
  const wrap = document.createDocumentFragment();
  const cap = document.createElement("div");
  cap.className = "doc-code-caption";
  cap.textContent = String(b.caption ?? "");
  wrap.append(cap, pre);
  return wrap;
}

/* hljs output goes into the code element it owns: hljs escapes its
   input, and no other innerHTML carries doc data. One pass per
   element, and a re-run after the lazy hljs load lands. */
function refreshDocHighlight() {
  if (!window.hljs) return;
  for (const el of document.querySelectorAll("code[data-hl]")) {
    if (el.dataset.hlDone === "1" || !window.hljs.getLanguage(el.dataset.hl)) continue;
    try {
      el.innerHTML = window.hljs.highlight(el.textContent, {language: el.dataset.hl, ignoreIllegals: true}).value;
      el.classList.add("hljs");
      el.dataset.hlDone = "1";
    } catch (_) { /* the block stays plain text */ }
  }
}

function docBlockEl(blk) {
  const b = (blk && typeof blk === "object") ? blk : {text: String(blk ?? "")};
  if (b.kind === "code") return docCodeEl(b);
  if (b.kind === "list") {
    const list = document.createElement(b.ordered ? "ol" : "ul");
    list.className = "doc-list";
    for (const item of b.items || []) {
      const li = document.createElement("li");
      const src = (item && typeof item === "object") ? item : {text: String(item ?? "")};
      docInline(li, src);
      for (const inner of src.blocks || []) li.append(docBlockEl(inner));
      list.append(li);
    }
    return list;
  }
  if (b.kind === "table") {
    const table = document.createElement("table");
    table.className = "doc-table";
    if (b.caption) {
      const cap = document.createElement("caption");
      cap.textContent = String(b.caption ?? "");
      table.append(cap);
    }
    /* header and rows each carry rows of cells; one bare cell row is
       accepted as a single row. */
    const head = Array.isArray(b.header) ? b.header : [];
    const headRows = head.length && Array.isArray(head[0]) ? head : (head.length ? [head] : []);
    const body = Array.isArray(b.rows) ? b.rows : [];
    const bodyRows = body.length && Array.isArray(body[0]) ? body : (body.length ? [body] : []);
    if (headRows.length) {
      const thead = document.createElement("thead");
      for (const row of headRows) {
        const tr = document.createElement("tr");
        for (const cell of row || []) {
          const th = document.createElement("th");
          th.textContent = String(cell ?? "");
          tr.append(th);
        }
        thead.append(tr);
      }
      table.append(thead);
    }
    const tbody = document.createElement("tbody");
    for (const row of bodyRows) {
      const tr = document.createElement("tr");
      for (const cell of row || []) {
        const td = document.createElement("td");
        td.textContent = String(cell ?? "");
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(tbody);
    return table;
  }
  if (b.kind === "note") {
    const aside = document.createElement("aside");
    const kind = String(b.note ?? "note").toLowerCase();
    aside.className = "doc-note doc-note-" + kind;
    const label = document.createElement("span");
    label.className = "doc-note-kind";
    label.textContent = docNoteLabels[kind] || kind.charAt(0).toUpperCase() + kind.slice(1);
    const body = document.createElement("span");
    body.className = "doc-note-body";
    docInline(body, b);
    /* The separator is a text node so the line reads "Warning: body" as
     * rendered text, the same form the TUI prints. */
    aside.append(label, ": ", body);
    return aside;
  }
  if (b.kind === "deflist") {
    const dl = document.createElement("dl");
    dl.className = "doc-deflist";
    for (const item of b.items || []) {
      const dt = document.createElement("dt");
      dt.textContent = String((item && item.name) ?? "");
      const dd = document.createElement("dd");
      docInline(dd, item || {});
      dl.append(dt, dd);
    }
    return dl;
  }
  if (b.kind === "math") {
    const div = document.createElement("div");
    div.className = "doc-math";
    div.textContent = String(b.text ?? "");
    if (b.tex) div.title = String(b.tex);
    return div;
  }
  const p = document.createElement("p");
  p.className = "doc-p";
  docInline(p, b);
  return p;
}

function docGroupShared(src) {
  return (src && src.shared === true) || (src.sections || []).some(
    s => (s && s.shared === true) || ((s && s.blocks) || []).some(bk => bk && bk.shared === true)
  );
}

function fillDocGroups(container, sources) {
  if (!container) return;
  const list = (Array.isArray(sources) ? sources : []).filter(Boolean);
  /* Design D: the linked PTX group renders last. The other groups keep
     their list order. */
  const ordered = [
    ...list.filter(s => s.source !== "ptx-isa"),
    ...list.filter(s => s.source === "ptx-isa"),
  ];
  for (const src of ordered) {
    const group = document.createElement("section");
    group.className = "doc-group";
    const head = document.createElement("h4");
    head.className = "doc-group-head";
    const srcLabel = src.title || src.source || "";
    head.textContent = src.heading ? `${src.heading} (${srcLabel})` : srcLabel;
    if (docGroupShared(src)) {
      const mark = document.createElement("span");
      mark.className = "doc-family";
      mark.textContent = "family";
      head.append(document.createTextNode(" "), mark);
    }
    group.append(head);
    for (const sec of src.sections || []) {
      if (sec && sec.heading) {
        const sh = document.createElement("h5");
        sh.className = "doc-sub";
        sh.textContent = String(sec.heading ?? "");
        group.append(sh);
      }
      for (const blk of (sec && sec.blocks) || []) group.append(docBlockEl(blk));
    }
    container.append(group);
  }
}

/* Header signature line: a CUDA row carries a C++ signature, so that
   line takes the cpp grammar. Any other row keeps plain text. */
function finishDocRender(root, item) {
  const pre = root.querySelector("pre.sig");
  const arch = String((item && (item.architecture || item.display_architecture)) || "").toLowerCase();
  if (pre && pre.textContent && arch === "cuda") {
    const code = document.createElement("code");
    code.className = "language-cpp";
    code.dataset.hl = "cpp";
    code.textContent = pre.textContent;
    pre.textContent = "";
    pre.append(code);
  }
  ensureHljs().then(refreshDocHighlight);
}

/* One header link per distinct URL (first occurrence wins), labelled by
   entry.title, falling back to entry.source. Rows with no doc_sources
   keep the single Source url link. */
function docSourceLinks(detail) {
  const sources = detail && Array.isArray(detail.doc_sources) ? detail.doc_sources : [];
  const seen = new Set();
  const out = [];
  for (const s of sources.filter(Boolean)) {
    const url = s.url;
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push([(s.title || s.source) || "Source", url]);
  }
  return out;
}

/* ── Detail rendering ─────────────────────────────────────────────── */
const operandHeaders = [
  {key: "idx", label: "Idx"},
  {key: "rw", label: "R/W", render: r => esc(((r.r === "1" ? "r" : "") + (r.w === "1" ? "w" : "")) || "-")},
  {key: "type", label: "Type"},
  {key: "width", label: "Width"},
  {key: "xtype", label: "XType"},
  {key: "name", label: "Name", cls: "mono"},
  {key: "flags", label: "Flags", render: r => esc(_operandFlagsText(r) || "-")},
];

/* uops.info flag reads/writes (CF, OF, SF, ...) plus the suppressed mark,
 * same text as simdref.display.operand_flags_text. */
function _operandFlagsText(r) {
  const parts = Object.keys(r)
    .filter(k => k.startsWith("flag_") && r[k])
    .sort()
    .map(k => `${k.slice(5)} ${r[k]}`);
  if (r.suppressed === "1") parts.push("suppressed");
  return parts.join("; ");
}

function _nums(v) { return String(v == null ? "" : v).match(/\d+(?:\.\d+)?/g)?.map(Number) || []; }
function perfSummary(ms) {
  if (!ms || !ms.length) return "";
  // Same source selection as renderMeasurements: enabled kinds only,
  // measured preferred when it survives the filter.
  const enabled = ms.filter(r => enabledPerfKinds.has(r.sourceKind || "measured"));
  const rows = enabled.filter(r => (r.sourceKind || "measured") === "measured");
  const use = rows.length ? rows : enabled;
  if (!use.length) return "";
  const lat = use.flatMap(r => _nums(r.latency)), cpi = use.flatMap(r => _nums(r.tpLoop)).sort((a, b) => a - b);
  const uo = use.flatMap(r => _nums(r.uops)).sort((a, b) => a - b);
  const med = x => x[Math.floor(x.length / 2)];
  const p = [];
  if (lat.length) { const lo = Math.min(...lat), hi = Math.max(...lat); p.push(`Latency ${lo === hi ? lo : lo + "-" + hi} cycles`); }
  /* CPI uses the list aggregate: the lowest value over cores, matching
     perf.perf_row_values + best_numeric in the export. */
  if (cpi.length) p.push(`CPI ${Math.min(...cpi)}`);
  if (uo.length) p.push(`${med(uo)} uop${med(uo) === 1 ? "" : "s"}`);
  return p.length ? `<button type="button" class="perf-line" id="perf-goto">Go to Performance: ${esc(p.join(" · "))}</button>` : "";
}
detailNode.addEventListener("click", (e) => {
  if (!e.target.closest("#perf-goto")) return;
  _c3pick("Perf");
  document.getElementById("perf-sec")?.scrollIntoView({ behavior: "smooth" });
});
function copyBtns(name, sig) {
  const nameBtn = `<button class="copy-btn" data-copy="${esc(name)}" title="Copy name">Copy name</button>`;
  return sig
    ? `${nameBtn} <button class="copy-btn sig-btn" data-copy="${esc(sig)}" title="Copy signature">Copy signature</button>`
    : nameBtn;
}

const C3_TABS = [["1", "Perf"], ["2", "Semantics"], ["3", "Operands"], ["4", "Related"]];
let c3Tab = "";
try { c3Tab = localStorage.getItem("simdref-c3-tab") || ""; } catch (_) {}
function _c3secKind(sec) {
  if (sec.id === "perf-sec") return "Perf";
  const h = (sec.querySelector("h3")?.textContent || "").toLowerCase();
  if (h.includes("performance")) return "Perf";
  if (h.includes("operands")) return "Operands";
  if (h.includes("instructions") || h.includes("intrinsics") || h.includes("intrinsic equivalents") || h.includes("related")) return "Related";
  return "Semantics";
}
function _c3apply() {
  const detail = document.getElementById("detail");
  if (!detail) return;
  const secs = [...detail.querySelectorAll("section.section")].filter(s => !s.closest(".detail-head") && !s.closest(".detail-keep"));
  const kinds = new Map(secs.map(s => [s, _c3secKind(s)]));
  let t = c3Tab;
  if (!t || ![...kinds.values()].includes(t)) {
    t = C3_TABS.map(([, l]) => l).find(l => [...kinds.values()].includes(l)) || "";
  }
  for (const [sec, k] of kinds) sec.classList.toggle("detail-hidden", k !== t);
  for (const b of detail.querySelectorAll(".detail-tabs button:not(.detail-all)")) {
    const label = b.textContent.replace(/^\d /, "");
    const has = [...kinds.values()].includes(label);
    // A tab with no section behind it never shows: no disabled ghost tab
    // and no "no data" placeholder (design D).
    b.hidden = !has;
    b.disabled = !has;
    b.title = has ? "" : `No ${label.toLowerCase()} data for this entry`;
    b.setAttribute("aria-pressed", has && label === t ? "true" : "false");
  }
}
function _c3pick(label) {
  c3Tab = label;
  try { localStorage.setItem("simdref-c3-tab", label); } catch (_) {}
  _c3apply();
}
function _c3bar() {
  setTimeout(() => {
    const detail = document.getElementById("detail");
    if (!detail || detail.querySelector(".detail-empty") || detail.querySelector(".detail-tabs")) { _c3apply(); return; }
    const bar = document.createElement("nav");
    bar.className = "detail-tabs";
    for (const [k, label] of C3_TABS) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = `${k} ${label}`;
      b.onclick = () => _c3pick(label);
      bar.append(b);
    }
    const all = document.createElement("button");
    all.type = "button";
    all.className = "detail-all";
    all.textContent = "Expand/Collapse All";
    all.title = "Expand or collapse every detail section (f)";
    all.onclick = () => toggleAllSections();
    // The control sits beside the tab bar, never inside it: the tab-bar
    // buttons carry the tab look and the tab styling checks read them all.
    const wrap = document.createElement("div");
    wrap.className = "detail-tabs-wrap";
    wrap.append(bar, all);
    const anchor = detail.querySelector(".detail-keep") || detail.querySelector(".detail-head");
    if (anchor) anchor.after(wrap); else detail.prepend(wrap);
    _c3apply();
  }, 0);
}
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const ae = document.activeElement;
  if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable)) return;
  if (!document.getElementById("detail")?.contains(ae)) return;
  const t = C3_TABS.find(([k]) => k === e.key);
  if (t) { e.preventDefault(); _c3pick(t[1]); }
});

function renderIntrinsicDetail(item, detail) {
  const linkedRefs = detail ? (detail.instruction_refs || item.instruction_refs || []) : (item.instruction_refs || []);
  const linked = (linkedRefs.length
    ? linkedRefs.map(ref => catalog.instrByKey[ref.key] || catalog.instrByDisplayKey[ref.display_key] || catalog.instrByMnem[ref.name])
    : (item.instructions || []).map(k => catalog.instrByDisplayKey[k] || catalog.instrByKey[k] || catalog.instrByMnem[k]))
    .filter(Boolean).filter(r => isaVisible(r));

  const hasMeasurements = detail && detail._measurements && detail._measurements.length;
  const hasOperands = detail && detail._operands && detail._operands.length;
  const meta = detail ? (detail.metadata || {}) : (item.metadata || {});
  const docLinks = docSourceLinks(detail);
  const instrMeta = detail ? (detail._instructionMeta || {}) : {};
  const instrPdfRefs = detail ? (detail._pdfRefs || []) : [];

  return `
    <div class="detail-head">
      <span class="result-kind intrinsic">intrinsic</span>
      <h2>${esc(item.name)} ${copyBtns(item.name, detail ? detail.signature : item.signature)}</h2>
      <pre class="sig">${esc(detail ? detail.signature : item.signature)}</pre>
      <div class="chips">
        ${((item.display_isa_tokens || item.isa || [])).map(v => `<span class="chip">${esc(Array.isArray(v) ? displayIsa(v) : v)}</span>`).join("")}
        ${item.header ? `<span class="chip">${esc(item.header)}</span>` : ""}
        ${detail && detail._linkedInstruction && linked[0] ? `<a class="chip xref" href="#${encodeURIComponent(linked[0].key)}" data-kind="instruction" data-key="${esc(linked[0].key)}">${esc(linked[0].display_key || linked[0].key)}</a>` : ""}
      </div>
      <div class="kv-links">
        ${instrPdfRefs.map(ref => `<a class="kv-link" href="${esc(ref.url || "")}" target="_blank" rel="noreferrer">${esc(ref.label || ref.source_id || "PDF")}${ref.page_start ? ` p${esc(ref.page_start)}` : ""}</a>`).join("")}
        ${kvLinks([
          ...(docLinks.length ? docLinks : [["Source", detail && detail.url]]),
          ["Reference", meta.reference_url],
          [instrMeta.url ? linkLabel(instrMeta.url) : "", instrMeta.url],
          ["Instr Ref", instrMeta["url-ref"]],
        ])}
      </div>
      ${perfSummary(detail && detail._measurements)}
    </div>
    <div class="detail-keep">
    <section class="section">
      <h3>Summary</h3>
      <div>${esc((detail ? detail.description : item.description) || "-")}</div>
    </section>
    <section class="section">
      <h3>Metadata</h3>
      <div class="kv-compact">
        ${kvArchIsa(item)}
        ${item.header ? kvChip("Header", item.header) : ""}
        ${item.category ? kvChip("Category", item.subcategory ? `${item.subcategory} / ${item.category}` : item.category) : ""}
        ${meta.masking ? kvChip("Masking", meta.masking) : ""}
        ${meta.policy ? kvChip("Policy", meta.policy) : ""}
        ${meta.tail_policy ? kvChip("Tail Policy", meta.tail_policy) : ""}
        ${meta.mask_policy ? kvChip("Mask Policy", meta.mask_policy) : ""}
        ${instrMeta.category ? kvChip("Instr Cat", instrMeta.category) : ""}
        ${instrMeta.cpl ? kvChip("CPL", instrMeta.cpl) : ""}
        ${meta.supported_architectures ? kvChip("Supported", meta.supported_architectures) : ""}
        ${meta.classification_path ? kvChip("Section", meta.classification_path) : ""}
        ${detail && detail._linkedInstruction ? kvChip("Instruction", detail._linkedInstruction) : ""}
        ${meta.argument_preparation ? kvChip("Arg Prep", meta.argument_preparation) : ""}
        ${detail && detail.notes && detail.notes.length ? kvChip("Notes", detail.notes.join("; ")) : ""}
      </div>
    </section>
    </div>
    ${hasMeasurements ? `<section class="section" id="perf-sec">
      <h3>Performance</h3>
      ${renderMeasurements(detail._measurements)}
    </section>` : ""}
    ${hasOperands ? `<section class="section">
      <h3>Operands</h3>
      ${renderTable(operandHeaders, detail._operands)}
    </section>` : ""}
    <section class="section">
      <h3>Instructions</h3>
      ${linked.length ? renderTable(
        [
          {key: "key", label: "Instruction", render: r => `<a class="xref" href="#${encodeURIComponent(r.key)}" data-kind="instruction" data-key="${esc(r.key)}">${esc(r.display_key || r.key)}</a>`},
          {key: "summary", label: "Summary"},
          {key: "isa", label: "ISA", render: r => esc(r.display_isa || displayIsa(r.isa))},
        ],
        linked
      ) : `<div style="color:var(--text-muted);font-size:0.82rem">No linked instructions.</div>`}
    </section>
    ${docLinks.length ? `<section class="section">
      <div class="doc-groups"></div>
    </section>` : ""}
    ${!docLinks.length && detail && sectionEntries(detail.doc_sections).length ? `<section class="section">
      <h3>${esc(docSectionTitle(detail))}</h3>
      ${renderDescriptionSections(detail.doc_sections)}
    </section>` : ""}
    ${!docLinks.length && detail && sectionEntries(detail._instrDescription).length ? `<section class="section">
      <h3>Instruction Semantics</h3>
      ${renderDescriptionSections(detail._instrDescription)}
    </section>` : ""}
  `;
}

function kvChip(label, value) {
  if (value == null || value === "" || value === "-") return "";
  return `<span class="kv-chip"><span class="kv-chip-k">${esc(label)}</span><span class="kv-chip-v">${esc(value)}</span></span>`;
}
function kvLink(label, href) {
  return `<a class="kv-link" href="${esc(href)}" target="_blank" rel="noreferrer">${esc(label)}</a>`;
}
/* Header links show one link per URL: two slots with the same URL render
   once, the first label wins. */
function kvLinks(entries) {
  const seen = new Set();
  let out = "";
  for (const [label, url] of entries) {
    const href = canonUrl(url);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    out += kvLink(label, href);
  }
  return out;
}
/* The link names its host class: uops.info rows keep the site name, a
   PTX reference doc link reads "PTX reference", any other reference
   reads "Reference". */
function linkLabel(url) {
  try {
    const u = new URL(url);
    if (u.hostname.endsWith("uops.info")) return "uops.info";
    if (u.hostname === "docs.nvidia.com" && u.pathname.split("parallel-thread-execution").length > 1) return "PTX reference";
    return "Reference";
  } catch (_) {
    return "Reference";
  }
}

function renderInstructionDetail(item, detail) {
  const d = detail || {};
  const linked = (d.linked_intrinsics || [])
    .map(n => catalog.intrByName[n])
    .filter(Boolean).filter(r => isaVisible(r));

  const measurements = d.measurements || [];
  const operands = d.operand_details || [];
  const meta = d.metadata || {};
  const docLinks = docSourceLinks(d);
  const pdfRefs = Array.isArray(d.pdf_refs) ? d.pdf_refs : (meta["intel-sdm-url"] ? [{
    source_id: "intel-sdm",
    label: "Intel SDM",
    url: meta["intel-sdm-url"],
    page_start: meta["intel-sdm-page-start"] || "",
    page_end: meta["intel-sdm-page-end"] || "",
  }] : []);

  return `
    <div class="detail-head">
      <span class="result-kind instruction">instruction</span>
      <h2>${esc(item.display_key || item.key || item.mnemonic)} ${copyBtns(item.display_key || item.key || item.mnemonic, d.display_form || item.display_form || d.form || item.form)}</h2>
      <pre class="sig">${esc(d.display_form || item.display_form || d.form || item.form || item.display_mnemonic || item.mnemonic)}</pre>
      <div class="chips">
        ${((item.display_isa_tokens || item.isa || [])).map(v => `<span class="chip">${esc(Array.isArray(v) ? displayIsa(v) : v)}</span>`).join("")}
        ${meta.cpl ? `<span class="chip">CPL ${esc(meta.cpl)}</span>` : ""}
      </div>
      <div class="kv-links">
        ${pdfRefs.map(ref => `<a class="kv-link" href="${esc(ref.url || "")}" target="_blank" rel="noreferrer">${esc(ref.label || ref.source_id || "PDF")}${ref.page_start ? ` p${esc(ref.page_start)}` : ""}</a>`).join("")}
        ${kvLinks([
          ...(docLinks.length ? docLinks : [[meta.url ? linkLabel(meta.url) : "", meta.url]]),
          ["Reference", meta["url-ref"]],
        ])}
      </div>
      ${perfSummary(measurements)}
    </div>
    <div class="detail-keep">
    <section class="section">
      <h3>Summary</h3>
      <div>${esc(d.summary || item.summary || "-")}</div>
    </section>
    <section class="section">
      <h3>Metadata</h3>
      <div class="kv-compact">
        ${kvChip("Mnemonic", item.display_mnemonic || item.mnemonic)}
        ${kvChip("Form", d.display_form || item.display_form || d.form || item.form)}
        ${kvArchIsa(item)}
        ${meta.category ? kvChip("Category", meta.category) : ""}
        ${meta.cpl ? kvChip("CPL", meta.cpl) : ""}
        ${meta.masking ? kvChip("Masking", meta.masking) : ""}
        ${meta.policy ? kvChip("Policy", meta.policy) : ""}
        ${meta.tail_policy ? kvChip("Tail Policy", meta.tail_policy) : ""}
        ${meta.mask_policy ? kvChip("Mask Policy", meta.mask_policy) : ""}
      </div>
    </section>
    </div>
    ${measurements.length ? `<section class="section" id="perf-sec">
      <h3>Performance</h3>
      ${renderMeasurements(measurements)}
    </section>` : ""}
    ${operands.length ? `<section class="section">
      <h3>Operands</h3>
      ${renderTable(operandHeaders, operands)}
    </section>` : ""}
    <section class="section">
      <h3>Intrinsics</h3>
      ${linked.length ? renderTable(
        [
          {key: "name", label: "Intrinsic", render: r => `<a class="xref" href="#${encodeURIComponent(r.name)}" data-kind="intrinsic" data-key="${esc(r.name)}">${esc(r.name)}</a>`},
          {key: "description", label: "Description"},
          {key: "isa", label: "ISA", render: r => esc(r.display_isa || displayIsa(r.isa))},
        ],
        linked
      ) : `<div style="color:var(--text-muted);font-size:0.82rem">No linked intrinsics.</div>`}
    </section>
    ${docLinks.length ? `<section class="section">
      <div class="doc-groups"></div>
    </section>` : ""}
    ${!docLinks.length && sectionEntries(d.description).length ? `<section class="section">
      <h3>Instruction Semantics</h3>
      ${renderDescriptionSections(d.description)}
    </section>` : ""}
  `;
}

/* ── Detail view ──────────────────────────────────────────────────── */
async function renderDetail(entry) {
  activeKey = entry.key;

  // Highlight in results
  for (const n of resultsNode.querySelectorAll(".result")) {
    n.classList.toggle("active", n.dataset.key === entry.key);
  }
  // Remember the hash this render writes so hashchange can tell it apart
  // from an external hash (deep link, back/forward) and not switch the
  // mobile view for our own write. No marker when the hash is unchanged:
  // no hashchange event fires for it and the marker would go stale.
  const nextHash = "#" + encodeURIComponent(entry.key);
  // Compare decoded keys, not encoded strings: the loaded hash may percent-
  // encode characters encodeURIComponent leaves bare (e.g. parens), so the
  // raw strings can differ for the same key. Only an unchanged (user deep
  // link) key is skipped; app navigations are marked and may be dropped.
  if (decodeURIComponent(location.hash.replace(/^#/, "")) !== entry.key) {
    appWrittenHashes.add(nextHash);
    appWrittenHash = nextHash;
    location.hash = encodeURIComponent(entry.key);
  }

  if (entry.kind === "intrinsic") {
    // Load primary instruction detail for operands/measurements
    const primaryKey = entry.item.primary_instr || (entry.item.instruction_refs || [])[0]?.key || (entry.item.instructions || [])[0];
    let detail = null;
    if (primaryKey) {
      const instr = catalog.instrByDisplayKey[primaryKey] || catalog.instrByKey[primaryKey] || catalog.instrByMnem[primaryKey];
      if (instr) {
        const prefix = chunkPrefix(instr.mnemonic);
        const chunk = await loadChunk(prefix);
        const instrDetail = chunk[instr.key] || chunk[instr.display_key] || chunk[primaryKey] || {};
        // Load this intrinsic's chunk lazily; fall back to the
        // search-index entry if the chunk doesn't carry it.
        const full = await loadIntrinsic(entry.item.name);
        detail = full || entry.item;
        detail._measurements = instrDetail.measurements || [];
        detail._operands = instrDetail.operand_details || [];
        detail._instrDescription = instrDetail.description || {};
        detail._instructionMeta = instrDetail.metadata || {};
        detail._linkedInstruction = instrDetail.display_mnemonic || instr.display_mnemonic || instr.mnemonic || instrDetail.display_form || instr.display_key || instr.key || "";
        detail._pdfRefs = instrDetail.pdf_refs || [];
      }
    }
    if (!detail) {
      const full = await loadIntrinsic(entry.item.name);
      detail = full || entry.item;
      detail._measurements = [];
      detail._operands = [];
      detail._pdfRefs = [];
    }
    _c3bar(); detailNode.innerHTML = renderIntrinsicDetail(entry.item, detail);
    fillDocGroups(detailNode.querySelector(".doc-groups"), detail && detail.doc_sources);
    finishDocRender(detailNode, entry.item);
  } else {
    // Load instruction detail chunk
    const prefix = chunkPrefix(entry.item.mnemonic);
    const chunk = await loadChunk(prefix);
    const detail = chunk[entry.item.key] || null;
    _c3bar(); detailNode.innerHTML = renderInstructionDetail(entry.item, detail);
    fillDocGroups(detailNode.querySelector(".doc-groups"), detail && detail.doc_sources);
    finishDocRender(detailNode, entry.item);
  }

}

/* ── ISA Filters ──────────────────────────────────────────────────── */

/* Empty-query behaviour: with all filters at their defaults the start
   page shows the examples and no result list; once the user changes any
   filter (ISA, kind, perf source) an empty query browses the filtered
   set exactly like origin/main. "Changed" is state differing from the
   post-bootstrap snapshot; perf kinds default to ["measured","modeled"]
   regardless of the localStorage value. */
let _filterSnapshot = null;
function _snapshotFilters(perfKinds) {
  return JSON.stringify([
    enableAllIsas,
    [...enabledIsas].sort(),
    [...enabledSubIsas].map(([k, v]) => [k, [...v].sort()]).sort(),
    enabledArmArch === null ? null : [...enabledArmArch].sort(),
    [...enabledKinds].sort(),
    (perfKinds || [...enabledPerfKinds]).sort(),
    activeSm,
  ]);
}
function filtersModifiedByUser() {
  return _filterSnapshot !== null
    && _snapshotFilters() !== _filterSnapshot;
}

function updateIsaSummary() {
  if (enableAllIsas) { isaSummary.textContent = "ISA: All"; return; }
  // Chip families first in family order, then preset-only families by
  // name, so the CUDA preset reads "CUDA, PTX" (TUI parity).
  const chipSet = chipFamilies ? new Set(chipFamilies) : null;
  const chips = listedIsas().filter(v => enabledIsas.has(v) && (!chipSet || chipSet.has(v)));
  const presetOnly = chipSet ? [...enabledIsas].filter(v => !chipSet.has(v)).sort() : [];
  const active = [...chips, ...presetOnly];
  if (!active.length) { isaSummary.textContent = "ISA: None"; return; }
  if (active.length <= 3) { isaSummary.textContent = "ISA: " + active.join(", "); return; }
  isaSummary.textContent = `ISA: ${active.slice(0, 2).join(", ")} +${active.length - 2}`;
}

function renderIsaFilters() {
  // chip_families names the chips in order; without the key every
  // available family is a chip, like before the key existed. A listed
  // family stays a chip even when the export has no rows for it (TUI
  // parity).
  const chipList = chipFamilies ? [...chipFamilies] : availableIsas;
  isaFamiliesNode.innerHTML = chipList.map(family => {
    const familyActive = enableAllIsas || enabledIsas.has(family);
    return `<label class="isa-chip ${familyActive ? "active" : ""}">
      <input type="checkbox" data-family="${esc(family)}" ${familyActive ? "checked" : ""}>
      ${esc(family)}
    </label>`;
  }).join("");

  isaSubgroupsNode.innerHTML = chipList.flatMap(family => {
    const subs = FAMILY_SUB_ORDER[family];
    const familyActive = enableAllIsas || enabledIsas.has(family);
    if (!subs || !familyActive) return [];
    const enabledSubs = enabledSubIsas.get(family) || new Set();
    return [`<div class="isa-group">
      <button class="isa-group-label family-active" type="button" data-group-family="${esc(family)}">${esc(family)}</button>
      <div class="isa-group-items">
        ${subs.map(sub => `<label class="isa-chip ${(enableAllIsas || enabledSubs.has(sub)) ? "active" : ""}">
          <input type="checkbox" data-sub-isa="${esc(sub)}" data-family="${esc(family)}" ${(enableAllIsas || enabledSubs.has(sub)) ? "checked" : ""}>
          ${esc(sub)}
        </label>`).join("")}
      </div>
    </div>`];
  }).join("");

  for (const cb of isaFamiliesNode.querySelectorAll("input[data-family]")) {
    cb.addEventListener("change", () => {
      const family = cb.dataset.family;
      ensureManualIsaState();
      activePreset = null;
      if (cb.checked) enabledIsas.add(family); else enabledIsas.delete(family);
      visibleSet = null;
      scheduleFilterRender();
    });
  }

  for (const btn of isaSubgroupsNode.querySelectorAll("button[data-group-family]")) {
    btn.addEventListener("click", () => {
      const family = btn.dataset.groupFamily;
      ensureManualIsaState();
      activePreset = null;
      const familyActive = enabledIsas.has(family);
      if (familyActive) {
        enabledIsas.delete(family);
        enabledSubIsas.set(family, new Set());
      } else {
        enabledIsas.add(family);
        enabledSubIsas.set(family, defaultSubsForFamily(family));
      }
      visibleSet = null;
      scheduleFilterRender();
    });
  }

  for (const cb of isaSubgroupsNode.querySelectorAll("input[data-sub-isa]")) {
    cb.addEventListener("change", () => {
      const family = cb.dataset.family;
      const subIsa = cb.dataset.subIsa;
      ensureManualIsaState();
      activePreset = null;
      enabledIsas.add(family);
      const familySubs = new Set(enabledSubIsas.get(family) || []);
      if (cb.checked) familySubs.add(subIsa); else familySubs.delete(subIsa);
      enabledSubIsas.set(family, familySubs);
      if (!familySubs.size) enabledIsas.delete(family);
      visibleSet = null;
      scheduleFilterRender();
    });
  }
  renderSmChips();
  updateIsaSummary();
}

/* The SM chip appears only for a CUDA or PTX selection, and only when
   the export lists sm_levels. The level chips come from that list alone. */
function smChipVisible() {
  if (!smLevels.length) return false;
  if (enableAllIsas) return true;
  return availableIsas.some((f) => {
    const lo = String(f).toLowerCase();
    return (lo === "cuda" || lo === "ptx") && enabledIsas.has(f);
  });
}

/* One chip cycles off -> each catalog floor -> off, labelled like the
   TUI SmChip ("SM: off", "SM: sm_50"). */
function renderSmChips() {
  const group = $("sm-group");
  const wrap = $("sm-chips");
  if (!group || !wrap) return;
  group.hidden = !smChipVisible();
  wrap.innerHTML = `<button type="button" id="sm-chip" class="isa-chip ${activeSm ? "active" : ""}" title="Hide CUDA/PTX rows whose SM floor is above the chosen level">SM: ${esc(activeSm || "off")}</button>`;
  wrap.querySelector("#sm-chip").addEventListener("click", () => {
    const step = activeSm && smLevels.includes(activeSm) ? smLevels.indexOf(activeSm) + 1 : 0;
    activeSm = step < smLevels.length ? smLevels[step] : null;
    persistSm();
    renderSmChips();
    visibleSet = null;
    scheduleFilterRender();
  });
}

/* The applied preset marks its button (TUI parity); a hand change to a
   family, sub-ISA or kind chip drops the mark. */
let activePreset = null;
function updatePresetButtons() {
  for (const btn of document.querySelectorAll(".isa-presets .preset-btn")) {
    const on = btn.id === "isa-" + activePreset;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
  }
}

function applyIsaPreset(mode) {
  const preset = ARCH_PRESETS[mode];
  if (!preset) return;
  activePreset = mode;

  if (mode === "all") {
    enableAllIsas = true;
    enabledIsas = new Set(listedIsas());
    initEnabledSubIsas();
  } else {
    enableAllIsas = false;
    enabledIsas = new Set((preset.families || []).filter(v => listedIsas().includes(v)));
    // Apply preset subs per family (intersect with FAMILY_SUB_ORDER).
    enabledSubIsas = new Map();
    const presetSubs = new Set(preset.subs || []);
    for (const family of availableIsas) {
      const subs = FAMILY_SUB_ORDER[family];
      if (!subs) continue;
      const keep = new Set(subs.filter(s => presetSubs.has(s)));
      enabledSubIsas.set(family, keep);
    }
  }

  // arm_arch facet
  enabledArmArch = preset.arm_arch ? new Set(preset.arm_arch) : null;

  // kind facet
  enabledKinds.clear();
  for (const k of (preset.kind || ["intrinsic", "instruction"])) enabledKinds.add(k);
  // Reflect kind state in the checkboxes.
  for (const cb of document.querySelectorAll('#kind-bar input[data-kind]')) {
    cb.checked = enabledKinds.has(cb.dataset.kind);
    const chip = cb.closest(".isa-chip");
    if (chip) chip.classList.toggle("active", cb.checked);
  }

  visibleSet = null;
  scheduleFilterRender();
}

/* ── Results rendering ────────────────────────────────────────────── */
function scheduleFilterRender() {
  if (filterRenderScheduled) return;
  filterRenderScheduled = true;
  requestAnimationFrame(() => {
    filterRenderScheduled = false;
    rebuildVisibleSet();
    if (typeof updateIsaSummary === "function") updateIsaSummary();
    renderIsaFilters();
    updatePresetButtons();
    renderResults();
  });
}

const _EX = () => `<div class="detail-empty" id="detail-empty" style="padding:2rem">
  <p>Try: <a href="#" data-q="_mm_add_ps">_mm_add_ps</a> · <a href="#" data-q="vaddq_f32">vaddq_f32</a> · <a href="#" data-q="gather">gather</a></p>
  <p style="margin-top:.8rem">Keys: <kbd>/</kbd> search · <kbd>j</kbd> <kbd>k</kbd> move · <kbd>c</kbd> copy</p>
  <p class="meta-line" style="margin-top:1.2rem;font-size:.78rem;color:var(--text-muted)">build ${esc(metaNode.dataset.stamp || "")} · <a href="https://github.com/simd-labs/simdref" target="_blank" rel="noreferrer">GitHub</a> · <a href="https://pypi.org/project/simdref/" target="_blank" rel="noreferrer">PyPI</a></p></div>`;
detailNode.addEventListener("click", (e) => {
  const q = e.target.closest("a[data-q]");
  if (!q) return;
  e.preventDefault();
  queryInput.value = q.dataset.q;
  scheduleRender();
});

/* E1: results-or-detail, one at a time (mobile). The static #back-results
 * button lives outside #detail so the async detail render cannot remove it.
 * data-mobile-view="detail" is set only here: on a result-row click/tap and
 * at page load when the URL already carries a hash (deep link). */
const _mq768 = matchMedia("(max-width: 768px)");
document.getElementById("back-results")?.addEventListener("click", (ev) => {
  ev.preventDefault(); ev.stopPropagation();
  delete document.body.dataset.mobileView;
});
_mq768.addEventListener("change", () => { delete document.body.dataset.mobileView; });
document.addEventListener("click", (e) => {
  if (!_mq768.matches) return;
  if (!e.target.closest("#results .result")) return;
  document.body.dataset.mobileView = "detail";
});
if (_mq768.matches && location.hash) document.body.dataset.mobileView = "detail";

function _queryPool(query) {
  const visible = searchEntries.filter((_, i) => visibleSet.has(i));
  const cids = candidateIndexes(query);
  const pool = cids == null ? visible : cids.filter(i => visibleSet.has(i)).map(i => searchEntries[i]);
  return pool
    .map(e => ({...e, score: rankEntry(query, e)}))
    .filter(e => Number.isFinite(e.score) && e.score >= 35)
    .sort((a, b) =>
      b.score - a.score
      || (a.kind !== b.kind ? (a.kind === "instruction" ? -1 : 1) : 0)
      || (() => { const [aa,ab] = isaSortKey(a.item.display_isa_tokens || a.item.isa); const [ba,bb] = isaSortKey(b.item.display_isa_tokens || b.item.isa); return aa-ba||ab-bb; })()
      || naturalCmp(a.title, b.title)
      || a.title.length - b.title.length
    )
    .slice(0, 5000);
}

/* An empty result the SM filter caused reads as one line naming the
   hidden count: the pool the query would show with the filter off. */
function smHiddenNote(query) {
  for (const note of resultsNode.querySelectorAll(".sm-hidden-note")) note.remove();
  if (!activeSm || resultPool.length) return;
  if (!query && !filtersModifiedByUser()) return;
  const saved = activeSm;
  activeSm = null;
  visibleSet = null;
  rebuildVisibleSet();
  const hidden = query ? _queryPool(query).length : searchEntries.filter((_, i) => visibleSet.has(i)).length;
  activeSm = saved;
  visibleSet = null;
  rebuildVisibleSet();
  if (hidden > 0) {
    resultsNode.insertAdjacentHTML("beforeend", `<div class="sm-hidden-note" role="status">${hidden} rows hidden by the SM filter</div>`);
  }
}

function renderResults() {
  const query = queryInput.value.trim();
  if (!catalog) return;
  if (visibleSet === null) rebuildVisibleSet();
  if (!query && !filtersModifiedByUser()) {
    // Plain start page: examples, no persistent full-array pool.
    resultPool = [];
  } else if (!query) {
    // Empty query, user-touched filters: browse the visible set like main.
    resultPool = searchEntries.filter((_, i) => visibleSet.has(i));
  } else {
    resultPool = _queryPool(query);
  }

  renderedCount = 0;
  virtualRange = { start: -1, end: -1 };
  resultsNode.scrollTop = 0;
  renderVisibleResults(true);
  syncResultsCount(query);
  prefetchIntrinsicChunks(resultPool.slice(0, 16));
  smHiddenNote(query);

  // Auto-select. A hash the app wrote itself (auto-selection, row click)
  // is not a deep link: on the plain start page it gets dropped instead
  // of re-selecting its entry. A hash the user opened (page load, pasted
  // link, back/forward) still selects.
  let fromHash = decodeURIComponent(location.hash.replace(/^#/, ""));
  if (!query && !filtersModifiedByUser() && fromHash && appWrittenHashes.has(location.hash)) {
    history.replaceState(null, "", location.pathname + location.search);
    appWrittenHashes.delete(location.hash);
    appWrittenHash = null;
    activeKey = null;
    fromHash = "";
  }
  const selected = resultPool.find(e => e.key === activeKey)
    || resultPool.find(e => e.key === fromHash)
    || (!query && _hashEntry(fromHash))
    || resultPool[0];
  if (selected) renderDetail(selected);
  else {
    detailNode.innerHTML = query ? `<div class="detail-empty">No results for "${esc(query)}".</div>` : _EX();
  }
}

function scheduleRender() {
  if (renderTimer) clearTimeout(renderTimer);
  renderTimer = setTimeout(() => { renderTimer = null; renderResults(); }, 90);
}

/* ── Keyboard navigation ──────────────────────────────────────────── */
function focusResult(idx) {
  if (idx < 0 || idx >= resultPool.length) return;
  focusedIndex = idx;
  // Scroll target row into the viewport, leaving a row's worth of margin
  // on either edge so it's not clipped.
  const rowTop = idx * ROW_HEIGHT_PX;
  const viewTop = resultsNode.scrollTop;
  const viewBottom = viewTop + resultsNode.clientHeight;
  if (rowTop < viewTop) resultsNode.scrollTop = rowTop;
  else if (rowTop + ROW_HEIGHT_PX > viewBottom) resultsNode.scrollTop = rowTop - resultsNode.clientHeight + ROW_HEIGHT_PX;
  renderVisibleResults(false);
  for (const n of resultsNode.querySelectorAll(".result")) {
    n.classList.toggle("focused", parseInt(n.dataset.index) === idx);
  }
}

function selectFocused() {
  if (focusedIndex >= 0 && focusedIndex < resultPool.length) {
    renderDetail(resultPool[focusedIndex]);
  }
}

resultsNode.addEventListener("click", (e) => {
  const node = e.target.closest(".result");
  if (!node) return;
  const idx = parseInt(node.dataset.index);
  focusedIndex = idx;
  renderDetail(resultPool[idx]);
  focusResult(idx);
});

resultsNode.addEventListener("scroll", () => {
  if (loadMoreScheduled) return;
  loadMoreScheduled = true;
  requestAnimationFrame(() => {
    loadMoreScheduled = false;
    maybeLoadMoreResults();
  });
});

function refineSearchFromResultsKey(key) {
  if (key === "Backspace") {
    if (!queryInput.value) return false;
    queryInput.focus();
    queryInput.value = queryInput.value.slice(0, -1);
    scheduleRender();
    return true;
  }
  if (key.length !== 1) return false;
  queryInput.focus();
  queryInput.value += key;
  scheduleRender();
  return true;
}

document.addEventListener("keydown", (e) => {
  const tag = document.activeElement?.tagName;
  const inInput = tag === "INPUT" || tag === "TEXTAREA";

  // Global: ? for shortcuts
  if (e.key === "?" && !inInput) {
    e.preventDefault();
    shortcutsOverlay.classList.toggle("hidden");
    return;
  }

  // Escape: close overlays, blur
  if (e.key === "Escape") {
    if (!shortcutsOverlay.classList.contains("hidden")) {
      shortcutsOverlay.classList.add("hidden");
      return;
    }
    if (!isaPanel.classList.contains("hidden")) {
      isaPanel.classList.add("hidden");
      return;
    }
    if (inInput) { queryInput.blur(); return; }
    return;
  }

  // Ctrl+K: focus search (works everywhere)
  if (e.key === "k" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    queryInput.focus();
    queryInput.select();
    return;
  }

  // Ctrl+left/right: nudge the annotate split (TUI ann_split keys)
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
    if (document.body.dataset.tab === "annotate") {
      e.preventDefault();
      nudgeSplit(e.key === "ArrowLeft" ? -0.05 : 0.05);
      return;
    }
  }

  // /: focus search (when not in input)
  if (e.key === "/" && !inInput) {
    e.preventDefault();
    queryInput.focus();
    queryInput.select();
    return;
  }

  // In search input: arrow keys navigate results directly
  if (inInput && document.activeElement === queryInput) {
    return;
  }

  // Keys the TUI binds globally (f, i, 1-9) win over type-to-refine, so
  // they act the same whether or not a result row holds focus.
  if (!inInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === "f") {
      e.preventDefault();
      toggleAllSections();
      return;
    }
    if (e.key === "i") {
      e.preventDefault();
      isaPanel.classList.toggle("hidden");
      return;
    }
    // 1-9 pick a result by row number (TUI pick). 1-4 stay the detail
    // quick-tab keys while the detail pane holds focus.
    if (e.key >= "1" && e.key <= "9" && e.key.length === 1) {
      const inDetail = detailNode.contains(document.activeElement);
      if (!(inDetail && e.key <= "4")) {
        e.preventDefault();
        const idx = Number(e.key) - 1;
        if (idx < resultPool.length) {
          focusResult(idx);
          selectFocused();
        }
        return;
      }
    }
  }

  if (
    (document.activeElement === resultsNode || document.activeElement === detailNode) &&
    !e.ctrlKey && !e.metaKey && !e.altKey &&
    refineSearchFromResultsKey(e.key)
  ) {
    e.preventDefault();
    return;
  }

  if (inInput) return;

  // d: toggle dark mode
  if (e.key === "d") { toggleTheme(); return; }

  if (e.shiftKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    e.preventDefault();
    resultsNode.scrollBy({ top: e.key === "ArrowDown" ? 120 : -120, behavior: "smooth" });
    return;
  }
  if (e.shiftKey && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
    e.preventDefault();
    return;
  }

  // j/k or arrows: navigate results
  if (e.key === "j" || e.key === "ArrowDown") {
    e.preventDefault();
    focusResult(Math.min(focusedIndex + 1, resultPool.length - 1));
    selectFocused();
    return;
  }
  if (e.key === "k" || e.key === "ArrowUp") {
    e.preventDefault();
    focusResult(Math.max(focusedIndex - 1, 0));
    selectFocused();
    return;
  }

  // Enter/l: select
  if (e.key === "Enter" || e.key === "l") { selectFocused(); return; }

  // [ / ]: previous/next result (alternate to j/k)
  if (e.key === "]") {
    e.preventDefault();
    focusResult(Math.min(focusedIndex + 1, resultPool.length - 1));
    selectFocused();
    return;
  }
  if (e.key === "[") {
    e.preventDefault();
    focusResult(Math.max(focusedIndex - 1, 0));
    selectFocused();
    return;
  }

  // Home/End: jump to first/last result
  if (e.key === "Home") {
    e.preventDefault();
    focusResult(0);
    selectFocused();
    return;
  }
  if (e.key === "End") {
    e.preventDefault();
    focusResult(resultPool.length - 1);
    selectFocused();
    return;
  }

  // Tab/Shift+Tab: switch focus between results and detail panels
  if (e.key === "Tab") {
    e.preventDefault();
    if (e.shiftKey) resultsNode.focus();
    else detailNode.focus();
    return;
  }

  // c: copy current intrinsic/instruction name to clipboard
  if (e.key === "c") {
    const copyBtn = detailNode.querySelector(".copy-btn");
    if (copyBtn) copyBtn.click();
    return;
  }

  // s: toggle sidebar collapse (mobile)
  if (e.key === "s") {
    const panel = document.getElementById("results-panel");
    panel.classList.toggle("collapsed");
    return;
  }

  // h: back to search
  if (e.key === "h") { queryInput.focus(); queryInput.select(); return; }
});

/* ── Copy button clicks ──────────────────────────────────────────── */
detailNode.addEventListener("click", (e) => {
  const btn = e.target.closest(".copy-btn");
  if (!btn) return;
  e.preventDefault();
  const text = btn.dataset.copy;
  if (text) navigator.clipboard.writeText(text).then(() => {
    btn.textContent = "\u2713";
    setTimeout(() => { btn.textContent = "\u2398"; }, 1200);
  });
});

/* ── Cross-reference clicks ───────────────────────────────────────── */
detailNode.addEventListener("click", (e) => {
  const link = e.target.closest("a.xref");
  if (!link) return;
  e.preventDefault();
  const key = link.dataset.key;
  const kind = link.dataset.kind;
  if (!key || !catalog) return;

  let entry = null;
  if (kind === "intrinsic") {
    const item = catalog.intrByName[key];
    if (item) entry = { kind: "intrinsic", key: item.name, title: item.name, subtitle: item.subtitle || "", item, fields: item.search_fields || [] };
  } else {
    const item = catalog.instrByKey[key];
    if (item) entry = { kind: "instruction", key: item.key, title: item.display_key || item.key, subtitle: item.summary || "", item, fields: item.search_fields || [] };
  }
  if (entry) renderDetail(entry);
});

/* ── ISA panel toggle ─────────────────────────────────────────────── */
$("isa-toggle").addEventListener("click", () => isaPanel.classList.toggle("hidden"));

/* Apply a preset from a user click: re-apply and persist so the next
   visit lands on the same preset. ``none`` and ``all`` are persisted too
   — if the user explicitly asked for those, respect it. */
function _pickPreset(name) {
  applyIsaPreset(name);
  try { localStorage.setItem("simdref-last-preset", name); } catch (_) { /* ignore */ }
}
$("isa-default").addEventListener("click", () => _pickPreset("default"));
if ($("isa-intel")) $("isa-intel").addEventListener("click", () => _pickPreset("intel"));
if ($("isa-arm32")) $("isa-arm32").addEventListener("click", () => _pickPreset("arm32"));
if ($("isa-arm64")) $("isa-arm64").addEventListener("click", () => _pickPreset("arm64"));
if ($("isa-riscv")) $("isa-riscv").addEventListener("click", () => _pickPreset("riscv"));
if ($("isa-cuda")) $("isa-cuda").addEventListener("click", () => _pickPreset("cuda"));
$("isa-none").addEventListener("click", () => _pickPreset("none"));
$("isa-all").addEventListener("click", () => _pickPreset("all"));

/* Kind filter — intrinsics vs instructions/asm */
for (const cb of document.querySelectorAll('#kind-bar input[data-kind]')) {
  cb.addEventListener("change", () => {
    const kind = cb.dataset.kind;
    activePreset = null;
    if (cb.checked) enabledKinds.add(kind); else enabledKinds.delete(kind);
    cb.parentElement.classList.toggle("active", cb.checked);
    visibleSet = null;
    scheduleFilterRender();
  });
}

/* Perf-source filter — measured vs modeled. Same live-update path as the
   kind filter; the choice persists across reloads. */
for (const cb of document.querySelectorAll('#kind-bar input[data-perf-kind]')) {
  cb.checked = enabledPerfKinds.has(cb.dataset.perfKind);
  cb.parentElement.classList.toggle("active", cb.checked);
  cb.addEventListener("change", () => {
    const kind = cb.dataset.perfKind;
    if (cb.checked) enabledPerfKinds.add(kind); else enabledPerfKinds.delete(kind);
    persistPerfKinds();
    cb.parentElement.classList.toggle("active", cb.checked);
    const active = resultPool.find(e => e.key === activeKey) || _hashEntry(decodeURIComponent(location.hash.replace(/^#/, "")));
    if (active) renderDetail(active);
  });
}

$("close-shortcuts").addEventListener("click", () => shortcutsOverlay.classList.add("hidden"));
themeToggle.addEventListener("click", toggleTheme);
queryInput.addEventListener("input", scheduleRender);
queryInput.addEventListener("keydown", (e) => {
  if (e.shiftKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    e.preventDefault();
    e.stopPropagation();
    resultsNode.scrollBy({ top: e.key === "ArrowDown" ? 120 : -120, behavior: "smooth" });
    return;
  }
  if (e.shiftKey && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (e.key === "ArrowDown") {
    e.preventDefault();
    e.stopPropagation();
    focusResult(Math.min(focusedIndex + 1, resultPool.length - 1));
    selectFocused();
    return;
  }
  if (e.key === "ArrowUp") {
    e.preventDefault();
    e.stopPropagation();
    focusResult(Math.max(focusedIndex - 1, 0));
    selectFocused();
    return;
  }
  if (e.key === "Enter") {
    e.preventDefault();
    e.stopPropagation();
    if (focusedIndex >= 0) selectFocused();
    else if (resultPool.length) {
      focusResult(0);
      selectFocused();
    } else {
      renderResults();
    }
  }
});

/* ── Hash navigation ──────────────────────────────────────────────── */
let intrinsicsReady = null;  // resolved by Phase-2 bootstrap
let appWrittenHash = null;   // last hash renderDetail wrote itself
const appWrittenHashes = new Set();  // every hash renderDetail has written

function _hashEntry(key) {
  if (!catalog || !key) return null;
  return resultPool.find(e => e.key === key)
    || (catalog.intrByName && catalog.intrByName[key] ? {kind: "intrinsic", key, title: key, subtitle: catalog.intrByName[key].subtitle || "", item: catalog.intrByName[key], fields: catalog.intrByName[key].search_fields || []} : null)
    || (catalog.instrByKey && catalog.instrByKey[key] ? {kind: "instruction", key, title: catalog.instrByKey[key].display_key || key, subtitle: catalog.instrByKey[key].summary || "", item: catalog.instrByKey[key], fields: catalog.instrByKey[key].search_fields || []} : null);
}

window.addEventListener("hashchange", () => {
  // A hash renderDetail wrote on auto-selection/row click: not a user
  // navigation; never switch the mobile view for it.
  if (appWrittenHash !== null && location.hash === appWrittenHash) { appWrittenHash = null; return; }
  const key = decodeURIComponent(location.hash.replace(/^#/, ""));
  if (!catalog) return;
  // An emptied hash (back to the plain URL) returns mobile to the list.
  if (!key) { delete document.body.dataset.mobileView; return; }
  if (_mq768.matches) document.body.dataset.mobileView = "detail";
  let entry = _hashEntry(key);
  if (entry) { renderDetail(entry); return; }
  // Hash may name an intrinsic that Phase 2 hasn't ingested yet.
  if (intrinsicsReady) {
    intrinsicsReady.then(() => {
      const retry = _hashEntry(key);
      if (retry) renderDetail(retry);
    });
  }
});

/* ── Bootstrap ──────────────────────────────────────────────────────
 *
 * Two-phase load:
 *   Phase 1  — meta + filter_spec + build_stamp + instructions. These
 *              are small (~1 MB gz total) and paint the UI with the
 *              instruction pool searchable immediately.
 *   Phase 2  — intrinsics (~1.7 MB gz). Fetched in parallel from boot,
 *              joined into the search index in idle-time batches so the
 *              page stays responsive while ~93 k entries hydrate.
 */

function showLoadError(message) {
  console.error("simdref:", message);
  if (metaNode) metaNode.textContent = "catalog load failed";
  if (resultsCount) resultsCount.textContent = "Failed to load search index";
  // #detail-empty is detached once renderDetail writes innerHTML; the load
  // error must land in the live detail panel instead.
  detailNode.innerHTML = `<div class="detail-empty" id="detail-empty">${esc(message)}</div>`;
  window.__loadError = true;
}

/* Start the catalog bootstrap once the data module's exports are bound.
 * If the import fails, the .catch after the chain shows the load error. */
let _intrinsicsFetch = null;
dataReady.then(() => {
  _intrinsicsFetch = fetchJson("search-index-intrinsics.json").then(decodeIntrinsics).catch((err) => {
    console.error("simdref: failed to load intrinsic search shard", err);
    return null;
  });

  Promise.all([
    fetchJson("search-index-meta.json"),
    fetchJson("search-index-instructions.json").then(decodeInstructions),
    fetchJson("filter_spec.json").catch(() => null),
    fetchJson("build_stamp.json").catch(() => null),
  ])
    .then(([meta, instructions, spec, stamp]) => {
      const schemaError = schemaCheck(stamp);
      if (schemaError) {
        showLoadError(schemaError);
        return;
      }
      const data = meta || {};
      data.instructions = instructions || [];
      data.intrinsics = [];  // populated in Phase 2
      catalog = data;
      // Prefer filter_spec.json (single source of truth) over embedded isa_config.
      const config = spec || data.isa_config || {};
      defaultEnabledIsas = new Set(config.default_enabled || [...defaultEnabledIsas]);
      FAMILY_SUB_ORDER = config.family_sub_order || {};
      DEFAULT_SUBS = Object.fromEntries(Object.entries(config.default_subs || {}).map(([family, values]) => [family, new Set(values)]));
      isaFamilyOrder = config.family_order || {};
      chipFamilies = Array.isArray(config.chip_families) ? [...config.chip_families] : null;
      ARCH_PRESETS = config.presets && typeof config.presets === "object" ? config.presets : {};
      // The SM chip list comes from FilterSpec.sm_levels alone.
      smLevels = Array.isArray(config.sm_levels) ? [...config.sm_levels] : [];
      if (stamp && metaNode) {
        const stale = stamp.catalog_generated_at && data.generated_at && stamp.catalog_generated_at !== data.generated_at;
        const label = stamp.git_sha ? `build ${stamp.git_sha}` : `v${stamp.version || ""}`;
        metaNode.textContent = label;
        metaNode.title = `Catalog ${stamp.catalog_generated_at || "?"}${stale ? " (stale)" : ""}`;
        metaNode.dataset.stamp = label;
        if (stale) metaNode.classList.add("stale");
      }
      catalog.intrByName = Object.create(null);
      catalog.instrByKey = Object.fromEntries(data.instructions.map(i => [i.key, i]));
      catalog.instrByDisplayKey = Object.fromEntries(data.instructions.map(i => [i.display_key || i.key, i]));
      catalog.instrByMnem = Object.fromEntries(data.instructions.map(i => [i.mnemonic, i]));

      searchEntries = data.instructions.map(i => ({
        kind: "instruction", key: i.key, title: i.display_key || i.key, subtitle: i.summary || "", item: i,
        fields: [...(i.search_fields || [i.display_mnemonic || i.mnemonic || "", i.display_form || i.form || "", i.summary || "", i.display_isa || displayIsa(i.isa)]), ...x86ConditionNames(i)],
      }));

      buildSearchIndexes(searchEntries);

      // Seed the filter chips from the meta shard so the union of ISA
      // families is correct from first paint, not just instruction families.
      const seededIsas = Array.isArray(data.available_isas) && data.available_isas.length
        ? data.available_isas
        : [...new Set(searchEntries.flatMap(e => e.item.isa_families || []))];
      availableIsas = [...new Set(seededIsas)]
        .sort((a, b) => (isaFamilyOrder[a] ?? 99) - (isaFamilyOrder[b] ?? 99) || a.localeCompare(b));
      enabledIsas = new Set([...defaultEnabledIsas].filter(v => availableIsas.includes(v)));
      initEnabledSubIsas();

      // Ensure a CUDA preset exists so the CUDA button can select the CUDA
      // family and the PTX family: CUDA intrinsic rows carry family CUDA and
      // every PTX instruction row carries family PTX, so one without the
      // other leaves a kind empty. Derive the family names from the same
      // availableIsas list the chips read, so they stay in sync with the data.
      if (!ARCH_PRESETS["cuda"]) {
        const find = (name) => availableIsas.find((f) => String(f).toLowerCase() === name) || null;
        const cudaFamily = find("cuda") || "CUDA";
        const ptxFamily = find("ptx");
        ARCH_PRESETS["cuda"] = {
          families: ptxFamily ? [cudaFamily, ptxFamily] : [cudaFamily],
          subs: [],
          kind: ["intrinsic", "instruction"],
          arm_arch: null,
        };
      }

      renderIsaFilters();

      // Preset selection precedence:
      //   1. ?preset=NAME URL param (always wins — shareable link)
      //   2. last-used preset in localStorage (remember the user's choice)
      //   3. "intel" on first load (smaller result set, fewer chips)
      try {
        const params = new URLSearchParams(location.search);
        const urlPreset = params.get("preset");
        let stored = null;
        try { stored = localStorage.getItem("simdref-last-preset"); } catch (_) { /* ignore */ }
        const candidate = (urlPreset && ARCH_PRESETS[urlPreset]) ? urlPreset
                        : (stored && ARCH_PRESETS[stored]) ? stored
                        : (ARCH_PRESETS["intel"] ? "intel" : null);
        if (candidate) applyIsaPreset(candidate);
      } catch (_) { /* ignore malformed URL */ }

      // The SM floor choice restores from storage like the preset choice.
      try {
        const storedSm = localStorage.getItem("simdref-sm");
        activeSm = storedSm && smLevels.includes(storedSm) ? storedSm : null;
      } catch (_) { /* ignore */ }

      // Empty-query behaviour pins against this state. Perf kinds count as
      // default ["measured","modeled"] even if localStorage narrows them.
      _filterSnapshot = _snapshotFilters(["measured", "modeled"]);

      rebuildVisibleSet();

      // Build-stamp badge text is set above if a stamp is present; only fall
      // back to the catalog-size summary when no stamp was emitted.
      if (!metaNode.dataset.stamp) {
        // Intrinsic count is filled in by Phase 2 once the shard arrives.
        metaNode.textContent = `${data.instructions.length} instructions`;
      }

      // An exact entry key is a deep link, not a search query: leave the box
      // empty so renderResults opens the entry instead of matching the key
      // as text and rendering "No results".
      const fromHash = decodeURIComponent(location.hash.replace(/^#/, ""));
      if (fromHash && !_hashEntry(fromHash)) {
        // The hash can name an intrinsic Phase 2 has not ingested yet: hold
        // the search fallback until the shard is in, then open the entry.
        intrinsicsReady = _ingestIntrinsics(metaNode).then(() => {
          if (decodeURIComponent(location.hash.replace(/^#/, "")) === fromHash && !queryInput.value) {
            if (!_hashEntry(fromHash)) queryInput.value = fromHash;
            renderResults();
          }
        });
      } else {
        intrinsicsReady = _ingestIntrinsics(metaNode);
      }
      renderResults();
    })
    .catch((err) => {
      // Fetch failure (CORS, 404, gzip misconfig) should not leave "Loading..." up forever.
      console.error("simdref: failed to load catalog", err);
      showLoadError("Could not load the search index. Open the browser console for details.");
    });

})
  .catch((err) => {
    // The data module itself failed to load: the bootstrap above never ran,
    // so this is the only load error that reaches the page.
    console.error("simdref: failed to load the data module", err);
    showLoadError("Could not load the search index. Open the browser console for details.");
  });

/* Fill the category facet from the loaded intrinsics. The option list
 * comes from the data, so an export without categories leaves only the
 * default "all" row. */
function _populateCategoryFacet(intrinsics) {
  const select = document.getElementById("cat-filter");
  if (!select) return;
  const cats = [...new Set(intrinsics.map(i => i.category).filter(Boolean))].sort();
  for (const cat of cats) {
    const opt = document.createElement("option");
    opt.value = cat;
    opt.textContent = cat;
    select.appendChild(opt);
  }
}

const catFilter = document.getElementById("cat-filter");
if (catFilter) catFilter.addEventListener("change", () => {
  activeCategory = catFilter.value || null;
  visibleSet = null;
  scheduleFilterRender();
});

/* Phase 2 — fold the intrinsic shard into searchEntries / search index in
 * idle-time batches so the main thread keeps responding to scrolls and
 * keystrokes. Resolves once every intrinsic is searchable. */
function _ingestIntrinsics(metaNode) {
  const BATCH = 5000;
  const schedule = window.requestIdleCallback
    ? (cb) => window.requestIdleCallback(cb, {timeout: 250})
    : (cb) => setTimeout(cb, 0);

  // Badge: surface to the user that intrinsics are still streaming in.
  let badge = null;
  const savedStamp = metaNode ? metaNode.dataset.stamp || "" : "";
  if (metaNode) {
    badge = document.createElement("span");
    badge.className = "meta-loading";
    badge.style.marginLeft = "0.5rem";
    badge.style.color = "var(--text-muted, #888)";
    badge.textContent = "loading intrinsics…";
    metaNode.appendChild(badge);
  }

  return _intrinsicsFetch.then(intrinsics => new Promise(resolve => {
    const done = () => { document.body.dataset.phase2 = "done"; resolve(); };
    if (!Array.isArray(intrinsics) || !intrinsics.length) {
      if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
      done();
      return;
    }
    catalog.intrinsics = intrinsics;
    for (const item of intrinsics) catalog.intrByName[item.name] = item;
    _populateCategoryFacet(intrinsics);

    let cursor = 0;
    const total = intrinsics.length;
    const pump = () => {
      const stop = Math.min(cursor + BATCH, total);
      const batch = [];
      for (let i = cursor; i < stop; i++) {
        const item = intrinsics[i];
        batch.push({
          kind: "intrinsic",
          key: item.name,
          title: item.name,
          subtitle: item.subtitle || item.description || "",
          item,
          fields: item.search_fields || [item.name, item.description || "", item.display_isa || displayIsa(item.isa), (item.instructions || []).join(" ")],
        });
      }
      const base = searchEntries.length;
      for (const e of batch) searchEntries.push(e);
      extendSearchIndexes(batch, base);
      if (bucketsBuilt) extendBuckets(batch, base);
      cursor = stop;

      // Re-render if the user is already typing or the visible list is
      // short enough that new hits would actually show up.
      visibleSet = null;
      if ((queryInput && queryInput.value) || resultPool.length < 100) {
        renderResults();
      }

      if (cursor < total) {
        schedule(pump);
      } else {
        if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
        if (metaNode && !metaNode.dataset.stamp) {
          metaNode.textContent = `${total} intrinsics · ${(catalog.instructions || []).length} instructions`;
        }
        renderResults();
        done();
      }
    };
    schedule(pump);
  }));
}

/* ── Annotate tab ────────────────────────────────────────────────────
 * Client-side port of src/simdref/annotate.py. Reuses the data module's
 * fetchJson, chunkPrefix, loadChunk helpers. Zero backend.
 */
const ANN_INSTR_RE = /^(?<indent>[ \t]*)(?<mnemonic>[A-Za-z][A-Za-z0-9_.]*)(?:[ \t]+(?<operands>.*))?$/;
/* annotate.py _split_comment: "#1" and "#:lo12:x" are AArch64 immediates. A
 * compiler writes the source position "#12.5" after the last operand. */
const ANN_COMMENT_RE = /#(?!-?[0-9:])|(?<=[^,\s])\s+#(?=[0-9]+\.[0-9])/;
const ANN_ROW_RE = /# (?:\?\?|.*lat=.* cpi=.*\])$/;  // a row of an earlier run
const ANN_LABEL_RE = /^[ \t]*[A-Za-z_.$][\w.$]*:/;
const ANN_ATT_SUFFIXES = new Set(["b", "w", "l", "q", "s", "d", "t"]);
const ANN_STORAGE_KEY = "simdref:annotate:opts:v1";
const ANN_INPUT_KEY   = "simdref:annotate:input:v1";
const ANN_INPUT_MAX   = 256 * 1024;  // cap localStorage writes (256 KiB)
/* identity.js reasons that mean "the bytes name a form the catalog lacks". */
const NO_CATALOG_ROW = ["no catalog row (iform ", "no catalog row (splits emptied "];

const instructionsByMnem = Object.create(null);
function buildInstructionsByMnem() {
  if (Object.keys(instructionsByMnem).length) return;
  for (const entry of (catalog.instructions || [])) {
    const key = String(entry.mnemonic || "").toUpperCase();
    if (!key) continue;
    (instructionsByMnem[key] ||= []).push(entry);
  }
}

/* ── Byte identity (encodings shard + wasm tools) ──────────────────────
 * When the site data carries search-index-encodings.json (schema 14),
 * the Annotate tab identifies lines from their encoded bytes instead of
 * the regex/width matcher below: one llvm-mc (wasm) run per document,
 * x86 bytes decoded through XED (wasm), Arm/RISC-V words matched
 * against the shard's encoding patterns. identity.js holds the port of
 * src/simdref/asm_identity.py; this side only loads the shard, talks to
 * the worker and maps shard keys back to instruction entries. */
const IDENTITY_ISAS = Object.freeze({
  x86:   { arch: "x86" },
  arm:   { arch: "aarch64" },  /* the Arm selector covers AArch64 assembly */
  riscv: { arch: "riscv64" },
});

let _identityWorker = null;
let _identityInitError = null;

function _newIdentityWorker(rows) {
  const worker = new Worker("identity.js", { type: "module" });  // module: imports lines.js
  const state = { worker, seq: 0, pending: new Map(), ready: null };
  state.ready = new Promise((resolve) => {
    /* A script that fails to load (404, syntax error) fires onerror
     * without posting a message: fall back instead of hanging. */
    worker.onerror = (e) => {
      _identityInitError = e.message || "identity.js failed to load";
      resolve(false);
      /* A worker that dies with a request in flight posts nothing, so
       * settle the pending annotates too instead of hanging. */
      for (const slot of state.pending.values()) slot({ type: "run-failed", error: _identityInitError });
      state.pending.clear();
    };
    worker.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === "ready") resolve(true);
      else if (m.type === "init-failed") { _identityInitError = m.error || "init failed"; resolve(false); }
      else if (m.type === "result" || m.type === "run-failed") {
        const slot = state.pending.get(m.seq);
        if (slot) { state.pending.delete(m.seq); slot(m); }
      }
    };
    // __simdrefWasmBase: test suites point the worker at a fixture
    // server instead of the release assets.
    worker.postMessage({ type: "init", rows, base: globalThis.__simdrefWasmBase || "" });
  });
  return state;
}

/* Warm the identity worker when the page is idle after load: the shard
 * fetch, the wasm download, the hash check and the compile then finish
 * before the first Annotate instead of riding it. The status span
 * announces the run so the page never looks stuck while it prepares. */
function warmUpIdentity() {
  if (typeof Worker === "undefined") return;
  dataReady.then(() => loadEncodingsShard()).then((rows) => {  // the load event can come before data.js
    if (!rows || _identityWorker) return;
    _identityNote = "byte identity preparing…";
    _renderAnnStatus();
    const state = (_identityWorker = _newIdentityWorker(rows));
    state.ready.then((ok) => {
      /* An Annotate that already ran (status base is set) owns the
       * note: announcing it here would pre-empt the settle text of its
       * own identity pass. And a timed-out worker was replaced by
       * runAnnotate, whose settle path owns the note too. */
      if (_identityWorker !== state || _annStatusBase !== "") return;
      _identityNote = ok
        ? "byte identity ready"
        : `byte identity unavailable (${_identityInitError || "init failed"})`;
      _renderAnnStatus();
    });
  });
}
window.addEventListener("load", () => {
  if (typeof requestIdleCallback === "function") requestIdleCallback(warmUpIdentity, { timeout: 3000 });
  else setTimeout(warmUpIdentity, 3000);
});

/* The per-line identity of one document: an array of
 * { n, status, key, reason } (1-based lines), or null when byte
 * identity is unavailable (no shard, no Worker, tool init failed).
 * Called by runAnnotate and by the identity tests. */
async function resolveIdentityKeys(text, isa) {
  const cfg = IDENTITY_ISAS[isa];
  if (!cfg || typeof Worker === "undefined") return null;
  const rows = await dataReady.then(() => loadEncodingsShard());
  if (!rows) return null;
  if (!_identityWorker) _identityWorker = _newIdentityWorker(rows);
  const state = _identityWorker;
  /* One deadline from request start for the whole wait (ready plus
   * reply): a worker dying silently before ready never settles the
   * ready promise, so ready alone hangs forever. On expiry the worker
   * is terminated, any in-flight waits settle, and the old name
   * matcher answers.
   * shortcut: the same 60 s covers init and one identify; upgrade to
   * liveness pings if a large document ever hits the deadline */
  let timer = null;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => {
      _identityInitError = "identity worker timed out";
      if (_identityWorker === state) _identityWorker = null;
      state.worker.terminate();
      for (const slot of state.pending.values()) slot(null);
      state.pending.clear();
      resolve("expired");
    }, 60_000);
  });
  try {
    if ((await Promise.race([state.ready, expired])) !== true) return null;
    const seq = ++state.seq;
    const reply = await Promise.race([
      new Promise((resolve) => {
        state.pending.set(seq, resolve);
        state.worker.postMessage({ type: "identify", seq, text, arch: cfg.arch });
      }),
      expired,
    ]);
    if (!reply || reply === "expired") return null;
    if (reply.type !== "result") {
      _identityInitError = reply.error || "identify failed";
      return null;
    }
    /* The worker declines a document in which a quoted string spans a
     * line break: no line gets byte identity and the old name matcher
     * answers below. */
    if (reply.results === null) {
      _identityInitError = "a quoted string spans a line break";
      return null;
    }
    return reply.results;
  } finally {
    clearTimeout(timer);
  }
}

const instructionsByKey = Object.create(null);
let _byKeyBuilt = false;
function buildInstructionsByKey() {
  if (_byKeyBuilt) return;
  for (const entry of (catalog.instructions || [])) {
    if (entry && entry.key) instructionsByKey[entry.key] = entry;
  }
  _byKeyBuilt = true;
}

function _archOf(entry) {
  return String(entry.architecture || "").toLowerCase();
}
function _archMatches(entry, isa) {
  if (!isa) return true;
  const a = _archOf(entry);
  if (isa === "x86")   return a === "x86";
  if (isa === "arm")   return a === "arm" || a === "aarch64" || a === "arm64" || a === "a64" || a === "a32";
  if (isa === "riscv") return a === "riscv" || a === "rvv";
  return true;
}

function parseAsmLine(line) {
  const raw = line.replace(/\n$/, "");
  if (!raw.trim()) return { kind: "blank", raw };
  const bare = raw.replace(/^[ \t]+/, "");
  if (bare.startsWith("#") || bare.startsWith("//")) return { kind: "comment", raw };
  if (bare.startsWith(".")) return { kind: "directive", raw };
  if (ANN_LABEL_RE.test(raw)) return { kind: "label", raw };
  const comment = ANN_COMMENT_RE.exec(raw);
  const cut = comment ? comment.index + comment[0].length - 1 : raw.length;
  const m = ANN_INSTR_RE.exec(raw.slice(0, cut));
  if (!m || ANN_ROW_RE.test(raw)) return { kind: "comment", raw };
  return {
    kind: "instruction",
    raw,
    indent: m.groups.indent || "",
    mnemonic: m.groups.mnemonic || "",
    operands: (m.groups.operands || "").trim(),
  };
}

function lookupForms(mnemonic, isa) {
  const up = mnemonic.toUpperCase();
  const filter = (arr) => (arr || []).filter(e => _archMatches(e, isa));
  let forms = filter(instructionsByMnem[up]);
  if (forms.length) return forms;
  if (up.length > 2 && ANN_ATT_SUFFIXES.has(up.slice(-1).toLowerCase())) {
    forms = filter(instructionsByMnem[up.slice(0, -1)]);
    if (forms.length) return forms;
  }
  return [];
}

/* Port of annotate.py pick_record: the kind of each line operand against the
 * same position of the form key, both in Intel order. */
const ANN_GPR = new Map();  // register name -> R8 | R16 | R32 | R64
for (const r of ["a", "b", "c", "d", "si", "di", "bp", "sp"]) {
  const x = r.length === 1 ? r + "x" : r;
  ANN_GPR.set("r" + x, "R64").set("e" + x, "R32").set(x, "R16").set(r + "l", "R8");
  if (r.length === 1) ANN_GPR.set(r + "h", "R8");
}
for (let i = 8; i < 16; i++) {
  ANN_GPR.set(`r${i}`, "R64").set(`r${i}d`, "R32").set(`r${i}w`, "R16").set(`r${i}b`, "R8");
}
const ANN_SIZE_WORDS = new Set(["byte", "word", "dword", "qword", "xmmword", "ymmword", "zmmword"]);

function _isDigits(s) { return s !== "" && [...s].every(c => c >= "0" && c <= "9"); }
function _isNumber(s) {
  const body = s.startsWith("-") ? s.slice(1) : s;
  return body[0] >= "0" && body[0] <= "9" && Number.isInteger(Number(body));
}

function _splitOperands(operands) {
  const parts = [];
  let depth = 0, from = 0;
  for (let i = 0; i <= operands.length; i++) {
    const c = operands[i];
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (i === operands.length || (c === "," && depth <= 0)) {
      parts.push(operands.slice(from, i).trim());
      from = i + 1;
    }
  }
  return parts.filter(Boolean);
}

/* [kind, register name or null] of one operand. */
function _operandKind(op) {
  const imm = op.startsWith("$") ? op.slice(1) : op;
  if (op.startsWith("$") || _isNumber(op)) {
    if (!_isNumber(imm)) return ["I"];
    const v = imm.startsWith("-") ? -Number(imm.slice(1)) : Number(imm);
    if (v === 0) return ["I0"];
    return ["I" + ([8, 16, 32].find(n => v >= -(2 ** (n - 1)) && v < 2 ** n) || 64)];
  }
  const words = op.toLowerCase().split(/\s+/);
  if (op.includes("(") || op.includes("[") || words.some((w, i) => w === "ptr" && ANN_SIZE_WORDS.has(words[i - 1]))) return ["M"];
  const name = (op.startsWith("%") ? op.slice(1) : op).toLowerCase();
  if (ANN_GPR.has(name)) return [ANN_GPR.get(name), name];
  if (["xmm", "ymm", "zmm"].includes(name.slice(0, 3)) && _isDigits(name.slice(3))) return [name.slice(0, 3).toUpperCase(), name];
  if (name.length === 2 && name[0] === "k" && name[1] >= "0" && name[1] <= "7") return ["K", name];
  // A plain symbol (a branch target) is what could also name a label.
  return [ANN_LABEL_RE.test(op.replaceAll("@", "") + ":") ? "REL" : "?"];
}

/* Match strength of one form operand against one line operand kind. */
function _slotScore(form, kind) {
  const immForm = form[0] === "I" && _isDigits(form.slice(1));
  const broadcast = form.includes("_1TO");
  let match = form === kind
    || { AL: "R8", AX: "R16", EAX: "R32", RAX: "R64", R8H: "R8", R8L: "R8" }[form] === kind
    || (form === "R" && ["R8", "R16", "R32", "R64"].includes(kind))
    || (kind === "M" && form[0] === "M")
    || (kind === "REL" && form.startsWith("REL"));
  if (kind === "I0") match = form === "0" || immForm;
  else if (kind[0] === "I") match = immForm && (kind === "I" || Number(form.slice(1)) >= Number(kind.slice(1)));
  // Near misses: a broadcast row, or a register on a memory row.
  if (!match) return (kind === "M" && broadcast) || (kind[0] === "R" && form === "M" + kind.slice(1)) ? 2 : 0;
  const exact = (kind === "I0" && form === "0")
    || (immForm && form.slice(1) === kind.slice(1))
    || (kind === "REL" && form === "REL32");
  return exact ? 12 : 10;
}

function _formScore(tokens, kinds, aliased) {
  if (!kinds.length) return -tokens.length;
  let score = 0, matched = 0;
  for (let i = 0; i < Math.min(tokens.length, kinds.length); i++) {
    const pair = _slotScore(tokens[i], kinds[i]);
    score += pair;
    if (pair >= 10) matched++;
  }
  const extra = tokens.length - kinds.length;
  score -= extra > 0 ? 20 * extra : -5 * extra;
  if (!kinds.includes("M") && tokens.some(t => t[0] === "M" && t !== "MM")) score -= 50;
  if (aliased && tokens[tokens.length - 1] === "0") score += 30;  // zeroing idiom
  if (matched && matched === kinds.length) score += 5;
  return score;
}

/* The operands of a form key: the last parenthesised group, upper case. */
function _formTokens(key) {
  if (!key.endsWith(")")) return [];
  const from = key.indexOf("(", key.lastIndexOf(")", key.length - 2) + 1);
  if (from < 0) return [];
  return key.slice(from + 1, -1).split(",").map(t => t.trim().toUpperCase()).filter(Boolean);
}

/* Picks by form list and operand kinds. A render builds new lists, so a change
 * of the pinned uarch or of the measurements starts empty. */
const ANN_PICKS = new WeakMap();

function pickForm(forms, arch, measurementsByKey, operands) {
  if (forms.length < 2) return forms[0] || null;
  const rows = (f) => measurementsByKey.get(f.key) || [];
  const slots = _splitOperands(operands).map(_operandKind);
  const names = slots.map(s => s[1]).filter(Boolean);
  const aliased = names.length >= 2 && new Set(names).size === 1;
  const kinds = slots.map(s => s[0]);
  // AT&T lists sources first; form keys are in Intel order.
  if (operands.includes("%") || operands.includes("$")) kinds.reverse();
  let picks = ANN_PICKS.get(forms);
  if (!picks) ANN_PICKS.set(forms, picks = new Map());
  const memo = `${kinds}${aliased}`;
  if (picks.has(memo)) return picks.get(memo);
  const pinned = arch ? forms.filter(f => rows(f).some(r => r.uarch === arch)) : [];
  let best = null, bestScore = null;
  for (const f of (pinned.length ? pinned : forms)) {
    const key = String(f.form || f.key || "").trim();
    const measured = rows(f).filter(r => (r.sourceKind || "measured") === "measured");
    // Operands first, then a plain row over an encoding variant, then coverage.
    const score = [
      _formScore(_formTokens(key), kinds, aliased),
      key.split("(")[0].includes("_") ? 0 : 1,
      new Set(measured.map(r => r.uarch)).size,
      new Set(rows(f).map(r => r.uarch)).size,
    ];
    const i = bestScore ? score.findIndex((v, j) => v !== bestScore[j]) : 0;
    if (i >= 0 && (!bestScore || score[i] > bestScore[i])) { best = f; bestScore = score; }
  }
  picks.set(memo, best);
  return best;
}

function _cpiValue(row) {
  /* CPI is pre-picked by the export (perf.perf_row_values: TP_loop, else
   * TP); the web app shows the exported value and never recomputes it. */
  const v = row.tpLoop;
  if (v == null || v === "" || v === "-") return null;
  const n = parseFloat(v);
  return isNaN(n) ? null : n;
}

function _latValue(row) {
  const v = row.latency;
  if (v == null || v === "" || v === "-") return null;
  const n = parseFloat(v);
  return isNaN(n) ? null : n;
}

function aggregatePerf(measurements, { mode, includeModeled }) {
  function collect(kinds) {
    const lats = [], cpis = [], archs = [];
    for (const row of measurements) {
      const kind = row.sourceKind || "measured";
      if (!kinds.has(kind)) continue;
      const lat = _latValue(row);
      const cpi = _cpiValue(row);
      if (lat == null && cpi == null) continue;
      archs.push(row.uarch || "?");
      if (lat != null) lats.push(lat);
      if (cpi != null) cpis.push(cpi);
    }
    return { lats, cpis, archs };
  }
  let got = collect(new Set(["measured"]));
  let sourceKind = "measured";
  if (!got.archs.length && includeModeled) {
    got = collect(new Set(["modeled"]));
    sourceKind = "modeled";
  }
  if (!got.archs.length) {
    got = collect(new Set(["measured", "modeled"]));
    sourceKind = "mixed";
  }
  function reduce(vals) {
    if (!vals.length) return null;
    if (mode === "best")   return Math.min(...vals);
    if (mode === "worst")  return Math.max(...vals);
    if (mode === "median") {
      const s = [...vals].sort((a, b) => a - b);
      const m = Math.floor(s.length / 2);
      return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
    }
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  }
  return {
    latency: reduce(got.lats),
    cpi: reduce(got.cpis),
    nArchs: got.archs.length,
    sourceKind,
    archs: got.archs,
  };
}

function _fmtNum(x) {
  if (x == null) return "-";
  return Number.isInteger(x) ? x.toFixed(1) : (Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(2));
}

function formatAnnotation(entry, measurements, opts) {
  const parts = [];
  if (opts.docs && entry.summary) {
    parts.push(entry.summary.trim());
  }
  if (opts.perf) {
    let lat, cpi, tag;
    if (opts.arch) {
      const row = measurements.find(r => r.uarch === opts.arch);
      lat = row ? _latValue(row) : null;
      cpi = row ? _cpiValue(row) : null;
      const kind = row ? (row.sourceKind || "measured") : "no data";
      tag = `[${opts.arch}, ${kind}]`;
    } else {
      const summary = aggregatePerf(measurements, { mode: opts.agg, includeModeled: opts.includeModeled });
      lat = summary.latency; cpi = summary.cpi;
      tag = summary.nArchs === 0
        ? "[no data]"
        : `[${opts.agg} of ${summary.nArchs} archs, ${summary.sourceKind}]`;
    }
    parts.push(`lat=${_fmtNum(lat)}c cpi=${_fmtNum(cpi)} ${tag}`);
  }
  return parts.join(" | ");
}

function readAnnotateOpts() {
  return {
    perf:           $("ann-perf").checked,
    docs:           $("ann-docs").checked,
    isa:            $("ann-isa").value || "",
    arch:           $("ann-arch").value || "",
    agg:            $("ann-agg").value || "avg",
    includeModeled: $("ann-modeled").checked,
  };
}

function persistAnnotateOpts() {
  try { localStorage.setItem(ANN_STORAGE_KEY, JSON.stringify(readAnnotateOpts())); }
  catch (_) { /* quota / disabled */ }
}

function persistAnnotateInput() {
  try {
    const v = $("ann-input").value || "";
    if (!v) { localStorage.removeItem(ANN_INPUT_KEY); return; }
    localStorage.setItem(ANN_INPUT_KEY, v.slice(0, ANN_INPUT_MAX));
  } catch (_) { /* quota / disabled */ }
}

function restoreAnnotateInput() {
  try {
    const raw = localStorage.getItem(ANN_INPUT_KEY);
    if (raw == null) return false;
    $("ann-input").value = raw;
    return true;
  } catch (_) { return false; }
}

function restoreAnnotateOpts() {
  try {
    const raw = localStorage.getItem(ANN_STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (typeof saved.perf === "boolean")           $("ann-perf").checked = saved.perf;
    if (typeof saved.docs === "boolean")           $("ann-docs").checked = saved.docs;
    if (typeof saved.includeModeled === "boolean") $("ann-modeled").checked = saved.includeModeled;
    if (typeof saved.agg === "string")             $("ann-agg").value = saved.agg;
    if (typeof saved.isa === "string")             $("ann-isa").value = saved.isa;
    if (typeof saved.arch === "string")            $("ann-arch").dataset.pendingArch = saved.arch;
  } catch (_) { /* ignore */ }
}

let archSelectPopulated = false;
async function populateArchSelect() {
  if (archSelectPopulated || !catalog || !catalog.instructions) return;
  archSelectPopulated = true;
  // Build arch set from the search-index's `cores` / measurement uarch
  // hints when available; otherwise peek at one chunk per isa-family.
  // Fastest reliable source: iterate measurements we've already fetched
  // in this session. If none yet, warm a couple of popular prefixes.
  const uarchSet = new Set();
  const seed = ["ADD", "VAD", "MUL", "MOV"];
  await Promise.all(seed.map(async (p) => {
    const chunk = await loadChunk(p).catch(() => ({}));
    for (const rec of Object.values(chunk || {})) {
      for (const row of (rec.measurements || [])) {
        if (row && row.uarch) uarchSet.add(row.uarch);
      }
    }
  }));
  const sel = $("ann-arch");
  const prior = sel.dataset.pendingArch || sel.value || "";
  const archs = [...uarchSet].sort();
  for (const a of archs) {
    const opt = document.createElement("option");
    opt.value = a; opt.textContent = a;
    sel.appendChild(opt);
  }
  if (prior && archs.includes(prior)) sel.value = prior;
  delete sel.dataset.pendingArch;
}

function escAnn(s) {
  return String(s).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
}

/* Lazy-load highlight.js (core + x86asm + armasm + cpp + bash) from
 * jsDelivr on the first doc or Annotate-tab render. Falls back to
 * escaped plain text if the CDN is unreachable — highlighting is a
 * nicety, not essential. */
const HLJS_BASE = "https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11.10.0";
let _hljsPromise = null;
function ensureHljs() {
  if (_hljsPromise) return _hljsPromise;
  _hljsPromise = new Promise((resolve) => {
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    const light = document.createElement("link");
    light.id = "hljs-theme-light"; light.rel = "stylesheet";
    light.href = `${HLJS_BASE}/styles/github.min.css`;
    light.disabled = isDark;
    document.head.appendChild(light);
    const dark = document.createElement("link");
    dark.id = "hljs-theme-dark"; dark.rel = "stylesheet";
    dark.href = `${HLJS_BASE}/styles/github-dark.min.css`;
    dark.disabled = !isDark;
    document.head.appendChild(dark);

    const loadScript = (src) => new Promise((res, rej) => {
      const s = document.createElement("script");
      s.src = src; s.async = true; s.onload = res; s.onerror = rej;
      document.head.appendChild(s);
    });

    loadScript(`${HLJS_BASE}/highlight.min.js`)
      .then(() => Promise.all([
        loadScript(`${HLJS_BASE}/languages/x86asm.min.js`),
        loadScript(`${HLJS_BASE}/languages/armasm.min.js`),
        loadScript(`${HLJS_BASE}/languages/cpp.min.js`),
        loadScript(`${HLJS_BASE}/languages/bash.min.js`),
      ]))
      .then(() => resolve(!!window.hljs))
      .catch(() => resolve(false));
  });
  return _hljsPromise;
}

function highlightAsm(text, isa) {
  if (window.hljs) {
    const lang = isa === "arm" ? "armasm" : "x86asm";
    try {
      return window.hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
    } catch (_) { /* fall through */ }
  }
  return escAnn(text);
}

function syncInputHighlight() {
  const ta   = $("ann-input");
  const code = $("ann-input-hl-code");
  if (!ta || !code) return;
  // Append a trailing space if the textarea ends on a newline, otherwise
  // the mirror <pre> collapses the last empty line and scroll-syncs drift.
  const text = ta.value.endsWith("\n") ? ta.value + " " : ta.value;
  const isa = $("ann-isa").value || "";
  code.innerHTML = highlightAsm(text, isa);
  syncInputScroll();
}

function syncInputScroll() {
  const ta = $("ann-input");
  if (!ta) return;
  const mirror = ta.parentElement && ta.parentElement.querySelector(".ann-input-hl");
  if (mirror) { mirror.scrollTop = ta.scrollTop; mirror.scrollLeft = ta.scrollLeft; }
}

/* The status line is base text plus the identity note, so the identity
 * continuation refreshes the note after the base text landed. */
let _annStatusBase = "";
let _identityNote = "";
function _renderAnnStatus() {
  const el = $("ann-status");
  if (el) el.textContent = _annStatusBase + (_annStatusBase && _identityNote ? "; " : "") + _identityNote;
}

/* A document version: every annotate and every edit bumps it, so byte
 * identity results arriving for an older document are dropped instead
 * of overwriting the new text's rows. */
let _annDocSeq = 0;

/* Annotate hover: the simdref record behind each annotated line (the
 * form's catalog entry plus its measurement rows). Each annotated output
 * line is a <span> tagged with its index into _annHoverRecs, so the .sa
 * payload (textContent of #ann-output) never carries the record. */
let _annHoverRecs = [];
let _annHoverLine = null;
const annHoverPop = document.createElement("div");
annHoverPop.id = "ann-hover-pop";
annHoverPop.hidden = true;
document.body.appendChild(annHoverPop);

function hideAnnHover() {
  annHoverPop.hidden = true;
  _annHoverLine = null;
}

/* The same pieces the detail view renders: the guarded summary
 * (formatAnnotation) and the per-core table (renderTable + measHeaders). */
function annotateHoverHtml(entry, measurements) {
  const summary = formatAnnotation(entry, measurements, { docs: true, perf: false });
  return `<div class="ann-hover-key"><a class="xref" href="#${encodeURIComponent(entry.key)}">${esc(entry.key)}</a></div>`
    + (summary ? `<div class="ann-hover-sum">${esc(summary)}</div>` : "")
    + (measurements.length ? `<div class="perf-scroll">${renderTable(measHeaders, measurements)}</div>` : "");
}

function showAnnHover(line) {
  const rec = _annHoverRecs[Number(line.dataset.annH)];
  if (!rec) return hideAnnHover();
  annHoverPop.innerHTML = annotateHoverHtml(rec.entry, rec.measurements);
  annHoverPop.hidden = false;
  const r = line.getBoundingClientRect();
  const gap = 4, edge = 8;
  /* Reset any cap from a previous hover so the natural height is
     measured; the CSS max-height is the absolute guard. */
  annHoverPop.style.maxHeight = "";
  const pr = annHoverPop.getBoundingClientRect();
  /* Open on the side with more room and cap the box at that room: the
     table is longer than either side in a short window, the box must
     stay inside the viewport, and it must not cover the hovered line. */
  const below = window.innerHeight - edge - r.bottom - gap;
  const above = r.top - gap - edge;
  const h = Math.min(pr.height, below >= above ? below : above);
  annHoverPop.style.maxHeight = h + "px";
  annHoverPop.style.top = (below >= above ? r.bottom + gap : r.top - gap - h) + "px";
  annHoverPop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pr.width - 8)) + "px";
  _annHoverLine = line;
}

/* One render pass over a parsed document. identityResults null renders
 * the operand matcher (the site without identity data); an array
 * upgrades every row to the byte-identity pick. docSeq guards the
 * final write: a newer document owns the output. */
async function renderAnnotateOutput(parsed, isa, identityResults, docSeq) {
  const out = $("ann-output");

  /* Byte identity: one llvm-mc run per document when the encodings shard
   * is there. It names the row of a line, or says the catalog has none;
   * every other line goes to the operand matcher, as in annotate.py. */
  const identified = new Map();  // 1-based line -> [entry] or []
  if (identityResults) {
    buildInstructionsByKey();
    for (const r of identityResults) {
      const entry = r.key && instructionsByKey[r.key];
      if (entry) identified.set(r.n, [entry]);
      else if (r.reason === "no catalog row" || NO_CATALOG_ROW.some(p => (r.reason || "").startsWith(p))) {
        identified.set(r.n, []);
      }
    }
  }
  const byMnem = new Map();  // one list per mnemonic, the key of ANN_PICKS
  const candidates = parsed.map((p, i) => {
    if (p.kind !== "instruction") return null;
    const known = identified.get(i + 1);
    /* A mnemonic without any row of its own (AT&T "addq") proves no miss. */
    if (known && (known.length || instructionsByMnem[p.mnemonic.toUpperCase()])) return known;
    const mnem = p.mnemonic.toUpperCase();
    if (!byMnem.has(mnem)) byMnem.set(mnem, lookupForms(mnem, isa));
    return byMnem.get(mnem);
  });

  // Dedup prefix fetches up-front.
  const prefixes = new Set();
  for (const forms of candidates) {
    for (const f of forms || []) prefixes.add(chunkPrefix(f.mnemonic));
  }
  _annStatusBase = `fetching ${prefixes.size} chunk${prefixes.size === 1 ? "" : "s"}…`;
  _renderAnnStatus();
  await Promise.all([...prefixes].map(p => loadChunk(p)));

  // Build measurement cache keyed by instruction-record key.
  const measurementsByKey = new Map();
  for (const p of prefixes) {
    const chunk = await loadChunk(p);
    for (const [k, rec] of Object.entries(chunk || {})) {
      if (Array.isArray(rec.measurements)) measurementsByKey.set(k, rec.measurements);
    }
  }

  const opts = readAnnotateOpts();
  let known = 0, unknown = 0;
  const outLines = [];
  _annHoverRecs.length = 0;
  hideAnnHover();
  let lineNo = 0;
  for (const p of parsed) {
    lineNo++;
    if (p.kind !== "instruction") {
      outLines.push(highlightAsm(p.raw, isa));
      continue;
    }
    const form = pickForm(candidates[lineNo - 1], opts.arch, measurementsByKey, p.operands);
    if (!form) {
      unknown++;
      outLines.push(`${highlightAsm(p.raw, isa)}   <span class="hl-unknown"># ??</span>`);
      continue;
    }
    if (!opts.perf && !opts.docs) {
      outLines.push(highlightAsm(p.raw, isa));
      continue;
    }
    const measurements = measurementsByKey.get(form.key) || [];
    const annotation = formatAnnotation(form, measurements, opts);
    if (!annotation) {
      outLines.push(highlightAsm(p.raw, isa));
      continue;
    }
    known++;
    const hoverI = _annHoverRecs.push({ entry: form, measurements }) - 1;
    outLines.push(`<span class="ann-line" data-ann-h="${hoverI}">${highlightAsm(p.raw, isa)}   <span class="hl-comment"># ${escAnn(annotation)}</span></span>`);
  }
  if (docSeq !== _annDocSeq) return;  // a newer document annotated meanwhile
  out.innerHTML = outLines.join("\n");
  _annStatusBase = `annotated ${known} / ${known + unknown} (${unknown} unknown)`;
  _renderAnnStatus();
}

async function runAnnotate() {
  const docSeq = ++_annDocSeq;
  const input = $("ann-input").value;
  _annStatusBase = "parsing…";
  _renderAnnStatus();
  buildInstructionsByMnem();

  const lines = splitAsmLines(input);
  /* splitAsmLines drops the phantom line after a trailing terminator
   * (Python splitlines: the worker numbers only real lines). Re-add it
   * so the rendered output keeps its trailing blank line; it parses
   * as blank and no worker row joins to it. */
  if (input === "" || input.endsWith("\n")) lines.push("");
  const parsed = lines.map(parseAsmLine);

  const isa = $("ann-isa").value || "";

  /* Byte identity runs in the background: the old matcher renders at
   * once and the rows upgrade in place when identity lands (the
   * promise settling here also covers the upgrade, so a caller that
   * awaits runAnnotate sees the settled state). */
  let identityPromise = null;
  if (IDENTITY_ISAS[isa]) {
    _identityNote = "byte identity preparing…";
    identityPromise = resolveIdentityKeys(input, isa);
  } else {
    _identityNote = "";
  }
  const baseRender = renderAnnotateOutput(parsed, isa, null, docSeq);
  if (!identityPromise) {
    await baseRender;
    return;
  }
  const upgrade = identityPromise.then(async (identityResults) => {
    await baseRender;  // the old-matcher render never lands after the upgrade
    if (docSeq !== _annDocSeq) return;
    if (identityResults) {
      _identityNote = "byte identity ready";
      await renderAnnotateOutput(parsed, isa, identityResults, docSeq);
    } else {
      /* No shard or no Worker reads exactly like the site without
       * identity data (no note); the failure text stays. */
      _identityNote = _identityInitError
        ? `byte identity unavailable (${_identityInitError})`
        : "";
      _renderAnnStatus();
    }
  });
  await Promise.all([baseRender, upgrade]);
}

function outputAsText() {
  // Strip highlighting spans from <pre> to get the plain .sa payload.
  const clone = $("ann-output").cloneNode(true);
  return clone.textContent;
}

let _annDebounce = null;
function scheduleAutoAnnotate(delay = 350) {
  if (_annDebounce) clearTimeout(_annDebounce);
  _annDebounce = setTimeout(() => { _annDebounce = null; runAnnotate(); }, delay);
}

const ANN_SPLIT_KEY = "simdref:annotate:split:v1";
function applySplit(ratio) {
  const r = Math.min(0.85, Math.max(0.15, ratio));
  const panes = $("ann-panes");
  if (!panes) return;
  panes.style.setProperty("--ann-split",   `${r}fr`);
  panes.style.setProperty("--ann-split-r", `${1 - r}fr`);
}
/* Ctrl+left/right step the ratio by 5%, like the TUI's ann_split keys,
   and store the new ratio like the drag end does. */
function nudgeSplit(delta) {
  const panes = $("ann-panes");
  if (!panes) return;
  const cur = parseFloat(panes.style.getPropertyValue("--ann-split")) || 1 / 3;
  applySplit(cur + delta);
  const r = parseFloat(panes.style.getPropertyValue("--ann-split").trim());
  if (isFinite(r)) {
    try { localStorage.setItem(ANN_SPLIT_KEY, String(r)); } catch (_) { /* ignore */ }
  }
}
function restoreSplit() {
  let r = 1 / 3;  // default: left 1/3, right 2/3
  try {
    const raw = localStorage.getItem(ANN_SPLIT_KEY);
    if (raw) {
      const parsed = parseFloat(raw);
      if (isFinite(parsed) && parsed > 0 && parsed < 1) r = parsed;
    }
  } catch (_) { /* ignore */ }
  applySplit(r);
}
function wireSplitter() {
  const splitter = $("ann-splitter");
  const panes = $("ann-panes");
  if (!splitter || !panes) return;
  let dragging = false;
  splitter.addEventListener("mousedown", (e) => {
    dragging = true;
    splitter.classList.add("dragging");
    document.body.classList.add("ann-resizing");
    e.preventDefault();
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const rect = panes.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (e.clientX - rect.left) / rect.width;
    applySplit(ratio);
  });
  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    splitter.classList.remove("dragging");
    document.body.classList.remove("ann-resizing");
    // Persist current ratio derived from the CSS var.
    const cur = panes.style.getPropertyValue("--ann-split").trim();
    const r = parseFloat(cur);
    if (isFinite(r)) {
      try { localStorage.setItem(ANN_SPLIT_KEY, String(r)); } catch (_) { /* ignore */ }
    }
  });
  splitter.addEventListener("dblclick", () => {
    applySplit(1 / 3);
    try { localStorage.setItem(ANN_SPLIT_KEY, String(1 / 3)); } catch (_) { /* ignore */ }
  });
}

function wireAnnotateTab() {
  const body = document.body;
  const tabSearch = $("tab-search");
  const tabAnnotate = $("tab-annotate");

  function setTab(name, { push = true } = {}) {
    const active = name === "annotate" ? "annotate" : "search";
    body.dataset.tab = active;
    tabSearch.setAttribute("aria-selected", active === "search" ? "true" : "false");
    tabAnnotate.setAttribute("aria-selected", active === "annotate" ? "true" : "false");
    if (push && location.hash.replace(/^#/, "") !== (active === "annotate" ? "annotate" : "")) {
      // Preserve hash-as-search-query for the search tab; only rewrite
      // when leaving/entering annotate explicitly.
      if (active === "annotate") history.replaceState(null, "", "#annotate");
      else if (location.hash === "#annotate") history.replaceState(null, "", location.pathname);
    }
    if (active === "annotate") {
      populateArchSelect();
      ensureHljs().then((ok) => {
        syncInputHighlight();
        if (ok && $("ann-input").value.trim()) runAnnotate();
      });
      setTimeout(() => $("ann-input").focus(), 0);
    }
  }

  tabSearch.addEventListener("click",   () => setTab("search"));
  tabAnnotate.addEventListener("click", () => setTab("annotate"));

  $("ann-run").addEventListener("click", runAnnotate);
  $("ann-clear").addEventListener("click", () => {
    _annDocSeq++;
    $("ann-input").value = "";
    $("ann-output").textContent = "";
    hideAnnHover();
    /* Clear goes through the shared render so the span keeps showing
     * the current identity state (preparing / ready / unavailable) and
     * the warm-up settle can still rewrite it while it prepares. */
    _annStatusBase = "";
    _renderAnnStatus();
    syncInputHighlight();
  });
  $("ann-copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(outputAsText());
      $("ann-status").textContent = "copied.";
    } catch (_) { $("ann-status").textContent = "copy failed"; }
  });
  $("ann-download").addEventListener("click", () => {
    const blob = new Blob([outputAsText()], { type: "text/plain;charset=utf-8" });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement("a");
    a.href = url; a.download = "annotated.sa";
    document.body.appendChild(a); a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 0);
  });

  // Persist toolbar state + auto-annotate on toolbar change.
  for (const id of ["ann-perf", "ann-docs", "ann-modeled", "ann-isa", "ann-arch", "ann-agg"]) {
    $(id).addEventListener("change", () => {
      persistAnnotateOpts();
      if (id === "ann-isa") syncInputHighlight();
      scheduleAutoAnnotate(150);
    });
  }

  // Auto-annotate with debounce as the user types / pastes, and keep the
  // input's syntax-highlighted mirror in sync immediately.
  $("ann-input").addEventListener("input", () => {
    _annDocSeq++;  // stale byte identity results drop at once, not at the next annotate
    syncInputHighlight();
    persistAnnotateInput();
    scheduleAutoAnnotate();
  });
  $("ann-input").addEventListener("scroll", syncInputScroll);
  // Ctrl+Enter still forces an immediate run.
  $("ann-input").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); runAnnotate(); }
  });

  /* Ctrl+A inside the annotate panes: scope the select-all to the
   * current pane rather than the whole document. The input textarea's
   * native select-all already does the right thing, but the output
   * <pre> is a focusable static element where Ctrl+A would otherwise
   * fall through to document.execCommand('selectAll'). */
  function selectAllIn(node) {
    const range = document.createRange();
    range.selectNodeContents(node);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }
  $("ann-output").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === "a" || e.key === "A")) {
      e.preventDefault();
      selectAllIn(e.currentTarget);
    }
  });
  /* Line hover: the annotated line's simdref record in the popover.
   * Unknown lines carry no data-ann-h tag and show nothing. */
  $("ann-output").addEventListener("mouseover", (e) => {
    /* The target can be a Text node (hljs spans wrap bare text). */
    const el = e.target.nodeType === 1 ? e.target : e.target.parentElement;
    const line = el ? el.closest("[data-ann-h]") : null;
    if (line && line !== _annHoverLine) showAnnHover(line);
    else if (!line) hideAnnHover();
  });
  /* No mouseleave on the output: the popover floats over the following
   * lines, so the pointer can move into it to read or scroll. */
  annHoverPop.addEventListener("mouseleave", hideAnnHover);

  wireSplitter();
  restoreAnnotateOpts();
  restoreSplit();
  const hadSavedInput = restoreAnnotateInput();
  if (hadSavedInput) syncInputHighlight();

  // Initial tab from URL hash: only #annotate activates the annotate
  // tab; other hashes are search queries (existing behavior).
  if (location.hash === "#annotate") setTab("annotate", { push: false });
  else setTab("search", { push: false });
}

// Wire once the DOM is ready; the catalog may still be loading.
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", wireAnnotateTab);
} else {
  wireAnnotateTab();
}
