import { subscribeCached, updateSheetCell, updateScheduleMeta, updateSiteData } from "./firebase.js";
import {
  renderTopNav,
  escapeHtml,
  getProbationEndDate,
  formatConditionalActivityBadge,
  deriveScheduleFromTab
} from "./schedule.js";

renderTopNav("va-detail");

let selectedTabData = {};
let allVas = {};
let vaOrderList = [];
let hubstaffLiveRows = [];
let siteProfiles = {};
let siteAmComms = {};
let siteRowOverrides = {};
let siteDmAutoCheckCfg = {};
let hasTriggeredAutoDailyDmCheck = false;

// Default view is minimized, with button to expand/collapse
let isDossierExpanded = false;
let isDossierEditing = false;

let expandedAmRows = {};

let logDrafts = {};
let isSavingLogs = false;
let hasDeferredSyncRender = false;

// Tracks optimistic schedule saves so incoming Firebase snapshots don't revert End Time mid-sync
let pendingScheduleLock = {};

const CUSTOM_PILL_ORDER_KEY = "kitsune_custom_va_pill_order";
let customPillOrder = [];
try {
  const savedOrder = JSON.parse(localStorage.getItem(CUSTOM_PILL_ORDER_KEY) || "[]");
  if (Array.isArray(savedOrder)) customPillOrder = savedOrder;
} catch (_) {}

function saveCustomPillOrder() {
  try {
    localStorage.setItem(CUSTOM_PILL_ORDER_KEY, JSON.stringify(customPillOrder));
  } catch (_) {}
}

let draggedPillKey = null;

const GLOBAL_DATE_RANGE_KEY = "kitsune_global_log_date_range";
let savedDateRange = {};
try {
  savedDateRange = JSON.parse(localStorage.getItem(GLOBAL_DATE_RANGE_KEY) || "{}");
} catch (_) {}
let logDateFrom = savedDateRange.from || "";
let logDateTo = savedDateRange.to || "";

function persistGlobalDateRange() {
  try {
    localStorage.setItem(GLOBAL_DATE_RANGE_KEY, JSON.stringify({ from: logDateFrom, to: logDateTo }));
  } catch (_) {}
}

function getRowOverride(tabKey, sheetRow) {
  const tabOv = siteRowOverrides[tabKey] || {};
  return tabOv[`row_${sheetRow}`] || null;
}

function isUserActivelyEditing() {
  if (isDossierEditing || isSavingLogs) return true;

  const active = document.activeElement;
  if (active && ["TEXTAREA", "INPUT", "SELECT"].includes(active.tagName)) {
    const inTabContent = active.closest("#tab-content");
    const inDossier = active.closest("#va-dossier-section");
    if (inTabContent || inDossier) {
      return true;
    }
  }

  return Object.values(logDrafts).some(
    (d) => d && (d.notesDirty || d.flagDirty || d.amDirty)
  );
}

function withFocusPreserved(renderFn) {
  const active = document.activeElement;
  const activeId = active && active.id ? active.id : "";
  const isTextControl = active && (active.tagName === "TEXTAREA" || active.tagName === "INPUT");
  const selStart = isTextControl && typeof active.selectionStart === "number" ? active.selectionStart : null;
  const selEnd = isTextControl && typeof active.selectionEnd === "number" ? active.selectionEnd : null;
  const scrollTop = active && typeof active.scrollTop === "number" ? active.scrollTop : 0;

  renderFn();

  if (activeId) {
    const restored = document.getElementById(activeId);
    if (restored) {
      restored.focus({ preventScroll: true });
      if (isTextControl && selStart !== null && selEnd !== null && typeof restored.setSelectionRange === "function") {
        try {
          restored.setSelectionRange(selStart, selEnd);
        } catch (_) {}
      }
      if (typeof restored.scrollTop === "number") {
        restored.scrollTop = scrollTop;
      }
    }
  }
}

document.addEventListener("focusout", () => {
  setTimeout(() => {
    if (hasDeferredSyncRender && !isUserActivelyEditing()) {
      hasDeferredSyncRender = false;
      populateVaPills();
      renderAll();
    }
  }, 150);
});

