// ==UserScript==
// @name         Kitsune Hubstaff Sync
// @namespace    https://app.hubstaff.com/
// @version      2.1
// @description  Directly fetches Hubstaff 7-day work sessions CSV and time-off requests to Firebase every 10 minutes.
// @match        https://app.hubstaff.com/reports/700726/*work_sessions*
// @match        https://app.hubstaff.com/organizations/700726/time_off_requests*
// @downloadURL  https://kitsune-va-dashboard.pages.dev/tampermonkey/kitsune-hubstaff-sync.user.js
// @updateURL    https://kitsune-va-dashboard.pages.dev/tampermonkey/kitsune-hubstaff-sync.user.js
// @grant        GM_xmlhttpRequest
// @connect      lva-dashboards-default-rtdb.asia-southeast1.firebasedatabase.app
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  const FIREBASE_SESSIONS_ENDPOINT =
    "https://lva-dashboards-default-rtdb.asia-southeast1.firebasedatabase.app/kitsuneDashboard/hubstaffLive.json";
  const FIREBASE_TIMEOFF_ENDPOINT =
    "https://lva-dashboards-default-rtdb.asia-southeast1.firebasedatabase.app/kitsuneDashboard/hubstaffTimeOff.json";
  const HUBSTAFF_TIMEOFF_BASE_URL =
    "https://app.hubstaff.com/organizations/700726/time_off_requests";

  const TEN_MINUTES_MS = 5 * 60 * 1000;
  const href = window.location.href;

  // Helper using GM_xmlhttpRequest to bypass Hubstaff CSP restrictions on external Firebase calls
  function requestJson(url, options = {}) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === "function") {
        GM_xmlhttpRequest({
          method: options.method || "GET",
          url,
          headers: options.headers || {},
          data: options.body || undefined,
          onload: (res) => {
            if (res.status >= 200 && res.status < 300) {
              try {
                resolve(res.responseText ? JSON.parse(res.responseText) : null);
              } catch {
                resolve(res.responseText);
              }
            } else {
              reject(new Error(`HTTP ${res.status}`));
            }
          },
          onerror: () => reject(new Error("Network error contacting Firebase"))
        });
      } else {
        fetch(url, options)
          .then(async (res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json();
          })
          .then(resolve)
          .catch(reject);
      }
    });
  }

  function formatCountdown(msRemaining) {
    const totalSeconds = Math.max(0, Math.ceil(msRemaining / 1000));
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  // =========================================================================
  // ROUTE 1: WORK SESSIONS PAGE
  // =========================================================================
  if (/\/reports\/700726\/.*work_sessions/.test(href)) {
    let isSyncRunning = false;
    let nextSyncAt = Date.now() + TEN_MINUTES_MS;
    let lastSummaryPrefix = "⏳ Kitsune Sync: Ready";

    const hud = document.createElement("div");
    hud.style.cssText =
      "position:fixed;bottom:14px;right:14px;z-index:99999;background:#0f172a;color:#e2e8f0;border:1px solid #0d9488;border-radius:10px;padding:9px 13px;font-family:monospace;font-size:12px;box-shadow:0 10px 25px rgba(0,0,0,0.45);display:flex;align-items:center;gap:10px;";
    hud.innerHTML = `
      <span id="kitsune-ext-status">⏳ Kitsune Sync: Ready (next sync is in 10:00)</span>
      <button id="kitsune-ext-now" style="background:#0d9488;color:#fff;border:none;border-radius:6px;padding:4px 8px;cursor:pointer;font-weight:bold;">Sync Now</button>
    `;
    document.body.appendChild(hud);

    const statusEl = document.getElementById("kitsune-ext-status");
    const syncBtnEl = document.getElementById("kitsune-ext-now");

    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function renderHudCountdown() {
      if (isSyncRunning) return;
      const remaining = nextSyncAt - Date.now();
      if (remaining <= 0) {
        runFull7DaySync(true);
        return;
      }
      statusEl.textContent = `${lastSummaryPrefix} (next sync is in ${formatCountdown(remaining)})`;
    }

    function resetTenMinuteCountdown() {
      nextSyncAt = Date.now() + TEN_MINUTES_MS;
      renderHudCountdown();
    }

    setInterval(renderHudCountdown, 1000);
    syncBtnEl.addEventListener("click", () => runFull7DaySync(true));

    function formatLocalIsoDate(dateObj) {
      const yyyy = dateObj.getFullYear();
      const mm = String(dateObj.getMonth() + 1).padStart(2, "0");
      const dd = String(dateObj.getDate()).padStart(2, "0");
      return `${yyyy}-${mm}-${dd}`;
    }

    function getLast7DaysRange() {
      const end = new Date();
      const start = new Date();
      start.setDate(end.getDate() - 6);
      return {
        dateStart: formatLocalIsoDate(start),
        dateEnd: formatLocalIsoDate(end)
      };
    }

    async function selectLast7DaysInPicker() {
      const pickerInput = document.querySelector('input[data-testid="date-range-picker-input"]');
      if (!pickerInput) return false;

      const beforeVal = pickerInput.value;
      pickerInput.click();
      await sleep(300);

      const candidates = Array.from(document.querySelectorAll('li[data-range-key="Last 7 days"]'));
      const last7Option =
        candidates.find((el) => el.offsetParent !== null) || candidates[candidates.length - 1];

      if (!last7Option) {
        document.body.click();
        return false;
      }

      last7Option.click();
      await sleep(250);

      const applyBtns = Array.from(
        document.querySelectorAll(".daterangepicker .applyBtn, .daterangepicker button.btn-success")
      );
      const visibleApply = applyBtns.find((btn) => btn.offsetParent !== null);
      if (visibleApply) {
        visibleApply.click();
      }

      for (let i = 0; i < 10; i++) {
        await sleep(200);
        if (pickerInput.value && pickerInput.value !== beforeVal) {
          await sleep(500);
          break;
        }
      }

      return true;
    }

    function getSelectedTeamsFromUrl() {
      const currentParams = new URLSearchParams(window.location.search);
      const teams = currentParams.getAll("filters[teams][]").filter(Boolean);
      return teams.length ? teams : ["team:225763"];
    }

    function buildHubstaffCsvUrl(dateStart, dateEnd) {
      const url = new URL("https://app.hubstaff.com/reports/700726/team/work_sessions");
      url.searchParams.set("format", "csv");
      url.searchParams.set("background", "false");

      getSelectedTeamsFromUrl().forEach((teamId) => {
        url.searchParams.append("filters[teams][]", teamId);
      });

      url.searchParams.set("filters[projects]", "");
      url.searchParams.set("filters[tasks]", "");
      url.searchParams.set("filters[clients]", "");
      url.searchParams.set("filters[activity_level]", "");
      url.searchParams.set("filters[time_types]", "");
      url.searchParams.set("filters[client_types]", "");
      url.searchParams.set("filters[include_archived]", "true");
      url.searchParams.set("filters[show_manual]", "false");
      url.searchParams.set("filters[show_client]", "false");
      url.searchParams.set("filters[show_projects]", "true");
      url.searchParams.set("filters[show_tasks]", "false");
      url.searchParams.set("filters[show_started]", "true");
      url.searchParams.set("filters[show_stopped]", "true");
      url.searchParams.set("filters[show_duration]", "true");
      url.searchParams.set("filters[show_activity]", "true");
      url.searchParams.set("filters[show_notes]", "false");
      url.searchParams.set("filters[group_by_totals]", "false");
      url.searchParams.set("date", dateStart);
      url.searchParams.set("date_end", dateEnd);
      url.searchParams.set("group_index", "21");
      url.searchParams.set("group_by", "date");
      return url.toString();
    }

    function buildFallbackExportCsvUrl(dateStart, dateEnd) {
      const exportAnchor = document.querySelector('a[href*="format=csv"][href*="work_sessions"]');
      if (!exportAnchor || !exportAnchor.href) return "";
      const url = new URL(exportAnchor.href, window.location.origin);
      url.searchParams.set("format", "csv");
      url.searchParams.set("background", "false");
      url.searchParams.set("date", dateStart);
      url.searchParams.set("date_end", dateEnd);
      return url.toString();
    }

    async function fetch7DayCsvText(dateStart, dateEnd) {
      const primaryUrl = buildHubstaffCsvUrl(dateStart, dateEnd);
      let csvRes = await fetch(primaryUrl, {
        credentials: "include",
        cache: "no-store",
        headers: { Accept: "text/csv,*/*" }
      });

      if (!csvRes.ok) {
        const fallbackUrl = buildFallbackExportCsvUrl(dateStart, dateEnd);
        if (fallbackUrl) {
          csvRes = await fetch(fallbackUrl, {
            credentials: "include",
            cache: "no-store",
            headers: { Accept: "text/csv,*/*" }
          });
        }
      }

      if (!csvRes.ok) {
        throw new Error(`Hubstaff CSV HTTP ${csvRes.status}`);
      }

      return await csvRes.text();
    }

    function parseCsvRows(csvText) {
      const lines = String(csvText || "")
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);

      if (lines.length < 2) return [];

      const parseLine = (line) => {
        const result = [];
        let current = "";
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
              current += '"';
              i++;
            } else {
              inQuotes = !inQuotes;
            }
          } else if (ch === "," && !inQuotes) {
            result.push(current.trim());
            current = "";
          } else {
            current += ch;
          }
        }
        result.push(current.trim());
        return result;
      };

      const headers = parseLine(lines[0]).map((h) => h.toLowerCase());
      return lines.slice(1).map((line) => {
        const vals = parseLine(line);
        const obj = {};
        headers.forEach((h, idx) => {
          obj[h] = vals[idx] !== undefined ? vals[idx] : "";
        });
        return obj;
      });
    }

    function formatIsoDateLabel(isoDate) {
      const clean = String(isoDate || "").trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
        const d = new Date(`${clean}T00:00:00`);
        if (!isNaN(d.getTime())) {
          return d.toLocaleDateString("en-US", {
            weekday: "short",
            month: "short",
            day: "numeric",
            year: "numeric"
          });
        }
      }
      return clean || "Current Report";
    }

    function formatIsoTimestampTo12h(isoStr) {
      const clean = String(isoStr || "").trim();
      if (!clean) return "—";
      const d = new Date(clean);
      if (!isNaN(d.getTime())) {
        return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
      }
      return clean;
    }

    function parseDurationToSeconds(durStr) {
      const parts = String(durStr || "").trim().split(":").map(Number);
      if (parts.length === 3) return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
      if (parts.length === 2) return (parts[0] || 0) * 60 + (parts[1] || 0);
      return 0;
    }

    function formatSeconds(totalSec) {
      const h = Math.floor(totalSec / 3600);
      const m = Math.floor((totalSec % 3600) / 60);
      const s = totalSec % 60;
      return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }

    function sanitizeKey(str) {
      return String(str || "")
        .trim()
        .replace(/[.#$\[\]\/\s]+/g, "_")
        .replace(/^_+|_+$/g, "");
    }

    function getActiveSavedFilterName() {
      const activeItem = document.querySelector(".report-saved-filter-list--item.active");
      if (activeItem) return activeItem.textContent.trim();
      return "Last 7 Days";
    }

    function buildPayloadFromCsv(csvText, dateRangeLabel) {
      const rawRecords = parseCsvRows(csvText);
      if (!rawRecords.length) {
        throw new Error("CSV returned 0 rows");
      }

      const activeFilterName = getActiveSavedFilterName();
      const grouped = {};

      rawRecords.forEach((r) => {
        const rawDate = r["date"] || "";
        const dateLabel = formatIsoDateLabel(rawDate);
        const member = (r["member"] || r["user"] || "").trim();
        const project = (r["project"] || r["organization"] || "Client Work").trim();
        const todo = (r["to-do"] || r["todo"] || r["task"] || "").trim();
        const started = formatIsoTimestampTo12h(r["started"] || r["start"]);
        const stopped = formatIsoTimestampTo12h(r["stopped"] || r["stop"]);
        const duration = (r["duration"] || "").trim();
        const activity = (r["activity"] || "0%").trim();

        if (!member || !duration || !duration.includes(":")) return;

        const sec = parseDurationToSeconds(duration);
        const actPct = parseFloat(activity.replace("%", "")) || 0;
        const key = sanitizeKey(`${dateLabel}__${member}`);

        if (!grouped[key]) {
          grouped[key] = {
            key,
            date: dateLabel,
            dateIso: rawDate,
            member,
            projects: [],
            started: started || "—",
            stopped: stopped || "—",
            totalSeconds: 0,
            weightedActSum: 0,
            sessions: []
          };
        }

        const rec = grouped[key];
        if (project && !rec.projects.includes(project)) rec.projects.push(project);
        if (stopped && stopped !== "—") rec.stopped = stopped;
        rec.totalSeconds += sec;
        rec.weightedActSum += sec * actPct;
        rec.sessions.push({
          project,
          todo,
          started: started || "—",
          stopped: stopped || "—",
          duration,
          activity
        });
      });

      const rows = Object.values(grouped).map((r) => ({
        key: r.key,
        date: r.date,
        dateIso: r.dateIso,
        member: r.member,
        projectLabel: r.projects.join(", ") || "Client Work",
        started: r.started,
        stopped: r.stopped,
        totalSeconds: r.totalSeconds,
        totalDuration: formatSeconds(r.totalSeconds),
        avgActivityPct: r.totalSeconds > 0 ? Math.round(r.weightedActSum / r.totalSeconds) : 0,
        sessions: r.sessions
      }));

      return {
        source: "tampermonkey-direct-csv-10m",
        filterName: activeFilterName,
        dateRangeLabel,
        syncedAt: new Date().toISOString(),
        rows
      };
    }

    function parseTimeOffDocument(doc, fallbackStatus = "Submitted") {
      const extractTooltipOrText = (cell) => {
        if (!cell) return "";
        const tip = cell.querySelector("[data-bs-original-title], [data-original-title]");
        if (tip) {
          const title = tip.getAttribute("data-bs-original-title") || tip.getAttribute("data-original-title");
          if (title && title.trim()) return title.trim();
        }
        return cell.textContent.trim();
      };

      const tabCounts = { submitted: 0, approved: 0, denied: 0, all: 0, activeTab: fallbackStatus };
      doc.querySelectorAll("#time_off_requests .nav-tabs li").forEach((li) => {
        const txt = li.textContent.trim();
        const match = txt.match(/^(Submitted|Approved|Denied|All)\s*\((\d+)\)/i);
        if (match) {
          tabCounts[match[1].toLowerCase()] = parseInt(match[2], 10) || 0;
          if (li.classList.contains("active")) tabCounts.activeTab = match[1];
        }
      });

      const rowEls = Array.from(doc.querySelectorAll('tr[data-testid="time-off-request-row"]'));
      const requests = rowEls.map((tr) => {
        const tds = Array.from(tr.querySelectorAll("td"));
        const checkbox = tr.querySelector('input[data-testid="time-off-request-checkbox"], input[type="checkbox"]');
        const offset = checkbox ? 1 : 0;

        const actionLink = tr.querySelector("[data-time-off-request-id]");
        const id =
          (checkbox && checkbox.value) ||
          (actionLink && actionLink.getAttribute("data-time-off-request-id")) ||
          `to_${Math.random().toString(36).slice(2, 9)}`;

        const memberCell = tds[offset + 0];
        const policyCell = tds[offset + 1];
        const reasonCell = tds[offset + 2];
        const startCell = tds[offset + 3];
        const endCell = tds[offset + 4];
        const hoursCell = tds[offset + 5];
        const statusCell = tds[offset + 6];
        const reqOnCell = tds[offset + 7];

        const startTimeEl = startCell ? startCell.querySelector("time") : null;
        const startLabel = startTimeEl ? startTimeEl.textContent.trim() : startCell ? startCell.textContent.trim() : "";
        const startIso = startTimeEl ? startTimeEl.getAttribute("datetime") || "" : "";
        const startTooltip = extractTooltipOrText(startCell);

        const endTimeEl = endCell ? endCell.querySelector("time") : null;
        const endLabel = endTimeEl ? endTimeEl.textContent.trim() : endCell ? endCell.textContent.trim() : "";
        const endIso = endTimeEl ? endTimeEl.getAttribute("datetime") || "" : "";
        const endTooltip = extractTooltipOrText(endCell);

        const reqTimeEl = reqOnCell ? reqOnCell.querySelector("time") : null;
        const requestedOn = reqTimeEl ? reqTimeEl.textContent.trim() : reqOnCell ? reqOnCell.textContent.trim() : "";

        return {
          id,
          member: extractTooltipOrText(memberCell),
          policy: extractTooltipOrText(policyCell),
          reason: reasonCell ? reasonCell.textContent.trim() : "",
          startLabel,
          startIso,
          startTooltip,
          endLabel,
          endIso,
          endTooltip,
          hours: hoursCell ? hoursCell.textContent.trim() : "",
          status: statusCell ? statusCell.textContent.trim() : fallbackStatus,
          requestedOn
        };
      });

      return { tabCounts, requests };
    }

    function isThisMonthOrUpcoming(req) {
      const now = new Date();
      const firstOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      const rawDate = req.endIso || req.endLabel || req.startIso || req.startLabel;
      if (!rawDate) return true;
      const parsed = new Date(rawDate);
      return isNaN(parsed.getTime()) ? true : parsed >= firstOfThisMonth;
    }

    async function fetchTimeOffByStatus(statusValue) {
      const url = new URL(HUBSTAFF_TIMEOFF_BASE_URL);
      url.searchParams.set("filters[all_dates]", "on");
      url.searchParams.set("filters[date]", "2023-01-01");
      url.searchParams.set("filters[date_end]", "2027-12-31");
      url.searchParams.set("filters[status]", String(statusValue));
      url.searchParams.set("page", "1");
      url.searchParams.set("_t", String(Date.now()));

      const res = await fetch(url.toString(), {
        credentials: "include",
        cache: "no-store",
        headers: {
          Accept: "text/html,application/xhtml+xml"
        }
      });
      if (!res.ok) throw new Error(`Time Off HTTP ${res.status}`);
      const html = await res.text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      return parseTimeOffDocument(doc, statusValue === 1 ? "Approved" : "Submitted");
    }

    async function fetchAndPushTimeOffRequests() {
      const subParsed = await fetchTimeOffByStatus(0);
      const appParsed = await fetchTimeOffByStatus(1);
      const approvedRequests = appParsed.requests.filter(isThisMonthOrUpcoming);

      const payload = {
        source: "tampermonkey-background-fetch",
        syncedAt: new Date().toISOString(),
        tabCounts: appParsed.tabCounts.approved ? appParsed.tabCounts : subParsed.tabCounts,
        activeTab: "Submitted & Approved",
        requests: subParsed.requests,
        approvedRequests
      };

      await requestJson(FIREBASE_TIMEOFF_ENDPOINT, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

      return {
        submittedCount: subParsed.requests.length,
        approvedCount: approvedRequests.length
      };
    }

    async function runFull7DaySync(resetSchedule = false) {
      if (isSyncRunning) return;
      isSyncRunning = true;
      syncBtnEl.disabled = true;
      syncBtnEl.style.opacity = "0.65";

      if (resetSchedule) {
        nextSyncAt = Date.now() + TEN_MINUTES_MS;
      }

      try {
        statusEl.textContent = "⏳ Selecting Last 7 days in date picker...";
        await selectLast7DaysInPicker();

        const { dateStart, dateEnd } = getLast7DaysRange();
        const dateRangeLabel = `${dateStart} to ${dateEnd}`;

        statusEl.textContent = `⏳ Fetching 7d CSV (${dateStart} → ${dateEnd})...`;
        const csvText = await fetch7DayCsvText(dateStart, dateEnd);

        if (csvText.trim().startsWith("<!DOCTYPE") || csvText.trim().startsWith("<html")) {
          throw new Error("Hubstaff session expired — refresh tab & sign in");
        }

        const payload = buildPayloadFromCsv(csvText, dateRangeLabel);
        const sessionCount = payload.rows.length;

        statusEl.textContent = `⏳ Pushing ${sessionCount} rows to Firebase...`;
        await requestJson(FIREBASE_SESSIONS_ENDPOINT, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        statusEl.textContent = "⏳ Fetching Submitted & Approved Time Off...";
        const { submittedCount, approvedCount } = await fetchAndPushTimeOffRequests();

        const timeStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        lastSummaryPrefix = `✓ Synced ${sessionCount} rows (7d), ${submittedCount} pending & ${approvedCount} approved at ${timeStr}`;
        nextSyncAt = Date.now() + TEN_MINUTES_MS;
      } catch (err) {
        lastSummaryPrefix = `⚠️ ${err.message}`;
        nextSyncAt = Date.now() + TEN_MINUTES_MS;
        console.error("[Kitsune Userscript]", err);
      } finally {
        isSyncRunning = false;
        syncBtnEl.disabled = false;
        syncBtnEl.style.opacity = "1";
        renderHudCountdown();
      }
    }

    resetTenMinuteCountdown();
    setTimeout(() => runFull7DaySync(true), 2500);
  }

  // =========================================================================
  // ROUTE 2: TIME OFF REQUESTS PAGE
  // =========================================================================
  if (/\/organizations\/700726\/time_off_requests/.test(href)) {
    let isSyncRunning = false;
    let nextSyncAt = Date.now() + TEN_MINUTES_MS;
    let lastSummaryPrefix = "⏳ Kitsune Time Off: Ready";

    const hud = document.createElement("div");
    hud.style.cssText =
      "position:fixed;bottom:14px;right:14px;z-index:99999;background:#0f172a;color:#e2e8f0;border:1px solid #0d9488;border-radius:10px;padding:9px 13px;font-family:monospace;font-size:12px;box-shadow:0 10px 25px rgba(0,0,0,0.45);display:flex;align-items:center;gap:10px;";
    hud.innerHTML = `
      <span id="kitsune-to-status">⏳ Kitsune Time Off: Ready (next sync is in 10:00)</span>
      <button id="kitsune-to-now" style="background:#0d9488;color:#fff;border:none;border-radius:6px;padding:4px 8px;cursor:pointer;font-weight:bold;">Sync Now</button>
    `;
    document.body.appendChild(hud);

    const statusEl = document.getElementById("kitsune-to-status");
    const syncBtnEl = document.getElementById("kitsune-to-now");

    function renderHudCountdown() {
      if (isSyncRunning) return;
      const remaining = nextSyncAt - Date.now();
      if (remaining <= 0) {
        syncTimeOff(true);
        return;
      }
      statusEl.textContent = `${lastSummaryPrefix} (next sync is in ${formatCountdown(remaining)})`;
    }

    function resetTenMinuteCountdown() {
      nextSyncAt = Date.now() + TEN_MINUTES_MS;
      renderHudCountdown();
    }

    setInterval(renderHudCountdown, 1000);
    syncBtnEl.addEventListener("click", () => syncTimeOff(true));

    function extractTooltipOrText(cell) {
      if (!cell) return "";
      const tip = cell.querySelector("[data-bs-original-title], [data-original-title]");
      if (tip) {
        const title = tip.getAttribute("data-bs-original-title") || tip.getAttribute("data-original-title");
        if (title && title.trim()) return title.trim();
      }
      return cell.textContent.trim();
    }

    function parseTabCounts(rootDoc) {
      const counts = { submitted: 0, approved: 0, denied: 0, all: 0, activeTab: "Approved" };
      rootDoc.querySelectorAll("#time_off_requests .nav-tabs li").forEach((li) => {
        const txt = li.textContent.trim();
        const match = txt.match(/^(Submitted|Approved|Denied|All)\s*\((\d+)\)/i);
        if (match) {
          const key = match[1].toLowerCase();
          counts[key] = parseInt(match[2], 10) || 0;
          if (li.classList.contains("active")) {
            counts.activeTab = match[1];
          }
        }
      });
      return counts;
    }

    function scrapeLiveDomRows(rootDoc, fallbackStatus = "Approved") {
      const tabCounts = parseTabCounts(rootDoc);
      const rowEls = Array.from(rootDoc.querySelectorAll('tr[data-testid="time-off-request-row"]'));

      const rows = rowEls.map((tr) => {
        const tds = Array.from(tr.querySelectorAll("td"));
        const checkbox = tr.querySelector('input[data-testid="time-off-request-checkbox"]');
        const actionLink = tr.querySelector("[data-time-off-request-id]");
        const id =
          (checkbox && checkbox.value) ||
          (actionLink && actionLink.getAttribute("data-time-off-request-id")) ||
          `to_${Math.random().toString(36).slice(2, 9)}`;

        const member = extractTooltipOrText(tds[1]);
        const policy = extractTooltipOrText(tds[2]);
        const reason = tds[3] ? tds[3].textContent.trim() : "";

        const startTimeEl = tds[4] ? tds[4].querySelector("time") : null;
        const startLabel = startTimeEl ? startTimeEl.textContent.trim() : tds[4] ? tds[4].textContent.trim() : "";
        const startIso = startTimeEl ? startTimeEl.getAttribute("datetime") || "" : "";
        const startTooltip = extractTooltipOrText(tds[4]);

        const endTimeEl = tds[5] ? tds[5].querySelector("time") : null;
        const endLabel = endTimeEl ? endTimeEl.textContent.trim() : tds[5] ? tds[5].textContent.trim() : "";
        const endIso = endTimeEl ? endTimeEl.getAttribute("datetime") || "" : "";
        const endTooltip = extractTooltipOrText(tds[5]);

        const hours = tds[6] ? tds[6].textContent.trim() : "";
        const status = tds[7] ? tds[7].textContent.trim() : fallbackStatus;

        const reqTimeEl = tds[8] ? tds[8].querySelector("time") : null;
        const requestedOn = reqTimeEl ? reqTimeEl.textContent.trim() : tds[8] ? tds[8].textContent.trim() : "";

        return {
          id,
          member,
          policy,
          reason,
          startLabel,
          startIso,
          startTooltip,
          endLabel,
          endIso,
          endTooltip,
          hours,
          status,
          requestedOn
        };
      });

      return { tabCounts, rows };
    }

    function isCurrentOrUpcomingMonth(req) {
      const now = new Date();
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);

      const parseCandidate = (isoStr, labelStr) => {
        if (isoStr) {
          const d = new Date(isoStr);
          if (!isNaN(d.getTime())) return d;
        }
        if (labelStr) {
          const d = new Date(labelStr);
          if (!isNaN(d.getTime())) return d;
        }
        return null;
      };

      const startDate = parseCandidate(req.startIso, req.startLabel);
      const endDate = parseCandidate(req.endIso, req.endLabel) || startDate;

      if (!startDate && !endDate) return true;
      return (endDate && endDate >= monthStart) || (startDate && startDate >= monthStart);
    }

    async function fetchTimeOffPage(statusCode, page = 1) {
      const url = new URL(HUBSTAFF_TIMEOFF_BASE_URL);
      url.searchParams.set("filters[all_dates]", "on");
      url.searchParams.set("filters[status]", String(statusCode));
      url.searchParams.append("filters[teams][]", "team:225763");
      if (page > 1) url.searchParams.set("page", String(page));
      url.searchParams.set("_t", String(Date.now()));

      const pageRes = await fetch(url.toString(), {
        credentials: "include",
        cache: "no-store"
      });
      if (!pageRes.ok) throw new Error(`Time Off HTTP ${pageRes.status}`);
      const html = await pageRes.text();
      return new DOMParser().parseFromString(html, "text/html");
    }

    async function syncTimeOff(resetSchedule = false) {
      if (isSyncRunning) return;
      isSyncRunning = true;
      syncBtnEl.disabled = true;
      syncBtnEl.style.opacity = "0.65";

      if (resetSchedule) {
        nextSyncAt = Date.now() + TEN_MINUTES_MS;
      }

      try {
        statusEl.textContent = "⏳ Reading live Time Off table...";
        const liveScraped = scrapeLiveDomRows(document);

        const liveSubmitted = liveScraped.rows.filter(
          (r) => String(r.status).toLowerCase() === "submitted"
        );
        const liveApproved = liveScraped.rows.filter(
          (r) => String(r.status).toLowerCase() === "approved" && isCurrentOrUpcomingMonth(r)
        );

        let fetchedSubmitted = [];
        let fetchedApproved = [];
        let latestCounts = liveScraped.tabCounts;

        try {
          const subDoc = await fetchTimeOffPage(0, 1);
          const subParsed = scrapeLiveDomRows(subDoc, "Submitted");
          fetchedSubmitted = subParsed.rows;
          if (subParsed.tabCounts.submitted || subParsed.tabCounts.approved) {
            latestCounts = subParsed.tabCounts;
          }
        } catch (_) {}

        try {
          for (let page = 1; page <= 5; page++) {
            const appDoc = await fetchTimeOffPage(1, page);
            const appParsed = scrapeLiveDomRows(appDoc, "Approved");
            if (!appParsed.rows.length) break;

            let foundCurrentOrFuture = false;
            appParsed.rows.forEach((req) => {
              if (isCurrentOrUpcomingMonth(req)) {
                foundCurrentOrFuture = true;
                fetchedApproved.push(req);
              }
            });
            if (!foundCurrentOrFuture) break;
          }
        } catch (_) {}

        let existingData = {};
        try {
          existingData = (await requestJson(FIREBASE_TIMEOFF_ENDPOINT)) || {};
        } catch (_) {}

        const submittedMap = new Map();
        (liveSubmitted.length ? liveSubmitted : fetchedSubmitted.length ? fetchedSubmitted : existingData.requests || [])
          .forEach((r) => submittedMap.set(r.id, r));

        const approvedMap = new Map();
        (liveApproved.length ? liveApproved : fetchedApproved.length ? fetchedApproved : existingData.approvedRequests || [])
          .forEach((r) => {
            if (isCurrentOrUpcomingMonth(r)) approvedMap.set(r.id, r);
          });

        const finalSubmitted = Array.from(submittedMap.values());
        const finalApproved = Array.from(approvedMap.values());

        const payload = {
          source: "tampermonkey-timeoff-dom",
          syncedAt: new Date().toISOString(),
          tabCounts: latestCounts,
          activeTab: liveScraped.tabCounts.activeTab || "Approved",
          requests: finalSubmitted,
          approvedRequests: finalApproved
        };

        await requestJson(FIREBASE_TIMEOFF_ENDPOINT, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        const timeStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        lastSummaryPrefix = `✓ Synced ${finalSubmitted.length} pending & ${finalApproved.length} approved at ${timeStr}`;
        nextSyncAt = Date.now() + TEN_MINUTES_MS;
      } catch (err) {
        lastSummaryPrefix = `⚠️ ${err.message}`;
        nextSyncAt = Date.now() + TEN_MINUTES_MS;
        console.error("[Kitsune Time Off Userscript]", err);
      } finally {
        isSyncRunning = false;
        syncBtnEl.disabled = false;
        syncBtnEl.style.opacity = "1";
        renderHudCountdown();
      }
    }

    resetTenMinuteCountdown();
    setTimeout(() => syncTimeOff(true), 2000);
  }
})();
