import { subscribeCached, updateSheetCell, updateSiteData } from "./firebase.js";
import {
  renderTopNav,
  escapeHtml,
  formatConditionalActivityBadge,
  getHiddenVaSet
} from "./schedule.js";

renderTopNav("hubstaff");

let currentViewMode = "sessions";
let timeOffFilterMode = "approved";
let allFirebaseRows = [];
let pastedRows = [];
let isUsingManualPaste = false;
let availableDates = [];
let selectedDate = "";
let expandedRowKeys = new Set();

// Work Sessions filter & Hide/Unhide state
let hsSearchQuery = "";
let hsPresenceFilter = "all"; // "all" | "present" | "absent"
let hsStartTimeFilter = "all";
let hsActivityFilter = "all";
let showWsHidden = false;

const WS_HIDDEN_STORAGE_KEY = "kitsune_ws_hidden_members";
function getWsHiddenSet() {
  try {
    const arr = JSON.parse(localStorage.getItem(WS_HIDDEN_STORAGE_KEY) || "[]");
    return new Set(Array.isArray(arr) ? arr.map((s) => String(s).trim().toLowerCase()) : []);
  } catch (_) {
    return new Set();
  }
}
function saveWsHiddenSet(setObj) {
  try {
    localStorage.setItem(WS_HIDDEN_STORAGE_KEY, JSON.stringify([...setObj]));
  } catch (_) {}
}

// Quick Align & Logs state
let latestDashboardData = {};
let expandedAlignMemberKey = null;
let expandedWsAmRows = {};
let wsLogDrafts = {};
let isSavingWsLogs = false;
let hasDeferredWsRender = false;
let savingInlineFlagKeys = new Set();
let renderedRowsByKey = new Map();

// Cliq Room Reports state
let cliqPreviewItems = [];
let isApplyingCliqReports = false;
let isPullingCliqApi = false;

// Serverless Hubstaff API Sync & Time Off Approval state
let isSyncingHubstaffApi = false;
let hasCheckedAutoHubstaffSync = false;
let updatingTimeOffIds = new Set();
const HUBSTAFF_AUTO_SYNC_STALE_MS = 10 * 60 * 1000;

let timeOffData = null;
let kitsuneMemberNames = new Set();

// Sort & filter state for Time Off tab
let toSortCol = "start";
let toSortDir = "asc";
let toSearchQuery = "";
let toPolicySelected = "";

// Sort state for Work Sessions main table (default: Schedule)
let hsSortCol = "schedule";
let hsSortDir = "asc";

const dateSelectEl = document.getElementById("hs-date-select");
const prevDayBtn = document.getElementById("hs-prev-day-btn");
const nextDayBtn = document.getElementById("hs-next-day-btn");
const latestDayBtn = document.getElementById("hs-latest-day-btn");
const rangeBadgeEl = document.getElementById("hs-available-range-badge");
const statusEl = document.getElementById("hs-sync-status");

const hsSearchInputEl = document.getElementById("hs-search-input");
const hsPresenceFilterEl = document.getElementById("hs-presence-filter");
const hsStartTimeFilterEl = document.getElementById("hs-start-time-filter");
const hsActivityFilterEl = document.getElementById("hs-activity-filter");
const hsClearFiltersBtn = document.getElementById("hs-clear-filters-btn");
const hsToggleHiddenBtn = document.getElementById("hs-toggle-hidden-btn");
const hsUnhideAllBtn = document.getElementById("hs-unhide-all-btn");
const hsFilterCountLabel = document.getElementById("hs-filter-count-label");

const modeSessionsBtn = document.getElementById("mode-sessions-btn");
const modeTimeOffBtn = document.getElementById("mode-timeoff-btn");
const viewSessionsEl = document.getElementById("view-work-sessions");
const viewTimeOffEl = document.getElementById("view-time-off");
const toKitsuneOnlyEl = document.getElementById("to-kitsune-only");

const filterApprovedBtn = document.getElementById("to-filter-approved");
const filterSubmittedBtn = document.getElementById("to-filter-submitted");
const filterAllBtn = document.getElementById("to-filter-all");

const toSearchEl = document.getElementById("to-search-input");
const toPolicyEl = document.getElementById("to-policy-filter");

// Cliq Room Modal DOM elements
const hsPullCliqBtn = document.getElementById("hs-pull-cliq-btn");
const hsCliqRoomBadge = document.getElementById("hs-cliq-room-badge");
const cliqRoomModalEl = document.getElementById("cliq-room-modal");
const cliqModalDatePillEl = document.getElementById("cliq-modal-date-pill");
const cliqModalStatusSubEl = document.getElementById("cliq-modal-status-sub");
const cliqRefetchNowBtn = document.getElementById("cliq-refetch-now-btn");
const cliqModalCloseBtn = document.getElementById("cliq-modal-close-btn");
const cliqModalCancelBtn = document.getElementById("cliq-modal-cancel-btn");
const cliqPreviewListEl = document.getElementById("cliq-preview-list");
const cliqModalSummaryLabelEl = document.getElementById("cliq-modal-summary-label");
const cliqApplySelectedBtn = document.getElementById("cliq-apply-selected-btn");

function showWsToast(msg) {
  let toast = document.getElementById("ws-save-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "ws-save-toast";
    toast.className =
      "fixed bottom-5 right-5 z-[80] bg-slate-900 border border-teal-600 text-teal-200 px-4 py-2.5 rounded-xl text-xs font-semibold shadow-2xl";
    document.body.appendChild(toast);
  }
  toast.textContent = msg;
  toast.classList.remove("hidden");
  clearTimeout(toast._hideTimer);
  toast._hideTimer = setTimeout(() => toast.classList.add("hidden"), 4500);
}

window.autoResizeWsNote = (el) => {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = el.scrollHeight + "px";
};

// ============================================================================
// SERVERLESS HUBSTAFF SYNC & TIME OFF APPROVAL (/api/hubstaff)
// ============================================================================
async function syncHubstaffFromApi(manualTrigger = true) {
  if (isSyncingHubstaffApi) return;
  isSyncingHubstaffApi = true;

  const refreshBtn = document.getElementById("hs-refresh-btn");
  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = "⏳ Syncing...";
  }
  if (statusEl && manualTrigger) {
    statusEl.textContent = "⏳ Pulling 7-day Work Sessions & Time Off from Hubstaff API...";
  }

  try {
    const resp = await fetch("/api/hubstaff", { method: "POST" });
    const contentType = resp.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      throw new Error("Cloudflare Pages Function /api/hubstaff is not deployed yet.");
    }
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || `Hubstaff API HTTP ${resp.status}`);
    }

    if (manualTrigger) {
      const toInfo = data.timeOff || {};
      const toSuffix = toInfo.warning
        ? ` • Time Off warning: ${toInfo.warning}`
        : typeof toInfo.submitted === "number"
        ? ` • ${toInfo.submitted} pending & ${toInfo.approved} approved time off`
        : "";
      showWsToast(
        `✓ Synced ${data.sessionRowCount || 0} Hubstaff session rows (${data.dateRangeLabel || "Last 7 Days"})${toSuffix}!`
      );
    }
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = `⚠️ Hubstaff Sync: ${err.message}`;
    }
    if (manualTrigger) {
      showWsToast(`⚠️ Hubstaff Sync error: ${err.message}`);
    }
  } finally {
    isSyncingHubstaffApi = false;
    if (refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.textContent = "🔄 Sync Hubstaff";
    }
  }
}

window.handleTimeOffAction = async (requestId, newStatus, memberName = "") => {
  const cleanId = String(requestId || "").trim();
  const targetStatus = String(newStatus || "").trim().toLowerCase();
  if (!cleanId || !["approved", "denied", "canceled"].includes(targetStatus)) return;
  if (updatingTimeOffIds.has(cleanId)) return;

  const actionLabel =
    targetStatus === "approved"
      ? "Approve"
      : targetStatus === "denied"
      ? "Deny"
      : "Cancel";
  const who = memberName ? ` for ${memberName}` : "";
  if (!window.confirm(`${actionLabel} this Hubstaff time-off request${who}?`)) {
    return;
  }

  updatingTimeOffIds.add(cleanId);
  renderTimeOffTable();
  showWsToast(`⏳ Sending ${actionLabel} request to Hubstaff...`);

  try {
    const resp = await fetch("/api/hubstaff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "update_time_off",
        requestId: cleanId,
        status: targetStatus
      })
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || `Hubstaff API returned HTTP ${resp.status}`);
    }

    showWsToast(
      `✓ Time-off request${who} ${targetStatus} in Hubstaff & synced to dashboard!`
    );
  } catch (err) {
    showWsToast(`⚠️ Could not ${targetStatus} request: ${err.message}`);
  } finally {
    updatingTimeOffIds.delete(cleanId);
    renderTimeOffTable();
  }
};

// ============================================================================
// RUNNING MON–FRI WEEK HOURS CALCULATOR (ANCHORED TO SELECTED SESSION DATE)
// ============================================================================
function getMonToFriRunningWindow(sessionDateStr) {
  const anchorIso = parseFlexibleDateToIso(sessionDateStr);
  if (!anchorIso) return null;

  const anchorDate = new Date(`${anchorIso}T00:00:00`);
  if (isNaN(anchorDate.getTime())) return null;

  const dow = anchorDate.getDay();
  const diffFromMon = dow === 0 ? 6 : dow - 1;

  const monday = new Date(anchorDate);
  monday.setDate(anchorDate.getDate() - diffFromMon);

  const friday = new Date(monday);
  friday.setDate(monday.getDate() + 4);

  const monIso = toLocalIsoDate(monday);
  const friIso = toLocalIsoDate(friday);
  const endIso = anchorIso < friIso ? anchorIso : friIso;

  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const endDayLabel = dow === 0 || dow === 6 ? "Fri" : dayNames[dow];

  return {
    monIso,
    endIso,
    rangeLabel: monIso === endIso ? "Mon" : `Mon–${endDayLabel}`
  };
}