function getInitialTarget() {
  const hashStr = window.location.hash.replace(/^#/, "");
  const hashParams = new URLSearchParams(hashStr);
  const searchParams = new URLSearchParams(window.location.search);

  let stored = {};
  try {
    stored = JSON.parse(sessionStorage.getItem("kitsune_target_tab") || "{}");
    sessionStorage.removeItem("kitsune_target_tab");
  } catch (_) {}

  return {
    tab: (hashParams.get("tab") || searchParams.get("tab") || stored.id || "").trim(),
    name: (hashParams.get("name") || searchParams.get("name") || stored.name || "").trim()
  };
}

const initialTarget = getInitialTarget();
let activeKey = "";

const resetOrderBtn = document.getElementById("reset-pill-order-btn");
if (resetOrderBtn) {
  resetOrderBtn.addEventListener("click", () => {
    customPillOrder = [];
    saveCustomPillOrder();
    populateVaPills();
    showToast("✓ Reset VA pill order to match Overview schedule order");
  });
}

subscribeCached("kitsuneDashboard", "kitsune_full_detail_cache", (data) => {
  if (!data) return;
  const incomingTabs = data.selectedTabData || {};

  const now = Date.now();
  Object.keys(pendingScheduleLock).forEach((k) => {
    const lock = pendingScheduleLock[k];
    if (lock && now - lock.timestamp < 12000 && incomingTabs[k]) {
      incomingTabs[k].scheduleRow = lock.scheduleRow;
      incomingTabs[k].briefUrl = lock.briefUrl;
    } else {
      delete pendingScheduleLock[k];
    }
  });

  selectedTabData = incomingTabs;
  allVas = data.vas || {};
  vaOrderList = Array.isArray(data.vaOrder) ? data.vaOrder : Object.keys(allVas);

  const liveData = data.hubstaffLive || {};
  hubstaffLiveRows = Array.isArray(liveData.rows)
    ? liveData.rows
    : Object.values(liveData.rows || {});

  const siteData = data.siteData || {};
  siteProfiles = siteData.vaProfiles || {};
  siteAmComms = siteData.amComms || {};
  siteRowOverrides = siteData.rowOverrides || {};
  siteDmAutoCheckCfg = siteData.cliqDmAutoCheck || {};

  syncDmAutoDailyToggleUI();
  maybeTriggerAutoDailyYesterdayDmCheck();

  resolveRequestedKey();

  if (isUserActivelyEditing()) {
    hasDeferredSyncRender = true;
    return;
  }

  hasDeferredSyncRender = false;
  populateVaPills();
  renderAll();
});

function resolveRequestedKey() {
  const keys = Object.keys(selectedTabData);
  if (!keys.length) return;
  if (activeKey && selectedTabData[activeKey]) return;

  if (initialTarget.tab && selectedTabData[initialTarget.tab]) {
    activeKey = initialTarget.tab;
    return;
  }

  const clean = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const norm = (s) =>
    String(s || "")
      .trim()
      .toLowerCase()
      .replace(/[.#$\[\]\/\s]+/g, "_")
      .replace(/^_+|_+$/g, "");

  const rawTarget = clean(initialTarget.name || initialTarget.tab);
  const targetNorm = norm(initialTarget.tab || initialTarget.name);

  if (targetNorm) {
    let matched = keys.find((k) => selectedTabData[k].fullName && clean(selectedTabData[k].fullName) === rawTarget);
    if (matched) {
      activeKey = matched;
      return;
    }

    matched = keys.find((k) => norm(k) === targetNorm || norm(selectedTabData[k].tabName) === targetNorm);
    if (matched) {
      activeKey = matched;
      return;
    }

    const words = rawTarget.split(" ").filter(Boolean);
    const firstTwo = words.slice(0, 2).join(" ");
    if (words.length >= 2) {
      matched = keys.find((k) => {
        const fn = clean(selectedTabData[k].fullName);
        const tn = clean(selectedTabData[k].tabName);
        return fn.startsWith(firstTwo) || tn === firstTwo || tn.startsWith(firstTwo + " ");
      });
      if (matched) {
        activeKey = matched;
        return;
      }
    }

    const firstWord = rawTarget.split(/[\s@_]+/)[0];
    const secondIsInitial = words[1] && words[1].replace(/\./g, "").length === 1;
    if (firstWord && !secondIsInitial) {
      const exactSingle = keys.find((k) => clean(selectedTabData[k].tabName) === firstWord);
      if (exactSingle) {
        activeKey = exactSingle;
        return;
      }

      const sameFirst = keys.filter((k) => {
        const tn = clean(selectedTabData[k].tabName);
        const fn = clean(selectedTabData[k].fullName);
        return tn === firstWord || tn.startsWith(firstWord + " ") || fn.split(" ")[0] === firstWord;
      });
      if (sameFirst.length === 1) {
        activeKey = sameFirst[0];
        return;
      }
    }
  }

  if (initialTarget.tab || initialTarget.name) {
    activeKey = initialTarget.tab || initialTarget.name;
    return;
  }

  const orderedKeys = getOrderedTabKeys();
  activeKey = orderedKeys[0] || keys[0];
}

function getOrderedTabKeys() {
  const keys = Object.keys(selectedTabData);
  if (!keys.length) return [];

  const metaByKey = {};
  keys.forEach((k) => {
    const t = selectedTabData[k];
    const summaryVa = resolveSummaryVaRecordForTab(k, t);
    const vaId = summaryVa ? summaryVa.id : "";
    const sheetIndex = vaId && vaOrderList.indexOf(vaId) !== -1 ? vaOrderList.indexOf(vaId) : 9999;
    const schedInfo = summaryVa
      ? deriveScheduleFromTab(summaryVa, selectedTabData)
      : deriveScheduleFromTab({ id: k, va: t.tabName, scheduleRow: t.scheduleRow }, selectedTabData);

    metaByKey[k] = {
      startMinutes: schedInfo && typeof schedInfo.startMinutes === "number" ? schedInfo.startMinutes : 99999,
      sheetIndex,
      label: String(t.tabName || k)
    };
  });

  const defaultSorted = [...keys].sort((a, b) => {
    const ma = metaByKey[a];
    const mb = metaByKey[b];
    return ma.startMinutes - mb.startMinutes || ma.sheetIndex - mb.sheetIndex || ma.label.localeCompare(mb.label);
  });

  if (!customPillOrder.length) return defaultSorted;

  const customIndexMap = new Map(customPillOrder.map((k, idx) => [k, idx]));
  return [...defaultSorted].sort((a, b) => {
    const ia = customIndexMap.has(a) ? customIndexMap.get(a) : 9999 + defaultSorted.indexOf(a);
    const ib = customIndexMap.has(b) ? customIndexMap.get(b) : 9999 + defaultSorted.indexOf(b);
    return ia - ib;
  });
}

window.selectVaTabPill = (key) => {
  if (!key || !selectedTabData[key]) return;
  activeKey = key;
  isDossierEditing = false;
  isDossierExpanded = false;
  hasDeferredSyncRender = false;
  const tabObj = selectedTabData[activeKey];
  const nameQuery = tabObj ? `&name=${encodeURIComponent(tabObj.fullName || tabObj.tabName)}` : "";
  window.history.replaceState({}, "", `#tab=${encodeURIComponent(activeKey)}${nameQuery}`);
  populateVaPills();
  renderAll();
};

window.handlePillDragStart = (e, key) => {
  draggedPillKey = key;
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", key);
  }
  if (e.currentTarget) e.currentTarget.classList.add("opacity-50");
};

window.handlePillDragEnd = (e) => {
  draggedPillKey = null;
  if (e.currentTarget) e.currentTarget.classList.remove("opacity-50");
  document.querySelectorAll("#va-pill-bar button").forEach((btn) => {
    btn.classList.remove("ring-2", "ring-amber-400", "scale-105");
  });
};

window.handlePillDragOver = (e) => {
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  if (e.currentTarget) e.currentTarget.classList.add("ring-2", "ring-amber-400");
};

window.handlePillDragLeave = (e) => {
  if (e.currentTarget) e.currentTarget.classList.remove("ring-2", "ring-amber-400");
};

window.handlePillDrop = (e, targetKey) => {
  e.preventDefault();
  if (e.currentTarget) e.currentTarget.classList.remove("ring-2", "ring-amber-400");

  const sourceKey = draggedPillKey || (e.dataTransfer && e.dataTransfer.getData("text/plain"));
  if (!sourceKey || sourceKey === targetKey) return;

  const currentOrder = getOrderedTabKeys();
  const fromIdx = currentOrder.indexOf(sourceKey);
  const toIdx = currentOrder.indexOf(targetKey);
  if (fromIdx === -1 || toIdx === -1) return;

  currentOrder.splice(fromIdx, 1);
  currentOrder.splice(toIdx, 0, sourceKey);

  customPillOrder = currentOrder;
  saveCustomPillOrder();
  populateVaPills();
};

function getNoteStalenessInfo(tabObj, tabKey = "") {
  if (!tabObj || !Array.isArray(tabObj.rows) || !tabObj.rows.length) return null;

  const headers = tabObj.headers || [];
  const cleanHeaders = tabObj.cleanHeaders || [];
  const dateIdx = headers.findIndex((h, idx) => idx === 0 || /week|date/i.test(h));
  const dateKey = dateIdx !== -1 ? cleanHeaders[dateIdx] : cleanHeaders[0];
  const notesIdx = headers.findIndex((h) => h.toLowerCase() === "notes");
  const notesKey = notesIdx !== -1 ? cleanHeaders[notesIdx] : "Notes";

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayIso = toLocalIsoDate(today);

  let latestNoteIso = "";
  let latestNoteDateLabel = "";

  tabObj.rows.forEach((r) => {
    const rawDate = String(r[dateKey] || "").trim();
    const iso = parseRowDateToIso(rawDate);
    if (!iso || iso > todayIso) return;

    const override = tabKey && r._sheetRow ? getRowOverride(tabKey, r._sheetRow) : null;
    const rawNote =
      override && override.notes !== undefined
        ? override.notes
        : r[notesKey] !== undefined
        ? r[notesKey]
        : r.Notes || r.notes || "";
    const noteVal = String(rawNote).trim();

    if (noteVal.length > 0) {
      if (!latestNoteIso || iso > latestNoteIso) {
        latestNoteIso = iso;
        latestNoteDateLabel = rawDate;
      }
    }
  });

  if (!latestNoteIso) {
    return {
      daysAgo: 99,
      label: "No notes logged (3d+)",
      shortBadge: "No notes",
      severity: "danger"
    };
  }

  const lastDate = new Date(`${latestNoteIso}T00:00:00`);
  const diffDays = Math.round((today.getTime() - lastDate.getTime()) / (1000 * 60 * 60 * 24));

  if (diffDays <= 0) return null;

  if (diffDays === 1) {
    return {
      daysAgo: 1,
      lastDateLabel: latestNoteDateLabel,
      label: `No note since Yesterday (${latestNoteDateLabel})`,
      shortBadge: "1d stale",
      severity: "warn"
    };
  }

  if (diffDays === 2) {
    return {
      daysAgo: 2,
      lastDateLabel: latestNoteDateLabel,
      label: `No note for 2 days (Last: ${latestNoteDateLabel})`,
      shortBadge: "2d stale",
      severity: "orange"
    };
  }

  return {
    daysAgo: diffDays,
    lastDateLabel: latestNoteDateLabel,
    label: `No note for ${diffDays} days (Last: ${latestNoteDateLabel})`,
    shortBadge: `${diffDays}d stale`,
    severity: "danger"
  };
}

function renderStalenessBadgeHtml(staleInfo) {
  if (!staleInfo) return "";
  if (staleInfo.severity === "warn") {
    return `<span title="${escapeHtml(staleInfo.label)}" class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-950/90 text-amber-300 border border-amber-700">⚠️ ${escapeHtml(staleInfo.label)}</span>`;
  }
  if (staleInfo.severity === "orange") {
    return `<span title="${escapeHtml(staleInfo.label)}" class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-orange-950/90 text-orange-300 border border-orange-700">🟠 ${escapeHtml(staleInfo.label)}</span>`;
  }
  return `<span title="${escapeHtml(staleInfo.label)}" class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-950 text-rose-300 border border-rose-700 animate-pulse">🚨 ${escapeHtml(staleInfo.label)}</span>`;
}

function populateVaPills() {
  const pillBarEl = document.getElementById("va-pill-bar");
  if (!pillBarEl) return;

  if (resetOrderBtn) {
    if (customPillOrder.length > 0) resetOrderBtn.classList.remove("hidden");
    else resetOrderBtn.classList.add("hidden");
  }

  const keys = getOrderedTabKeys();

  if (!keys.length) {
    pillBarEl.innerHTML = `<span class="text-xs text-slate-400">No tabs synced yet — open <a href="tabs.html" class="text-teal-400 underline">Select Tabs</a></span>`;
    return;
  }

  pillBarEl.innerHTML = keys
    .map((k) => {
      const t = selectedTabData[k];
      const isSelected = k === activeKey;
      const summaryVa = resolveSummaryVaRecordForTab(k, t);
      const isOnline = Boolean(summaryVa && String(summaryVa.statusNow || "").toLowerCase().includes("logged in"));
      const staleInfo = getNoteStalenessInfo(t, k);
      const safeKey = String(k).replace(/'/g, "\\'");

      const baseTitle =
        t.fullName && t.fullName.toLowerCase() !== t.tabName.toLowerCase()
          ? `${t.tabName} (${t.fullName})`
          : t.tabName;
      const titleAttr = staleInfo ? `${baseTitle} — ${staleInfo.label}` : baseTitle;

      const stalePillTag = staleInfo
        ? staleInfo.severity === "warn"
          ? `<span class="text-[9px] px-1.5 py-0.2 rounded-full bg-amber-950 text-amber-300 border border-amber-700 font-mono">1d</span>`
          : staleInfo.severity === "orange"
          ? `<span class="text-[9px] px-1.5 py-0.2 rounded-full bg-orange-950 text-orange-300 border border-orange-700 font-mono">2d</span>`
          : `<span class="text-[9px] px-1.5 py-0.2 rounded-full bg-rose-950 text-rose-300 border border-rose-700 font-mono">${staleInfo.daysAgo >= 99 ? "3d+" : `${staleInfo.daysAgo}d`}</span>`
        : "";

      return `
        <button type="button"
                draggable="true"
                ondragstart="window.handlePillDragStart(event, '${safeKey}')"
                ondragend="window.handlePillDragEnd(event)"
                ondragover="window.handlePillDragOver(event)"
                ondragleave="window.handlePillDragLeave(event)"
                ondrop="window.handlePillDrop(event, '${safeKey}')"
                onclick="window.selectVaTabPill('${safeKey}')"
                title="${escapeHtml(titleAttr)}"
                class="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-semibold border transition-all cursor-grab active:cursor-grabbing ${
                  isSelected
                    ? "bg-sky-950/90 text-white border-sky-400 ring-2 ring-sky-500/40 shadow-md"
                    : "bg-slate-950/90 hover:bg-slate-900 text-slate-200 border-slate-800 hover:border-slate-600"
                }">
          <span class="w-2 h-2 rounded-full ${
            isOnline ? "bg-emerald-400 shadow-[0_0_6px_#34d399]" : "bg-sky-400"
          }"></span>
          <span>${escapeHtml(t.tabName)}</span>
          ${stalePillTag}
        </button>
      `;
    })
    .join("");
}

function showToast(msg) {
  const toast = document.getElementById("save-toast");
  toast.textContent = msg;
  toast.classList.remove("hidden");
  setTimeout(() => toast.classList.add("hidden"), 3500);
}

function parseScheduleFields(tabObj) {
  const row2 = Array.isArray(tabObj.scheduleRow) ? tabObj.scheduleRow : [];
  const a2 = String(row2[0] || "").trim();
  const b2 = String(row2[1] || "").trim();
  const c2 = String(row2[2] || "").trim();
  const g2 = String(row2[6] || "").trim();

  const briefUrl = tabObj.briefUrl || (g2.toLowerCase().startsWith("http") ? g2 : "");
  const isTimeStr = (v) => /^\d{1,2}:\d{2}\s*(AM|PM)?$/i.test(v);

  if (isTimeStr(b2) || isTimeStr(c2)) {
    return {
      shiftType: a2 && !a2.toLowerCase().startsWith("shift schedule") ? a2 : "Full Time",
      startTime: b2.toUpperCase().replace(/\s+/g, ""),
      endTime: c2.toUpperCase().replace(/\s+/g, ""),
      briefUrl
    };
  }

  const cleaned = row2
    .map((v) => String(v || "").trim())
    .filter((v) => v && !v.toLowerCase().includes("brief") && !v.toLowerCase().startsWith("shift schedule"));

  let shiftType = "";
  const times = [];

  cleaned.forEach((item) => {
    const rangeMatch = item.match(/^(\d{1,2}:\d{2}\s*(?:AM|PM)?)\s*[-–to]+\s*(\d{1,2}:\d{2}\s*(?:AM|PM)?)$/i);
    if (rangeMatch) {
      times.push(rangeMatch[1].toUpperCase().replace(/\s+/g, ""));
      times.push(rangeMatch[2].toUpperCase().replace(/\s+/g, ""));
    } else if (isTimeStr(item)) {
      times.push(item.toUpperCase().replace(/\s+/g, ""));
    } else if (!shiftType) {
      shiftType = item;
    }
  });

  return {
    shiftType,
    startTime: times[0] || "",
    endTime: times[1] || "",
    briefUrl
  };
}

function resolveSummaryVaRecordForTab(tabKey, tabObj) {
  if (!tabObj) return null;
  const clean = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const fn = clean(tabObj.fullName);
  const tn = clean(tabObj.tabName);
  const list = Object.values(allVas).filter(Boolean);

  if (fn) {
    const exactFull = list.find((v) => clean(v.va) === fn);
    if (exactFull) return exactFull;
  }

  let match = list.find((v) => v.matchedTabKey === tabKey || clean(v.va) === tn);
  if (match) return match;

  const tnWords = tn.split(" ").filter(Boolean);
  if (tnWords.length >= 2) {
    match = list.find((v) => {
      const vn = clean(v.va);
      return vn === tn || vn.startsWith(tn + " ");
    });
    if (match) return match;
  }

  if (tnWords.length === 1) {
    const candidates = list.filter((v) => {
      const vn = clean(v.va);
      return vn === tn || vn.startsWith(tn + " ") || vn.split(/[\s@]+/)[0] === tn;
    });
    if (candidates.length === 1) return candidates[0];
    match = candidates.find((v) => {
      const vWords = clean(v.va).split(" ");
      return !(vWords[1] && vWords[1].replace(/\./g, "").length === 1);
    });
    if (match) return match;
  }

  return null;
}

function resolveSummaryVaRecord(tabObj) {
  return resolveSummaryVaRecordForTab(activeKey, tabObj);
}

function resolveFullVaName(tabObj) {
  if (tabObj && tabObj.fullName) return tabObj.fullName;
  const matchedVa = resolveSummaryVaRecord(tabObj);
  return (matchedVa && matchedVa.va) || tabObj.tabName;
}

function findHubstaffSessionForDate(tabObj, rowDateStr) {
  if (!hubstaffLiveRows.length || !tabObj) return null;
  const isoDate = parseRowDateToIso(rowDateStr);
  if (!isoDate) return null;

  const clean = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const fullName = clean(resolveFullVaName(tabObj));
  const tabName = clean(tabObj.tabName);
  const firstTwo = fullName.split(" ").slice(0, 2).join(" ");

  return (
    hubstaffLiveRows.find((r) => {
      const rIso = r.dateIso || parseRowDateToIso(r.date);
      if (rIso !== isoDate) return false;
      const m = clean(r.member);
      return (
        m === fullName ||
        m === tabName ||
        (firstTwo && m.startsWith(firstTwo)) ||
        (tabName && m.startsWith(tabName))
      );
    }) || null
  );
}

function formatCliqHref(rawCliq) {
  const val = String(rawCliq || "").trim();
  if (!val) return "";
  if (/^https?:\/\//i.test(val)) return val;
  if (/^\d+$/.test(val)) return `https://cliq.zoho.com/company/851333875/chats/${val}`;
  return "";
}

function formatGenderDisplay(rawGender) {
  const g = String(rawGender || "").trim().toLowerCase();
  if (g === "female") return "Female (she/her)";
  if (g === "male") return "Male (he/him)";
  if (g === "neutral") return "Neutral (they/them)";
  return "—";
}

window.autoResizeNote = (el) => {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = el.scrollHeight + "px";
};

function renderAll() {
  withFocusPreserved(() => {
    renderDossierCard();
    renderActiveTab();
  });
}

window.toggleDossierExpand = () => {
  isDossierExpanded = !isDossierExpanded;
  renderDossierCard();
};

window.toggleDossierEdit = (val) => {
  isDossierEditing = val;
  if (val) isDossierExpanded = true;
  renderDossierCard();
};

function renderDossierCard() {
  const section = document.getElementById("va-dossier-section");
  const tabObj = selectedTabData[activeKey];
  if (!tabObj) {
    section.classList.add("hidden");
    return;
  }

  section.classList.remove("hidden");
  const sched = parseScheduleFields(tabObj);
  const fullName = resolveFullVaName(tabObj);
  const profile = siteProfiles[activeKey] || {};
  const tier = profile.employmentTier || "regular";
  const isProb = tier === "prob";
  const probEnd = getProbationEndDate(profile.startDate) || "—";
  const shiftRange = sched.startTime && sched.endTime ? `${sched.startTime} - ${sched.endTime}` : sched.startTime || "—";
  const staleInfo = getNoteStalenessInfo(tabObj, activeKey);
  const cliqHref = formatCliqHref(profile.cliqUrl);
  const genderVal = String(profile.gender || "").trim();

  if (!isDossierEditing) {
    section.innerHTML = `
      <div class="bg-slate-900 border ${staleInfo && staleInfo.severity === "danger" ? "border-rose-800/80" : "border-slate-800"} rounded-2xl p-4 sm:p-5 shadow-xl space-y-4">
        <div class="flex flex-wrap justify-between items-center ${isDossierExpanded ? "border-b border-slate-800/80 pb-3" : ""} gap-2">
          <div>
            <div class="flex flex-wrap items-center gap-2.5">
              <h2 class="text-xl font-bold tracking-tight text-white">${escapeHtml(fullName)}</h2>
              <span class="text-[10px] font-bold px-2.5 py-0.5 rounded-full border ${
                profile.active === false
                  ? "bg-slate-800 text-slate-400 border-slate-700"
                  : "bg-emerald-950 text-emerald-400 border-emerald-800"
              }">${profile.active === false ? "INACTIVE" : "ACTIVE"}</span>
              <span class="text-[10px] font-bold px-2.5 py-0.5 rounded-full border ${
                isProb
                  ? "bg-amber-950 text-amber-300 border-amber-800"
                  : "bg-sky-950 text-sky-300 border-sky-800"
              }">${isProb ? "PROBATIONARY" : "REGULAR"}</span>
              ${
                cliqHref
                  ? `<a href="${escapeHtml(cliqHref)}" target="_blank" rel="noreferrer"
                        class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-indigo-950/90 hover:bg-indigo-900 text-indigo-300 border border-indigo-700 transition">
                       💬 Cliq DM ↗
                     </a>`
                  : ""
              }
              ${renderStalenessBadgeHtml(staleInfo)}
            </div>
            ${
              isDossierExpanded
                ? `<div class="text-xs text-slate-500 font-mono mt-1">
                    Sheet Tab: <strong class="text-slate-300">${escapeHtml(tabObj.tabName)}</strong> • Site-Only Profile Metadata
                  </div>`
                : ""
            }
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <button type="button" onclick="window.toggleDossierExpand()"
                    class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 font-semibold cursor-pointer">
              ${isDossierExpanded ? "Collapse Dossier ▲" : "Expand Dossier ▼"}
            </button>
            <button type="button" onclick="window.toggleDossierEdit(true)"
                    class="px-3 py-1.5 rounded-lg bg-blue-950/80 hover:bg-blue-900 border border-blue-800 text-xs text-blue-300 font-semibold cursor-pointer">
              ✏️ Edit VA Settings &amp; Sheet Row 2
            </button>
          </div>
        </div>

        ${
          isDossierExpanded
            ? `
            <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-9 gap-2.5 text-xs">
              <div class="bg-slate-950/70 p-2.5 rounded-xl border border-slate-800/80">
                <span class="text-slate-500 block text-[10px]">Schedule</span>
                <p class="font-semibold text-slate-200 mt-0.5">${escapeHtml(sched.shiftType || "Full Time")}</p>
              </div>
              <div class="bg-slate-950/70 p-2.5 rounded-xl border border-slate-800/80">
                <span class="text-slate-500 block text-[10px]">Shift Hours (B2–C2)</span>
                <p class="font-semibold text-slate-200 mt-0.5 font-mono whitespace-nowrap">${escapeHtml(shiftRange)}</p>
              </div>
              <div class="bg-slate-950/70 p-2.5 rounded-xl border border-slate-800/80">
                <span class="text-slate-500 block text-[10px]">SOD Target</span>
                <p class="font-semibold text-emerald-400 font-mono mt-0.5 whitespace-nowrap">${escapeHtml(profile.sodTarget || sched.startTime || "—")}</p>
              </div>
              <div class="bg-slate-950/70 p-2.5 rounded-xl border border-slate-800/80">
                <span class="text-slate-500 block text-[10px]">Gender / Pronouns</span>
                <p class="font-semibold text-indigo-300 mt-0.5">${escapeHtml(formatGenderDisplay(genderVal))}</p>
              </div>
              <div class="bg-slate-950/70 p-2.5 rounded-xl border border-slate-800/80">
                <span class="text-slate-500 block text-[10px]">Start Date</span>
                <p class="font-semibold text-slate-200 mt-0.5 font-mono">${escapeHtml(profile.startDate || "—")}</p>
              </div>
              <div class="bg-slate-950/70 p-2.5 rounded-xl border border-slate-800/80">
                <span class="text-slate-500 block text-[10px]">Probation End (3-Mo)</span>
                <p class="font-semibold text-amber-400 font-mono mt-0.5">${escapeHtml(probEnd)}</p>
              </div>
              <div class="bg-slate-950/70 p-2.5 rounded-xl border border-slate-800/80">
                <span class="text-slate-500 block text-[10px]">Birthday</span>
                <p class="font-semibold text-slate-200 mt-0.5 font-mono">${escapeHtml(profile.birthday || "—")}</p>
              </div>
              <div class="bg-slate-950/70 p-2.5 rounded-xl border border-slate-800/80">
                <span class="text-slate-500 block text-[10px]">Primary Contact</span>
                <p class="font-semibold text-emerald-400 font-mono mt-0.5">${escapeHtml(profile.phone || "—")}</p>
              </div>
              <div class="bg-slate-950/70 p-2.5 rounded-xl border border-slate-800/80">
                <span class="text-slate-500 block text-[10px]">TL Lead</span>
                <p class="font-semibold text-purple-400 font-mono mt-0.5">${escapeHtml(profile.tl || "Norris")}</p>
              </div>
            </div>

            <div class="bg-slate-950/60 border border-slate-800/90 rounded-xl p-4 space-y-2.5">
              <div class="flex flex-wrap items-center justify-between border-b border-slate-800/80 pb-2 gap-2">
                <div class="flex items-center gap-2">
                  <span class="text-xs font-bold text-slate-200 uppercase tracking-wide">💼 Client &amp; Assignment Dossier</span>
                  ${profile.role ? `<span class="bg-blue-950 text-blue-300 border border-blue-800 px-2 py-0.5 rounded text-[10px] font-semibold">${escapeHtml(profile.role)}</span>` : ""}
                </div>
                <div class="flex items-center gap-3">
                  ${cliqHref ? `<a href="${escapeHtml(cliqHref)}" target="_blank" rel="noreferrer" class="text-xs text-indigo-400 hover:text-indigo-300 underline font-semibold">Open Cliq 1:1 DM ↗</a>` : ""}
                  ${sched.briefUrl ? `<a href="${escapeHtml(sched.briefUrl)}" target="_blank" rel="noreferrer" class="text-xs text-blue-400 hover:text-blue-300 underline font-semibold">Open Brief Document (G2) ↗</a>` : ""}
                </div>
              </div>

              <div class="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs pt-0.5">
                <div>
                  <span class="text-slate-500 text-[10px] block">Client / Business</span>
                  <p class="font-semibold text-slate-200 mt-0.5">${escapeHtml(profile.clientName || "—")} ${profile.clientBusiness ? `(${escapeHtml(profile.clientBusiness)})` : ""}</p>
                </div>
                <div>
                  <span class="text-slate-500 text-[10px] block">Required Working Days</span>
                  <p class="font-semibold text-slate-200 mt-0.5 font-mono">${escapeHtml(profile.workingDays || "M • T • W • TH • F")}</p>
                </div>
                <div>
                  <span class="text-slate-500 text-[10px] block">Client Email / Phone</span>
                  <p class="font-semibold text-slate-200 mt-0.5 font-mono">${escapeHtml(profile.clientEmail || "—")}</p>
                </div>
                <div>
                  <span class="text-slate-500 text-[10px] block">POC &amp; Comm Channel</span>
                  <p class="font-semibold text-slate-200 mt-0.5 font-mono">${escapeHtml(profile.pocComm || "—")}</p>
                </div>
              </div>
            </div>
            `
            : ""
        }
      </div>
    `;
    return;
  }

  section.innerHTML = `
    <form onsubmit="window.saveDossierForm(event)" class="bg-slate-900 border border-blue-800/70 rounded-2xl p-5 shadow-xl space-y-4 text-xs">
      <div class="flex items-center justify-between border-b border-slate-800 pb-2.5">
        <span class="font-bold text-blue-400 uppercase tracking-wider">Editing VA Settings, Client Dossier &amp; Sheet Row 2 (${escapeHtml(fullName)})</span>
        <button type="button" onclick="window.toggleDossierEdit(false)" class="text-slate-400 hover:text-white underline cursor-pointer">Cancel</button>
      </div>

      <!-- Google Sheet Row 2 Fields (Pushed to Sheet on Save) -->
      <div class="bg-teal-950/25 border border-teal-800/60 rounded-xl p-3.5 space-y-2.5">
        <div class="text-[11px] font-bold text-teal-300 uppercase tracking-wider">
          📊 Google Sheet Row 2 Schedule &amp; Account Brief (Pushed to Sheet on Save)
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3">
          <div class="lg:col-span-3">
            <label class="text-slate-400 block mb-1 font-semibold">Shift Type (A2)</label>
            <input id="dos-shift-type" type="text" value="${escapeHtml(sched.shiftType || "Full Time")}" placeholder="Full Time"
                   class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100" />
          </div>
          <div class="lg:col-span-2">
            <label class="text-slate-400 block mb-1 font-semibold">Start Time (B2)</label>
            <input id="dos-start-time" type="text" value="${escapeHtml(sched.startTime || "")}" placeholder="6:00AM"
                   class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono" />
          </div>
          <div class="lg:col-span-2">
            <label class="text-slate-400 block mb-1 font-semibold">End Time (C2)</label>
            <input id="dos-end-time" type="text" value="${escapeHtml(sched.endTime || "")}" placeholder="2:00PM"
                   class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono" />
          </div>
          <div class="lg:col-span-5">
            <label class="text-slate-400 block mb-1 font-semibold">Account Brief URL (G2)</label>
            <input id="dos-brief-url" type="url" value="${escapeHtml(sched.briefUrl || "")}" placeholder="https://docs.google.com/..."
                   class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100" />
          </div>
        </div>
      </div>

      <!-- Site-Only VA Metadata & Client Assignment -->
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">Employment Tier</label>
          <select id="dos-tier" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100">
            <option value="regular" ${tier === "regular" ? "selected" : ""}>Regular</option>
            <option value="prob" ${tier === "prob" ? "selected" : ""}>Probationary</option>
          </select>
        </div>
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">Status</label>
          <select id="dos-active" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100">
            <option value="true" ${profile.active !== false ? "selected" : ""}>ACTIVE</option>
            <option value="false" ${profile.active === false ? "selected" : ""}>INACTIVE</option>
          </select>
        </div>
        <div>
          <label class="text-indigo-300 block mb-1 font-semibold">Gender / Pronouns (For Gemini)</label>
          <select id="dos-gender" class="w-full bg-slate-950 border border-indigo-800/80 rounded-lg px-2.5 py-1.5 text-slate-100">
            <option value="" ${genderVal === "" ? "selected" : ""}>Auto / Unspecified</option>
            <option value="female" ${genderVal === "female" ? "selected" : ""}>Female (she / her)</option>
            <option value="male" ${genderVal === "male" ? "selected" : ""}>Male (he / him)</option>
            <option value="neutral" ${genderVal === "neutral" ? "selected" : ""}>Neutral (they / them)</option>
          </select>
        </div>
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">SOD Target</label>
          <input id="dos-sod" type="text" value="${escapeHtml(profile.sodTarget || sched.startTime || "")}" placeholder="6:15 AM"
                 class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono" />
        </div>
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">TL Lead</label>
          <input id="dos-tl" type="text" value="${escapeHtml(profile.tl || "Norris")}"
                 class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100" />
        </div>
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">Start Date (Auto 3-Mo Probation)</label>
          <input id="dos-start" type="date" value="${escapeHtml(profile.startDate || "")}"
                 class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono" />
        </div>
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">Birthday</label>
          <input id="dos-bday" type="date" value="${escapeHtml(profile.birthday || "")}"
                 class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono" />
        </div>
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">Primary Contact</label>
          <input id="dos-phone" type="text" value="${escapeHtml(profile.phone || "")}" placeholder="+639..."
                 class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono" />
        </div>
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">Role Title</label>
          <input id="dos-role" type="text" value="${escapeHtml(profile.role || "")}" placeholder="Sales Development Manager"
                 class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100" />
        </div>
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">Client Name</label>
          <input id="dos-client" type="text" value="${escapeHtml(profile.clientName || "")}" placeholder="Wayne Greenwood"
                 class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100" />
        </div>
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">Client Business</label>
          <input id="dos-biz" type="text" value="${escapeHtml(profile.clientBusiness || "")}" placeholder="Priority Management Australia"
                 class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100" />
        </div>
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">Required Working Days</label>
          <input id="dos-days" type="text" value="${escapeHtml(profile.workingDays || "M • T • W • TH • F")}"
                 class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono" />
        </div>
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">Client Email / Phone</label>
          <input id="dos-cemail" type="text" value="${escapeHtml(profile.clientEmail || "")}"
                 class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100" />
        </div>
        <div>
          <label class="text-slate-400 block mb-1 font-semibold">POC &amp; Comm Channel</label>
          <input id="dos-poc" type="text" value="${escapeHtml(profile.pocComm || "")}" placeholder="Roslyn Bella via Slack"
                 class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100" />
        </div>
        <div class="sm:col-span-2">
          <label class="text-indigo-300 block mb-1 font-semibold">💬 Zoho Cliq 1:1 DM URL or Chat ID (For Cliq Batch Sync)</label>
          <input id="dos-cliq" type="text" value="${escapeHtml(profile.cliqUrl || "")}"
                 placeholder="https://cliq.zoho.com/company/851333875/chats/2204020352157747410"
                 class="w-full bg-slate-950 border border-indigo-800/80 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono" />
        </div>
      </div>

      <div class="flex justify-end gap-2 pt-2 border-t border-slate-800">
        <button type="button" onclick="window.toggleDossierEdit(false)" class="px-3 py-1.5 text-slate-400 hover:text-white cursor-pointer">Cancel</button>
        <button type="submit" class="px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-bold cursor-pointer">
          💾 Save VA Details &amp; Push Row 2 to Sheet
        </button>
      </div>
    </form>
  `;
}

window.saveDossierForm = async (e) => {
  e.preventDefault();
  const tabObj = selectedTabData[activeKey];
  if (!tabObj) return;

  const shiftType = document.getElementById("dos-shift-type").value.trim();
  const startTime = document.getElementById("dos-start-time").value.trim();
  const endTime = document.getElementById("dos-end-time").value.trim();
  const briefUrl = document.getElementById("dos-brief-url").value.trim();

  const existingRow2 = Array.isArray(tabObj.scheduleRow) ? [...tabObj.scheduleRow] : [];
  while (existingRow2.length < 7) existingRow2.push("");
  existingRow2[0] = shiftType;
  existingRow2[1] = startTime;
  existingRow2[2] = endTime;
  existingRow2[6] = briefUrl ? "Account Brief" : "";

  tabObj.scheduleRow = existingRow2;
  tabObj.briefUrl = briefUrl;
  pendingScheduleLock[activeKey] = {
    timestamp: Date.now(),
    scheduleRow: existingRow2,
    briefUrl
  };

  showToast(`Saving VA profile & pushing Row 2 (Start/End Time & Brief) to ${tabObj.tabName}...`);

  await Promise.all([
    updateSiteData(`vaProfiles/${activeKey}`, {
      tabName: tabObj.tabName,
      fullName: resolveFullVaName(tabObj),
      employmentTier: document.getElementById("dos-tier").value,
      active: document.getElementById("dos-active").value === "true",
      gender: document.getElementById("dos-gender").value,
      sodTarget: document.getElementById("dos-sod").value.trim(),
      tl: document.getElementById("dos-tl").value.trim(),
      startDate: document.getElementById("dos-start").value,
      birthday: document.getElementById("dos-bday").value,
      phone: document.getElementById("dos-phone").value.trim(),
      role: document.getElementById("dos-role").value.trim(),
      clientName: document.getElementById("dos-client").value.trim(),
      clientBusiness: document.getElementById("dos-biz").value.trim(),
      workingDays: document.getElementById("dos-days").value.trim(),
      clientEmail: document.getElementById("dos-cemail").value.trim(),
      pocComm: document.getElementById("dos-poc").value.trim(),
      cliqUrl: document.getElementById("dos-cliq").value.trim()
    }),
    updateScheduleMeta({
      tabName: tabObj.tabName,
      shiftType,
      startTime,
      endTime,
      briefUrl,
      metaCols: { shiftTypeCol: 1, startTimeCol: 2, endTimeCol: 3, briefCol: 7 }
    })
  ]);

  isDossierEditing = false;
  hasDeferredSyncRender = false;
  showToast(`✓ Saved VA Details & pushed Start/End Time + Brief to ${tabObj.tabName}!`);
  renderAll();
};

function getLogRowDraftKey(tabKey, sheetRow) {
  return `${tabKey}__row_${sheetRow}`;
}

function stageRowDraft(tabKey, sheetRow, patch) {
  const key = getLogRowDraftKey(tabKey, sheetRow);
  logDrafts[key] = {
    tabKey,
    sheetRow,
    ...(logDrafts[key] || {}),
    ...patch
  };
  updateLogSaveButtonsUI();
}

function getActiveTabDirtyLogEntries() {
  return Object.values(logDrafts).filter(
    (d) => d && d.tabKey === activeKey && (d.notesDirty || d.flagDirty || d.amDirty)
  );
}

function updateLogSaveButtonsUI() {
  const dirtyCount = getActiveTabDirtyLogEntries().length;
  const label = isSavingLogs
    ? "⏳ Saving..."
    : dirtyCount > 0
    ? `💾 Save Log Changes (${dirtyCount})`
    : "💾 Save Log Changes";

  const btnClass =
    dirtyCount > 0
      ? "px-3.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold text-xs shadow-lg ring-2 ring-amber-400/50 transition cursor-pointer"
      : "px-3.5 py-1.5 rounded-lg bg-teal-700/80 hover:bg-teal-600 text-white font-semibold text-xs border border-teal-600/60 transition cursor-pointer";

  ["top-save-logs-btn", "bottom-save-logs-btn"].forEach((id) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.textContent = label;
    btn.className = btnClass;
    btn.disabled = isSavingLogs;
  });

  const statusEl = document.getElementById("logs-unsaved-badge");
  if (statusEl) {
    if (dirtyCount > 0) {
      statusEl.textContent = `● ${dirtyCount} unsaved row(s)`;
      statusEl.className =
        "text-[11px] font-mono px-2.5 py-0.5 rounded-full bg-amber-950/80 text-amber-300 border border-amber-700";
    } else {
      statusEl.textContent = "✓ All rows synced";
      statusEl.className =
        "text-[11px] font-mono px-2.5 py-0.5 rounded-full bg-emerald-950/60 text-emerald-400 border border-emerald-800/70";
    }
  }
}

window.stageNoteEdit = (tabName, sheetRow, colIndex, value) => {
  stageRowDraft(activeKey, sheetRow, {
    tabName,
    notesCol: colIndex,
    notesVal: value,
    notesDirty: true
  });
};

window.stageFlagEdit = (tabName, sheetRow, colIndex, value, selectEl) => {
  stageRowDraft(activeKey, sheetRow, {
    tabName,
    flagCol: colIndex,
    flagVal: value,
    flagDirty: true
  });
  if (selectEl) {
    selectEl.className = `px-2 py-1.5 rounded border text-xs ${getFlagSelectStyle(value)}`;
  }
};

window.stageAmCommsEdit = (tabName, sheetRow, redFlagCol, amKey, value) => {
  stageRowDraft(activeKey, sheetRow, {
    tabName,
    redFlagCol: redFlagCol || 7,
    amKey,
    amVal: value,
    amDirty: true
  });
};

window.saveAllLogDrafts = async () => {
  const dirtyEntries = getActiveTabDirtyLogEntries();
  if (!dirtyEntries.length) {
    showToast("No unsaved log changes to save.");
    return;
  }

  isSavingLogs = true;
  updateLogSaveButtonsUI();
  showToast(`Saving ${dirtyEntries.length} modified row(s) to Google Sheets...`);

  try {
    const tabObj = selectedTabData[activeKey];
    const amUpdates = {};
    const updatePromises = dirtyEntries.map(async (entry) => {
      const promises = [];
      const rowOverridePatch = { updatedAt: Date.now() };

      if (tabObj && Array.isArray(tabObj.rows)) {
        const targetRow = tabObj.rows.find((r) => r._sheetRow === entry.sheetRow);
        if (targetRow) {
          if (entry.notesDirty && tabObj.cleanHeaders && tabObj.colIndices) {
            const hIdx = tabObj.colIndices.indexOf(entry.notesCol);
            if (hIdx !== -1) {
              targetRow[tabObj.cleanHeaders[hIdx]] = entry.notesVal;
            }
            targetRow["Notes"] = entry.notesVal;
            targetRow["notes"] = entry.notesVal;
          }
          if (entry.flagDirty && tabObj.cleanHeaders && tabObj.colIndices) {
            const fIdx = tabObj.colIndices.indexOf(entry.flagCol);
            if (fIdx !== -1) {
              targetRow[tabObj.cleanHeaders[fIdx]] = entry.flagVal;
            }
            targetRow["Flag"] = entry.flagVal;
            targetRow["flag"] = entry.flagVal;
          }
          if (entry.amDirty) {
            const targetCol = entry.redFlagCol || 7;
            if (tabObj.cleanHeaders && tabObj.colIndices) {
              const rfIdx = tabObj.colIndices.indexOf(targetCol);
              if (rfIdx !== -1) {
                targetRow[tabObj.cleanHeaders[rfIdx]] = entry.amVal;
              }
            }
            targetRow["RED_FLAG_COMMS"] = entry.amVal;
            targetRow["RED FLAG COMMS"] = entry.amVal;
          }
        }
      }

      if (entry.notesDirty && entry.notesCol) {
        rowOverridePatch.notes = entry.notesVal;
        promises.push(
          Promise.race([
            updateSheetCell({
              tabName: entry.tabName,
              sheetRow: entry.sheetRow,
              colIndex: entry.notesCol,
              value: entry.notesVal
            }),
            new Promise((_, reject) => setTimeout(() => reject(new Error("Sheet update timeout")), 10000))
          ])
        );
      }

      if (entry.flagDirty && entry.flagCol) {
        rowOverridePatch.flag = entry.flagVal;
        promises.push(
          Promise.race([
            updateSheetCell({
              tabName: entry.tabName,
              sheetRow: entry.sheetRow,
              colIndex: entry.flagCol,
              value: entry.flagVal
            }),
            new Promise((_, reject) => setTimeout(() => reject(new Error("Sheet update timeout")), 10000))
          ])
        );
      }

      if (entry.amDirty) {
        rowOverridePatch.amComms = entry.amVal;
        const targetCol = entry.redFlagCol || 7;
        if (entry.tabName) {
          promises.push(
            Promise.race([
              updateSheetCell({
                tabName: entry.tabName,
                sheetRow: entry.sheetRow,
                colIndex: targetCol,
                value: entry.amVal
              }),
              new Promise((_, reject) => setTimeout(() => reject(new Error("Sheet update timeout")), 10000))
            ])
          );
        }
        if (entry.amKey) {
          amUpdates[entry.amKey] = entry.amVal;
        }
      }

      if (!siteRowOverrides[entry.tabKey]) siteRowOverrides[entry.tabKey] = {};
      siteRowOverrides[entry.tabKey][`row_${entry.sheetRow}`] = {
        ...(siteRowOverrides[entry.tabKey][`row_${entry.sheetRow}`] || {}),
        ...rowOverridePatch
      };

      promises.push(
        updateSiteData(`rowOverrides/${entry.tabKey}/row_${entry.sheetRow}`, rowOverridePatch)
      );

      await Promise.all(promises);
      delete logDrafts[getLogRowDraftKey(entry.tabKey, entry.sheetRow)];
    });

    await Promise.all(updatePromises);

    if (Object.keys(amUpdates).length) {
      await updateSiteData("amComms", amUpdates);
    }

    showToast(`✓ Saved all ${dirtyEntries.length} row(s) to Google Sheets!`);
  } catch (err) {
    showToast(`Error saving logs: ${err.message}`);
  } finally {
    isSavingLogs = false;
    hasDeferredSyncRender = false;
    updateLogSaveButtonsUI();
    populateVaPills();
    renderAll();
  }
};

function toLocalIsoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function parseRowDateToIso(rawStr) {
  const s = String(rawStr || "").trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  const dmyMatch = s.match(/^(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{2,4})$/);
  if (dmyMatch) {
    const day = dmyMatch[1];
    const mon = dmyMatch[2];
    const yr = dmyMatch[3].length === 2 ? `20${dmyMatch[3]}` : dmyMatch[3];
    const parsedDmy = new Date(`${mon} ${day}, ${yr}`);
    if (!isNaN(parsedDmy.getTime())) return toLocalIsoDate(parsedDmy);
  }

  const hasYear = /\b20\d{2}\b/.test(s);
  const candidate = hasYear ? s : `${s}, ${new Date().getFullYear()}`;
  const d = new Date(candidate);
  if (isNaN(d.getTime())) return "";

  return toLocalIsoDate(d);
}

window.setLogDateRange = (fromVal, toVal) => {
  logDateFrom = fromVal || "";
  logDateTo = toVal || "";
  persistGlobalDateRange();
  renderActiveTab();
};

window.applyQuickDatePreset = (preset) => {
  if (!preset || preset === "all") {
    logDateFrom = "";
    logDateTo = "";
    persistGlobalDateRange();
    renderActiveTab();
    return;
  }

  const today = new Date();
  if (preset === "today") {
    const iso = toLocalIsoDate(today);
    logDateFrom = iso;
    logDateTo = iso;
    persistGlobalDateRange();
    renderActiveTab();
    return;
  }

  if (preset === "yesterday") {
    const yest = new Date();
    yest.setDate(today.getDate() - 1);
    const iso = toLocalIsoDate(yest);
    logDateFrom = iso;
    logDateTo = iso;
    persistGlobalDateRange();
    renderActiveTab();
    return;
  }

  const daysBack = Number(preset) || 7;
  const start = new Date();
  start.setDate(today.getDate() - (daysBack - 1));

  logDateFrom = toLocalIsoDate(start);
  logDateTo = toLocalIsoDate(today);
  persistGlobalDateRange();
  renderActiveTab();
};

function getFlagSelectStyle(val) {
  const upper = String(val || "").trim().toUpperCase();
  if (upper === "GREEN") return "bg-emerald-950 text-emerald-300 border-emerald-700 font-bold";
  if (upper === "YELLOW") return "bg-amber-950 text-amber-300 border-amber-700 font-bold";
  if (upper === "RED") return "bg-rose-950 text-rose-300 border-rose-700 font-bold";
  if (upper === "RL") return "bg-purple-950 text-purple-300 border-purple-700 font-bold";
  if (upper === "EL") return "bg-orange-950 text-orange-300 border-orange-700 font-bold";
  return "bg-slate-800 text-slate-200 border-slate-700";
}

function renderActiveTab() {
  const container = document.getElementById("tab-content");
  const openBriefLink = document.getElementById("open-brief-link");
  const tabObj = selectedTabData[activeKey];

  if (!tabObj) {
    if (openBriefLink) openBriefLink.classList.add("hidden");
    const missingLabel = initialTarget.name || initialTarget.tab;
    container.innerHTML = `
      <p class="text-slate-400 text-sm">
        ${missingLabel ? `<strong>${escapeHtml(missingLabel)}</strong> is not synced yet.` : "This tab is not currently synced."}
        Enable it on <a href="tabs.html" class="text-teal-400 underline">Select Tabs</a> to view and edit it here.
      </p>`;
    return;
  }

  const fields = parseScheduleFields(tabObj);
  if (openBriefLink) {
    if (fields.briefUrl) {
      openBriefLink.href = fields.briefUrl;
      openBriefLink.classList.remove("hidden");
    } else {
      openBriefLink.classList.add("hidden");
    }
  }

  const summaryVa = resolveSummaryVaRecord(tabObj);
  const liveStatus = (summaryVa && summaryVa.statusNow) || "Status unavailable";
  const isOnline = liveStatus.toLowerCase().includes("logged in");
  const liveActivity7d = (summaryVa && summaryVa.avgActivity) || "—";
  const liveAvgHrs = (summaryVa && summaryVa.avgHrsPerDay) || "—";
  const liveLate = (summaryVa && summaryVa.lateClockIns) || "0";
  const liveFocus = (summaryVa && summaryVa.coachingFocus) || "—";

  const headers = tabObj.headers || [];
  const cleanHeaders = tabObj.cleanHeaders || [];
  const colIndices = tabObj.colIndices || [];
  const allRows = tabObj.rows || [];

  const dateColIdx = headers.findIndex((h, idx) => idx === 0 || /week|date/i.test(h));
  const dateKey = dateColIdx !== -1 ? cleanHeaders[dateColIdx] : cleanHeaders[0];

  const redFlagIdx = headers.findIndex((h) => /red\s*flag\s*comms/i.test(h));
  const redFlagKey = redFlagIdx !== -1 ? cleanHeaders[redFlagIdx] : "RED_FLAG_COMMS";
  const redFlagCol = redFlagIdx !== -1 ? colIndices[redFlagIdx] : 7;
  const rawRedFlagHeader = redFlagIdx !== -1 ? headers[redFlagIdx] : "RED FLAG COMMS";

  const visibleColumnIndices = headers
    .map((h, idx) => ({ h, idx }))
    .filter(({ h }) => !/red\s*flag\s*comms/i.test(h));

  const todayIso = toLocalIsoDate(new Date());
  const yestDate = new Date();
  yestDate.setDate(yestDate.getDate() - 1);
  const yesterdayIso = toLocalIsoDate(yestDate);

  const isTodaySelected = logDateFrom === todayIso && logDateTo === todayIso;
  const isYesterdaySelected = logDateFrom === yesterdayIso && logDateTo === yesterdayIso;

  const rows = allRows
    .filter((row) => {
      if (!logDateFrom && !logDateTo) return true;
      const iso = parseRowDateToIso(row[dateKey]);
      if (!iso) return true;
      if (logDateFrom && iso < logDateFrom) return false;
      if (logDateTo && iso > logDateTo) return false;
      return true;
    })
    .sort((a, b) => {
      const isoA = parseRowDateToIso(a[dateKey]);
      const isoB = parseRowDateToIso(b[dateKey]);
      if (isoA && isoB && isoA !== isoB) {
        return isoB.localeCompare(isoA);
      }
      return (Number(b._sheetRow) || 0) - (Number(a._sheetRow) || 0);
    });

  const presetBtnClass = (active) =>
    active
      ? "px-2 py-1 rounded-lg bg-teal-700 text-white font-semibold text-[11px] cursor-pointer"
      : "px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-[11px] cursor-pointer";

  const filterBarHtml = `
    <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 bg-slate-900/95 border-b border-slate-800 text-xs">
      <div class="flex flex-wrap items-center gap-2">
        <span class="font-bold text-slate-300 uppercase tracking-wider text-[11px]" title="Applies across all VA tabs">📅 Global Date Range:</span>
        <input type="date" value="${escapeHtml(logDateFrom)}"
               onchange="window.setLogDateRange(this.value, '${escapeHtml(logDateTo)}')"
               class="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1 text-xs text-slate-100 font-mono focus:border-teal-500 focus:outline-none" />
        <span class="text-slate-500">to</span>
        <input type="date" value="${escapeHtml(logDateTo)}"
               onchange="window.setLogDateRange('${escapeHtml(logDateFrom)}', this.value)"
               class="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1 text-xs text-slate-100 font-mono focus:border-teal-500 focus:outline-none" />
        ${
          logDateFrom || logDateTo
            ? `<button type="button" onclick="window.applyQuickDatePreset('all')"
                       class="px-2 py-1 rounded-lg bg-rose-950/70 hover:bg-rose-900 text-rose-200 border border-rose-800 text-[11px] font-semibold cursor-pointer">
                 Clear
               </button>`
            : ""
        }
        <button type="button" onclick="window.applyQuickDatePreset('today')"
                class="${presetBtnClass(isTodaySelected)}">
          Today
        </button>
        <button type="button" onclick="window.applyQuickDatePreset('yesterday')"
                class="${presetBtnClass(isYesterdaySelected)}">
          Yesterday
        </button>
        <button type="button" onclick="window.applyQuickDatePreset(7)"
                class="${presetBtnClass(false)}">
          7d
        </button>
        <button type="button" onclick="window.applyQuickDatePreset(14)"
                class="${presetBtnClass(false)}">
          14d
        </button>
        <button type="button" onclick="window.applyQuickDatePreset(30)"
                class="${presetBtnClass(false)}">
          30d
        </button>
        <button type="button" onclick="window.applyQuickDatePreset('all')"
                class="${presetBtnClass(!logDateFrom && !logDateTo)}">
          All
        </button>
      </div>

      <div class="flex flex-wrap items-center gap-2.5">
        <span class="text-[11px] text-slate-400">Showing <strong>${rows.length}</strong>/${allRows.length}</span>
        <span id="logs-unsaved-badge" class="text-[11px] font-mono px-2.5 py-0.5 rounded-full bg-emerald-950/60 text-emerald-400 border border-emerald-800/70">
          ✓ All rows synced
        </span>
        <button id="top-save-logs-btn" type="button" onclick="window.saveAllLogDrafts()"
                class="px-3.5 py-1.5 rounded-lg bg-teal-700/80 hover:bg-teal-600 text-white font-semibold text-xs border border-teal-600/60 transition cursor-pointer">
          💾 Save Log Changes
        </button>
      </div>
    </div>
  `;

  const thead = `
    <thead class="bg-slate-800 text-xs uppercase text-slate-300">
      <tr>
        ${visibleColumnIndices.map(({ h }) => `<th class="p-3 text-left">${escapeHtml(h)}</th>`).join("")}
      </tr>
    </thead>
  `;

  const tbody = rows.length
    ? rows
        .map((row) => {
          const rowDraft = logDrafts[getLogRowDraftKey(activeKey, row._sheetRow)] || {};
          const override = getRowOverride(activeKey, row._sheetRow);
          const rowIsDirty = Boolean(rowDraft.notesDirty || rowDraft.flagDirty || rowDraft.amDirty);
          const dateValForRow = String(row[dateKey] || "").trim();

          const dayWorkSession = findHubstaffSessionForDate(tabObj, dateValForRow);
          const dayActivityStr = dayWorkSession
            ? `${dayWorkSession.avgActivityPct ?? 0}%`
            : liveActivity7d;
          const dayTrackedStr = dayWorkSession ? dayWorkSession.totalDuration : liveAvgHrs;

          const cells = visibleColumnIndices
            .map(({ h: rawH, idx }) => {
              const exactSheetCol = colIndices[idx] || idx + 1;
              const primaryKey = cleanHeaders[idx];
              const serverVal =
                row[primaryKey] !== undefined
                  ? row[primaryKey]
                  : row[rawH] !== undefined
                  ? row[rawH]
                  : row[rawH.toLowerCase()] !== undefined
                  ? row[rawH.toLowerCase()]
                  : row[primaryKey.toLowerCase()] || "";
              const lowerHeader = rawH.toLowerCase();

              if (idx === 0 || lowerHeader.includes("week") || lowerHeader.includes("date")) {
                return `
                  <td class="p-3 text-xs whitespace-nowrap align-top">
                    <div class="relative group inline-flex items-center gap-1.5 cursor-help">
                      <span class="font-mono font-semibold text-slate-200 underline decoration-dotted decoration-teal-600 underline-offset-4">
                        ${escapeHtml(serverVal)}
                      </span>
                      <span class="w-1.5 h-1.5 rounded-full ${isOnline ? "bg-emerald-400" : "bg-slate-600"}"></span>

                      <div class="hidden group-hover:block absolute left-0 bottom-full mb-2 z-50 w-72 bg-slate-950/95 backdrop-blur-md border border-teal-700/70 rounded-xl p-3 shadow-2xl pointer-events-none space-y-2 text-left whitespace-normal">
                        <div class="flex items-center justify-between border-b border-slate-800 pb-1.5">
                          <span class="text-[10px] font-bold uppercase tracking-wider text-teal-300">
                            ${escapeHtml(tabObj.tabName)} • Date Activity
                          </span>
                          <span class="text-[10px] font-mono text-slate-400">${escapeHtml(serverVal)}</span>
                        </div>

                        <div class="flex items-center gap-2 text-xs font-semibold ${isOnline ? "text-emerald-400" : "text-slate-300"}">
                          <span class="w-2 h-2 rounded-full ${isOnline ? "bg-emerald-400 animate-pulse" : "bg-slate-500"}"></span>
                          <span>${escapeHtml(liveStatus)}</span>
                        </div>

                        <div class="grid grid-cols-3 gap-1.5 pt-1 text-center font-mono">
                          <div class="bg-slate-900 border border-slate-800 rounded-lg p-1.5">
                            <span class="block text-[9px] text-slate-400 font-sans">${dayWorkSession ? "Date Activity" : "Activity (7d)"}</span>
                            <div class="mt-0.5 text-xs">${formatConditionalActivityBadge(dayActivityStr)}</div>
                          </div>
                          <div class="bg-slate-900 border border-slate-800 rounded-lg p-1.5">
                            <span class="block text-[9px] text-slate-400 font-sans">${dayWorkSession ? "Tracked" : "Avg Hrs"}</span>
                            <strong class="text-xs text-slate-200">${escapeHtml(dayTrackedStr)}</strong>
                          </div>
                          <div class="bg-slate-900 border border-slate-800 rounded-lg p-1.5">
                            <span class="block text-[9px] text-slate-400 font-sans">Late (7d)</span>
                            <strong class="text-xs ${Number(liveLate) > 0 ? "text-amber-300" : "text-emerald-400"}">${escapeHtml(liveLate)}</strong>
                          </div>
                        </div>

                        <div class="text-[10px] text-slate-400 pt-0.5">
                          Focus: <span class="font-semibold ${liveFocus.toLowerCase() === "on track" ? "text-emerald-400" : "text-amber-300"}">${escapeHtml(liveFocus)}</span>
                        </div>
                      </div>
                    </div>
                  </td>
                `;
              }

              if (lowerHeader === "flag") {
                const resolvedServerFlag =
                  override && override.flag !== undefined ? override.flag : serverVal;
                const effectiveFlag = rowDraft.flagDirty ? rowDraft.flagVal : resolvedServerFlag;
                const flagStyle = getFlagSelectStyle(effectiveFlag);
                const upperVal = String(effectiveFlag || "").trim().toUpperCase();
                return `
                  <td class="p-2 align-top">
                    <select onchange="window.stageFlagEdit('${tabObj.tabName}', ${row._sheetRow}, ${exactSheetCol}, this.value, this)"
                            class="px-2 py-1.5 rounded border text-xs ${flagStyle}">
                      <option value="" ${upperVal === "" ? "selected" : ""}>-</option>
                      <option value="Green" ${upperVal === "GREEN" ? "selected" : ""}>Green</option>
                      <option value="Yellow" ${upperVal === "YELLOW" ? "selected" : ""}>Yellow</option>
                      <option value="Red" ${upperVal === "RED" ? "selected" : ""}>Red</option>
                      <option value="RL" ${upperVal === "RL" ? "selected" : ""}>RL</option>
                      <option value="EL" ${upperVal === "EL" ? "selected" : ""}>EL</option>
                    </select>
                  </td>
                `;
              }

              if (lowerHeader === "notes") {
                const resolvedServerNote =
                  override && override.notes !== undefined ? override.notes : serverVal;
                const effectiveNote = rowDraft.notesDirty ? rowDraft.notesVal : resolvedServerNote;
                const amKey = `${activeKey}_row_${row._sheetRow}`;
                const serverRedFlag =
                  override && override.amComms !== undefined
                    ? override.amComms
                    : row[redFlagKey] !== undefined
                    ? row[redFlagKey]
                    : row[rawRedFlagHeader] !== undefined
                    ? row[rawRedFlagHeader]
                    : siteAmComms[amKey] || "";

                const effectiveAmText = rowDraft.amDirty ? rowDraft.amVal : serverRedFlag;
                const isAmOpen = Boolean(expandedAmRows[amKey]);

                return `
                  <td class="p-2 min-w-[320px] align-top space-y-2">
                    <textarea id="note-box-${row._sheetRow}" rows="1"
                              oninput="window.autoResizeNote(this); window.stageNoteEdit('${tabObj.tabName}', ${row._sheetRow}, ${exactSheetCol}, this.value)"
                              placeholder="Add TL note..."
                              class="note-textarea w-full px-2.5 py-1.5 rounded-lg bg-slate-800 border ${
                                rowDraft.notesDirty ? "border-amber-500/80" : "border-slate-700"
                              } text-xs leading-relaxed text-slate-100 resize-y overflow-hidden focus:border-teal-500 focus:outline-none">${escapeHtml(effectiveNote)}</textarea>

                    <div class="flex flex-wrap items-center justify-between gap-1.5">
                      <button type="button" onclick="window.toggleAmCommsRow('${amKey}')"
                              class="text-[10px] font-bold px-2 py-0.5 rounded border transition cursor-pointer flex items-center gap-1 ${
                                effectiveAmText.trim()
                                  ? "bg-rose-950 text-rose-300 border-rose-800"
                                  : "bg-slate-950 text-slate-400 border-slate-800 hover:text-rose-300"
                              }">
                        <span>🚩</span>
                        <span>${isAmOpen ? "Hide Comms" : effectiveAmText.trim() ? "AM Comms (Logged)" : "+ AM Comms"}</span>
                      </button>
                    </div>

                    ${
                      isAmOpen
                        ? `<div class="bg-rose-950/25 border border-rose-900/60 rounded-lg p-2 space-y-1">
                            <div class="text-[10px] font-bold text-rose-300 uppercase">🚩 AM Red Flag Comms (Syncs to Column G)</div>
                            <textarea id="am-comms-box-${row._sheetRow}" rows="2"
                                      oninput="window.stageAmCommsEdit('${tabObj.tabName}', ${row._sheetRow}, ${redFlagCol}, '${amKey}', this.value)"
                                      placeholder="Log client escalations or AM follow-ups (pushes to Col G)..."
                                      class="w-full bg-slate-950 border ${
                                        rowDraft.amDirty ? "border-amber-500/80" : "border-rose-900/70"
                                      } rounded p-1.5 text-xs text-rose-100 focus:outline-none">${escapeHtml(effectiveAmText)}</textarea>
                          </div>`
                        : ""
                    }
                  </td>
                `;
              }

              return `<td class="p-3 text-xs whitespace-nowrap align-top">${escapeHtml(serverVal)}</td>`;
            })
            .join("");

          return `<tr class="border-t border-slate-800 ${rowIsDirty ? "bg-amber-950/15" : "hover:bg-slate-800/40"}">${cells}</tr>`;
        })
        .join("")
    : `<tr><td colspan="${visibleColumnIndices.length || 1}" class="p-6 text-center text-slate-400 text-xs">No log rows match the selected date range.</td></tr>`;

  const bottomSaveBarHtml = `
    <div class="flex items-center justify-end px-4 py-3 bg-slate-900/95 border-t border-slate-800">
      <button id="bottom-save-logs-btn" type="button" onclick="window.saveAllLogDrafts()"
              class="px-3.5 py-1.5 rounded-lg bg-teal-700/80 hover:bg-teal-600 text-white font-semibold text-xs border border-teal-600/60 transition cursor-pointer">
        💾 Save Log Changes
      </button>
    </div>
  `;

  container.innerHTML = `${filterBarHtml}<table class="w-full border-collapse">${thead}<tbody>${tbody}</tbody></table>${bottomSaveBarHtml}`;
  container.querySelectorAll(".note-textarea").forEach((ta) => window.autoResizeNote(ta));
  updateLogSaveButtonsUI();
}

window.toggleAmCommsRow = (amKey) => {
  expandedAmRows[amKey] = !expandedAmRows[amKey];
  withFocusPreserved(() => renderActiveTab());
};

// ============================================================================
// SERVERLESS CLIQ 1:1 DM BATCH SUMMARIZER (BACKGROUND MODE + READY PROMPT)
// ============================================================================
const DM_MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];
const DM_SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DM_MONTH_MAP = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
};

let dmRoster = [];
let dmIsRunning = false;
let dmCancelRequested = false;
let dmPreviewItems = [];
let dmPreviewPage = 1;
let dmPreviewShowAll = false;
const DM_PAGE_SIZE = 10;

function syncDmAutoDailyToggleUI() {
  const toggleEl = document.getElementById("dm-auto-daily-toggle");
  const statusEl = document.getElementById("dm-auto-daily-status");
  const enabled = siteDmAutoCheckCfg && siteDmAutoCheckCfg.enabled === true;

  if (toggleEl) toggleEl.checked = enabled;
  if (statusEl) {
    if (enabled) {
      const lastIso = siteDmAutoCheckCfg.lastCheckedDateIso || "";
      statusEl.textContent = lastIso ? `Active • Last checked: ${lastIso}` : "Active • Armed for daily check";
      statusEl.className = "text-[10px] font-mono text-emerald-300";
    } else {
      statusEl.textContent = "Off";
      statusEl.className = "text-[10px] font-mono text-slate-400";
    }
  }
}

function setDmDatePreset(preset) {
  const fromEl = document.getElementById("dm-from-date");
  const toEl = document.getElementById("dm-to-date");
  if (!fromEl || !toEl) return;

  const today = new Date();
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  const yestIso = toLocalIsoDate(yest);

  if (preset === "yesterday") {
    fromEl.value = yestIso;
    toEl.value = yestIso;
    return;
  }

  const days = Number(preset) || 3;
  const start = new Date();
  start.setDate(yest.getDate() - (days - 1));
  fromEl.value = toLocalIsoDate(start);
  toEl.value = yestIso;
}