function formatSecondsAsHoursMins(totalSec) {
  const s = Math.max(0, Math.round(Number(totalSec) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  return `${hrs}:${String(mins).padStart(2, "0")}`;
}

function computeMemberWeekRunningHours(memberName, tabKey, tabObj) {
  const win = getMonToFriRunningWindow(selectedDate);
  if (!win) return { formatted: "—", rangeLabel: "Mon–Fri", totalSeconds: 0 };

  const secByDateIso = new Map();

  if (tabObj && Array.isArray(tabObj.rows)) {
    const headers = tabObj.headers || [];
    const cleanHeaders = tabObj.cleanHeaders || [];
    const dateIdx = headers.findIndex((h, idx) => idx === 0 || /week|date/i.test(h));
    const dateKey = dateIdx !== -1 ? cleanHeaders[dateIdx] : cleanHeaders[0] || "Date";
    const hrsIdx = headers.findIndex((h) => /hours/i.test(h));
    const hrsKey = hrsIdx !== -1 ? cleanHeaders[hrsIdx] : "";
    const rawHrsHeader = hrsIdx !== -1 ? headers[hrsIdx] : "Hours";

    tabObj.rows.forEach((row) => {
      const iso = parseFlexibleDateToIso(row[dateKey] || row.Date || row.Week);
      if (!iso || iso < win.monIso || iso > win.endIso) return;

      const rawVal =
        hrsKey && row[hrsKey] !== undefined
          ? row[hrsKey]
          : row[rawHrsHeader] !== undefined
          ? row[rawHrsHeader]
          : row[rawHrsHeader.toLowerCase()] || row["hours"] || "";

      const sec = parseDurationToSeconds(rawVal);
      if (sec > 0) secByDateIso.set(iso, sec);
    });
  }

  const clean = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const mClean = clean(memberName);
  const fnClean = clean((tabObj && tabObj.fullName) || "");
  const tnClean = clean((tabObj && tabObj.tabName) || "");
  const firstTwo = (fnClean || mClean).split(" ").slice(0, 2).join(" ");

  const baseRows = isUsingManualPaste ? pastedRows : allFirebaseRows;
  baseRows.forEach((hr) => {
    const iso = parseFlexibleDateToIso(hr.date);
    if (!iso || iso < win.monIso || iso > win.endIso) return;

    const hMember = clean(hr.member);
    const isMatch =
      (mClean && hMember === mClean) ||
      (fnClean && hMember === fnClean) ||
      (tnClean && hMember === tnClean) ||
      (firstTwo && firstTwo.includes(" ") && hMember.startsWith(firstTwo));

    if (!isMatch) return;
    const hSec = Number(hr.totalSeconds) || parseDurationToSeconds(hr.totalDuration);
    if (hSec > (secByDateIso.get(iso) || 0)) {
      secByDateIso.set(iso, hSec);
    }
  });

  let totalSeconds = 0;
  secByDateIso.forEach((sec) => {
    totalSeconds += sec;
  });

  return {
    formatted: formatSecondsAsHoursMins(totalSeconds),
    rangeLabel: win.rangeLabel,
    totalSeconds
  };
}

// ============================================================================
// PORTAL FIXED HOVER CARD (ESCAPES TABLE ROW STACKING & OVERFLOW CLIPPING)
// ============================================================================
function getWsHoverPopoverEl() {
  let pop = document.getElementById("ws-member-hover-popover");
  if (!pop) {
    pop = document.createElement("div");
    pop.id = "ws-member-hover-popover";
    pop.style.cssText =
      "position:fixed;z-index:99999;pointer-events:none;display:none;width:345px;";
    pop.className =
      "bg-slate-950 border border-teal-600/80 rounded-xl p-3.5 shadow-[0_20px_50px_rgba(0,0,0,0.9)] space-y-2.5 text-left whitespace-normal font-normal";
    document.body.appendChild(pop);
  }
  return pop;
}

window.showWsMemberHover = (triggerEl, rowKey) => {
  const r = renderedRowsByKey.get(rowKey);
  if (!r || !triggerEl) return;

  const pop = getWsHoverPopoverEl();
  const shiftTypeLabel = (r._sched && r._sched.shiftType) || "Full Time";
  const ov = r._overviewVa || {};
  const ovCoachingFocus = ov.coachingFocus || "On track";
  const ovActivity = ov.avgActivity || "-";
  const ovAvgHrs = ov.avgHrsPerDay || "-";
  const weekInfo = r._weekHours || { formatted: "—", rangeLabel: "Mon–Fri" };
  const rowMeta = r._flagMeta || {};
  const hasNote = Boolean(rowMeta.hasNote);
  const noteText = rowMeta.noteText || "";

  pop.innerHTML = `
    <div class="flex items-center justify-between border-b border-slate-800 pb-1.5">
      <span class="text-[11px] font-bold uppercase tracking-wider text-teal-300">${escapeHtml(r.member)}</span>
      <span class="text-[10px] font-semibold px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-200">${escapeHtml(shiftTypeLabel)}</span>
    </div>

    <div class="grid grid-cols-3 gap-1.5 pt-0.5 text-center font-mono">
      <div class="bg-slate-900 border border-slate-800 rounded-lg p-1.5">
        <span class="block text-[9px] text-slate-400 font-sans">Activity (7d)</span>
        <div class="mt-0.5 text-xs">${ovActivity !== "-" ? formatConditionalActivityBadge(ovActivity) : '<span class="text-slate-400">-</span>'}</div>
      </div>
      <div class="bg-slate-900 border border-slate-800 rounded-lg p-1.5">
        <span class="block text-[9px] text-slate-400 font-sans">Avg Hrs / Day</span>
        <strong class="text-xs text-teal-300">${escapeHtml(ovAvgHrs)}</strong>
      </div>
      <div class="bg-slate-900 border border-slate-800 rounded-lg p-1.5">
        <span class="block text-[9px] text-slate-400 font-sans">Week (${escapeHtml(weekInfo.rangeLabel)})</span>
        <strong class="text-xs text-sky-300">${escapeHtml(weekInfo.formatted)}</strong>
      </div>
    </div>

    <div class="text-[11px] flex items-center justify-between gap-2 pt-0.5">
      <span class="text-slate-400">Coaching Focus:</span>
      <span>${formatHoverCoachingFocus(ovCoachingFocus)}</span>
    </div>

    <div class="pt-1.5 border-t border-slate-800/80 text-[11px] space-y-1">
      <div class="flex items-center justify-between">
        <span class="text-slate-400 font-semibold">Shift Note (${escapeHtml(selectedDate)}):</span>
        <span class="text-[10px] font-mono ${hasNote ? "text-emerald-400" : "text-slate-500"}">
          ${hasNote ? "✓ Logged" : "None yet"}
        </span>
      </div>
      ${
        hasNote
          ? `<p class="text-[11px] text-slate-200 bg-slate-900 border border-slate-800 rounded-lg p-2 leading-snug line-clamp-4">${escapeHtml(noteText)}</p>`
          : ""
      }
    </div>
  `;

  pop.style.display = "block";
  const rect = triggerEl.getBoundingClientRect();
  const popHeight = pop.offsetHeight || 195;
  const popWidth = pop.offsetWidth || 345;

  let left = Math.min(rect.left, window.innerWidth - popWidth - 16);
  left = Math.max(12, left);

  let top = rect.top - popHeight - 8;
  if (top < 72) {
    top = rect.bottom + 8;
  }
  if (top + popHeight > window.innerHeight - 12) {
    top = Math.max(12, window.innerHeight - popHeight - 12);
  }

  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
};

window.hideWsMemberHover = () => {
  const pop = document.getElementById("ws-member-hover-popover");
  if (pop) pop.style.display = "none";
};

window.addEventListener("scroll", window.hideWsMemberHover, true);

// ============================================================================
// SERVERLESS CLIQ CHATROOM REPORTS (/api/cliq + LINE-LEVEL DELTA MERGE)
// ============================================================================
function extractCliqUserIdFromProfile(profile) {
  if (!profile) return "";
  if (profile.cliqUserId) return String(profile.cliqUserId).trim();
  const rawUrl = String(profile.cliqUrl || "").trim();
  const idMatch = rawUrl.match(/\/chats\/(\d+)/);
  return idMatch ? idMatch[1] : "";
}

function resolveTabEntryByCliqSender(senderId, senderName) {
  const selectedTabData = latestDashboardData.selectedTabData || {};
  const siteProfiles = (latestDashboardData.siteData && latestDashboardData.siteData.vaProfiles) || {};
  const cleanUid = String(senderId || "").split("_")[0].trim();

  if (cleanUid && cleanUid !== "unknown") {
    const matchedTabKey = Object.keys(selectedTabData).find((k) => {
      const p = siteProfiles[k] || {};
      const storedUid = extractCliqUserIdFromProfile(p);
      return storedUid && storedUid === cleanUid;
    });
    if (matchedTabKey && selectedTabData[matchedTabKey]) {
      return {
        tabKey: matchedTabKey,
        tabObj: selectedTabData[matchedTabKey],
        matchedBy: "uid"
      };
    }
  }

  if (senderName) {
    const byName = resolveTabEntryForMember(senderName);
    if (byName && byName.tabObj) {
      return {
        ...byName,
        matchedBy: "name"
      };
    }
  }

  return null;
}

function isCliqNoiseMessage(text) {
  const t = String(text || "").trim();
  if (!t) return true;
  if (/(\{@participants\}|@all)\s+(\{@available\}|@available)/i.test(t) && /CHECK-IN\s*\|/i.test(t)) {
    return true;
  }
  if (
    /^https?:\/\/\S+\.(gif|webp|mp4)(\?\S*)?$/i.test(t) ||
    /^https?:\/\/(media\d*\.)?(giphy\.com|tenor\.com)\/\S+$/i.test(t)
  ) {
    return true;
  }
  if (/^(clocking\s*(in|out)[,.\s!-]*)?(good\s*)?morning[.!]*$/i.test(t)) return true;
  if (/^clocking\s*(in|out)[.!]*$/i.test(t)) return true;
  return false;
}

function normalizeForVerbatimCompare(str) {
  return String(str || "")
    .replace(/\u00A0/g, " ")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim()
    .toLowerCase();
}

function normalizeLineContentForCompare(line) {
  return String(line || "")
    .replace(/\u00A0/g, " ")
    .replace(/^\[\d{1,2}:\d{2}\s*(?:AM|PM)\]\s*/i, "")
    .replace(/^[\s•\-*–—]+|^\s*\d+[.)]\s*/g, "")
    .replace(/[ \t]+/g, " ")
    .trim()
    .toLowerCase();
}

function isSectionHeaderLine(trimmedLine) {
  if (!trimmedLine) return false;
  if (/^-{3,}$/.test(trimmedLine)) return false;
  if (trimmedLine.endsWith(":") && trimmedLine.length <= 60) return true;
  if (/^(sod|sow|eod|check-?in|focus(?:es)?|sow\s+focus(?:es)?|progress|completed\s+tasks?|incomplete\s+tasks?|burning\s+issues?|bottlenecks?|blockers?|notes?)\b[:\s|-]*$/i.test(trimmedLine)) {
    return true;
  }
  return false;
}

function getExistingNoteTextForTab(tabKey) {
  const selectedTabData = latestDashboardData.selectedTabData || {};
  const tabObj = tabKey ? selectedTabData[tabKey] : null;
  if (!tabObj || !selectedDate) return "";

  const resolvedRow = resolveSheetRowForSessionDate(tabObj, selectedDate);
  const row = resolvedRow ? resolvedRow.row : null;
  if (!row) return "";

  const headers = tabObj.headers || [];
  const cleanHeaders = tabObj.cleanHeaders || [];
  const notesIdx = headers.findIndex((h) => h.toLowerCase() === "notes");
  const notesKey = notesIdx !== -1 ? cleanHeaders[notesIdx] : "";
  const rawNotesHeader = notesIdx !== -1 ? headers[notesIdx] : "Notes";
  const override = getRowOverrideForSheetRow(tabKey, row._sheetRow);

  return String(
    override && override.notes !== undefined
      ? override.notes
      : row[notesKey] !== undefined
      ? row[notesKey]
      : row[rawNotesHeader] !== undefined
      ? row[rawNotesHeader]
      : row[rawNotesHeader.toLowerCase()] || row["notes"] || ""
  ).trim();
}

function extractDeltaFromMessageSegment(rawMsgText, timePrefix, existingNoteText) {
  const cleanRaw = String(rawMsgText || "")
    .replace(/^\[\d{1,2}:\d{2}\s*(?:AM|PM)\]\s*/i, "")
    .trim();
  const fullFormatted = `${timePrefix || ""}${cleanRaw}`;

  const normExisting = normalizeForVerbatimCompare(existingNoteText);
  if (!normExisting) {
    return {
      status: "new",
      deltaFormatted: fullFormatted,
      fullFormatted,
      skippedLineCount: 0,
      addedLineCount: cleanRaw.split(/\r?\n/).filter((l) => l.trim()).length
    };
  }

  const existingLinesSet = new Set(
    normExisting
      .split("\n")
      .map((l) => normalizeLineContentForCompare(l))
      .filter((l) => l.length >= 4)
  );

  const isLineAlreadyPresent = (rawLine) => {
    const normCore = normalizeLineContentForCompare(rawLine);
    if (!normCore || normCore.length < 4) return false;
    if (existingLinesSet.has(normCore)) return true;
    if (normCore.length >= 8 && normExisting.includes(normCore)) return true;
    return false;
  };

  const normWhole = normalizeForVerbatimCompare(cleanRaw);
  if (normWhole && normExisting.includes(normWhole)) {
    return {
      status: "duplicate",
      deltaFormatted: "",
      fullFormatted,
      skippedLineCount: cleanRaw.split(/\r?\n/).filter((l) => l.trim()).length,
      addedLineCount: 0
    };
  }

  const lines = cleanRaw.split(/\r?\n/);
  const resultLines = [];
  let pendingHeader = null;
  let skippedLineCount = 0;
  let addedLineCount = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (isSectionHeaderLine(trimmed)) {
      pendingHeader = line;
      continue;
    }

    if (isLineAlreadyPresent(trimmed)) {
      skippedLineCount++;
      continue;
    }

    if (pendingHeader !== null) {
      if (resultLines.length > 0) resultLines.push("");
      resultLines.push(pendingHeader);
      pendingHeader = null;
    }
    resultLines.push(line);
    addedLineCount++;
  }

  if (addedLineCount === 0) {
    return {
      status: "duplicate",
      deltaFormatted: "",
      fullFormatted,
      skippedLineCount,
      addedLineCount: 0
    };
  }

  const deltaBody = resultLines.join("\n").trim();
  const deltaFormatted = `${timePrefix || ""}${deltaBody}`;

  return {
    status: skippedLineCount > 0 ? "partial" : "new",
    deltaFormatted,
    fullFormatted,
    skippedLineCount,
    addedLineCount
  };
}

function evaluateCliqGroupAgainstNotes(rawMessages, existingNoteText) {
  const deltaParts = [];
  const fullParts = [];
  let totalSkippedLines = 0;
  let totalAddedLines = 0;
  let duplicateMsgCount = 0;
  let partialMsgCount = 0;

  (rawMessages || []).forEach((msgObj) => {
    const res = extractDeltaFromMessageSegment(
      msgObj.rawText,
      msgObj.timePrefix || "",
      existingNoteText
    );
    fullParts.push(res.fullFormatted);
    totalSkippedLines += res.skippedLineCount;
    totalAddedLines += res.addedLineCount;

    if (res.status === "duplicate") {
      duplicateMsgCount++;
    } else if (res.status === "partial") {
      partialMsgCount++;
      deltaParts.push(res.deltaFormatted);
    } else {
      deltaParts.push(res.deltaFormatted);
    }
  });

  const allAlreadyInNotes = (rawMessages || []).length > 0 && deltaParts.length === 0;
  const hasPartialOverlap = !allAlreadyInNotes && (partialMsgCount > 0 || duplicateMsgCount > 0);
  const deltaText = deltaParts.join("\n\n---\n\n");
  const fullText = fullParts.join("\n\n---\n\n");

  return {
    allAlreadyInNotes,
    hasPartialOverlap,
    totalSkippedLines,
    totalAddedLines,
    duplicateMsgCount,
    partialMsgCount,
    deltaText,
    fullText
  };
}

function getDayCliqInboxBucket(isoDate) {
  const inboxAll = (latestDashboardData.siteData && latestDashboardData.siteData.cliqRoomInbox) || {};
  return (isoDate && inboxAll[isoDate]) || {};
}

function updateCliqRoomBadgeCount() {
  if (!hsCliqRoomBadge) return;
  const iso = parseFlexibleDateToIso(selectedDate);
  const dayBucket = getDayCliqInboxBucket(iso);
  const rawMsgs = Object.entries(dayBucket)
    .filter(([k, m]) => k !== "_lastFetchMeta" && m && !isCliqNoiseMessage(m.text))
    .map(([, m]) => m);

  if (rawMsgs.length > 0) {
    hsCliqRoomBadge.textContent = String(rawMsgs.length);
    hsCliqRoomBadge.classList.remove("hidden");
  } else {
    hsCliqRoomBadge.classList.add("hidden");
  }
}

function buildCliqPreviewItemsFromInbox(overrideDayBucket = null) {
  const iso = parseFlexibleDateToIso(selectedDate);
  const dayBucket = overrideDayBucket || getDayCliqInboxBucket(iso);
  const msgs = Object.entries(dayBucket)
    .filter(([k, m]) => k !== "_lastFetchMeta" && m && !isCliqNoiseMessage(m.text))
    .map(([msgKey, m]) => ({ msgKey, ...(m || {}) }))
    .sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));

  const grouped = new Map();
  msgs.forEach((m, idx) => {
    const resolved = resolveTabEntryByCliqSender(m.senderId, m.senderName);
    const groupKey = resolved
      ? `tab__${resolved.tabKey}`
      : m.senderId
      ? `uid__${m.senderId}`
      : `name__${m.senderName || idx}`;

    if (!grouped.has(groupKey)) {
      grouped.set(groupKey, {
        id: groupKey,
        senderId: String(m.senderId || "").split("_")[0].trim(),
        senderName: m.senderName || "Unknown Sender",
        tabKey: resolved ? resolved.tabKey : "",
        matchedBy: resolved ? resolved.matchedBy : "unmatched",
        rawMessages: [],
        msgKeys: []
      });
    }

    const bucket = grouped.get(groupKey);
    const timePrefix = m.timeStr ? `[${m.timeStr}] ` : "";
    bucket.rawMessages.push({
      rawText: String(m.text || "").trim(),
      timePrefix
    });
    bucket.msgKeys.push(m.msgKey);
  });

  return Array.from(grouped.values()).map((item) => {
    const existingNote = item.tabKey ? getExistingNoteTextForTab(item.tabKey) : "";
    const evalRes = evaluateCliqGroupAgainstNotes(item.rawMessages, existingNote);
    const mergeMode = evalRes.hasPartialOverlap ? "delta" : "full";

    return {
      ...item,
      ...evalRes,
      existingNote,
      mergeMode,
      checked: Boolean(item.tabKey) && !evalRes.allAlreadyInNotes,
      verbatimText: evalRes.allAlreadyInNotes
        ? evalRes.fullText
        : evalRes.hasPartialOverlap
        ? evalRes.deltaText
        : evalRes.fullText
    };
  });
}

async function pullCliqReportsFromApi() {
  if (isPullingCliqApi) return;

  const iso = parseFlexibleDateToIso(selectedDate);
  if (!iso) {
    showWsToast("⚠️ Select a valid Session Date first.");
    return;
  }

  isPullingCliqApi = true;
  if (cliqRefetchNowBtn) {
    cliqRefetchNowBtn.disabled = true;
    cliqRefetchNowBtn.textContent = "⏳ Fetching...";
  }
  if (cliqModalDatePillEl) cliqModalDatePillEl.textContent = selectedDate;
  if (cliqModalStatusSubEl) {
    cliqModalStatusSubEl.textContent = `⏳ Fetching messages from Zoho Cliq API for ${selectedDate}...`;
  }
  if (cliqRoomModalEl) cliqRoomModalEl.classList.remove("hidden");
  if (cliqPreviewListEl) {
    cliqPreviewListEl.innerHTML = `
      <div class="bg-slate-950 border border-indigo-700/60 rounded-xl p-8 text-center space-y-2">
        <div class="text-sm font-bold text-indigo-300 animate-pulse">⏳ Fetching Cliq Room Reports for ${escapeHtml(selectedDate)}...</div>
        <p class="text-[11px] text-slate-400">
          Querying Zoho Cliq directly via Cloudflare Pages API (<code class="font-mono">/api/cliq</code>) — works on any device with zero browser scripts.
        </p>
      </div>`;
  }

  try {
    const resp = await fetch(`/api/cliq?date=${encodeURIComponent(iso)}`);
    const contentType = resp.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      throw new Error(
        "Cloudflare Pages Function /api/cliq is not deployed yet. Push functions/api/cliq.js first."
      );
    }

    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || `API returned HTTP ${resp.status}`);
    }

    if (!latestDashboardData.siteData) latestDashboardData.siteData = {};
    if (!latestDashboardData.siteData.cliqRoomInbox) latestDashboardData.siteData.cliqRoomInbox = {};
    latestDashboardData.siteData.cliqRoomInbox[iso] = data.records || {};

    updateCliqRoomBadgeCount();

    if (cliqModalStatusSubEl) {
      cliqModalStatusSubEl.textContent =
        "Primary Match: Sender User ID (uid) • Smart Delta Merge (Extracts missing lines when partial notes exist)";
    }

    cliqPreviewItems = buildCliqPreviewItemsFromInbox(data.records || {});
    renderCliqPreviewList();
  } catch (err) {
    if (cliqModalStatusSubEl) {
      cliqModalStatusSubEl.textContent = `⚠️ ${err.message}`;
    }
    if (cliqPreviewListEl) {
      cliqPreviewListEl.innerHTML = `
        <div class="bg-rose-950/30 border border-rose-800/80 rounded-xl p-6 text-center space-y-2">
          <p class="text-rose-200 font-bold text-xs">⚠️ Could not fetch from Zoho Cliq API</p>
          <p class="text-[11px] text-rose-300/90 font-mono break-all">${escapeHtml(err.message)}</p>
        </div>`;
    }
  } finally {
    isPullingCliqApi = false;
    if (cliqRefetchNowBtn) {
      cliqRefetchNowBtn.disabled = false;
      cliqRefetchNowBtn.textContent = "🔄 Re-Pull from Cliq";
    }
  }
}

window.closeCliqRoomModal = () => {
  if (cliqRoomModalEl) cliqRoomModalEl.classList.add("hidden");
};

window.toggleCliqPreviewCheck = (idx, isChecked) => {
  if (cliqPreviewItems[idx]) {
    cliqPreviewItems[idx].checked = Boolean(isChecked);
  }
};

window.toggleCliqMergeMode = (idx) => {
  const item = cliqPreviewItems[idx];
  if (!item) return;
  if (item.mergeMode === "delta") {
    item.mergeMode = "full";
    item.verbatimText = item.fullText;
  } else {
    item.mergeMode = "delta";
    item.verbatimText = item.deltaText || item.fullText;
  }
  renderCliqPreviewList();
};

window.changeCliqPreviewVa = (idx, newTabKey) => {
  if (!cliqPreviewItems[idx]) return;
  const item = cliqPreviewItems[idx];
  item.tabKey = newTabKey;

  const existingNote = newTabKey ? getExistingNoteTextForTab(newTabKey) : "";
  const evalRes = evaluateCliqGroupAgainstNotes(item.rawMessages, existingNote);
  Object.assign(item, evalRes);
  item.existingNote = existingNote;
  item.mergeMode = evalRes.hasPartialOverlap ? "delta" : "full";
  item.checked = Boolean(newTabKey) && !evalRes.allAlreadyInNotes;
  item.verbatimText = evalRes.allAlreadyInNotes
    ? evalRes.fullText
    : evalRes.hasPartialOverlap
    ? evalRes.deltaText
    : evalRes.fullText;

  renderCliqPreviewList();
};