function updateDmTriggerButtonUI(stateText = "", isReady = false) {
  const btn = document.getElementById("open-cliq-dm-batch-btn");
  if (!btn) return;

  if (isReady && dmPreviewItems.length > 0) {
    btn.className =
      "px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold shadow-lg ring-2 ring-emerald-400/60 flex items-center gap-1.5 cursor-pointer animate-pulse";
    btn.innerHTML = `<span>✅ Review Ready DMs (${dmPreviewItems.length})</span>`;
  } else if (dmIsRunning) {
    btn.className =
      "px-3.5 py-1.5 rounded-lg bg-indigo-900 border border-indigo-500 text-indigo-200 text-xs font-bold shadow flex items-center gap-1.5 cursor-pointer";
    btn.innerHTML = `<span>⏳ ${escapeHtml(stateText || "Syncing DMs...")}</span>`;
  } else {
    btn.className =
      "px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold shadow flex items-center gap-1.5 cursor-pointer transition";
    btn.innerHTML = `<span>💬 Sync Cliq 1:1 DMs</span>`;
  }
}

function showDmReadyBanner(count) {
  let banner = document.getElementById("dm-ready-prompt-banner");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "dm-ready-prompt-banner";
    banner.className =
      "fixed bottom-5 right-5 z-[85] bg-slate-900 border-2 border-emerald-500 text-slate-100 px-4 py-3 rounded-2xl shadow-2xl flex items-center gap-3 text-xs max-w-md";
    document.body.appendChild(banner);
  }

  banner.innerHTML = `
    <div class="flex-1">
      <div class="font-bold text-emerald-300">✅ Cliq 1:1 DM Summaries Ready!</div>
      <div class="text-[11px] text-slate-300 mt-0.5">${count} update(s) prepared and waiting for your review.</div>
    </div>
    <button type="button" id="dm-banner-review-btn"
            class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold cursor-pointer shrink-0">
      Review Now
    </button>
    <button type="button" id="dm-banner-dismiss-btn"
            class="text-slate-400 hover:text-white px-1 cursor-pointer">
      ✕
    </button>
  `;
  banner.classList.remove("hidden");

  document.getElementById("dm-banner-review-btn")?.addEventListener("click", () => {
    banner.classList.add("hidden");
    dmPreviewPage = 1;
    dmPreviewShowAll = false;
    renderDmPreviewPage();
    showDmModalStep("preview");
    document.getElementById("cliq-dm-modal")?.classList.remove("hidden");
  });

  document.getElementById("dm-banner-dismiss-btn")?.addEventListener("click", () => {
    banner.classList.add("hidden");
  });
}

function formatDmLongDate(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  return `${parseInt(m[3], 10)} ${DM_MONTH_NAMES[parseInt(m[2], 10) - 1] || m[2]} ${m[1]}`;
}

function formatDmShortDate(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  return `${parseInt(m[3], 10)} ${DM_SHORT_MONTHS[parseInt(m[2], 10) - 1] || m[2]} ${m[1]}`;
}

function parseDmFlexibleDateIso(rawStr) {
  const s = String(rawStr || "").replace(/[*_`#]/g, "").trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  const noWeekday = s.replace(/^[A-Za-z]+,\s*/, "").trim();
  const dmy = noWeekday.match(/^(\d{1,2})\s+([A-Za-z]+)(?:,?\s*(\d{2,4}))?$/);
  if (dmy) {
    const day = parseInt(dmy[1], 10);
    const mon = DM_MONTH_MAP[dmy[2].toLowerCase()];
    let yr = dmy[3] ? parseInt(dmy[3], 10) : new Date().getFullYear();
    if (yr < 100) yr += 2000;
    if (mon && day >= 1 && day <= 31) {
      return `${yr}-${String(mon).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }

  const mdy = noWeekday.match(/^([A-Za-z]+)\s+(\d{1,2})(?:,?\s*(\d{2,4}))?$/);
  if (mdy) {
    const mon = DM_MONTH_MAP[mdy[1].toLowerCase()];
    const day = parseInt(mdy[2], 10);
    let yr = mdy[3] ? parseInt(mdy[3], 10) : new Date().getFullYear();
    if (yr < 100) yr += 2000;
    if (mon && day >= 1 && day <= 31) {
      return `${yr}-${String(mon).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }

  return parseRowDateToIso(noWeekday);
}

function extractChidFromVaProfile(profile) {
  const raw = String((profile && profile.cliqUrl) || "").trim();
  if (!raw) return "";
  const m = raw.match(/\/chats\/([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  if (/^\d{10,}$/.test(raw)) return raw;
  return "";
}

function formatDmPronounSpec(gender) {
  const g = String(gender || "").trim().toLowerCase();
  if (g === "female") return "Female (use she/her pronouns)";
  if (g === "male") return "Male (use he/him pronouns)";
  if (g === "neutral") return "Neutral (use they/them pronouns)";
  return "Unspecified (use the VA's name naturally)";
}

function buildDmRoster() {
  const list = [];
  Object.entries(selectedTabData).forEach(([tabKey, tabObj]) => {
    if (!tabObj) return;
    const profile = siteProfiles[tabKey] || {};
    if (profile.active === false) return;

    const headers = tabObj.headers || [];
    const cleanHeaders = tabObj.cleanHeaders || [];
    const colIndices = tabObj.colIndices || [];
    const dateIdx = headers.findIndex((h, idx) => idx === 0 || /week|date/i.test(h));
    const dateKey = dateIdx !== -1 ? cleanHeaders[dateIdx] : cleanHeaders[0] || "Date";
    const notesIdx = headers.findIndex((h) => h.toLowerCase() === "notes");
    const notesKey = notesIdx !== -1 ? cleanHeaders[notesIdx] : "Notes";
    const notesCol = notesIdx !== -1 ? colIndices[notesIdx] : 0;

    list.push({
      tabKey,
      tabName: tabObj.tabName || tabKey,
      fullName: resolveFullVaName(tabObj),
      gender: String(profile.gender || "").trim(),
      chid: extractChidFromVaProfile(profile),
      notesKey,
      notesCol,
      dateKey,
      rows: Array.isArray(tabObj.rows) ? tabObj.rows : []
    });
  });
  list.sort((a, b) => a.fullName.localeCompare(b.fullName));
  dmRoster = list;
  return list;
}

function renderDmChecklist() {
  const container = document.getElementById("dm-va-checklist");
  if (!container) return;
  buildDmRoster();

  if (!dmRoster.length) {
    container.innerHTML = `<p class="text-slate-400 col-span-full text-center py-4">No active VA tabs loaded.</p>`;
    return;
  }

  container.innerHTML = dmRoster
    .map((va, idx) => {
      const hasChat = Boolean(va.chid);
      return `
        <label class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 ${
          hasChat ? "cursor-pointer hover:border-indigo-700" : "opacity-55 cursor-not-allowed"
        }">
          <span class="flex items-center gap-2 truncate">
            <input type="checkbox" class="dm-va-cb accent-indigo-500" data-idx="${idx}" ${hasChat ? "checked" : "disabled"} />
            <span class="font-semibold text-slate-100 truncate">${escapeHtml(va.fullName)}</span>
          </span>
          <span class="text-[9px] px-1.5 py-0.5 rounded-full font-mono ${
            hasChat
              ? "bg-emerald-950 text-emerald-300 border border-emerald-800"
              : "bg-rose-950 text-rose-300 border border-rose-800"
          }">
            ${hasChat ? "Linked" : "No DM"}
          </span>
        </label>
      `;
    })
    .join("");
}

async function autoLinkCliqDmsFromApi() {
  const statusBox = document.getElementById("dm-status-box");
  if (statusBox) statusBox.textContent = "⏳ Querying Zoho Cliq 1:1 chats to auto-link missing VAs...";

  const resp = await fetch("/api/cliq?action=list_dm_chats");
  const data = await resp.json();
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }

  const chats = Array.isArray(data.chats) ? data.chats : [];
  const chatMap = new Map();
  chats.forEach((c) => {
    const cleanName = String(c.name || "").trim().toLowerCase().replace(/\s+/g, " ");
    if (cleanName && c.chid) chatMap.set(cleanName, c.chid);
  });

  buildDmRoster();
  let newlyLinked = 0;

  for (const va of dmRoster) {
    if (va.chid) continue;
    const cleanFull = va.fullName.toLowerCase().replace(/\s+/g, " ");
    const cleanTab = va.tabName.toLowerCase().replace(/\s+/g, " ");
    let matchedChid = chatMap.get(cleanFull) || chatMap.get(cleanTab) || "";

    if (!matchedChid) {
      const firstTwo = cleanFull.split(" ").slice(0, 2).join(" ");
      for (const [cName, chid] of chatMap.entries()) {
        if (firstTwo && (cName === firstTwo || cName.startsWith(firstTwo + " "))) {
          matchedChid = chid;
          break;
        }
      }
    }

    if (matchedChid) {
      const url = `https://cliq.zoho.com/company/851333875/chats/${matchedChid}`;
      if (!siteProfiles[va.tabKey]) siteProfiles[va.tabKey] = {};
      siteProfiles[va.tabKey].cliqUrl = url;
      await updateSiteData(`vaProfiles/${va.tabKey}`, { cliqUrl: url });
      newlyLinked++;
    }
  }

  renderDmChecklist();
  if (statusBox) {
    const linkedCount = dmRoster.filter((v) => v.chid).length;
    statusBox.textContent = `✓ ${linkedCount}/${dmRoster.length} active VAs linked (${newlyLinked} newly matched from Cliq).`;
  }
}

function buildDmBatchTranscript(entries, batchNum, totalBatches) {
  const header = [
    `KITSUNE VA CLIQ CONVERSATION TRANSCRIPT — BATCH ${batchNum} OF ${totalBatches}`,
    `Generated: ${new Date().toLocaleString()}`,
    `====================================================================`,
    ``
  ].join("\n");

  const body = entries
    .map(({ va, eligibleDatesObj }) => {
      const activeIsos = Object.keys(eligibleDatesObj).sort();
      const pronounSpec = formatDmPronounSpec(va.gender);
      const sections = activeIsos
        .map((iso) => `--- ${formatDmLongDate(iso)} ---\n${eligibleDatesObj[iso].join("\n")}`)
        .join("\n\n");
      return `### VA_ID: ${va.tabKey} | NAME: ${va.fullName} | GENDER/PRONOUNS: ${pronounSpec}\n${sections}`;
    })
    .join("\n\n====================================================================\n\n");

  return header + body;
}

function parseDmGeminiLines(rawText, candidateVas) {
  const lookup = new Map();
  candidateVas.forEach((va) => {
    lookup.set(va.tabKey.toLowerCase(), va.tabKey);
    lookup.set(va.tabName.toLowerCase(), va.tabKey);
    lookup.set(va.fullName.toLowerCase(), va.tabKey);
  });

  const resolveKey = (rawId) => {
    const clean = String(rawId || "").replace(/[*_`#[\]]/g, "").trim().toLowerCase();
    if (!clean) return "";
    if (lookup.has(clean)) return lookup.get(clean);
    const partial = candidateVas.find(
      (va) =>
        va.tabKey.toLowerCase() === clean ||
        va.tabName.toLowerCase() === clean ||
        va.fullName.toLowerCase().startsWith(clean)
    );
    return partial ? partial.tabKey : "";
  };

  const results = {};
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s*\-•#]+/, "").replace(/\*\*/g, "").trim())
    .filter(Boolean);

  lines.forEach((line) => {
    const piped = line.match(
      /^([^|]+?)\s*\|\s*(\d{1,2}\s+[A-Za-z]+,?\s+\d{2,4}|[A-Za-z]+\s+\d{1,2},?\s+\d{2,4})\s*[:\-–—]\s*(.+)$/
    );
    if (piped) {
      const tabKey = resolveKey(piped[1]);
      const iso = parseDmFlexibleDateIso(piped[2]);
      const summary = piped[3].trim();
      if (tabKey && iso && summary) {
        if (!results[tabKey]) results[tabKey] = {};
        results[tabKey][iso] = summary;
      }
    }
  });

  return results;
}

function resolveDmTargetSheetRow(vaItem, targetIso) {
  const rows = vaItem.rows || [];
  if (!rows.length) return null;

  const datedRows = rows
    .map((r, idx) => {
      const label = String(r[vaItem.dateKey] || r.Date || r.Week || "").trim();
      const iso = parseDmFlexibleDateIso(label);
      return iso ? { row: r, rowIndex: idx, iso, label } : null;
    })
    .filter(Boolean);

  const exact = datedRows.find((d) => d.iso === targetIso);
  if (exact) {
    return { row: exact.row, rowIndex: exact.rowIndex, sheetDateLabel: exact.label, isExactDateMatch: true };
  }

  if (datedRows.length) {
    const onOrBefore = datedRows.filter((d) => d.iso <= targetIso).sort((a, b) => b.iso.localeCompare(a.iso));
    if (onOrBefore.length) {
      const best = onOrBefore[0];
      return { row: best.row, rowIndex: best.rowIndex, sheetDateLabel: best.label, isExactDateMatch: false };
    }
    const last = datedRows[datedRows.length - 1];
    return { row: last.row, rowIndex: last.rowIndex, sheetDateLabel: last.label, isExactDateMatch: false };
  }

  const lastRow = rows[rows.length - 1];
  return {
    row: lastRow,
    rowIndex: rows.length - 1,
    sheetDateLabel: String(lastRow[vaItem.dateKey] || "Latest Row"),
    isExactDateMatch: false
  };
}

function buildDmPreviewItems(summariesByTabKey) {
  const items = [];
  dmRoster.forEach((va) => {
    const byIso = summariesByTabKey[va.tabKey] || {};
    Object.entries(byIso)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .forEach(([iso, summaryText]) => {
        if (!summaryText) return;
        const targetInfo = resolveDmTargetSheetRow(va, iso);
        if (!targetInfo) return;

        const override = getRowOverride(va.tabKey, targetInfo.row._sheetRow);
        const existingNote = String(
          override && override.notes !== undefined
            ? override.notes
            : targetInfo.row[va.notesKey] !== undefined
            ? targetInfo.row[va.notesKey]
            : targetInfo.row.Notes || ""
        ).trim();

        items.push({
          included: true,
          tabKey: va.tabKey,
          tabName: va.tabName,
          fullName: va.fullName,
          dateIso: iso,
          dateLongLabel: formatDmLongDate(iso),
          rowIndex: targetInfo.rowIndex,
          sheetRow: targetInfo.row._sheetRow,
          sheetDateLabel: targetInfo.sheetDateLabel,
          isExactDateMatch: targetInfo.isExactDateMatch,
          notesCol: va.notesCol,
          notesKey: va.notesKey,
          existingNote,
          summaryText
        });
      });
  });
  return items;
}

function showDmModalStep(stepName) {
  const cfgEl = document.getElementById("dm-step-config");
  const prevEl = document.getElementById("dm-step-preview");
  const backBtn = document.getElementById("dm-back-to-config-btn");
  const runBtn = document.getElementById("dm-run-batch-btn");
  const runBgBtn = document.getElementById("dm-run-bg-btn");
  const commitBtn = document.getElementById("dm-commit-preview-btn");

  if (stepName === "preview") {
    cfgEl.classList.add("hidden");
    prevEl.classList.remove("hidden");
    backBtn.classList.remove("hidden");
    runBtn.classList.add("hidden");
    if (runBgBtn) runBgBtn.classList.add("hidden");
    commitBtn.classList.remove("hidden");
  } else {
    prevEl.classList.add("hidden");
    cfgEl.classList.remove("hidden");
    backBtn.classList.add("hidden");
    if (!dmIsRunning) {
      runBtn.classList.remove("hidden");
      if (runBgBtn) runBgBtn.classList.remove("hidden");
    }
    commitBtn.classList.add("hidden");
  }
}

function renderDmPreviewPage() {
  const listEl = document.getElementById("dm-preview-list");
  const countEl = document.getElementById("dm-prev-selected-count");
  const pageLabelEl = document.getElementById("dm-prev-page-label");
  const prevBtn = document.getElementById("dm-prev-page-prev");
  const nextBtn = document.getElementById("dm-prev-page-next");
  const toggleAllBtn = document.getElementById("dm-prev-toggle-all");

  const total = dmPreviewItems.length;
  const totalPages = Math.max(1, Math.ceil(total / DM_PAGE_SIZE));
  if (dmPreviewPage > totalPages) dmPreviewPage = totalPages;
  if (dmPreviewPage < 1) dmPreviewPage = 1;

  const startIdx = dmPreviewShowAll ? 0 : (dmPreviewPage - 1) * DM_PAGE_SIZE;
  const endIdx = dmPreviewShowAll ? total : Math.min(total, startIdx + DM_PAGE_SIZE);

  const checkedCount = dmPreviewItems.filter((i) => i.included).length;
  countEl.textContent = `${checkedCount}/${total} selected`;
  pageLabelEl.textContent = dmPreviewShowAll
    ? `Showing all ${total}`
    : `Page ${dmPreviewPage} of ${totalPages} (${startIdx + 1}–${endIdx})`;
  prevBtn.disabled = dmPreviewShowAll || dmPreviewPage <= 1;
  nextBtn.disabled = dmPreviewShowAll || dmPreviewPage >= totalPages;
  toggleAllBtn.textContent = dmPreviewShowAll ? "Paginate (10/page)" : `Show All (${total})`;

  const slice = dmPreviewItems.slice(startIdx, endIdx);
  listEl.innerHTML = slice
    .map((it, offset) => {
      const gIdx = startIdx + offset;
      const prefix = it.isExactDateMatch
        ? `💬 [Cliq Summary]:`
        : `💬 [Cliq Summary - ${formatDmShortDate(it.dateIso)}]:`;

      return `
        <div class="bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <label class="inline-flex items-center gap-2 cursor-pointer">
              <input type="checkbox" class="dm-prev-cb accent-indigo-500" data-idx="${gIdx}" ${it.included ? "checked" : ""} />
              <span class="font-bold text-white">${escapeHtml(it.fullName)}</span>
              <span class="font-mono text-teal-300 text-[11px]">(${escapeHtml(it.dateLongLabel)})</span>
            </label>
            <span class="text-[10px] px-2 py-0.5 rounded-full font-mono ${
              it.isExactDateMatch
                ? "bg-emerald-950 text-emerald-300 border border-emerald-800"
                : "bg-amber-950 text-amber-300 border border-amber-800"
            }">
              ${it.isExactDateMatch ? `Exact Row: ${escapeHtml(it.sheetDateLabel)}` : `Closest Row: ${escapeHtml(it.sheetDateLabel)}`}
            </span>
          </div>
          <div class="text-[10px] font-mono text-slate-400">Prefix: <strong class="text-slate-200">${escapeHtml(prefix)}</strong></div>
          <textarea rows="2" data-idx="${gIdx}"
                    class="dm-prev-ta w-full bg-slate-900 border border-slate-700 rounded-lg p-2 text-xs text-slate-100 leading-relaxed">${escapeHtml(it.summaryText)}</textarea>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll(".dm-prev-cb").forEach((cb) => {
    cb.addEventListener("change", () => {
      const idx = Number(cb.getAttribute("data-idx"));
      if (dmPreviewItems[idx]) dmPreviewItems[idx].included = cb.checked;
      countEl.textContent = `${dmPreviewItems.filter((i) => i.included).length}/${dmPreviewItems.length} selected`;
    });
  });

  listEl.querySelectorAll(".dm-prev-ta").forEach((ta) => {
    ta.addEventListener("input", () => {
      const idx = Number(ta.getAttribute("data-idx"));
      if (dmPreviewItems[idx]) dmPreviewItems[idx].summaryText = ta.value;
    });
  });
}

async function scrapeDmSelectedVas(overrideParams = null) {
  const fromIso = (overrideParams && overrideParams.fromIso) || document.getElementById("dm-from-date")?.value;
  const toIso = (overrideParams && overrideParams.toIso) || document.getElementById("dm-to-date")?.value;
  const forceRerun = overrideParams ? Boolean(overrideParams.forceRerun) : Boolean(document.getElementById("dm-force-rerun")?.checked);
  const isSilentBg = Boolean(overrideParams && overrideParams.silent);
  const statusBox = document.getElementById("dm-status-box");

  if (!fromIso || !toIso || fromIso > toIso) {
    throw new Error("Select a valid From and To date range.");
  }

  let selectedVas = [];
  if (overrideParams && Array.isArray(overrideParams.vas)) {
    selectedVas = overrideParams.vas;
  } else {
    selectedVas = Array.from(document.querySelectorAll(".dm-va-cb:checked"))
      .map((cb) => dmRoster[Number(cb.getAttribute("data-idx"))])
      .filter(Boolean);
  }

  if (!selectedVas.length) {
    throw new Error("Check at least one VA.");
  }

  const histResp = await fetch(
    "https://lva-dashboards-default-rtdb.asia-southeast1.firebasedatabase.app/kitsuneDashboard/siteData/cliqSyncHistory.json"
  );
  const remoteHistory = (await histResp.json()) || {};

  const readyEntries = [];
  for (let i = 0; i < selectedVas.length; i++) {
    if (dmCancelRequested) break;
    const va = selectedVas[i];
    const progressLabel = isSilentBg
      ? `Auto-checking DMs (${i + 1}/${selectedVas.length})...`
      : `Syncing DMs (${i + 1}/${selectedVas.length})...`;
    if (statusBox) {
      statusBox.textContent = `Step 1/2 [${i + 1}/${selectedVas.length}] Pulling ${va.tabName}'s 1:1 Cliq messages... (Safe to minimize — runs in background)`;
    }
    updateDmTriggerButtonUI(progressLabel, false);

    const resp = await fetch(
      `/api/cliq?action=dm_messages&chid=${encodeURIComponent(va.chid)}&from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&vaName=${encodeURIComponent(va.fullName)}`
    );
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || `Failed fetching DMs for ${va.tabName}`);
    }

    const vaHist = remoteHistory[va.tabKey] || {};
    const eligibleDatesObj = {};
    Object.entries(data.messagesByDate || {}).forEach(([iso, lines]) => {
      if (!lines || !lines.length) return;
      if (!forceRerun && vaHist[iso]) return;
      eligibleDatesObj[iso] = lines;
    });

    if (Object.keys(eligibleDatesObj).length > 0) {
      readyEntries.push({ va, eligibleDatesObj });
    }

    // Relaxed background pacing (1.1s) so Zoho API burst limits are never triggered
    if (i < selectedVas.length - 1) {
      await new Promise((r) => setTimeout(r, 1100));
    }
  }

  const batchCount = Math.min(3, readyEntries.length || 1);
  const chunkSize = Math.ceil(readyEntries.length / batchCount);
  const batches = [];
  for (let i = 0; i < readyEntries.length; i += chunkSize) {
    batches.push(readyEntries.slice(i, i + chunkSize));
  }

  return { readyEntries, batches };
}

async function executeDmBackgroundSync({ minimizeFirst = false, silentAuto = false, overrideParams = null } = {}) {
  if (dmIsRunning) return;
  dmIsRunning = true;
  dmCancelRequested = false;

  const runBtn = document.getElementById("dm-run-batch-btn");
  const runBgBtn = document.getElementById("dm-run-bg-btn");
  const minBgBtn = document.getElementById("dm-minimize-bg-btn");
  const stopBtn = document.getElementById("dm-stop-batch-btn");
  const statusBox = document.getElementById("dm-status-box");
  const modal = document.getElementById("cliq-dm-modal");

  if (runBtn) runBtn.classList.add("hidden");
  if (runBgBtn) runBgBtn.classList.add("hidden");
  if (minBgBtn) minBgBtn.classList.remove("hidden");
  if (stopBtn) stopBtn.classList.remove("hidden");

  if (minimizeFirst && modal) {
    modal.classList.add("hidden");
    showToast("⏳ Running Cliq DM sync in background — you'll be prompted when ready!");
  }

  updateDmTriggerButtonUI(silentAuto ? "Auto-checking DMs..." : "Starting DM Sync...", false);

  try {
    const { readyEntries, batches } = await scrapeDmSelectedVas(overrideParams);
    if (!readyEntries.length) {
      if (statusBox) {
        statusBox.textContent = "✓ Done — no new unsummarized conversations found in this date range.";
      }
      updateDmTriggerButtonUI("", false);
      if (!silentAuto) {
        showToast("✓ No new unsummarized Cliq DMs found for that range.");
      }
      return;
    }

    const merged = {};
    for (let i = 0; i < batches.length; i++) {
      if (dmCancelRequested) break;
      const batchEntries = batches[i];
      const stepLabel = `Summarizing (${i + 1}/${batches.length})...`;
      if (statusBox) {
        statusBox.textContent = `Step 2/2 [Batch ${i + 1}/${batches.length}] Summarizing ${batchEntries.length} VA(s) via Gemini API...`;
      }
      updateDmTriggerButtonUI(stepLabel, false);

      const transcript = buildDmBatchTranscript(batchEntries, i + 1, batches.length);
      const resp = await fetch("/api/cliq", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "summarize_dm_batch",
          transcript
        })
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || `Batch ${i + 1} summarization failed`);
      }

      const parsed = parseDmGeminiLines(
        data.text,
        batchEntries.map((b) => b.va)
      );
      Object.entries(parsed).forEach(([tabKey, datesMap]) => {
        merged[tabKey] = { ...(merged[tabKey] || {}), ...datesMap };
      });
    }

    const items = buildDmPreviewItems(merged);
    if (!items.length) {
      if (statusBox) statusBox.textContent = "⚠️ No formatted summary lines returned.";
      updateDmTriggerButtonUI("", false);
      return;
    }

    dmPreviewItems = items;
    dmPreviewPage = 1;
    dmPreviewShowAll = false;
    if (statusBox) statusBox.textContent = `✓ Ready to preview ${items.length} update(s).`;

    const isModalStillOpen = modal && !modal.classList.contains("hidden");
    if (isModalStillOpen) {
      renderDmPreviewPage();
      showDmModalStep("preview");
      updateDmTriggerButtonUI("", true);
    } else {
      updateDmTriggerButtonUI("", true);
      showDmReadyBanner(items.length);
    }
  } catch (err) {
    if (statusBox) statusBox.textContent = `⚠️ ${err.message}`;
    updateDmTriggerButtonUI("", false);
    if (!silentAuto) {
      showToast(`⚠️ DM Sync error: ${err.message}`);
    }
  } finally {
    dmIsRunning = false;
    if (minBgBtn) minBgBtn.classList.add("hidden");
    if (stopBtn) stopBtn.classList.add("hidden");
    if (runBtn) runBtn.classList.remove("hidden");
    if (runBgBtn) runBgBtn.classList.remove("hidden");
  }
}