window.updateCliqPreviewText = (idx, newText) => {
  if (cliqPreviewItems[idx]) {
    cliqPreviewItems[idx].verbatimText = newText;
  }
};

function renderCliqPreviewList() {
  if (!cliqPreviewListEl) return;
  const selectedTabData = latestDashboardData.selectedTabData || {};
  const tabEntries = Object.entries(selectedTabData)
    .filter(([, t]) => Boolean(t))
    .sort((a, b) =>
      String(a[1].fullName || a[1].tabName || a[0]).localeCompare(
        String(b[1].fullName || b[1].tabName || b[0])
      )
    );

  if (cliqModalSummaryLabelEl) {
    const newCount = cliqPreviewItems.filter((i) => i.tabKey && !i.allAlreadyInNotes).length;
    const partialCount = cliqPreviewItems.filter((i) => i.hasPartialOverlap).length;
    const upToDateCount = cliqPreviewItems.filter((i) => i.allAlreadyInNotes).length;
    cliqModalSummaryLabelEl.textContent = `${cliqPreviewItems.length} sender(s) • ${newCount} to append (${partialCount} partial delta) • ${upToDateCount} complete in Notes`;
  }

  if (!cliqPreviewItems.length) {
    cliqPreviewListEl.innerHTML = `
      <div class="bg-slate-950 border border-slate-800 rounded-xl p-6 text-center space-y-2">
        <p class="text-slate-300 font-semibold">No Cliq room reports found for <span class="text-indigo-300 font-mono">${escapeHtml(selectedDate || "this date")}</span>.</p>
        <p class="text-[11px] text-slate-400">
          Click <strong class="text-indigo-300">🔄 Re-Pull from Cliq</strong> above to query Zoho Cliq again for this date.
        </p>
      </div>`;
    return;
  }

  cliqPreviewListEl.innerHTML = cliqPreviewItems
    .map((item, idx) => {
      const targetTab = item.tabKey ? selectedTabData[item.tabKey] : null;
      const resolvedRow = targetTab ? resolveSheetRowForSessionDate(targetTab, selectedDate) : null;
      const hasSheetRow = Boolean(resolvedRow && resolvedRow.row);

      const vaOptionsHtml =
        `<option value="">-- Select VA to Map --</option>` +
        tabEntries
          .map(([k, t]) => {
            const label = t.fullName ? `${t.fullName} (${t.tabName})` : t.tabName || k;
            return `<option value="${escapeHtml(k)}" ${k === item.tabKey ? "selected" : ""}>${escapeHtml(label)}</option>`;
          })
          .join("");

      const matchBadgeHtml =
        item.matchedBy === "uid"
          ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-emerald-950 text-emerald-300 border border-emerald-700">✓ UID Match (${escapeHtml(item.senderId)})</span>`
          : item.tabKey
          ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-sky-950 text-sky-300 border border-sky-700">Name Match${item.senderId ? ` • Will save UID ${escapeHtml(item.senderId)}` : ""}</span>`
          : `<span class="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-amber-950 text-amber-300 border border-amber-700">⚠️ Unmapped Sender${item.senderId ? ` (${escapeHtml(item.senderId)})` : ""}</span>`;

      const dedupeBadgeHtml = item.allAlreadyInNotes
        ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-slate-800 text-emerald-300 border border-emerald-700/70">✓ Already in Notes (Skipped)</span>`
        : item.hasPartialOverlap
        ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-amber-950/90 text-amber-300 border border-amber-700">✂️ Partial overlap • ${item.totalAddedLines} missing line(s), ${item.totalSkippedLines} already logged</span>`
        : "";

      const modeToggleHtml = item.hasPartialOverlap
        ? `<button type="button" onclick="window.toggleCliqMergeMode(${idx})"
                   class="px-2 py-0.5 rounded text-[10px] font-bold border transition cursor-pointer ${
                     item.mergeMode === "delta"
                       ? "bg-amber-950/80 hover:bg-amber-900 text-amber-200 border-amber-700"
                       : "bg-indigo-950/80 hover:bg-indigo-900 text-indigo-200 border-indigo-700"
                   }">
             ${item.mergeMode === "delta" ? "📄 Switch to Full Message" : "✂️ Switch to Missing Lines Only"}
           </button>`
        : "";

      const existingPreviewHtml =
        item.existingNote && (item.hasPartialOverlap || item.allAlreadyInNotes)
          ? `<details class="bg-slate-900/70 border border-slate-800 rounded-lg px-2.5 py-1.5 text-[11px]">
               <summary class="cursor-pointer text-slate-400 hover:text-slate-200 font-semibold select-none">
                 👁️ View Existing Sheet Notes for ${escapeHtml(selectedDate)} (${item.existingNote.split(/\r?\n/).length} lines)
               </summary>
               <pre class="mt-1.5 pt-1.5 border-t border-slate-800 font-mono text-[10px] text-slate-400 whitespace-pre-wrap leading-relaxed">${escapeHtml(item.existingNote)}</pre>
             </details>`
          : "";

      const rowStatusHtml = !item.tabKey
        ? `<span class="text-[11px] text-amber-300">Choose a VA from the dropdown to map</span>`
        : hasSheetRow
        ? `<span class="text-[11px] text-emerald-400 font-mono">✓ Target: ${escapeHtml(targetTab.tabName)} Row #${resolvedRow.row._sheetRow} (${escapeHtml(selectedDate)})</span>`
        : `<span class="text-[11px] text-rose-300 font-mono">⚠️ No Google Sheet row found for ${escapeHtml(selectedDate)} in ${escapeHtml(targetTab.tabName)}</span>`;

      return `
        <div class="bg-slate-950 border ${
          item.allAlreadyInNotes
            ? "border-slate-800/80 opacity-65"
            : item.checked && hasSheetRow
            ? "border-indigo-700/80"
            : "border-slate-800"
        } rounded-xl p-3.5 space-y-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
            <label class="inline-flex flex-wrap items-center gap-2 cursor-pointer">
              <input type="checkbox"
                     ${item.checked ? "checked" : ""}
                     onchange="window.toggleCliqPreviewCheck(${idx}, this.checked)"
                     class="w-4 h-4 accent-indigo-500 cursor-pointer" />
              <span class="font-bold text-white text-xs">${escapeHtml(item.senderName)}</span>
              ${matchBadgeHtml}
              ${dedupeBadgeHtml}
            </label>

            <div class="flex items-center gap-2">
              <span class="text-[10px] text-slate-400 uppercase font-bold">VA:</span>
              <select onchange="window.changeCliqPreviewVa(${idx}, this.value)"
                      class="bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none">
                ${vaOptionsHtml}
              </select>
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2">
            ${rowStatusHtml}
            ${modeToggleHtml}
          </div>

          ${existingPreviewHtml}

          <textarea rows="4"
                    oninput="window.updateCliqPreviewText(${idx}, this.value)"
                    class="w-full bg-slate-900 border border-slate-700/90 rounded-lg p-2.5 font-mono text-xs text-slate-100 leading-relaxed focus:border-indigo-500 focus:outline-none">${escapeHtml(item.verbatimText)}</textarea>
        </div>
      `;
    })
    .join("");
}

async function applySelectedCliqReports() {
  if (isApplyingCliqReports) return;

  const selectedItems = cliqPreviewItems.filter(
    (item) => item.checked && item.tabKey && String(item.verbatimText || "").trim()
  );

  if (!selectedItems.length) {
    showWsToast("⚠️ No new mapped VA reports selected to append.");
    return;
  }

  const selectedTabData = latestDashboardData.selectedTabData || {};

  isApplyingCliqReports = true;
  if (cliqApplySelectedBtn) {
    cliqApplySelectedBtn.disabled = true;
    cliqApplySelectedBtn.textContent = "⏳ Appending to Sheet & Dossiers...";
  }

  let appliedCount = 0;
  let skippedExistingCount = 0;
  let skippedMissingRow = 0;

  try {
    for (const item of selectedItems) {
      const tabObj = selectedTabData[item.tabKey];
      if (!tabObj) continue;

      const resolvedRow = resolveSheetRowForSessionDate(tabObj, selectedDate);
      const row = resolvedRow ? resolvedRow.row : null;
      if (!row || !row._sheetRow) {
        skippedMissingRow++;
        continue;
      }

      const headers = tabObj.headers || [];
      const cleanHeaders = tabObj.cleanHeaders || [];
      const colIndices = tabObj.colIndices || [];
      const notesIdx = headers.findIndex((h) => h.toLowerCase() === "notes");
      const notesKey = notesIdx !== -1 ? cleanHeaders[notesIdx] : "";
      const notesCol = notesIdx !== -1 ? colIndices[notesIdx] : 0;
      const rawNotesHeader = notesIdx !== -1 ? headers[notesIdx] : "Notes";

      if (!notesCol) {
        skippedMissingRow++;
        continue;
      }

      const override = getRowOverrideForSheetRow(item.tabKey, row._sheetRow);
      const existingNote = String(
        override && override.notes !== undefined
          ? override.notes
          : row[notesKey] !== undefined
          ? row[notesKey]
          : row[rawNotesHeader] !== undefined
          ? row[rawNotesHeader]
          : row[rawNotesHeader.toLowerCase()] || row["notes"] || ""
      ).trim();

      let finalPayloadText = String(item.verbatimText || "").trim();

      if (item.mergeMode === "delta" && existingNote) {
        const candidateSegments = finalPayloadText
          .split(/\n\n---\n\n/)
          .map((s) => s.trim())
          .filter(Boolean);

        const refinedSegments = [];
        candidateSegments.forEach((seg) => {
          const tsMatch = seg.match(/^(\[\d{1,2}:\d{2}\s*(?:AM|PM)\]\s*)/i);
          const timePrefix = tsMatch ? tsMatch[1] : "";
          const deltaRes = extractDeltaFromMessageSegment(seg, timePrefix, existingNote);
          if (deltaRes.status !== "duplicate" && deltaRes.deltaFormatted) {
            refinedSegments.push(deltaRes.deltaFormatted);
          }
        });

        if (!refinedSegments.length) {
          skippedExistingCount++;
          continue;
        }
        finalPayloadText = refinedSegments.join("\n\n---\n\n");
      }

      const formattedBlock = `📢 [Cliq Room Report]:\n${finalPayloadText}`;
      const combinedNote = existingNote
        ? `${existingNote}\n\n${formattedBlock}`
        : formattedBlock;

      if (notesKey) row[notesKey] = combinedNote;
      row["Notes"] = combinedNote;
      row["notes"] = combinedNote;

      if (!latestDashboardData.siteData) latestDashboardData.siteData = {};
      if (!latestDashboardData.siteData.rowOverrides) latestDashboardData.siteData.rowOverrides = {};
      if (!latestDashboardData.siteData.rowOverrides[item.tabKey]) {
        latestDashboardData.siteData.rowOverrides[item.tabKey] = {};
      }
      const overridePatch = {
        ...(latestDashboardData.siteData.rowOverrides[item.tabKey][`row_${row._sheetRow}`] || {}),
        notes: combinedNote,
        updatedAt: Date.now()
      };
      latestDashboardData.siteData.rowOverrides[item.tabKey][`row_${row._sheetRow}`] = overridePatch;

      const writeTasks = [
        Promise.race([
          updateSheetCell({
            tabName: tabObj.tabName,
            sheetRow: row._sheetRow,
            colIndex: notesCol,
            value: combinedNote
          }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("Sheet update timeout")), 10000))
        ]),
        updateSiteData(`rowOverrides/${item.tabKey}/row_${row._sheetRow}`, overridePatch)
      ];

      if (item.senderId && item.senderId !== "unknown") {
        if (!latestDashboardData.siteData.vaProfiles) latestDashboardData.siteData.vaProfiles = {};
        if (!latestDashboardData.siteData.vaProfiles[item.tabKey]) {
          latestDashboardData.siteData.vaProfiles[item.tabKey] = {};
        }
        latestDashboardData.siteData.vaProfiles[item.tabKey].cliqUserId = item.senderId;
        writeTasks.push(
          updateSiteData(`vaProfiles/${item.tabKey}`, { cliqUserId: item.senderId })
        );
      }

      await Promise.all(writeTasks);
      appliedCount++;
    }

    window.closeCliqRoomModal();
    renderSelectedDateView();

    if (appliedCount > 0) {
      const extras = [];
      if (skippedExistingCount > 0) extras.push(`${skippedExistingCount} already in Notes`);
      if (skippedMissingRow > 0) extras.push(`${skippedMissingRow} missing row`);
      const suffix = extras.length ? ` (${extras.join(", ")})` : "";
      showWsToast(`✓ Appended ${appliedCount} Cliq report(s) to Google Sheets & VA Dossiers!${suffix}`);
    } else if (skippedExistingCount > 0) {
      showWsToast(`✓ All ${skippedExistingCount} selected report(s) were already in Notes — nothing duplicated!`);
    } else {
      showWsToast("⚠️ No rows updated — verify the selected date has matching rows in each VA's Sheet tab.");
    }
  } catch (err) {
    showWsToast(`⚠️ Error appending Cliq reports: ${err.message}`);
  } finally {
    isApplyingCliqReports = false;
    if (cliqApplySelectedBtn) {
      cliqApplySelectedBtn.disabled = false;
      cliqApplySelectedBtn.textContent = "✅ Append Selected to Notes & Sheet";
    }
  }
}

if (hsPullCliqBtn) {
  hsPullCliqBtn.addEventListener("click", () => {
    pullCliqReportsFromApi();
  });
}
if (cliqRefetchNowBtn) {
  cliqRefetchNowBtn.addEventListener("click", () => pullCliqReportsFromApi());
}
if (cliqModalCloseBtn) {
  cliqModalCloseBtn.addEventListener("click", () => window.closeCliqRoomModal());
}
if (cliqModalCancelBtn) {
  cliqModalCancelBtn.addEventListener("click", () => window.closeCliqRoomModal());
}
if (cliqApplySelectedBtn) {
  cliqApplySelectedBtn.addEventListener("click", () => applySelectedCliqReports());
}

function isWsActivelyEditing() {
  if (isSavingWsLogs || savingInlineFlagKeys.size > 0) return true;
  const active = document.activeElement;
  if (active && ["TEXTAREA", "INPUT", "SELECT"].includes(active.tagName)) {
    if (active.closest("#hs-tbody")) return true;
  }
  return Object.values(wsLogDrafts).some(
    (d) => d && (d.notesDirty || d.flagDirty || d.amDirty)
  );
}

function withWsFocusPreserved(renderFn) {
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
    if (hasDeferredWsRender && !isWsActivelyEditing()) {
      hasDeferredWsRender = false;
      renderSelectedDateView();
    }
  }, 150);
});

// Work Sessions Filter & Hide/Unhide Listeners
if (hsSearchInputEl) {
  hsSearchInputEl.addEventListener("input", (e) => {
    hsSearchQuery = String(e.target.value || "").trim().toLowerCase();
    renderSelectedDateView();
  });
}

if (hsPresenceFilterEl) {
  hsPresenceFilterEl.addEventListener("change", (e) => {
    hsPresenceFilter = String(e.target.value || "all");
    renderSelectedDateView();
  });
}

if (hsStartTimeFilterEl) {
  hsStartTimeFilterEl.addEventListener("change", (e) => {
    hsStartTimeFilter = String(e.target.value || "all");
    renderSelectedDateView();
  });
}

if (hsActivityFilterEl) {
  hsActivityFilterEl.addEventListener("change", (e) => {
    hsActivityFilter = String(e.target.value || "all");
    renderSelectedDateView();
  });
}

if (hsClearFiltersBtn) {
  hsClearFiltersBtn.addEventListener("click", () => {
    hsSearchQuery = "";
    hsPresenceFilter = "all";
    hsStartTimeFilter = "all";
    hsActivityFilter = "all";
    if (hsSearchInputEl) hsSearchInputEl.value = "";
    if (hsPresenceFilterEl) hsPresenceFilterEl.value = "all";
    if (hsStartTimeFilterEl) hsStartTimeFilterEl.value = "all";
    if (hsActivityFilterEl) hsActivityFilterEl.value = "all";
    renderSelectedDateView();
  });
}

if (hsToggleHiddenBtn) {
  hsToggleHiddenBtn.addEventListener("click", () => {
    showWsHidden = !showWsHidden;
    renderSelectedDateView();
  });
}

if (hsUnhideAllBtn) {
  hsUnhideAllBtn.addEventListener("click", () => {
    try {
      localStorage.removeItem(WS_HIDDEN_STORAGE_KEY);
    } catch (_) {}
    showWsHidden = false;
    showWsToast("✓ Restored all hidden VAs in Work Sessions!");
    renderSelectedDateView();
  });
}