async function maybeTriggerAutoDailyYesterdayDmCheck() {
  if (hasTriggeredAutoDailyDmCheck || dmIsRunning) return;
  if (!siteDmAutoCheckCfg || siteDmAutoCheckCfg.enabled !== true) return;

  const roster = buildDmRoster().filter((v) => v.chid);
  if (!roster.length) return;

  const today = new Date();
  const todayIso = toLocalIsoDate(today);
  if (siteDmAutoCheckCfg.lastCheckedDateIso === todayIso) {
    hasTriggeredAutoDailyDmCheck = true;
    return;
  }

  hasTriggeredAutoDailyDmCheck = true;
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  const yestIso = toLocalIsoDate(yest);

  try {
    await updateSiteData("cliqDmAutoCheck", {
      enabled: true,
      lastCheckedDateIso: todayIso,
      lastCheckedAt: Date.now()
    });
  } catch (_) {}

  setTimeout(() => {
    if (!dmIsRunning && dmPreviewItems.length === 0) {
      executeDmBackgroundSync({
        minimizeFirst: false,
        silentAuto: true,
        overrideParams: {
          fromIso: yestIso,
          toIso: yestIso,
          forceRerun: false,
          silent: true,
          vas: roster
        }
      });
    }
  }, 2500);
}

async function commitDmPreviewItems() {
  const approved = dmPreviewItems.filter((it) => it.included && String(it.summaryText || "").trim());
  if (!approved.length) {
    showToast("⚠️ No items checked to append.");
    return;
  }

  const commitBtn = document.getElementById("dm-commit-preview-btn");
  commitBtn.disabled = true;
  commitBtn.textContent = "⏳ Appending to Sheet & Dossiers...";

  try {
    const byCell = new Map();
    approved.forEach((it) => {
      const key = `${it.tabKey}__row_${it.sheetRow}`;
      if (!byCell.has(key)) {
        byCell.set(key, {
          ...it,
          blocks: [],
          subItems: []
        });
      }
      const bucket = byCell.get(key);
      const line = it.isExactDateMatch
        ? `💬 [Cliq Summary]: ${it.summaryText.trim()}`
        : `💬 [Cliq Summary - ${formatDmShortDate(it.dateIso)}]: ${it.summaryText.trim()}`;
      bucket.blocks.push(line);
      bucket.subItems.push(it);
    });

    for (const bucket of byCell.values()) {
      const override = getRowOverride(bucket.tabKey, bucket.sheetRow);
      const latestNote = String(
        override && override.notes !== undefined ? override.notes : bucket.existingNote || ""
      ).trim();

      const newBlocks = bucket.blocks.filter((b) => !latestNote.includes(b));
      if (!newBlocks.length) continue;

      const combinedNote = latestNote ? `${latestNote}\n\n${newBlocks.join("\n")}` : newBlocks.join("\n");

      const tabObj = selectedTabData[bucket.tabKey];
      if (tabObj && Array.isArray(tabObj.rows)) {
        const targetRow = tabObj.rows.find((r) => r._sheetRow === bucket.sheetRow);
        if (targetRow) {
          if (bucket.notesKey) targetRow[bucket.notesKey] = combinedNote;
          targetRow.Notes = combinedNote;
          targetRow.notes = combinedNote;
        }
      }

      if (!siteRowOverrides[bucket.tabKey]) siteRowOverrides[bucket.tabKey] = {};
      siteRowOverrides[bucket.tabKey][`row_${bucket.sheetRow}`] = {
        ...(siteRowOverrides[bucket.tabKey][`row_${bucket.sheetRow}`] || {}),
        notes: combinedNote,
        updatedAt: Date.now()
      };

      const historyPatch = {};
      const nowIso = new Date().toISOString();
      bucket.subItems.forEach((si) => {
        historyPatch[si.dateIso] = nowIso;
      });

      const tasks = [
        updateSiteData(`rowOverrides/${bucket.tabKey}/row_${bucket.sheetRow}`, {
          notes: combinedNote,
          updatedAt: Date.now()
        }),
        updateSiteData(`cliqSyncHistory/${bucket.tabKey}`, historyPatch)
      ];

      if (bucket.notesCol) {
        tasks.push(
          updateSheetCell({
            tabName: bucket.tabName,
            sheetRow: bucket.sheetRow,
            colIndex: bucket.notesCol,
            value: combinedNote
          })
        );
      }

      await Promise.all(tasks);
    }

    dmPreviewItems = [];
    updateDmTriggerButtonUI("", false);
    document.getElementById("dm-ready-prompt-banner")?.classList.add("hidden");
    document.getElementById("cliq-dm-modal").classList.add("hidden");
    populateVaPills();
    renderAll();
    showToast(`✓ Appended ${approved.length} Cliq DM summary(s) to Google Sheets & VA Dossiers!`);
  } catch (err) {
    showToast(`⚠️ Error appending DM summaries: ${err.message}`);
  } finally {
    commitBtn.disabled = false;
    commitBtn.textContent = "✅ Proceed & Append Selected";
  }
}