window.hideWsMember = (memberName, tabKey = "") => {
  window.hideWsMemberHover();
  const norm = String(memberName || "").trim().toLowerCase();
  const normTab = String(tabKey || "").trim().toLowerCase();
  if (!norm && !normTab) return;
  const setObj = getWsHiddenSet();
  if (norm) setObj.add(norm);
  if (normTab) setObj.add(normTab);
  saveWsHiddenSet(setObj);
  if (
    expandedAlignMemberKey &&
    (expandedAlignMemberKey.toLowerCase().endsWith(`__${norm}`) ||
      (normTab && expandedAlignMemberKey.toLowerCase().endsWith(`__${normTab}`)))
  ) {
    expandedAlignMemberKey = null;
  }
  showWsToast(`Hidden ${memberName} — click 'Show hidden' in the filter bar to restore.`);
  renderSelectedDateView();
};

window.unhideWsMember = (memberName, tabKey = "") => {
  window.hideWsMemberHover();
  const norm = String(memberName || "").trim().toLowerCase();
  const normTab = String(tabKey || "").trim().toLowerCase();
  const setObj = getWsHiddenSet();
  if (norm) setObj.delete(norm);
  if (normTab) setObj.delete(normTab);
  saveWsHiddenSet(setObj);
  if (setObj.size === 0) showWsHidden = false;
  showWsToast(`✓ Restored ${memberName} to Work Sessions!`);
  renderSelectedDateView();
};

function updateWsHiddenControlsUI(hiddenCount) {
  if (!hsToggleHiddenBtn || !hsUnhideAllBtn) return;
  if (hiddenCount > 0) {
    hsToggleHiddenBtn.classList.remove("hidden");
    hsUnhideAllBtn.classList.remove("hidden");
    hsToggleHiddenBtn.textContent = showWsHidden
      ? `Hide hidden (${hiddenCount})`
      : `Show hidden (${hiddenCount})`;
  } else {
    hsToggleHiddenBtn.classList.add("hidden");
    hsUnhideAllBtn.classList.add("hidden");
    showWsHidden = false;
  }
}

if (toSearchEl) {
  toSearchEl.addEventListener("input", (e) => {
    toSearchQuery = String(e.target.value || "").trim().toLowerCase();
    renderTimeOffTable();
  });
}

if (toPolicyEl) {
  toPolicyEl.addEventListener("change", (e) => {
    toPolicySelected = String(e.target.value || "");
    renderTimeOffTable();
  });
}

document.querySelectorAll(".to-sort-th").forEach((th) => {
  th.addEventListener("click", () => {
    const col = th.getAttribute("data-sort-col");
    if (!col) return;
    if (toSortCol === col) {
      toSortDir = toSortDir === "asc" ? "desc" : "asc";
    } else {
      toSortCol = col;
      toSortDir = "asc";
    }
    updateSortHeaderIndicators();
    renderTimeOffTable();
  });
});

document.querySelectorAll(".hs-sort-th").forEach((th) => {
  th.addEventListener("click", () => {
    const col = th.getAttribute("data-hs-sort");
    if (!col) return;
    if (hsSortCol === col) {
      hsSortDir = hsSortDir === "asc" ? "desc" : "asc";
    } else {
      hsSortCol = col;
      hsSortDir = "asc";
    }
    updateHsSortHeaderIndicators();
    renderSelectedDateView();
  });
});

function updateSortHeaderIndicators() {
  document.querySelectorAll(".to-sort-th").forEach((th) => {
    const col = th.getAttribute("data-sort-col");
    const ind = th.querySelector(".sort-ind");
    if (!ind) return;
    if (col === toSortCol) {
      ind.textContent = toSortDir === "asc" ? "▲" : "▼";
      ind.className = "sort-ind text-amber-300 ml-1 font-bold";
    } else {
      ind.textContent = "⇅";
      ind.className = "sort-ind text-slate-500 ml-1";
    }
  });
}

function updateHsSortHeaderIndicators() {
  document.querySelectorAll(".hs-sort-th").forEach((th) => {
    const col = th.getAttribute("data-hs-sort");
    const ind = th.querySelector(".hs-sort-ind");
    if (!ind) return;
    if (col === hsSortCol) {
      ind.textContent = hsSortDir === "asc" ? "▲" : "▼";
      ind.className = "hs-sort-ind text-amber-300 ml-1 font-bold";
    } else {
      ind.textContent = "⇅";
      ind.className = "hs-sort-ind text-slate-500 ml-1";
    }
  });
}

function setTimeOffFilterMode(mode) {
  timeOffFilterMode = mode;
  filterApprovedBtn.className =
    mode === "approved"
      ? "px-3 py-1 rounded-lg bg-emerald-700 text-white font-bold text-xs cursor-pointer"
      : "px-3 py-1 rounded-lg text-slate-300 hover:text-white font-semibold text-xs cursor-pointer";
  filterSubmittedBtn.className =
    mode === "submitted"
      ? "px-3 py-1 rounded-lg bg-amber-700 text-white font-bold text-xs cursor-pointer"
      : "px-3 py-1 rounded-lg text-slate-300 hover:text-white font-semibold text-xs cursor-pointer";
  filterAllBtn.className =
    mode === "all"
      ? "px-3 py-1 rounded-lg bg-teal-700 text-white font-bold text-xs cursor-pointer"
      : "px-3 py-1 rounded-lg text-slate-300 hover:text-white font-semibold text-xs cursor-pointer";
  renderTimeOffTable();
}

filterApprovedBtn.addEventListener("click", () => setTimeOffFilterMode("approved"));
filterSubmittedBtn.addEventListener("click", () => setTimeOffFilterMode("submitted"));
filterAllBtn.addEventListener("click", () => setTimeOffFilterMode("all"));

function setViewMode(mode) {
  window.hideWsMemberHover();
  currentViewMode = mode;
  if (mode === "sessions") {
    viewSessionsEl.classList.remove("hidden");
    viewTimeOffEl.classList.add("hidden");
    modeSessionsBtn.className =
      "px-4 py-2 rounded-lg bg-teal-600 text-white font-bold text-xs shadow transition cursor-pointer";
    modeTimeOffBtn.className =
      "px-4 py-2 rounded-lg text-slate-300 hover:text-white font-semibold text-xs transition cursor-pointer flex items-center gap-2";
  } else {
    viewSessionsEl.classList.add("hidden");
    viewTimeOffEl.classList.remove("hidden");
    modeTimeOffBtn.className =
      "px-4 py-2 rounded-lg bg-teal-600 text-white font-bold text-xs shadow transition cursor-pointer flex items-center gap-2";
    modeSessionsBtn.className =
      "px-4 py-2 rounded-lg text-slate-300 hover:text-white font-semibold text-xs transition cursor-pointer";
    renderTimeOffTable();
  }
}

modeSessionsBtn.addEventListener("click", () => setViewMode("sessions"));
modeTimeOffBtn.addEventListener("click", () => setViewMode("timeoff"));
if (toKitsuneOnlyEl) {
  toKitsuneOnlyEl.addEventListener("change", () => {
    renderTimeOffTable();
  });
}

function getRowOverrideForSheetRow(tabKey, sheetRow) {
  const allOverrides = (latestDashboardData.siteData && latestDashboardData.siteData.rowOverrides) || {};
  const tabOverrides = allOverrides[tabKey] || {};
  return tabOverrides[`row_${sheetRow}`] || null;
}

subscribeCached("kitsuneDashboard", "kitsune_hubstaff_combined_cache", (data) => {
  if (!data) return;
  latestDashboardData = data;

  const hiddenSet = getHiddenVaSet();
  const vas = data.vas || {};
  const names = new Set();
  Object.values(vas).forEach((v) => {
    if (v && v.va && !hiddenSet.has(v.id)) {
      names.add(String(v.va).trim().toLowerCase());
    }
  });
  Object.values(data.selectedTabData || {}).forEach((t) => {
    if (t && t.fullName) names.add(String(t.fullName).trim().toLowerCase());
    if (t && t.tabName) names.add(String(t.tabName).trim().toLowerCase());
  });
  kitsuneMemberNames = names;

  timeOffData = data.hubstaffTimeOff || null;

  const liveData = data.hubstaffLive;
  if (!liveData) {
    if (!isUsingManualPaste) {
      statusEl.textContent = "⏳ No Hubstaff data cached yet — click 🔄 Sync Hubstaff above.";
      document.getElementById("hs-tbody").innerHTML =
        `<tr><td colspan="9" class="p-6 text-center text-slate-400">Click <strong>🔄 Sync Hubstaff</strong> above to pull 7-day work sessions &amp; time off directly from Hubstaff API.</td></tr>`;
    }
    if (!hasCheckedAutoHubstaffSync) {
      hasCheckedAutoHubstaffSync = true;
      syncHubstaffFromApi(false);
    }
  } else {
    allFirebaseRows = Array.isArray(liveData.rows) ? liveData.rows : Object.values(liveData.rows || {});
    if (!isUsingManualPaste) {
      const syncedMs = liveData.syncedAt ? new Date(liveData.syncedAt).getTime() : 0;
      const syncedTime = liveData.syncedAt
        ? new Date(liveData.syncedAt).toLocaleString([], {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit"
          })
        : "Connected";
      const filterSuffix = liveData.filterName ? ` • ${liveData.filterName}` : "";
      statusEl.textContent = `✓ Cloud Sync (${syncedTime}${filterSuffix}) • Click 🔄 Sync Hubstaff anytime for latest sessions & time off`;

      if (!hasCheckedAutoHubstaffSync) {
        hasCheckedAutoHubstaffSync = true;
        if (!syncedMs || Date.now() - syncedMs > HUBSTAFF_AUTO_SYNC_STALE_MS) {
          syncHubstaffFromApi(false);
        }
      }

      if (isWsActivelyEditing()) {
        hasDeferredWsRender = true;
      } else {
        hasDeferredWsRender = false;
        rebuildAvailableDatesAndRender(false);
      }
    }
  }

  updateCliqRoomBadgeCount();
  populatePolicyDropdowns();
  updateSortHeaderIndicators();
  updateHsSortHeaderIndicators();
  updateTimeOffBadgeAndRender();
});

function populatePolicyDropdowns() {
  if (!timeOffData || !toPolicyEl) return;
  const allItems = [
    ...normalizeFirebaseArray(timeOffData.requests),
    ...normalizeFirebaseArray(timeOffData.approvedRequests)
  ];
  const policies = [...new Set(allItems.map((r) => String(r.policy || "").trim()).filter(Boolean))].sort();

  const prev = toPolicySelected;
  toPolicyEl.innerHTML =
    `<option value="">All Policies</option>` +
    policies
      .map(
        (p) =>
          `<option value="${escapeHtml(p)}" ${p === prev ? "selected" : ""}>${escapeHtml(p)}</option>`
      )
      .join("");
}

function isKitsuneMember(memberName) {
  if (!kitsuneMemberNames.size) return true;
  const clean = String(memberName || "").trim().toLowerCase();
  if (!clean) return false;
  if (kitsuneMemberNames.has(clean)) return true;

  const words = clean.split(/\s+/);
  const firstWord = words[0] || "";
  const firstTwo = words.slice(0, 2).join(" ");

  for (const kn of kitsuneMemberNames) {
    if (kn === firstWord || kn.startsWith(firstTwo) || clean.startsWith(kn)) return true;
  }
  return false;
}

function normalizeFirebaseArray(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.filter(Boolean);
  if (typeof val === "object") return Object.values(val).filter(Boolean);
  return [];
}

function parseFlexibleDateMs(rawStr) {
  const iso = parseFlexibleDateToIso(rawStr);
  if (iso) return new Date(`${iso}T00:00:00`).getTime();
  const s = String(rawStr || "").trim();
  const direct = new Date(s);
  return isNaN(direct.getTime()) ? 0 : direct.getTime();
}

function getSortValue(r, col) {
  switch (col) {
    case "member":
      return String(r.member || "").toLowerCase();
    case "policy":
      return String(r.policy || "").toLowerCase();
    case "reason":
      return String(r.reason || "").toLowerCase();
    case "start":
      return parseFlexibleDateMs(r.startIso || r.startLabel);
    case "end":
      return parseFlexibleDateMs(r.endIso || r.endLabel);
    case "hours":
      return parseDurationToSeconds(r.hours || "0:00:00");
    case "status":
      return String(r.status || "").toLowerCase();
    case "requestedOn":
      return parseFlexibleDateMs(r.requestedOn);
    default:
      return 0;
  }
}

function applyFilterAndSort(list, kitsuneOnly) {
  const filtered = list.filter((r) => {
    if (kitsuneOnly && !isKitsuneMember(r.member)) return false;
    if (toPolicySelected && String(r.policy || "").trim() !== toPolicySelected) return false;
    if (toSearchQuery) {
      const hay = `${r.member || ""} ${r.policy || ""} ${r.reason || ""}`.toLowerCase();
      if (!hay.includes(toSearchQuery)) return false;
    }
    return true;
  });

  const dirMult = toSortDir === "asc" ? 1 : -1;
  return [...filtered].sort((a, b) => {
    const va = getSortValue(a, toSortCol);
    const vb = getSortValue(b, toSortCol);
    if (typeof va === "number" && typeof vb === "number") {
      return (va - vb) * dirMult;
    }
    return String(va).localeCompare(String(vb)) * dirMult;
  });
}

function getApprovedRequests(kitsuneOnly = false) {
  if (!timeOffData) return [];
  const list = normalizeFirebaseArray(timeOffData.approvedRequests);
  return applyFilterAndSort(list, kitsuneOnly);
}

function getSubmittedRequests(kitsuneOnly = false) {
  if (!timeOffData) return [];
  const list = normalizeFirebaseArray(timeOffData.requests);
  return applyFilterAndSort(list, kitsuneOnly);
}

function updateTimeOffBadgeAndRender() {
  const badgeEl = document.getElementById("to-nav-badge");
  const rawSubmitted = timeOffData
    ? normalizeFirebaseArray(timeOffData.requests).filter((r) => isKitsuneMember(r.member))
    : [];
  if (rawSubmitted.length > 0) {
    badgeEl.textContent = String(rawSubmitted.length);
    badgeEl.classList.remove("hidden");
  } else {
    badgeEl.classList.add("hidden");
  }
  if (currentViewMode === "timeoff") {
    renderTimeOffTable();
  }
}

function getTimeOffStatusBadge(r) {
  const s = String((r && r.status) || "").trim().toLowerCase();
  const reqId = String((r && r.id) || "").trim();
  const safeId = reqId.replace(/'/g, "\\'");
  const safeMember = String((r && r.member) || "").replace(/'/g, "\\'");
  const isBusy = updatingTimeOffIds.has(reqId);

  if (isBusy) {
    return `<span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-800 text-amber-300 border border-amber-700/70 animate-pulse">⏳ Updating...</span>`;
  }

  if (s === "approved") {
    return `
      <div class="inline-flex items-center justify-center gap-1.5">
        <span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-950 text-emerald-300 border border-emerald-700">Approved</span>
        <button type="button"
                onclick="window.handleTimeOffAction('${safeId}', 'canceled', '${safeMember}')"
                title="Cancel / Revoke approved leave in Hubstaff"
                class="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-slate-900 hover:bg-rose-950 text-slate-300 hover:text-rose-200 border border-slate-700 hover:border-rose-700 transition cursor-pointer">
          Cancel
        </button>
      </div>
    `;
  }
  if (s === "denied") {
    return `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-950 text-rose-300 border border-rose-700">Denied</span>`;
  }
  if (s === "canceled") {
    return `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-800 text-slate-300 border border-slate-600">Canceled</span>`;
  }

  return `
    <div class="inline-flex items-center justify-center gap-1.5">
      <button type="button"
              onclick="window.handleTimeOffAction('${safeId}', 'approved', '${safeMember}')"
              title="Approve in Hubstaff"
              class="px-2.5 py-0.5 rounded-md text-[11px] font-bold bg-emerald-700 hover:bg-emerald-600 text-white border border-emerald-500/80 shadow-sm transition cursor-pointer">
        ✓ Approve
      </button>
      <button type="button"
              onclick="window.handleTimeOffAction('${safeId}', 'denied', '${safeMember}')"
              title="Deny in Hubstaff"
              class="px-2.5 py-0.5 rounded-md text-[11px] font-bold bg-rose-900/90 hover:bg-rose-800 text-rose-100 border border-rose-700 shadow-sm transition cursor-pointer">
        ✕ Deny
      </button>
    </div>
  `;
}

function renderTimeOffRowHtml(r) {
  return `
    <tr class="hover:bg-slate-800/40 transition-colors align-top">
      <td class="px-4 py-2.5 font-bold text-white whitespace-nowrap">${escapeHtml(r.member)}</td>
      <td class="px-3 py-2.5 text-slate-300 whitespace-nowrap">
        <span class="inline-block px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] font-medium whitespace-nowrap">${escapeHtml(r.policy)}</span>
      </td>
      <td class="px-3 py-2.5 text-slate-300 max-w-[200px] whitespace-normal break-words leading-snug">${escapeHtml(r.reason || "—")}</td>
      <td class="px-3 py-2.5 font-mono text-slate-200 whitespace-nowrap" title="${escapeHtml(r.startTooltip || "")}">${escapeHtml(r.startLabel)}</td>
      <td class="px-3 py-2.5 font-mono text-slate-200 whitespace-nowrap" title="${escapeHtml(r.endTooltip || "")}">${escapeHtml(r.endLabel)}</td>
      <td class="px-3 py-2.5 text-center font-mono font-bold text-teal-300 whitespace-nowrap">${escapeHtml(r.hours)}</td>
      <td class="px-3 py-2.5 text-center whitespace-nowrap">${getTimeOffStatusBadge(r)}</td>
      <td class="px-3 py-2.5 font-mono text-slate-400 whitespace-nowrap">${escapeHtml(r.requestedOn)}</td>
    </tr>`;
}

function renderTimeOffTable() {
  const tbody = document.getElementById("to-tbody");
  const countsSummary = document.getElementById("to-counts-summary");
  const syncedLabel = document.getElementById("to-synced-label");
  if (!tbody) return;

  if (!timeOffData) {
    tbody.innerHTML = `<tr><td colspan="8" class="p-6 text-center text-slate-400">No time off requests synced yet — click <strong>🔄 Sync Hubstaff</strong> on the Work Sessions tab.</td></tr>`;
    return;
  }

  const counts = timeOffData.tabCounts || {};
  countsSummary.textContent = `Org Totals — Submitted: ${counts.submitted ?? 0} • Approved: ${counts.approved ?? 0} • Denied: ${counts.denied ?? 0}`;
  syncedLabel.textContent = timeOffData.syncedAt
    ? `Synced ${new Date(timeOffData.syncedAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`
    : "";

  const kitsuneOnly = toKitsuneOnlyEl ? toKitsuneOnlyEl.checked : false;

  let filtered = [];
  if (timeOffFilterMode === "approved") {
    filtered = getApprovedRequests(kitsuneOnly);
  } else if (timeOffFilterMode === "submitted") {
    filtered = getSubmittedRequests(kitsuneOnly);
  } else {
    const byId = new Map();
    [
      ...normalizeFirebaseArray(timeOffData.requests),
      ...normalizeFirebaseArray(timeOffData.approvedRequests)
    ].forEach((r, idx) => byId.set(r.id || `row_${idx}`, r));
    filtered = applyFilterAndSort(Array.from(byId.values()), kitsuneOnly);
  }

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="p-6 text-center text-slate-500">No time off requests match the current filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(renderTimeOffRowHtml).join("");
}

// ============================================================================
// WORK SESSIONS STEPPER & RENDERING
// ============================================================================
dateSelectEl.addEventListener("change", () => {
  selectedDate = dateSelectEl.value;
  expandedRowKeys.clear();
  expandedAlignMemberKey = null;
  updateStepperControls();
  updateCliqRoomBadgeCount();
  renderSelectedDateView();
});

prevDayBtn.addEventListener("click", () => {
  const idx = availableDates.indexOf(selectedDate);
  if (idx > 0) {
    selectedDate = availableDates[idx - 1];
    expandedRowKeys.clear();
    expandedAlignMemberKey = null;
    updateStepperControls();
    updateCliqRoomBadgeCount();
    renderSelectedDateView();
  }
});

nextDayBtn.addEventListener("click", () => {
  const idx = availableDates.indexOf(selectedDate);
  if (idx !== -1 && idx < availableDates.length - 1) {
    selectedDate = availableDates[idx + 1];
    expandedRowKeys.clear();
    expandedAlignMemberKey = null;
    updateStepperControls();
    updateCliqRoomBadgeCount();
    renderSelectedDateView();
  }
});

latestDayBtn.addEventListener("click", () => {
  if (!availableDates.length) return;
  selectedDate = availableDates[availableDates.length - 1];
  expandedRowKeys.clear();
  expandedAlignMemberKey = null;
  updateStepperControls();
  updateCliqRoomBadgeCount();
  renderSelectedDateView();
});

const hsRefreshBtnEl = document.getElementById("hs-refresh-btn");
if (hsRefreshBtnEl) {
  hsRefreshBtnEl.textContent = "🔄 Sync Hubstaff";
  hsRefreshBtnEl.addEventListener("click", async () => {
    isUsingManualPaste = false;
    expandedRowKeys.clear();
    await syncHubstaffFromApi(true);
    rebuildAvailableDatesAndRender(false);
  });
}

document.getElementById("hs-paste-toggle-btn").addEventListener("click", () => {
  document.getElementById("hs-paste-drawer").classList.toggle("hidden");
});
document.getElementById("hs-paste-close").addEventListener("click", () => {
  document.getElementById("hs-paste-drawer").classList.add("hidden");
});
document.getElementById("hs-paste-parse-btn").addEventListener("click", () => {
  const raw = document.getElementById("hs-paste-input").value;
  if (!raw.trim()) return;
  parsePastedHubstaffText(raw);
  document.getElementById("hs-paste-drawer").classList.add("hidden");
});

window.toggleSessionDetails = (rowKey) => {
  window.hideWsMemberHover();
  if (expandedRowKeys.has(rowKey)) expandedRowKeys.delete(rowKey);
  else expandedRowKeys.add(rowKey);
  withWsFocusPreserved(() => renderSelectedDateView());
};

window.toggleWsAlignAccordion = (rowKey) => {
  window.hideWsMemberHover();
  expandedAlignMemberKey = expandedAlignMemberKey === rowKey ? null : rowKey;
  withWsFocusPreserved(() => renderSelectedDateView());
};

function formatSeconds(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function parseDurationToSeconds(str) {
  const parts = String(str || "").trim().split(":").map(Number);
  if (parts.length === 3) return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
  if (parts.length === 2) return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60;
  return 0;
}

function parseTime12hToMinutes(str) {
  const m = String(str || "").trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!m) return 99999;
  let hr = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const ap = (m[3] || "").toUpperCase();
  if (ap === "PM" && hr < 12) hr += 12;
  if (ap === "AM" && hr === 12) hr = 0;
  return hr * 60 + min;
}

function dateSortKey(dateStr) {
  const iso = parseFlexibleDateToIso(dateStr);
  if (iso) return new Date(`${iso}T00:00:00`).getTime();
  const parsed = new Date(String(dateStr || "").trim());
  return isNaN(parsed.getTime()) ? 0 : parsed.getTime();
}

function rebuildAvailableDatesAndRender(forceLatest = false) {
  const baseRows = isUsingManualPaste ? pastedRows : allFirebaseRows;
  const uniqueDates = [...new Set(baseRows.map((r) => String(r.date || "").trim()).filter(Boolean))];

  uniqueDates.sort((a, b) => dateSortKey(a) - dateSortKey(b));
  availableDates = uniqueDates;

  if (!availableDates.length) {
    selectedDate = "";
    dateSelectEl.innerHTML = `<option value="">No dates available</option>`;
    rangeBadgeEl.textContent = "Synced Range: —";
    updateStepperControls();
    updateCliqRoomBadgeCount();
    renderSelectedDateView();
    return;
  }

  const minDate = availableDates[0];
  const maxDate = availableDates[availableDates.length - 1];
  rangeBadgeEl.textContent =
    minDate === maxDate ? `Synced Date: ${minDate}` : `Synced Range: ${minDate} – ${maxDate}`;

  if (forceLatest || !selectedDate || !availableDates.includes(selectedDate)) {
    selectedDate = maxDate;
  }

  dateSelectEl.innerHTML = availableDates
    .map(
      (d) =>
        `<option value="${escapeHtml(d)}" ${d === selectedDate ? "selected" : ""}>${escapeHtml(d)}</option>`
    )
    .join("");

  updateStepperControls();
  updateCliqRoomBadgeCount();
  renderSelectedDateView();
}

function updateStepperControls() {
  const idx = availableDates.indexOf(selectedDate);
  dateSelectEl.value = selectedDate;
  prevDayBtn.disabled = idx <= 0;
  nextDayBtn.disabled = idx === -1 || idx >= availableDates.length - 1;
  latestDayBtn.disabled = !availableDates.length || idx === availableDates.length - 1;
}

function parsePastedHubstaffText(rawText) {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const grouped = new Map();
  let currentDate = "Pasted Date";
  let currentMember = "";

  lines.forEach((line) => {
    if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+[A-Z][a-z]+\s+\d{1,2},\s+\d{4}$/i.test(line)) {
      currentDate = line;
      currentMember = "";
      return;
    }

    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length < 7) return;
    if (cols[0] === "Client" && cols[2] === "Member") return;

    const [client, project, member, todo, manual, started, stopped, duration, activity] = cols;
    if (member) currentMember = member;
    if (!currentMember || !duration) return;

    const sec = parseDurationToSeconds(duration);
    const actPct = parseFloat(String(activity || "0").replace("%", "")) || 0;
    const key = `${currentDate}__${currentMember}`;

    if (!grouped.has(key)) {
      grouped.set(key, {
        key,
        date: currentDate,
        member: currentMember,
        started: started || "—",
        stopped: stopped || "—",
        totalSeconds: 0,
        weightedActSum: 0,
        sessions: []
      });
    }

    const rec = grouped.get(key);
    if (stopped) rec.stopped = stopped;
    rec.totalSeconds += sec;
    rec.weightedActSum += sec * actPct;
    rec.sessions.push({
      project: project || client || "Client Work",
      todo: todo || "",
      started: started || "—",
      stopped: stopped || "—",
      duration,
      activity: activity || "0%"
    });
  });

  pastedRows = Array.from(grouped.values()).map((r) => ({
    ...r,
    totalDuration: formatSeconds(r.totalSeconds),
    avgActivityPct: r.totalSeconds > 0 ? Math.round(r.weightedActSum / r.totalSeconds) : 0
  }));

  isUsingManualPaste = true;
  expandedRowKeys.clear();
  statusEl.textContent = `✓ Rendered pasted report (${pastedRows.length} member entries • Click 🔄 Sync Hubstaff to return to cloud sync)`;
  rebuildAvailableDatesAndRender(true);
}