// Wire up DM Modal UI buttons
const openCliqDmBtn = document.getElementById("open-cliq-dm-batch-btn");
if (openCliqDmBtn) {
  openCliqDmBtn.addEventListener("click", () => {
    const modal = document.getElementById("cliq-dm-modal");

    // If background summaries are already prepared and waiting, jump straight to Preview!
    if (!dmIsRunning && dmPreviewItems.length > 0) {
      document.getElementById("dm-ready-prompt-banner")?.classList.add("hidden");
      dmPreviewPage = 1;
      dmPreviewShowAll = false;
      renderDmPreviewPage();
      showDmModalStep("preview");
      modal.classList.remove("hidden");
      return;
    }

    const fromEl = document.getElementById("dm-from-date");
    const toEl = document.getElementById("dm-to-date");
    if (fromEl && !fromEl.value && toEl && !toEl.value) {
      setDmDatePreset("yesterday");
    }

    syncDmAutoDailyToggleUI();
    if (!dmIsRunning) {
      renderDmChecklist();
      showDmModalStep("config");
    }
    modal.classList.remove("hidden");
  });
}

document.getElementById("dm-preset-yesterday")?.addEventListener("click", () => setDmDatePreset("yesterday"));
document.getElementById("dm-preset-3d")?.addEventListener("click", () => setDmDatePreset(3));
document.getElementById("dm-preset-7d")?.addEventListener("click", () => setDmDatePreset(7));

document.getElementById("dm-auto-daily-toggle")?.addEventListener("change", async (e) => {
  const enabled = Boolean(e.target.checked);
  siteDmAutoCheckCfg = { ...(siteDmAutoCheckCfg || {}), enabled };
  syncDmAutoDailyToggleUI();
  await updateSiteData("cliqDmAutoCheck", {
    enabled,
    updatedAt: Date.now()
  });
  showToast(
    enabled
      ? "✓ Enabled daily background check for yesterday's Cliq DMs!"
      : "Paused daily background DM check."
  );
});

document.getElementById("dm-modal-close-btn")?.addEventListener("click", () => {
  document.getElementById("cliq-dm-modal").classList.add("hidden");
  if (dmIsRunning) {
    showToast("⏳ DM sync continuing in the background — you'll be prompted when ready!");
  }
});

document.getElementById("dm-minimize-bg-btn")?.addEventListener("click", () => {
  document.getElementById("cliq-dm-modal").classList.add("hidden");
  showToast("⏳ Minimized to background — you'll be prompted as soon as summaries are ready!");
});

document.getElementById("dm-sync-links-btn")?.addEventListener("click", async () => {
  try {
    await autoLinkCliqDmsFromApi();
  } catch (err) {
    document.getElementById("dm-status-box").textContent = `⚠️ ${err.message}`;
  }
});
document.getElementById("dm-select-all-btn")?.addEventListener("click", () => {
  document.querySelectorAll(".dm-va-cb:not(:disabled)").forEach((cb) => (cb.checked = true));
});
document.getElementById("dm-select-none-btn")?.addEventListener("click", () => {
  document.querySelectorAll(".dm-va-cb").forEach((cb) => (cb.checked = false));
});
document.getElementById("dm-back-to-config-btn")?.addEventListener("click", () => showDmModalStep("config"));
document.getElementById("dm-prev-check-all")?.addEventListener("click", () => {
  dmPreviewItems.forEach((i) => (i.included = true));
  renderDmPreviewPage();
});
document.getElementById("dm-prev-uncheck-all")?.addEventListener("click", () => {
  dmPreviewItems.forEach((i) => (i.included = false));
  renderDmPreviewPage();
});
document.getElementById("dm-prev-page-prev")?.addEventListener("click", () => {
  if (dmPreviewPage > 1) {
    dmPreviewPage--;
    renderDmPreviewPage();
  }
});
document.getElementById("dm-prev-page-next")?.addEventListener("click", () => {
  const totalPages = Math.max(1, Math.ceil(dmPreviewItems.length / DM_PAGE_SIZE));
  if (dmPreviewPage < totalPages) {
    dmPreviewPage++;
    renderDmPreviewPage();
  }
});
document.getElementById("dm-prev-toggle-all")?.addEventListener("click", () => {
  dmPreviewShowAll = !dmPreviewShowAll;
  renderDmPreviewPage();
});
document.getElementById("dm-commit-preview-btn")?.addEventListener("click", commitDmPreviewItems);

document.getElementById("dm-download-txt-btn")?.addEventListener("click", async () => {
  if (dmIsRunning) return;
  dmIsRunning = true;
  dmCancelRequested = false;
  const statusBox = document.getElementById("dm-status-box");
  try {
    const { readyEntries, batches } = await scrapeDmSelectedVas();
    if (!readyEntries.length) {
      statusBox.textContent = "✓ No new unsummarized DM conversations found.";
      return;
    }
    batches.forEach((b, idx) => {
      const txt = buildDmBatchTranscript(b, idx + 1, batches.length);
      const blob = new Blob([txt], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `kitsune-cliq-batch-${idx + 1}-of-${batches.length}.txt`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }, 400);
    });
    statusBox.textContent = `📥 Downloaded ${batches.length} .txt batch file(s).`;
  } catch (err) {
    statusBox.textContent = `⚠️ ${err.message}`;
  } finally {
    dmIsRunning = false;
    updateDmTriggerButtonUI("", false);
  }
});

document.getElementById("dm-parse-paste-btn")?.addEventListener("click", () => {
  const raw = document.getElementById("dm-paste-reply-input").value.trim();
  if (!raw) return;
  buildDmRoster();
  const parsedMap = parseDmGeminiLines(raw, dmRoster);
  const items = buildDmPreviewItems(parsedMap);
  if (!items.length) {
    document.getElementById("dm-status-box").textContent = "⚠️ No matching VA_ID | Date lines found.";
    return;
  }
  dmPreviewItems = items;
  dmPreviewPage = 1;
  dmPreviewShowAll = false;
  renderDmPreviewPage();
  showDmModalStep("preview");
});

document.getElementById("dm-stop-batch-btn")?.addEventListener("click", () => {
  dmCancelRequested = true;
});

document.getElementById("dm-run-bg-btn")?.addEventListener("click", () => {
  executeDmBackgroundSync({ minimizeFirst: true, silentAuto: false });
});

document.getElementById("dm-run-batch-btn")?.addEventListener("click", () => {
  executeDmBackgroundSync({ minimizeFirst: false, silentAuto: false });
});