function getTimeOnlyScheduleFromTabObj(tabObj) {
  if (!tabObj) {
    return { shiftType: "", startTime: "", endTime: "", label: "—", startMinutes: 99999 };
  }

  const row2 = Array.isArray(tabObj.scheduleRow) ? tabObj.scheduleRow : [];
  const a2 = String(row2[0] || "").trim();
  const b2 = String(row2[1] || "").trim();
  const c2 = String(row2[2] || "").trim();
  const isTimeStr = (v) => /^\d{1,2}:\d{2}\s*(AM|PM)?$/i.test(v);

  let shiftType = a2 && !a2.toLowerCase().startsWith("shift schedule") ? a2 : "";
  let startTime = "";
  let endTime = "";

  if (isTimeStr(b2) || isTimeStr(c2)) {
    startTime = b2.toUpperCase().replace(/\s+/g, "");
    endTime = c2.toUpperCase().replace(/\s+/g, "");
  } else {
    const times = [];
    row2.forEach((cell) => {
      const item = String(cell || "").trim();
      if (!item || item.toLowerCase().includes("brief") || item.toLowerCase().startsWith("shift schedule")) {
        return;
      }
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
    startTime = times[0] || "";
    endTime = times[1] || "";
  }

  const label =
    startTime && endTime
      ? `${startTime} - ${endTime}`
      : startTime
      ? startTime
      : "—";

  return {
    shiftType: shiftType || "Full Time",
    startTime,
    endTime,
    label,
    startMinutes: startTime ? parseTime12hToMinutes(startTime) : 99999
  };
}

function getMemberTimeOnlySchedule(memberName, resolvedTabObj = null) {
  if (resolvedTabObj) return getTimeOnlyScheduleFromTabObj(resolvedTabObj);
  const resolved = resolveTabEntryForMember(memberName);
  return getTimeOnlyScheduleFromTabObj(resolved ? resolved.tabObj : null);
}

function resolveOverviewVaForMember(memberName, tabKey = "", tabObj = null) {
  const vas = latestDashboardData.vas || {};
  const list = Object.values(vas).filter(Boolean);
  if (!list.length) return null;

  const clean = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const mClean = clean(memberName);
  const fnClean = clean((tabObj && tabObj.fullName) || "");
  const tnClean = clean((tabObj && tabObj.tabName) || "");

  if (tabKey) {
    const byTab = list.find((v) => v.matchedTabKey === tabKey);
    if (byTab) return byTab;
  }

  if (fnClean) {
    const exactFull = list.find((v) => clean(v.va) === fnClean);
    if (exactFull) return exactFull;
  }

  if (mClean) {
    const exactMember = list.find((v) => clean(v.va) === mClean);
    if (exactMember) return exactMember;
  }

  if (tnClean) {
    const exactTab = list.find((v) => clean(v.va) === tnClean);
    if (exactTab) return exactTab;
  }

  const words = (fnClean || mClean).split(" ").filter(Boolean);
  const firstTwo = words.slice(0, 2).join(" ");
  if (words.length >= 2) {
    const twoWordMatch = list.find((v) => {
      const vn = clean(v.va);
      return vn === firstTwo || vn.startsWith(firstTwo + " ");
    });
    if (twoWordMatch) return twoWordMatch;
  }

  const firstWord = words[0] || "";
  if (firstWord) {
    const sameFirst = list.filter((v) => {
      const vn = clean(v.va);
      return vn === firstWord || vn.startsWith(firstWord + " ") || vn.split(/[\s@]+/)[0] === firstWord;
    });
    if (sameFirst.length === 1) return sameFirst[0];
  }

  return null;
}

function formatHoverCoachingFocus(rawFocus) {
  const text = String(rawFocus || "On track").trim();
  const lower = text.toLowerCase();
  if (lower === "on track" || lower === "-") {
    return `<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-950/80 text-emerald-300 border border-emerald-800">${escapeHtml(text)}</span>`;
  }
  return `<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-950/90 text-amber-300 border border-amber-800">${escapeHtml(text)}</span>`;
}

function findApprovedLeaveForMemberOnDate(memberName, fullName, tabName, sessionDateStr) {
  if (!timeOffData) return null;
  const targetIso = parseFlexibleDateToIso(sessionDateStr);
  if (!targetIso) return null;

  const approvedList = normalizeFirebaseArray(timeOffData.approvedRequests);
  if (!approvedList.length) return null;

  const clean = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const candidates = [clean(memberName), clean(fullName), clean(tabName)].filter(Boolean);

  return (
    approvedList.find((req) => {
      const reqMember = clean(req.member);
      const isMatch = candidates.some((c) => {
        if (reqMember === c) return true;
        const cFirstTwo = c.split(" ").slice(0, 2).join(" ");
        return cFirstTwo && reqMember.startsWith(cFirstTwo);
      });
      if (!isMatch) return false;

      const startIso = parseFlexibleDateToIso(req.startIso || req.startLabel);
      const endIso = parseFlexibleDateToIso(req.endIso || req.endLabel) || startIso;
      if (!startIso) return false;
      return targetIso >= startIso && targetIso <= endIso;
    }) || null
  );
}

function evaluateMissingVaStatus(memberName, fullName, tabName, schedObj, sessionDateStr, sheetFlag = "") {
  const leaveRec = findApprovedLeaveForMemberOnDate(memberName, fullName, tabName, sessionDateStr);
  if (leaveRec) {
    return {
      statusType: "leave",
      policy: leaveRec.policy || "Approved Leave",
      reason: leaveRec.reason || ""
    };
  }

  const upperFlag = String(sheetFlag || "").trim().toUpperCase();
  if (upperFlag === "RL" || upperFlag === "EL") {
    return {
      statusType: "leave",
      policy: upperFlag === "RL" ? "Requested Leave (Sheet RL)" : "Emergency Leave (Sheet EL)",
      reason: ""
    };
  }

  const todayIso = toLocalIsoDate(new Date());
  const targetIso = parseFlexibleDateToIso(sessionDateStr);
  if (targetIso && targetIso === todayIso && schedObj && schedObj.startMinutes < 99999) {
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    if (nowMinutes < schedObj.startMinutes) {
      return { statusType: "upcoming" };
    }
  }

  return { statusType: "absent" };
}

function populateStartTimeFilterDropdown(enrichedRows) {
  if (!hsStartTimeFilterEl) return;
  const startTimesMap = new Map();
  enrichedRows.forEach((r) => {
    if (r._sched && r._sched.startTime) {
      startTimesMap.set(r._sched.startTime, r._sched.startMinutes);
    }
  });

  const sortedStarts = [...startTimesMap.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([st]) => st);

  if (hsStartTimeFilter !== "all" && !sortedStarts.includes(hsStartTimeFilter)) {
    hsStartTimeFilter = "all";
  }

  hsStartTimeFilterEl.innerHTML =
    `<option value="all">All Start Times</option>` +
    sortedStarts
      .map(
        (st) =>
          `<option value="${escapeHtml(st)}" ${st === hsStartTimeFilter ? "selected" : ""}>Start: ${escapeHtml(st)}</option>`
      )
      .join("");
}

function getMemberRowMetaForSelectedDate(tabKey, tabObj) {
  if (!tabObj || !selectedDate) {
    return { value: "", noteText: "", hasNote: false, editable: false, sheetRow: 0, flagCol: 0, flagKey: "", tabName: "" };
  }
  const resolvedRow = resolveSheetRowForSessionDate(tabObj, selectedDate);
  const row = resolvedRow ? resolvedRow.row : null;
  if (!row) {
    return {
      value: "",
      noteText: "",
      hasNote: false,
      editable: false,
      sheetRow: 0,
      flagCol: 0,
      flagKey: "",
      tabName: tabObj.tabName || ""
    };
  }

  const headers = tabObj.headers || [];
  const cleanHeaders = tabObj.cleanHeaders || [];
  const colIndices = tabObj.colIndices || [];
  const flagIdx = headers.findIndex((h) => h.toLowerCase() === "flag");
  const flagKey = flagIdx !== -1 ? cleanHeaders[flagIdx] : "";
  const flagCol = flagIdx !== -1 ? colIndices[flagIdx] : 0;
  const rawFlagHeader = flagIdx !== -1 ? headers[flagIdx] : "Flag";

  const notesIdx = headers.findIndex((h) => h.toLowerCase() === "notes");
  const notesKey = notesIdx !== -1 ? cleanHeaders[notesIdx] : "";
  const rawNotesHeader = notesIdx !== -1 ? headers[notesIdx] : "Notes";

  const rDraft = tabKey ? wsLogDrafts[getWsRowDraftKey(tabKey, row._sheetRow)] || {} : {};
  const override = tabKey ? getRowOverrideForSheetRow(tabKey, row._sheetRow) : null;

  const serverFlag =
    override && override.flag !== undefined
      ? override.flag
      : row[flagKey] !== undefined
      ? row[flagKey]
      : row[rawFlagHeader] !== undefined
      ? row[rawFlagHeader]
      : row[rawFlagHeader.toLowerCase()] || row["flag"] || "";

  const serverNote =
    override && override.notes !== undefined
      ? override.notes
      : row[notesKey] !== undefined
      ? row[notesKey]
      : row[rawNotesHeader] !== undefined
      ? row[rawNotesHeader]
      : row[rawNotesHeader.toLowerCase()] || row["notes"] || "";

  const effectiveFlag = rDraft.flagDirty
    ? String(rDraft.flagVal || "").trim()
    : String(serverFlag || "").trim();

  const effectiveNote = rDraft.notesDirty
    ? String(rDraft.notesVal || "").trim()
    : String(serverNote || "").trim();

  return {
    value: effectiveFlag,
    noteText: effectiveNote,
    hasNote: effectiveNote.length > 0,
    editable: Boolean(flagCol && row._sheetRow),
    sheetRow: row._sheetRow || 0,
    flagCol,
    flagKey,
    tabName: tabObj.tabName || ""
  };
}

function getInlineFlagPillStyle(val) {
  const upper = String(val || "").trim().toUpperCase();
  if (upper === "GREEN") return "bg-emerald-950/90 text-emerald-300 border-emerald-700 font-bold";
  if (upper === "YELLOW") return "bg-amber-950/90 text-amber-300 border-amber-700 font-bold";
  if (upper === "RED") return "bg-rose-950/90 text-rose-300 border-rose-700 font-bold";
  if (upper === "RL") return "bg-purple-950/90 text-purple-300 border-purple-700 font-bold";
  if (upper === "EL") return "bg-orange-950/90 text-orange-300 border-orange-700 font-bold";
  return "bg-slate-900/90 text-slate-400 border-slate-700/80";
}

function renderInlineFlagSelectHtml(r) {
  const meta = r._flagMeta || {};
  if (!meta.editable || !r._tabKey) {
    return `<span title="No Sheet row found for ${escapeHtml(selectedDate)}" class="text-slate-500 font-mono">—</span>`;
  }

  const safeTabKey = String(r._tabKey).replace(/'/g, "\\'");
  const safeTabName = String(meta.tabName).replace(/'/g, "\\'");
  const upperVal = String(meta.value || "").trim().toUpperCase();
  const lockKey = `${r._tabKey}__${meta.sheetRow}`;
  const isSaving = savingInlineFlagKeys.has(lockKey);

  return `
    <select aria-label="Flag for ${escapeHtml(r.member)}"
            ${isSaving ? "disabled" : ""}
            onchange="window.updateWsFlagInline('${safeTabKey}', '${safeTabName}', ${meta.sheetRow}, ${meta.flagCol}, this.value, this)"
            class="px-2.5 py-0.5 rounded-full text-[11px] border text-center cursor-pointer focus:outline-none focus:ring-2 focus:ring-teal-500/50 transition ${getInlineFlagPillStyle(meta.value)} ${isSaving ? "opacity-50 cursor-wait" : ""}">
      <option value="" ${upperVal === "" ? "selected" : ""}>-</option>
      <option value="Green" ${upperVal === "GREEN" ? "selected" : ""}>Green</option>
      <option value="Yellow" ${upperVal === "YELLOW" ? "selected" : ""}>Yellow</option>
      <option value="Red" ${upperVal === "RED" ? "selected" : ""}>Red</option>
      <option value="RL" ${upperVal === "RL" ? "selected" : ""}>RL</option>
      <option value="EL" ${upperVal === "EL" ? "selected" : ""}>EL</option>
    </select>
  `;
}

window.updateWsFlagInline = async (tabKey, tabName, sheetRow, flagCol, newValue, selectEl) => {
  if (!tabKey || !tabName || !sheetRow || !flagCol) return;

  const lockKey = `${tabKey}__${sheetRow}`;
  savingInlineFlagKeys.add(lockKey);

  if (selectEl) {
    selectEl.disabled = true;
    selectEl.className = `px-2.5 py-0.5 rounded-full text-[11px] border text-center opacity-60 cursor-wait transition ${getInlineFlagPillStyle(newValue)}`;
  }

  const selectedTabData = latestDashboardData.selectedTabData || {};
  const tabObj = selectedTabData[tabKey];
  if (tabObj && Array.isArray(tabObj.rows)) {
    const targetRow = tabObj.rows.find((row) => row._sheetRow === sheetRow);
    if (targetRow) {
      if (tabObj.cleanHeaders && tabObj.colIndices) {
        const fIdx = tabObj.colIndices.indexOf(flagCol);
        if (fIdx !== -1) targetRow[tabObj.cleanHeaders[fIdx]] = newValue;
      }
      targetRow["Flag"] = newValue;
      targetRow["flag"] = newValue;
    }
  }

  if (!latestDashboardData.siteData) latestDashboardData.siteData = {};
  if (!latestDashboardData.siteData.rowOverrides) latestDashboardData.siteData.rowOverrides = {};
  if (!latestDashboardData.siteData.rowOverrides[tabKey]) latestDashboardData.siteData.rowOverrides[tabKey] = {};
  latestDashboardData.siteData.rowOverrides[tabKey][`row_${sheetRow}`] = {
    ...(latestDashboardData.siteData.rowOverrides[tabKey][`row_${sheetRow}`] || {}),
    flag: newValue,
    updatedAt: Date.now()
  };

  const draftKey = getWsRowDraftKey(tabKey, sheetRow);
  if (wsLogDrafts[draftKey]) {
    delete wsLogDrafts[draftKey].flagDirty;
    delete wsLogDrafts[draftKey].flagVal;
    delete wsLogDrafts[draftKey].flagCol;
    if (!wsLogDrafts[draftKey].notesDirty && !wsLogDrafts[draftKey].amDirty) {
      delete wsLogDrafts[draftKey];
    }
    updateWsSaveBtnUI(tabKey);
  }

  try {
    await Promise.all([
      Promise.race([
        updateSheetCell({
          tabName,
          sheetRow,
          colIndex: flagCol,
          value: newValue
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Sheet update timeout")), 10000))
      ]),
      updateSiteData(`rowOverrides/${tabKey}/row_${sheetRow}`, {
        flag: newValue,
        updatedAt: Date.now()
      })
    ]);

    showWsToast(`✓ Updated ${tabName}'s Flag to "${newValue || "-"}" (synced to Dossier)!`);
  } catch (err) {
    showWsToast(`⚠️ Error updating Flag: ${err.message}`);
  } finally {
    savingInlineFlagKeys.delete(lockKey);
    hasDeferredWsRender = false;
    renderSelectedDateView();
  }
};

function getFlagSortRank(flagVal) {
  const upper = String(flagVal || "").trim().toUpperCase();
  if (upper === "RED") return 1;
  if (upper === "YELLOW") return 2;
  if (upper === "EL") return 3;
  if (upper === "RL") return 4;
  if (upper === "GREEN") return 5;
  return 99;
}

function getHsSortVal(r, col) {
  switch (col) {
    case "member":
      return String(r.member || "").toLowerCase();
    case "flag":
      return getFlagSortRank(r._flag);
    case "schedule":
      return r._sched ? r._sched.startMinutes : 99999;
    case "started":
      return r._isPresent ? parseTime12hToMinutes(r.started) : 99999;
    case "stopped":
      return r._isPresent ? parseTime12hToMinutes(r.stopped) : 99999;
    case "duration":
      return r._isPresent ? Number(r.totalSeconds) || 0 : -1;
    case "activity":
      return r._isPresent ? Number(r.avgActivityPct) || 0 : -1;
    case "sessions":
      return r._isPresent && Array.isArray(r.sessions) ? r.sessions.length : -1;
    default:
      return 0;
  }
}

// ============================================================================
// QUICK ALIGN & SHIFT LOGS HELPERS (SYNCED WITH VA-DETAIL)
// ============================================================================
function toLocalIsoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const MONTH_INDEX_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12
};

function parseFlexibleDateToIso(rawStr) {
  const s = String(rawStr || "").trim();
  if (!s) return "";

  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${String(isoMatch[2]).padStart(2, "0")}-${String(isoMatch[3]).padStart(2, "0")}`;
  }

  const noWeekday = s.replace(/^[A-Za-z]+,\s*/, "").trim();

  const mdyText = noWeekday.match(/^([A-Za-z]+)\s+(\d{1,2})(?:,?\s*(\d{2,4}))?$/);
  if (mdyText) {
    const mon = MONTH_INDEX_MAP[mdyText[1].toLowerCase()];
    const day = parseInt(mdyText[2], 10);
    let yr = mdyText[3] ? parseInt(mdyText[3], 10) : new Date().getFullYear();
    if (yr < 100) yr += 2000;
    if (mon && day >= 1 && day <= 31) {
      return `${yr}-${String(mon).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }

  const dmyText = noWeekday.match(/^(\d{1,2})\s+([A-Za-z]+)(?:,?\s*(\d{2,4}))?$/);
  if (dmyText) {
    const day = parseInt(dmyText[1], 10);
    const mon = MONTH_INDEX_MAP[dmyText[2].toLowerCase()];
    let yr = dmyText[3] ? parseInt(dmyText[3], 10) : new Date().getFullYear();
    if (yr < 100) yr += 2000;
    if (mon && day >= 1 && day <= 31) {
      return `${yr}-${String(mon).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }

  const slashMdy = noWeekday.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (slashMdy) {
    const mon = parseInt(slashMdy[1], 10);
    const day = parseInt(slashMdy[2], 10);
    let yr = parseInt(slashMdy[3], 10);
    if (yr < 100) yr += 2000;
    if (mon >= 1 && mon <= 12 && day >= 1 && day <= 31) {
      return `${yr}-${String(mon).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }

  const fallback = new Date(noWeekday);
  return isNaN(fallback.getTime()) ? "" : toLocalIsoDate(fallback);
}

function resolveTabEntryForMember(memberName) {
  const selectedTabData = latestDashboardData.selectedTabData || {};
  const keys = Object.keys(selectedTabData);
  if (!keys.length) return null;

  const clean = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const target = clean(memberName);
  if (!target) return null;

  let matchKey = keys.find(
    (k) => clean(selectedTabData[k].fullName) === target || clean(selectedTabData[k].tabName) === target
  );
  if (matchKey) return { tabKey: matchKey, tabObj: selectedTabData[matchKey] };

  const words = target.split(" ").filter(Boolean);
  const firstTwo = words.slice(0, 2).join(" ");
  if (words.length >= 2) {
    matchKey = keys.find((k) => {
      const fn = clean(selectedTabData[k].fullName);
      const tn = clean(selectedTabData[k].tabName);
      return fn.startsWith(firstTwo) || tn === firstTwo || tn.startsWith(firstTwo + " ");
    });
    if (matchKey) return { tabKey: matchKey, tabObj: selectedTabData[matchKey] };
  }

  const firstWord = words[0] || "";
  if (firstWord) {
    const exactSingle = keys.find((k) => clean(selectedTabData[k].tabName) === firstWord);
    if (exactSingle) return { tabKey: exactSingle, tabObj: selectedTabData[exactSingle] };

    const sameFirst = keys.filter((k) => {
      const tn = clean(selectedTabData[k].tabName);
      const fn = clean(selectedTabData[k].fullName);
      return tn === firstWord || tn.startsWith(firstWord + " ") || fn.split(" ")[0] === firstWord;
    });
    if (sameFirst.length === 1) return { tabKey: sameFirst[0], tabObj: selectedTabData[sameFirst[0]] };
  }

  return null;
}

function resolveSheetRowForSessionDate(tabObj, sessionDateStr) {
  const rows = tabObj && Array.isArray(tabObj.rows) ? tabObj.rows : [];
  if (!rows.length) return null;

  const headers = tabObj.headers || [];
  const cleanHeaders = tabObj.cleanHeaders || [];
  const dateColIdx = headers.findIndex((h, idx) => idx === 0 || /week|date/i.test(h));
  const dateKey = dateColIdx !== -1 ? cleanHeaders[dateColIdx] : cleanHeaders[0] || "Date";

  const targetIso = parseFlexibleDateToIso(sessionDateStr);

  if (targetIso) {
    const exact = rows.find((r) => {
      const rawCell = String(r[dateKey] || r.Date || r.Week || "").trim();
      return parseFlexibleDateToIso(rawCell) === targetIso;
    });
    if (exact) {
      const matchedLabel = String(exact[dateKey] || exact.Date || exact.Week || sessionDateStr).trim();
      return { row: exact, label: `Selected Date: ${matchedLabel}`, isExactDateMatch: true };
    }
    return {
      row: null,
      label: `No Sheet row found for ${sessionDateStr}`,
      isExactDateMatch: false
    };
  }

  const valid = rows.filter((r) => {
    const dStr = String(r[dateKey] || r.Date || r.Week || "").trim();
    return !dStr.includes("Dec 26") && !dStr.includes("Dec 2026");
  });

  if (valid.length) {
    const last = valid[valid.length - 1];
    return {
      row: last,
      label: `Latest Shift (${String(last[dateKey] || last.Date || "").trim()})`,
      isExactDateMatch: true
    };
  }

  return { row: rows[rows.length - 1], label: "Latest Shift", isExactDateMatch: true };
}

function getWsRowDraftKey(tabKey, sheetRow) {
  return `${tabKey}__row_${sheetRow}`;
}

function stageWsRowDraft(tabKey, sheetRow, patch) {
  const key = getWsRowDraftKey(tabKey, sheetRow);
  wsLogDrafts[key] = {
    tabKey,
    sheetRow,
    ...(wsLogDrafts[key] || {}),
    ...patch
  };
  updateWsSaveBtnUI(tabKey);
}

function getWsActiveTabDirtyEntries(tabKey) {
  return Object.values(wsLogDrafts).filter(
    (d) => d && d.tabKey === tabKey && (d.notesDirty || d.flagDirty || d.amDirty)
  );
}

function updateWsSaveBtnUI(tabKey) {
  const btn = document.getElementById(`ws-save-logs-btn-${tabKey}`);
  if (!btn) return;
  const dirtyCount = getWsActiveTabDirtyEntries(tabKey).length;
  btn.disabled = isSavingWsLogs;
  btn.textContent = isSavingWsLogs
    ? "⏳ Saving..."
    : dirtyCount > 0
    ? `💾 Save Log Changes (${dirtyCount})`
    : "💾 Save Log Changes";
  btn.className =
    dirtyCount > 0
      ? "px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold text-xs shadow-lg ring-2 ring-amber-400/50 transition cursor-pointer"
      : "px-3 py-1 rounded-lg bg-teal-700/80 hover:bg-teal-600 text-white font-semibold text-xs border border-teal-600/60 transition cursor-pointer";
}

function getFlagSelectStyle(val) {
  const upper = String(val || "").trim().toUpperCase();
  if (upper === "GREEN") return "bg-emerald-950 text-emerald-300 border-emerald-700 font-bold";
  if (upper === "YELLOW") return "bg-amber-950 text-amber-300 border-amber-700 font-bold";
  if (upper === "RED") return "bg-rose-950 text-rose-300 border-rose-700 font-bold";
  if (upper === "RL") return "bg-purple-950 text-purple-300 border-purple-700 font-bold";
  if (upper === "EL") return "bg-orange-950 text-orange-300 border-orange-700 font-bold";
  return "bg-slate-800 text-slate-200 border-slate-700";
}

function buildWsQuickAlignHtml(memberName, forcedTabKey = null) {
  const selectedTabData = latestDashboardData.selectedTabData || {};
  const resolvedTab =
    forcedTabKey && selectedTabData[forcedTabKey]
      ? { tabKey: forcedTabKey, tabObj: selectedTabData[forcedTabKey] }
      : resolveTabEntryForMember(memberName);

  if (!resolvedTab || !resolvedTab.tabObj) {
    return `<p class="text-xs text-slate-400 p-2">Tab for <strong>${escapeHtml(memberName)}</strong> is not enabled in <a href="tabs.html" class="text-teal-400 underline">Select Tabs</a>.</p>`;
  }

  const { tabKey, tabObj } = resolvedTab;
  const safeTabKey = String(tabKey).replace(/'/g, "\\'");
  const siteAmComms = (latestDashboardData.siteData && latestDashboardData.siteData.amComms) || {};
  const dirtyCount = getWsActiveTabDirtyEntries(tabKey).length;

  const headers = tabObj.headers || [];
  const cleanHeaders = tabObj.cleanHeaders || [];
  const colIndices = tabObj.colIndices || [];

  const resolvedRow = resolveSheetRowForSessionDate(tabObj, selectedDate);
  const row = resolvedRow ? resolvedRow.row : null;

  const dateIdx = headers.findIndex((h, idx) => idx === 0 || /week|date/i.test(h));
  const inIdx = headers.findIndex((h) => /clock\s*in/i.test(h));
  const outIdx = headers.findIndex((h) => /clock\s*out/i.test(h));
  const hrsIdx = headers.findIndex((h) => /hours/i.test(h));
  const notesIdx = headers.findIndex((h) => h.toLowerCase() === "notes");
  const flagIdx = headers.findIndex((h) => h.toLowerCase() === "flag");
  const redFlagIdx = headers.findIndex((h) => /red\s*flag\s*comms/i.test(h));

  const notesKey = notesIdx !== -1 ? cleanHeaders[notesIdx] : "";
  const notesCol = notesIdx !== -1 ? colIndices[notesIdx] : 0;
  const flagKey = flagIdx !== -1 ? cleanHeaders[flagIdx] : "";
  const flagCol = flagIdx !== -1 ? colIndices[flagIdx] : 0;
  const redFlagKey = redFlagIdx !== -1 ? cleanHeaders[redFlagIdx] : "RED_FLAG_COMMS";
  const redFlagCol = redFlagIdx !== -1 ? colIndices[redFlagIdx] : 7;

  let shiftCardHtml = `<p class="text-xs text-amber-300 bg-amber-950/30 border border-amber-800/60 rounded-xl p-3">⚠️ No shift row found in <strong>${escapeHtml(tabObj.tabName)}</strong>'s Google Sheet tab for <strong>${escapeHtml(selectedDate)}</strong> yet.</p>`;

  if (row) {
    const rDraft = wsLogDrafts[getWsRowDraftKey(tabKey, row._sheetRow)] || {};
    const override = getRowOverrideForSheetRow(tabKey, row._sheetRow);
    const isDirty = Boolean(rDraft.notesDirty || rDraft.flagDirty || rDraft.amDirty);

    const dateVal = dateIdx !== -1 ? row[cleanHeaders[dateIdx]] || "" : "";
    const inVal = inIdx !== -1 ? row[cleanHeaders[inIdx]] || "—" : "—";
    const outVal = outIdx !== -1 ? row[cleanHeaders[outIdx]] || "—" : "—";
    const hrsVal = hrsIdx !== -1 ? row[cleanHeaders[hrsIdx]] || "—" : "—";

    const rawNotesHeader = notesIdx !== -1 ? headers[notesIdx] : "Notes";
    const rawFlagHeader = flagIdx !== -1 ? headers[flagIdx] : "Flag";
    const rawRedFlagHeader = redFlagIdx !== -1 ? headers[redFlagIdx] : "RED FLAG COMMS";

    const serverNote =
      override && override.notes !== undefined
        ? override.notes
        : row[notesKey] !== undefined
        ? row[notesKey]
        : row[rawNotesHeader] !== undefined
        ? row[rawNotesHeader]
        : row[rawNotesHeader.toLowerCase()] || row["notes"] || "";

    const serverFlag =
      override && override.flag !== undefined
        ? override.flag
        : row[flagKey] !== undefined
        ? row[flagKey]
        : row[rawFlagHeader] !== undefined
        ? row[rawFlagHeader]
        : row[rawFlagHeader.toLowerCase()] || row["flag"] || "";

    const amKey = `${tabKey}_row_${row._sheetRow}`;
    const serverRedFlag =
      override && override.amComms !== undefined
        ? override.amComms
        : row[redFlagKey] !== undefined
        ? row[redFlagKey]
        : row[rawRedFlagHeader] !== undefined
        ? row[rawRedFlagHeader]
        : siteAmComms[amKey] || "";

    const effectiveNote = rDraft.notesDirty ? rDraft.notesVal : serverNote;
    const effectiveFlag = rDraft.flagDirty ? rDraft.flagVal : serverFlag;
    const effectiveAm = rDraft.amDirty ? rDraft.amVal : serverRedFlag;
    const upperFlag = String(effectiveFlag).trim().toUpperCase();
    const isAmOpen = Boolean(expandedWsAmRows[amKey]);

    shiftCardHtml = `
      <div class="bg-slate-950 border ${isDirty ? "border-amber-500/60" : "border-slate-800"} rounded-xl p-3 space-y-3">
        <div class="flex flex-wrap items-center justify-start gap-4 border-b border-slate-800/80 pb-2 text-xs">
          <div class="flex flex-wrap items-center gap-3 font-mono">
            <div>
              <span class="text-[10px] text-slate-500 uppercase font-sans block">Sheet Date</span>
              <span class="text-slate-200 font-semibold">${escapeHtml(dateVal)}</span>
            </div>
            <div>
              <span class="text-[10px] text-slate-500 uppercase font-sans block">Shift</span>
              <span class="text-slate-300">${escapeHtml(inVal)} – ${escapeHtml(outVal)}</span>
            </div>
            <div>
              <span class="text-[10px] text-slate-500 uppercase font-sans block">Hours</span>
              <span class="text-teal-300 font-bold">${escapeHtml(hrsVal)}</span>
            </div>
          </div>

          ${
            flagCol
              ? `<div class="flex items-center gap-2 border-l border-slate-800 pl-3">
                  <span class="text-[10px] font-bold uppercase text-slate-400">Flag:</span>
                  <select onchange="window.stageWsFlagEdit('${safeTabKey}', '${tabObj.tabName}', ${row._sheetRow}, ${flagCol}, this.value, this)"
                          class="px-2.5 py-1 rounded border text-xs cursor-pointer ${getFlagSelectStyle(effectiveFlag)}">
                    <option value="" ${upperFlag === "" ? "selected" : ""}>-</option>
                    <option value="Green" ${upperFlag === "GREEN" ? "selected" : ""}>Green</option>
                    <option value="Yellow" ${upperFlag === "YELLOW" ? "selected" : ""}>Yellow</option>
                    <option value="Red" ${upperFlag === "RED" ? "selected" : ""}>Red</option>
                    <option value="RL" ${upperFlag === "RL" ? "selected" : ""}>RL</option>
                    <option value="EL" ${upperFlag === "EL" ? "selected" : ""}>EL</option>
                  </select>
                </div>`
              : ""
          }
        </div>

        ${
          notesCol
            ? `<div class="space-y-2">
                <label class="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">Notes &amp; Tags (Syncs to Sheet &amp; Dossier)</label>
                <textarea id="ws-note-box-${row._sheetRow}" rows="1"
                          oninput="window.autoResizeWsNote(this); window.stageWsNoteEdit('${safeTabKey}', '${tabObj.tabName}', ${row._sheetRow}, ${notesCol}, this.value)"
                          placeholder="Add TL note..."
                          class="ws-note-textarea w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border ${
                            rDraft.notesDirty ? "border-amber-500/80" : "border-slate-700"
                          } text-xs leading-relaxed text-slate-100 resize-y overflow-hidden focus:border-teal-500 focus:outline-none">${escapeHtml(effectiveNote)}</textarea>

                <div class="flex flex-wrap items-center justify-start gap-2">
                  <button type="button" onclick="window.toggleWsAmRow('${amKey}')"
                          class="text-[10px] font-bold px-2 py-0.5 rounded border cursor-pointer ${
                            effectiveAm.trim()
                              ? "bg-rose-950 text-rose-300 border-rose-800"
                              : "bg-slate-900 text-slate-400 border-slate-700 hover:text-rose-300"
                          }">
                    🚩 ${isAmOpen ? "Hide Comms" : effectiveAm.trim() ? "AM Comms (Logged)" : "+ AM Comms"}
                  </button>
                </div>

                ${
                  isAmOpen
                    ? `<div class="bg-rose-950/25 border border-rose-900/60 rounded-lg p-2 space-y-1">
                        <div class="text-[10px] font-bold text-rose-300 uppercase">🚩 AM Red Flag Comms (Syncs to Column G)</div>
                        <textarea id="ws-am-box-${row._sheetRow}" rows="2"
                                  oninput="window.stageWsAmEdit('${safeTabKey}', '${tabObj.tabName}', ${row._sheetRow}, ${redFlagCol}, '${amKey}', this.value)"
                                  placeholder="Log client escalations or AM follow-ups (pushes to Col G)..."
                                  class="w-full bg-slate-950 border ${
                                    rDraft.amDirty ? "border-amber-500/80" : "border-rose-900/70"
                                  } rounded p-1.5 text-xs text-rose-100">${escapeHtml(effectiveAm)}</textarea>
                      </div>`
                    : ""
                }
              </div>`
            : ""
        }
      </div>
    `;
  }

  return `
    <div class="sticky left-3 max-w-[calc(100vw-2.5rem)] bg-slate-900 border border-teal-800/70 rounded-xl p-3 sm:p-4 space-y-3.5 box-border">
      <div class="flex flex-wrap items-center justify-start gap-3 border-b border-slate-800 pb-2.5">
        <span class="text-xs font-bold text-white uppercase tracking-wider">Quick Align &amp; Logs: <strong class="text-teal-300">${escapeHtml(memberName)}</strong></span>
        <a href="va-detail.html#tab=${encodeURIComponent(tabKey)}&name=${encodeURIComponent(memberName)}"
           class="text-xs text-blue-400 hover:text-blue-300 underline">Open Full Dossier ↗</a>
        <button id="ws-save-logs-btn-${escapeHtml(tabKey)}" type="button"
                onclick="window.saveAllWsLogDrafts('${safeTabKey}')"
                class="${
                  dirtyCount > 0
                    ? "px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold text-xs shadow-lg ring-2 ring-amber-400/50 transition cursor-pointer"
                    : "px-3 py-1 rounded-lg bg-teal-700/80 hover:bg-teal-600 text-white font-semibold text-xs border border-teal-600/60 transition cursor-pointer"
                }">
          ${dirtyCount > 0 ? `💾 Save Log Changes (${dirtyCount})` : "💾 Save Log Changes"}
        </button>
      </div>

      <div class="space-y-1.5">
        <div class="text-[11px] font-bold text-slate-400 uppercase tracking-wider">
          📅 Shift Log Entry (${escapeHtml(resolvedRow ? resolvedRow.label : "Current")})
        </div>
        ${shiftCardHtml}
      </div>
    </div>
  `;
}

window.stageWsNoteEdit = (tabKey, tabName, sheetRow, colIndex, val) => {
  stageWsRowDraft(tabKey, sheetRow, {
    tabName,
    notesCol: colIndex,
    notesVal: val,
    notesDirty: true
  });
};

window.stageWsFlagEdit = (tabKey, tabName, sheetRow, colIndex, val, selectEl) => {
  stageWsRowDraft(tabKey, sheetRow, {
    tabName,
    flagCol: colIndex,
    flagVal: val,
    flagDirty: true
  });
  if (selectEl) {
    selectEl.className = `px-2.5 py-1 rounded border text-xs cursor-pointer ${getFlagSelectStyle(val)}`;
  }
  withWsFocusPreserved(() => renderSelectedDateView());
};

window.stageWsAmEdit = (tabKey, tabName, sheetRow, redFlagCol, amKey, val) => {
  stageWsRowDraft(tabKey, sheetRow, {
    tabName,
    redFlagCol: redFlagCol || 7,
    amKey,
    amVal: val,
    amDirty: true
  });
};

window.toggleWsAmRow = (amKey) => {
  expandedWsAmRows[amKey] = !expandedWsAmRows[amKey];
  withWsFocusPreserved(() => renderSelectedDateView());
};

window.saveAllWsLogDrafts = async (tabKey) => {
  const dirtyEntries = getWsActiveTabDirtyEntries(tabKey);
  if (!dirtyEntries.length) {
    showWsToast("No unsaved log changes to save.");
    return;
  }

  isSavingWsLogs = true;
  updateWsSaveBtnUI(tabKey);
  showWsToast(`Saving ${dirtyEntries.length} modified row(s) to Google Sheets & VA Dossier...`);

  try {
    const selectedTabData = latestDashboardData.selectedTabData || {};
    const tabObj = selectedTabData[tabKey];
    const amUpdates = {};

    const updatePromises = dirtyEntries.map(async (entry) => {
      const promises = [];
      const rowOverridePatch = { updatedAt: Date.now() };

      if (tabObj && Array.isArray(tabObj.rows)) {
        const targetRow = tabObj.rows.find((r) => r._sheetRow === entry.sheetRow);
        if (targetRow) {
          if (entry.notesDirty && tabObj.cleanHeaders && tabObj.colIndices) {
            const hIdx = tabObj.colIndices.indexOf(entry.notesCol);
            if (hIdx !== -1) targetRow[tabObj.cleanHeaders[hIdx]] = entry.notesVal;
            targetRow["Notes"] = entry.notesVal;
            targetRow["notes"] = entry.notesVal;
          }
          if (entry.flagDirty && tabObj.cleanHeaders && tabObj.colIndices) {
            const fIdx = tabObj.colIndices.indexOf(entry.flagCol);
            if (fIdx !== -1) targetRow[tabObj.cleanHeaders[fIdx]] = entry.flagVal;
            targetRow["Flag"] = entry.flagVal;
            targetRow["flag"] = entry.flagVal;
          }
          if (entry.amDirty) {
            const targetCol = entry.redFlagCol || 7;
            if (tabObj.cleanHeaders && tabObj.colIndices) {
              const rfIdx = tabObj.colIndices.indexOf(targetCol);
              if (rfIdx !== -1) targetRow[tabObj.cleanHeaders[rfIdx]] = entry.amVal;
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

      if (!latestDashboardData.siteData) latestDashboardData.siteData = {};
      if (!latestDashboardData.siteData.rowOverrides) latestDashboardData.siteData.rowOverrides = {};
      if (!latestDashboardData.siteData.rowOverrides[entry.tabKey]) {
        latestDashboardData.siteData.rowOverrides[entry.tabKey] = {};
      }
      latestDashboardData.siteData.rowOverrides[entry.tabKey][`row_${entry.sheetRow}`] = {
        ...(latestDashboardData.siteData.rowOverrides[entry.tabKey][`row_${entry.sheetRow}`] || {}),
        ...rowOverridePatch
      };

      promises.push(
        updateSiteData(`rowOverrides/${entry.tabKey}/row_${entry.sheetRow}`, rowOverridePatch)
      );

      await Promise.all(promises);
      delete wsLogDrafts[getWsRowDraftKey(entry.tabKey, entry.sheetRow)];
    });

    await Promise.all(updatePromises);

    if (Object.keys(amUpdates).length) {
      await updateSiteData("amComms", amUpdates);
    }

    showWsToast(`✓ Saved & synced ${dirtyEntries.length} row(s) to Google Sheets & VA Dossier!`);
  } catch (err) {
    showWsToast(`Error saving logs: ${err.message}`);
  } finally {
    isSavingWsLogs = false;
    hasDeferredWsRender = false;
    updateWsSaveBtnUI(tabKey);
    renderSelectedDateView();
  }
};

function renderSelectedDateView() {
  window.hideWsMemberHover();
  const tbody = document.getElementById("hs-tbody");
  const baseRows = isUsingManualPaste ? pastedRows : allFirebaseRows;
  const rawRowsForDay = selectedDate
    ? baseRows.filter((r) => String(r.date || "").trim() === selectedDate)
    : [];

  const selectedTabData = latestDashboardData.selectedTabData || {};
  const siteProfiles = (latestDashboardData.siteData && latestDashboardData.siteData.vaProfiles) || {};
  const wsHiddenSet = getWsHiddenSet();
  let activeHiddenCount = 0;

  const matchedTabKeys = new Set();

  // 1. Enrich present Hubstaff session rows
  const presentEnriched = rawRowsForDay.map((r) => {
    const resolvedTab = resolveTabEntryForMember(r.member);
    const tabKey = resolvedTab ? resolvedTab.tabKey : "";
    const tabObj = resolvedTab ? resolvedTab.tabObj : null;
    if (tabKey) matchedTabKeys.add(tabKey);

    const normName = String(r.member || "").trim().toLowerCase();
    const normTab = String(tabKey || "").trim().toLowerCase();
    const isHidden = wsHiddenSet.has(normName) || (normTab && wsHiddenSet.has(normTab));
    if (isHidden) activeHiddenCount++;

    const overviewVa = resolveOverviewVaForMember(r.member, tabKey, tabObj);
    const rowMeta = getMemberRowMetaForSelectedDate(tabKey, tabObj);
    const weekHours = computeMemberWeekRunningHours(r.member, tabKey, tabObj);

    return {
      ...r,
      _isPresent: true,
      _statusType: "present",
      _tabKey: tabKey,
      _flag: rowMeta.value,
      _flagMeta: rowMeta,
      _overviewVa: overviewVa,
      _weekHours: weekHours,
      _isHidden: isHidden,
      _sched: getMemberTimeOnlySchedule(r.member, tabObj)
    };
  });

  // 2. Synthesize active VAs from va-detail (selectedTabData) who are NOT present in Hubstaff for selectedDate
  const missingEnriched = [];
  if (selectedDate && !isUsingManualPaste) {
    Object.entries(selectedTabData).forEach(([tabKey, tabObj]) => {
      if (!tabObj || matchedTabKeys.has(tabKey)) return;
      const profile = siteProfiles[tabKey] || {};
      if (profile.active === false) return;

      const displayName = String(tabObj.fullName || tabObj.tabName || tabKey).trim();
      const normName = displayName.toLowerCase();
      const normTab = String(tabKey).trim().toLowerCase();
      const isHidden = wsHiddenSet.has(normName) || wsHiddenSet.has(normTab);
      if (isHidden) activeHiddenCount++;

      const schedObj = getTimeOnlyScheduleFromTabObj(tabObj);
      const rowMeta = getMemberRowMetaForSelectedDate(tabKey, tabObj);
      const statusEval = evaluateMissingVaStatus(
        displayName,
        tabObj.fullName,
        tabObj.tabName,
        schedObj,
        selectedDate,
        rowMeta.value
      );
      const overviewVa = resolveOverviewVaForMember(displayName, tabKey, tabObj);
      const weekHours = computeMemberWeekRunningHours(displayName, tabKey, tabObj);

      missingEnriched.push({
        key: `${selectedDate}__absent__${tabKey}`,
        date: selectedDate,
        member: displayName,
        started: "—",
        stopped: "—",
        totalSeconds: 0,
        totalDuration: "0:00:00",
        avgActivityPct: 0,
        sessions: [],
        _isPresent: false,
        _statusType: statusEval.statusType,
        _leavePolicy: statusEval.policy || "",
        _leaveReason: statusEval.reason || "",
        _tabKey: tabKey,
        _flag: rowMeta.value,
        _flagMeta: rowMeta,
        _overviewVa: overviewVa,
        _weekHours: weekHours,
        _isHidden: isHidden,
        _sched: schedObj
      });
    });
  }

  const allCombinedRows = [...presentEnriched, ...missingEnriched].filter(
    (r) => showWsHidden || !r._isHidden
  );

  updateWsHiddenControlsUI(activeHiddenCount);
  populateStartTimeFilterDropdown(allCombinedRows);

  // 3. Apply search, presence, start time, and activity filters
  const hasActiveFilter = Boolean(
    hsSearchQuery ||
      hsPresenceFilter !== "all" ||
      hsStartTimeFilter !== "all" ||
      hsActivityFilter !== "all"
  );
  if (hsClearFiltersBtn) {
    if (hasActiveFilter) hsClearFiltersBtn.classList.remove("hidden");
    else hsClearFiltersBtn.classList.add("hidden");
  }

  const filteredRowsForDay = allCombinedRows.filter((r) => {
    if (hsPresenceFilter === "present" && !r._isPresent) return false;
    if (hsPresenceFilter === "absent" && r._isPresent) return false;

    if (hsStartTimeFilter !== "all") {
      if (!r._sched || r._sched.startTime !== hsStartTimeFilter) return false;
    }

    if (hsActivityFilter !== "all") {
      if (!r._isPresent) return false;
      const act = Number(r.avgActivityPct) || 0;
      if (hsActivityFilter === "low" && act >= 30) return false;
      if (hsActivityFilter === "mid" && (act < 30 || act >= 50)) return false;
      if (hsActivityFilter === "high" && act < 50) return false;
    }

    if (hsSearchQuery) {
      const sessions = Array.isArray(r.sessions) ? r.sessions : [];
      const projStr = sessions.map((s) => `${s.project || ""} ${s.todo || ""}`).join(" ");
      const schedStr = r._sched ? `${r._sched.label} ${r._sched.shiftType}` : "";
      const focusStr = (r._overviewVa && r._overviewVa.coachingFocus) || "";
      const flagStr = r._flag || "";
      const noteStr = (r._flagMeta && r._flagMeta.noteText) || "";
      const statusStr =
        r._statusType === "leave"
          ? `on leave ${r._leavePolicy}`
          : r._statusType === "upcoming"
          ? "upcoming"
          : r._isPresent
          ? "present"
          : "not present absent";
      const haystack = `${r.member || ""} ${flagStr} ${noteStr} ${schedStr} ${projStr} ${statusStr} ${focusStr}`.toLowerCase();
      if (!haystack.includes(hsSearchQuery)) return false;
    }
    return true;
  });

  if (hsFilterCountLabel) {
    const presentCount = filteredRowsForDay.filter((r) => r._isPresent).length;
    const absentCount = filteredRowsForDay.filter((r) => !r._isPresent).length;
    hsFilterCountLabel.textContent = `Showing ${filteredRowsForDay.length} (${presentCount} present • ${absentCount} not present/leave)`;
  }

  // 4. Sort (Default: Schedule start time ascending, then alphabetical)
  const dirMult = hsSortDir === "asc" ? 1 : -1;
  const rowsForDay = [...filteredRowsForDay].sort((a, b) => {
    const va = getHsSortVal(a, hsSortCol);
    const vb = getHsSortVal(b, hsSortCol);
    if (typeof va === "number" && typeof vb === "number") {
      if (va !== vb) return (va - vb) * dirMult;
      return String(a.member || "").localeCompare(String(b.member || ""));
    }
    return String(va).localeCompare(String(vb)) * dirMult;
  });

  renderedRowsByKey.clear();
  rowsForDay.forEach((r) => renderedRowsByKey.set(r.key, r));

  // 5. KPIs reflect present members only
  const presentFilteredRows = rowsForDay.filter((r) => r._isPresent);
  const uniqueMembers = new Set(presentFilteredRows.map((r) => r.member));
  const grandTotalSec = presentFilteredRows.reduce((acc, r) => acc + (Number(r.totalSeconds) || 0), 0);
  const weightedTotalAct = presentFilteredRows.reduce(
    (acc, r) => acc + (Number(r.totalSeconds) || 0) * (Number(r.avgActivityPct) || 0),
    0
  );
  const overallAvgAct = grandTotalSec > 0 ? Math.round(weightedTotalAct / grandTotalSec) : 0;
  const lowActCount = presentFilteredRows.filter((r) => (Number(r.avgActivityPct) || 0) < 30).length;

  document.getElementById("hs-kpi-members").textContent = String(uniqueMembers.size);
  document.getElementById("hs-kpi-time").textContent = formatSeconds(grandTotalSec);

  const kpiActEl = document.getElementById("hs-kpi-activity");
  kpiActEl.textContent = presentFilteredRows.length ? `${overallAvgAct}%` : "-";
  kpiActEl.className =
    presentFilteredRows.length && overallAvgAct < 30
      ? "text-2xl font-bold text-rose-400 mt-0.5"
      : presentFilteredRows.length && overallAvgAct >= 50
      ? "text-2xl font-bold text-emerald-400 mt-0.5"
      : "text-2xl font-bold text-amber-300 mt-0.5";

  document.getElementById("hs-kpi-low").textContent = String(lowActCount);

  if (!rowsForDay.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="p-6 text-center text-slate-500">No members match ${escapeHtml(selectedDate || "this date")} / current filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = rowsForDay
    .map((r) => {
      const safeKey = String(r.key).replace(/'/g, "\\'");
      const safeMember = String(r.member || "").replace(/'/g, "\\'");
      const safeTabKey = String(r._tabKey || "").replace(/'/g, "\\'");
      const isSessionsExpanded = expandedRowKeys.has(r.key);
      const isAlignExpanded = expandedAlignMemberKey === r.key;
      const sessions = Array.isArray(r.sessions) ? r.sessions : [];
      const schedLabel = r._sched ? r._sched.label : "—";

      const rowMeta = r._flagMeta || {};
      const hasNote = Boolean(rowMeta.hasNote);
      const isUnflaggedWithNote = hasNote && !String(r._flag || "").trim();

      let presenceBadgeHtml = "";
      if (!r._isPresent) {
        if (r._statusType === "leave") {
          const tip = `${r._leavePolicy}${r._leaveReason ? ` — ${r._leaveReason}` : ""}`;
          presenceBadgeHtml = `<span title="${escapeHtml(tip)}" class="inline-flex items-center px-2 py-0.2 rounded-full text-[10px] font-bold bg-emerald-950/90 text-emerald-300 border border-emerald-700">🌴 On Leave</span>`;
        } else if (r._statusType === "upcoming") {
          presenceBadgeHtml = `<span title="Shift has not started yet" class="inline-flex items-center px-2 py-0.2 rounded-full text-[10px] font-semibold bg-sky-950/90 text-sky-300 border border-sky-700">⏳ Upcoming</span>`;
        } else {
          presenceBadgeHtml = `<span title="No Hubstaff session logged for this date" class="inline-flex items-center px-2 py-0.2 rounded-full text-[10px] font-bold bg-rose-950/90 text-rose-300 border border-rose-700">⚠️ Not Present</span>`;
        }
      }

      const noteIndicatorBadgeHtml = hasNote
        ? `<button type="button"
                   onclick="window.toggleWsAlignAccordion('${safeKey}')"
                   class="inline-flex items-center gap-1 px-1.5 py-0.2 rounded text-[10px] font-semibold border transition cursor-pointer ${
                     isUnflaggedWithNote
                       ? "bg-amber-950/90 text-amber-300 border-amber-700 hover:bg-amber-900"
                       : "bg-sky-950/80 text-sky-300 border-sky-800 hover:bg-sky-900"
                   }">
             📝 Note
           </button>`
        : "";

      const alignDrawerRow = isAlignExpanded
        ? `<tr class="bg-slate-950/95 border-b border-teal-800/60">
            <td colspan="9" class="p-3">
              ${buildWsQuickAlignHtml(r.member, r._tabKey || null)}
            </td>
          </tr>`
        : "";

      const subRows =
        r._isPresent && isSessionsExpanded
          ? `<tr>
              <td colspan="9" class="bg-slate-950/90 px-6 py-3 border-l-4 border-teal-500">
                <div class="text-[11px] font-bold text-teal-300 uppercase mb-2">
                  Sessions on ${escapeHtml(selectedDate)} — ${escapeHtml(r.member)}
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 text-xs">
                  ${sessions
                    .map(
                      (s) => `
                    <div class="bg-slate-900 border border-slate-800 rounded-lg p-2.5 flex items-center justify-between gap-2">
                      <div>
                        <div class="font-semibold text-slate-200">${escapeHtml(s.project || "Client Work")}</div>
                        ${s.todo ? `<div class="text-[10px] text-slate-400">${escapeHtml(s.todo)}</div>` : ""}
                        <div class="text-[10px] text-slate-400 font-mono mt-0.5">${escapeHtml(s.started || "—")} - ${escapeHtml(s.stopped || "—")}</div>
                      </div>
                      <div class="text-right font-mono shrink-0">
                        <div class="text-teal-300 font-bold">${escapeHtml(s.duration || "0:00:00")}</div>
                        <div class="text-[10px] mt-0.5">${formatConditionalActivityBadge(s.activity || "0%")}</div>
                      </div>
                    </div>`
                    )
                    .join("")}
                </div>
              </td>
            </tr>`
          : "";

      const rowTintClass = !r._isPresent
        ? r._statusType === "leave"
          ? "bg-emerald-950/10"
          : r._statusType === "upcoming"
          ? "bg-slate-900/40"
          : "bg-rose-950/15"
        : "";

      return `
        <tr class="hover:bg-slate-800/40 transition-colors ${rowTintClass} ${isAlignExpanded ? "bg-slate-900/80" : ""} ${r._isHidden ? "opacity-60 bg-slate-950/60" : ""}">
          <td class="px-3 py-2.5 text-center whitespace-nowrap">
            <div class="inline-flex items-center gap-1">
              <button type="button" onclick="window.toggleWsAlignAccordion('${safeKey}')"
                      class="px-2.5 py-1 rounded-md text-[11px] font-bold border transition cursor-pointer ${
                        isAlignExpanded
                          ? "bg-teal-700 text-white border-teal-500"
                          : "bg-slate-900 hover:bg-slate-800 text-teal-300 border-slate-700"
                      }">
                ${isAlignExpanded ? "− Close" : "+ Align"}
              </button>
              ${
                r._isHidden
                  ? `<button type="button" onclick="window.unhideWsMember('${safeMember}', '${safeTabKey}')"
                             title="Restore VA to Work Sessions"
                             class="px-2 py-1 rounded-md text-[10px] font-bold bg-amber-950 hover:bg-amber-900 text-amber-300 border border-amber-700 cursor-pointer">
                       Unhide
                     </button>`
                  : `<button type="button" onclick="window.hideWsMember('${safeMember}', '${safeTabKey}')"
                             title="Hide VA from Work Sessions"
                             class="px-2 py-1 rounded-md text-[10px] font-semibold bg-slate-900 hover:bg-rose-950/70 text-slate-400 hover:text-rose-300 border border-slate-800 hover:border-rose-800 cursor-pointer">
                       Hide
                     </button>`
              }
            </div>
          </td>
          <td class="px-4 py-2.5 font-bold whitespace-nowrap">
            <div class="inline-flex items-center gap-2"
                 onmouseenter="window.showWsMemberHover(this, '${safeKey}')"
                 onmouseleave="window.hideWsMemberHover()">
              <a href="va-detail.html#tab=${encodeURIComponent(r._tabKey || r.member)}&name=${encodeURIComponent(r.member)}"
                 onclick="try { sessionStorage.setItem('kitsune_target_tab', JSON.stringify({ id: '${safeTabKey}', name: '${safeMember}' })); } catch (_) {}"
                 class="${r._isPresent ? "text-white hover:text-teal-300" : "text-slate-300 hover:text-teal-300"} underline decoration-dotted decoration-teal-700 hover:decoration-teal-400 underline-offset-4 transition-colors cursor-pointer">
                ${escapeHtml(r.member)}
              </a>
              ${presenceBadgeHtml}
              ${noteIndicatorBadgeHtml}
              ${r._isHidden ? '<span class="text-[9px] px-1.5 py-0.2 rounded bg-slate-800 text-amber-300 border border-amber-700/60 font-mono">HIDDEN</span>' : ""}
            </div>
          </td>
          <td class="px-3 py-2.5 text-center whitespace-nowrap">
            ${renderInlineFlagSelectHtml(r)}
          </td>
          <td class="px-3 py-2.5 text-center font-mono whitespace-nowrap">
            <span class="inline-block px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-950 border border-slate-700 text-teal-200">
              ${escapeHtml(schedLabel)}
            </span>
          </td>
          <td class="px-3 py-2.5 text-center font-mono text-slate-300 whitespace-nowrap">${escapeHtml(r.started || "—")}</td>
          <td class="px-3 py-2.5 text-center font-mono text-slate-300 whitespace-nowrap">${escapeHtml(r.stopped || "—")}</td>
          <td class="px-3 py-2.5 text-center font-mono font-bold ${r._isPresent ? "text-teal-300" : "text-slate-500"} whitespace-nowrap">${escapeHtml(r.totalDuration || "0:00:00")}</td>
          <td class="px-3 py-2.5 text-center font-mono whitespace-nowrap">
            ${r._isPresent ? formatConditionalActivityBadge(`${r.avgActivityPct || 0}%`) : '<span class="text-slate-500">—</span>'}
          </td>
          <td class="px-3 py-2.5 text-center whitespace-nowrap">
            ${
              r._isPresent
                ? `<button type="button" onclick="window.toggleSessionDetails('${safeKey}')"
                           class="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-teal-300 text-[11px] font-semibold cursor-pointer">
                     ${isSessionsExpanded ? "Hide" : `${sessions.length} session(s)`}
                   </button>`
                : `<span class="text-[11px] text-slate-500 font-mono">0 sessions</span>`
            }
          </td>
        </tr>
        ${alignDrawerRow}
        ${subRows}
      `;
    })
    .join("");

  const resizeAllWsNotes = () => {
    tbody.querySelectorAll(".ws-note-textarea").forEach((ta) => window.autoResizeWsNote(ta));
  };
  resizeAllWsNotes();
  requestAnimationFrame(resizeAllWsNotes);
}
