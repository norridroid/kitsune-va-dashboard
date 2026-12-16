const ORG_ID = "700726";
const TEAM_ID = "225763";
const FB_ROOT =
  "https://lva-dashboards-default-rtdb.asia-southeast1.firebasedatabase.app/kitsuneDashboard";
const FB_SITE_BASE = `${FB_ROOT}/siteData`;
const FB_SESSIONS_ENDPOINT = `${FB_ROOT}/hubstaffLive.json`;
const FB_TIMEOFF_ENDPOINT = `${FB_ROOT}/hubstaffTimeOff.json`;

let memAccessToken = null;
let memExpiresAt = 0;

function toManilaParts(dateInput) {
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) {
    return { dateIso: "", dateLabel: "Current Report", timeStr: "—", ms: 0 };
  }

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(d);

  const getPart = (t) => (parts.find((p) => p.type === t) || {}).value || "";
  const dateIso = `${getPart("year")}-${getPart("month")}-${getPart("day")}`;

  const anchor = new Date(`${dateIso}T12:00:00Z`);
  const dateLabel = anchor.toLocaleDateString("en-US", {
    timeZone: "Asia/Manila",
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric"
  });

  const timeStr = d.toLocaleTimeString("en-US", {
    timeZone: "Asia/Manila",
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  });

  return { dateIso, dateLabel, timeStr, ms: d.getTime() };
}

function formatSeconds(totalSec) {
  const s = Math.max(0, Math.round(Number(totalSec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function sanitizeKey(str) {
  return String(str || "")
    .trim()
    .replace(/[.#$\[\]\/\s]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

async function getHubstaffAccessToken(env, forceRefresh = false) {
  const now = Date.now();
  const bufferMs = 5 * 60 * 1000;

  if (!forceRefresh && memAccessToken && now < memExpiresAt - bufferMs) {
    return memAccessToken;
  }

  let cached = null;
  try {
    const cacheResp = await fetch(`${FB_SITE_BASE}/hubstaffTokenCache.json`);
    if (cacheResp.ok) {
      cached = await cacheResp.json();
      if (
        !forceRefresh &&
        cached &&
        cached.access_token &&
        now < Number(cached.expiresAt || 0) - bufferMs
      ) {
        memAccessToken = cached.access_token;
        memExpiresAt = Number(cached.expiresAt);
        return memAccessToken;
      }
    }
  } catch (_) {}

  const envRefreshToken = String(env.HUBSTAFF_REFRESH_TOKEN || "").trim();
  const activeRefreshToken =
    cached && cached.seedToken === envRefreshToken && cached.refresh_token
      ? String(cached.refresh_token).trim()
      : envRefreshToken;

  if (!activeRefreshToken) {
    throw new Error("Missing HUBSTAFF_REFRESH_TOKEN in Cloudflare Pages Environment Variables.");
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: activeRefreshToken
  });

  const tokenResp = await fetch("https://account.hubstaff.com/access_tokens", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: body.toString()
  });

  const tokenData = await tokenResp.json().catch(() => ({}));
  if (!tokenResp.ok || !tokenData.access_token) {
    throw new Error(`Hubstaff PAT exchange failed (${tokenResp.status}): ${JSON.stringify(tokenData)}`);
  }

  const ttlMs = (Number(tokenData.expires_in) || 3600) * 1000;
  memAccessToken = tokenData.access_token;
  memExpiresAt = now + ttlMs;

  try {
    await fetch(`${FB_SITE_BASE}/hubstaffTokenCache.json`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seedToken: envRefreshToken,
        access_token: memAccessToken,
        refresh_token: tokenData.refresh_token || activeRefreshToken,
        expiresAt: memExpiresAt,
        updatedAt: now
      })
    });
  } catch (_) {}

  return memAccessToken;
}

async function fetchHubstaffJson(accessToken, pathWithQuery, options = {}, env = null) {
  const url = pathWithQuery.startsWith("http")
    ? pathWithQuery
    : `https://api.hubstaff.com${pathWithQuery}`;

  const doRequest = async (token) => {
    const resp = await fetch(url, {
      method: options.method || "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(options.headers || {})
      },
      body: options.body || undefined
    });
    const payload = await resp.json().catch(() => ({}));
    return { resp, payload };
  };

  let { resp, payload } = await doRequest(accessToken);

  if (resp.status === 401 && env) {
    memAccessToken = null;
    memExpiresAt = 0;
    const freshToken = await getHubstaffAccessToken(env, true);
    ({ resp, payload } = await doRequest(freshToken));
  }

  if (!resp.ok) {
    throw new Error(`Hubstaff API ${resp.status} on ${pathWithQuery}: ${JSON.stringify(payload)}`);
  }
  return payload;
}

async function getTeamUserIdSet(accessToken, env) {
  try {
    const data = await fetchHubstaffJson(
      accessToken,
      `/v2/teams/${TEAM_ID}/members?page_limit=200`,
      {},
      env
    );
    const members = Array.isArray(data.members)
      ? data.members
      : Array.isArray(data.team_members)
      ? data.team_members
      : [];
    if (!members.length) return null;
    const ids = new Set();
    members.forEach((m) => {
      if (m.user_id) ids.add(Number(m.user_id));
      else if (m.id) ids.add(Number(m.id));
    });
    return ids.size ? ids : null;
  } catch (_) {
    return null;
  }
}

async function sync7DayWorkSessions(accessToken, env) {
  const now = new Date();
  const nowMs = now.getTime();
  const todayParts = toManilaParts(nowMs);
  const todayManila = todayParts.dateIso;

  const startObj = new Date(`${todayManila}T00:00:00+08:00`);
  startObj.setDate(startObj.getDate() - 6);
  const startIsoDate = toManilaParts(startObj.getTime()).dateIso;

  const startUtc = `${startIsoDate}T00:00:00+08:00`;
  const stopUtc = now.toISOString();
  const dateRangeLabel = `${startIsoDate} to ${todayManila}`;

  let lastActivitiesError = null;
  const [teamUserIds, liveHeartbeatPayload] = await Promise.all([
    getTeamUserIdSet(accessToken, env),
    fetchHubstaffJson(
      accessToken,
      `/v2/organizations/${ORG_ID}/last_activities?include=users,projects,tasks&page_limit=200`,
      {},
      env
    ).catch((e) => {
      lastActivitiesError = e.message;
      return { last_activities: [], users: [], projects: [], tasks: [] };
    })
  ]);

  const usersById = new Map();
  const projectsById = new Map();
  const tasksById = new Map();
  const onlineByUserId = new Map();

  (liveHeartbeatPayload.users || []).forEach((u) => {
    usersById.set(Number(u.id), String(u.name || u.email || `User ${u.id}`).trim());
  });
  (liveHeartbeatPayload.projects || []).forEach((p) => {
    projectsById.set(Number(p.id), String(p.name || `Project ${p.id}`).trim());
  });
  (liveHeartbeatPayload.tasks || []).forEach((t) => {
    tasksById.set(Number(t.id), String(t.summary || t.name || "").trim());
  });

  const rawLastActivities = Array.isArray(liveHeartbeatPayload.last_activities)
    ? liveHeartbeatPayload.last_activities
    : [];

  rawLastActivities.forEach((la) => {
    const uid = Number(la.user_id);
    if (teamUserIds && !teamUserIds.has(uid)) return;
    const lastMs = la.last_client_activity ? new Date(la.last_client_activity).getTime() : 0;
    if (lastMs > 0 && toManilaParts(lastMs).dateIso === todayManila) {
      onlineByUserId.set(uid, {
        isOnline: Boolean(la.online) && nowMs - lastMs <= 30 * 60 * 1000,
        lastClientMs: lastMs,
        projectId: Number(la.project_id) || 0,
        taskId: Number(la.task_id) || 0
      });
    }
  });

  const allActivities = [];
  let pageStartId = null;
  let maxActivityStartMs = 0;

  for (let page = 0; page < 30; page++) {
    const url = new URL(`https://api.hubstaff.com/v2/organizations/${ORG_ID}/activities`);
    url.searchParams.set("time_slot[start]", startUtc);
    url.searchParams.set("time_slot[stop]", stopUtc);
    url.searchParams.set("include", "users,projects,tasks");
    url.searchParams.set("page_limit", "500");
    if (pageStartId) {
      url.searchParams.set("page_start_id", String(pageStartId));
    }

    const payload = await fetchHubstaffJson(accessToken, url.toString(), {}, env);

    (payload.users || []).forEach((u) => {
      usersById.set(Number(u.id), String(u.name || u.email || `User ${u.id}`).trim());
    });
    (payload.projects || []).forEach((p) => {
      projectsById.set(Number(p.id), String(p.name || `Project ${p.id}`).trim());
    });
    (payload.tasks || []).forEach((t) => {
      tasksById.set(Number(t.id), String(t.summary || t.name || "").trim());
    });

    const batch = Array.isArray(payload.activities) ? payload.activities : [];
    batch.forEach((act) => {
      const ms = new Date(act.starts_at).getTime();
      if (!isNaN(ms) && ms > maxActivityStartMs) maxActivityStartMs = ms;
    });
    allActivities.push(...batch);

    const nextId = payload.pagination && payload.pagination.next_page_start_id;
    if (!nextId || !batch.length) break;
    pageStartId = nextId;
  }

  allActivities.sort((a, b) => new Date(a.starts_at).getTime() - new Date(b.starts_at).getTime());

  const groupedByMemberDay = new Map();

  for (const act of allActivities) {
    const userId = Number(act.user_id);
    if (teamUserIds && !teamUserIds.has(userId)) continue;

    const trackedSec = Number(act.tracked) || 0;
    if (trackedSec <= 0) continue;

    const startInfo = toManilaParts(act.starts_at);
    if (!startInfo.dateIso || startInfo.dateIso < startIsoDate || startInfo.dateIso > todayManila) {
      continue;
    }

    const endMs = startInfo.ms + trackedSec * 1000;
    const endInfo = toManilaParts(endMs);

    const memberName = usersById.get(userId) || `User ${userId}`;
    const projectName = projectsById.get(Number(act.project_id)) || "Client Work";
    const todoName = act.task_id ? tasksById.get(Number(act.task_id)) || "" : "";

    const overallSec = Number(act.overall) || 0;
    const actRatio = trackedSec > 0 ? Math.min(100, Math.round((overallSec / trackedSec) * 100)) : 0;

    const groupKey = sanitizeKey(`${startInfo.dateLabel}__${memberName}`);
    if (!groupedByMemberDay.has(groupKey)) {
      groupedByMemberDay.set(groupKey, {
        key: groupKey,
        userId,
        date: startInfo.dateLabel,
        dateIso: startInfo.dateIso,
        member: memberName,
        projects: [],
        firstStartMs: startInfo.ms,
        started: startInfo.timeStr,
        lastStopMs: endMs,
        stopped: endInfo.timeStr,
        totalSeconds: 0,
        weightedActSum: 0,
        isOnline: false,
        rawSlots: []
      });
    }

    const rec = groupedByMemberDay.get(groupKey);
    if (projectName && !rec.projects.includes(projectName)) rec.projects.push(projectName);

    if (startInfo.ms < rec.firstStartMs) {
      rec.firstStartMs = startInfo.ms;
      rec.started = startInfo.timeStr;
    }
    if (endMs > rec.lastStopMs) {
      rec.lastStopMs = endMs;
      rec.stopped = endInfo.timeStr;
    }

    rec.totalSeconds += trackedSec;
    rec.weightedActSum += overallSec * 100;
    rec.rawSlots.push({
      project: projectName,
      todo: todoName,
      startMs: startInfo.ms,
      endMs,
      started: startInfo.timeStr,
      stopped: endInfo.timeStr,
      trackedSec,
      overallSec,
      actRatio
    });
  }

  for (const [uid, hb] of onlineByUserId.entries()) {
    const memberName = usersById.get(uid) || `User ${uid}`;
    const projectName = projectsById.get(hb.projectId) || "Client Work";
    const todoName = hb.taskId ? tasksById.get(hb.taskId) || "" : "";
    const groupKey = sanitizeKey(`${todayParts.dateLabel}__${memberName}`);

    if (!groupedByMemberDay.has(groupKey)) {
      const startInfo = toManilaParts(hb.lastClientMs - 60 * 1000);
      const stopInfo = toManilaParts(hb.lastClientMs);
      groupedByMemberDay.set(groupKey, {
        key: groupKey,
        userId: uid,
        date: todayParts.dateLabel,
        dateIso: todayManila,
        member: memberName,
        projects: [projectName],
        firstStartMs: startInfo.ms,
        started: startInfo.timeStr,
        lastStopMs: hb.lastClientMs,
        stopped: stopInfo.timeStr,
        totalSeconds: 60,
        weightedActSum: 0,
        isOnline: hb.isOnline,
        rawSlots: [
          {
            project: projectName,
            todo: todoName,
            startMs: startInfo.ms,
            endMs: hb.lastClientMs,
            started: startInfo.timeStr,
            stopped: stopInfo.timeStr,
            trackedSec: 60,
            overallSec: 0,
            actRatio: 0
          }
        ]
      });
      continue;
    }

    const rec = groupedByMemberDay.get(groupKey);
    if (hb.isOnline) rec.isOnline = true;
    if (hb.lastClientMs > rec.lastStopMs) {
      rec.lastStopMs = hb.lastClientMs;
      rec.stopped = toManilaParts(hb.lastClientMs).timeStr;
    }
  }

  const rows = Array.from(groupedByMemberDay.values()).map((r) => {
    const mergedSessions = [];
    for (const slot of r.rawSlots) {
      const prev = mergedSessions[mergedSessions.length - 1];
      if (
        prev &&
        prev.project === slot.project &&
        prev.todo === slot.todo &&
        slot.startMs - prev.endMs <= 15 * 60 * 1000
      ) {
        prev.endMs = Math.max(prev.endMs, slot.endMs);
        prev.stopped = slot.stopped;
        prev.trackedSec += slot.trackedSec;
        prev.overallSec += slot.overallSec;
      } else {
        mergedSessions.push({ ...slot });
      }
    }

    const formattedSessions = mergedSessions.map((s) => {
      const pct = s.trackedSec > 0 ? Math.min(100, Math.round((s.overallSec / s.trackedSec) * 100)) : 0;
      return {
        project: s.project,
        todo: s.todo,
        started: s.started,
        stopped: s.stopped,
        duration: formatSeconds(s.trackedSec),
        activity: `${pct}%`
      };
    });

    return {
      key: r.key,
      date: r.date,
      dateIso: r.dateIso,
      member: r.member,
      isOnline: Boolean(r.isOnline),
      projectLabel: r.projects.join(", ") || "Client Work",
      started: r.started,
      stopped: r.stopped,
      totalSeconds: r.totalSeconds,
      totalDuration: formatSeconds(r.totalSeconds),
      avgActivityPct:
        r.totalSeconds > 0 ? Math.min(100, Math.round(r.weightedActSum / r.totalSeconds)) : 0,
      sessions: formattedSessions
    };
  });

  const payload = {
    source: "cloudflare-pages-hubstaff-api",
    filterName: "Last 7 Days",
    dateRangeLabel,
    syncedAt: new Date().toISOString(),
    rows
  };

  const fbResp = await fetch(FB_SESSIONS_ENDPOINT, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  if (!fbResp.ok) {
    const errText = await fbResp.text();
    throw new Error(`Firebase hubstaffLive PUT failed (${fbResp.status}): ${errText}`);
  }

  const maxActParts = maxActivityStartMs ? toManilaParts(maxActivityStartMs) : null;
  const debug = {
    manilaNow: `${todayManila} ${todayParts.timeStr}`,
    teamFilterActive: Boolean(teamUserIds),
    teamUserCount: teamUserIds ? teamUserIds.size : null,
    rawActivitiesCount: allActivities.length,
    maxActivityStartManila: maxActParts ? `${maxActParts.dateIso} ${maxActParts.timeStr}` : null,
    lastActivitiesCount: rawLastActivities.length,
    todayLastActivitiesCount: onlineByUserId.size,
    onlineCount: [...onlineByUserId.values()].filter((x) => x.isOnline).length,
    lastActivitiesError
  };

  return { payload, debug };
}

async function fetchTimeOffByStatus(accessToken, statusFilter, maxPages = 10, env = null) {
  const usersById = new Map();
  const policiesById = new Map();
  const items = [];

  let pageStartId = null;
  for (let page = 0; page < maxPages; page++) {
    const url = new URL(`https://api.hubstaff.com/v2/organizations/${ORG_ID}/time_off_requests`);
    if (statusFilter) {
      url.searchParams.set("status", statusFilter);
    }
    url.searchParams.set("include", "users,time_off_policies");
    url.searchParams.set("page_limit", "200");
    if (pageStartId) {
      url.searchParams.set("page_start_id", String(pageStartId));
    }

    const payload = await fetchHubstaffJson(accessToken, url.toString(), {}, env);

    (payload.users || []).forEach((u) => {
      usersById.set(Number(u.id), String(u.name || `User ${u.id}`).trim());
    });
    (payload.time_off_policies || []).forEach((p) => {
      policiesById.set(Number(p.id), String(p.name || "Time Off").trim());
    });

    const batch = Array.isArray(payload.time_off_requests) ? payload.time_off_requests : [];
    batch.forEach((req) => {
      const statusRaw = String(req.status || statusFilter || "submitted").toLowerCase();
      const statusTitle = statusRaw.charAt(0).toUpperCase() + statusRaw.slice(1);
      const startInfo = toManilaParts(req.starts_at || req.start_date);
      const endInfo = toManilaParts(req.stops_at || req.end_date || req.starts_at);
      const createdInfo = toManilaParts(req.created_at);

      items.push({
        id: String(req.id),
        member: usersById.get(Number(req.user_id)) || `User ${req.user_id}`,
        policy: policiesById.get(Number(req.time_off_policy_id)) || "Time Off",
        reason: String(req.reason || "").trim(),
        startLabel: startInfo.dateLabel,
        startIso: startInfo.dateIso,
        startTooltip: req.starts_at || startInfo.dateIso,
        endLabel: endInfo.dateLabel,
        endIso: endInfo.dateIso,
        endTooltip: req.stops_at || endInfo.dateIso,
        hours: req.hours ? `${req.hours}:00:00` : "8:00:00",
        status: statusTitle,
        requestedOn: createdInfo.dateLabel
      });
    });

    const nextId = payload.pagination && payload.pagination.next_page_start_id;
    if (!nextId || !batch.length) break;
    pageStartId = nextId;
  }

  return items;
}

async function syncTimeOffRequests(accessToken, env) {
  const todayIso = toManilaParts(Date.now()).dateIso;
  const firstOfThisMonthIso = `${todayIso.slice(0, 7)}-01`;

  const [submittedRaw, approvedRaw] = await Promise.all([
    fetchTimeOffByStatus(accessToken, "submitted", 5, env),
    fetchTimeOffByStatus(accessToken, "approved", 15, env)
  ]);

  const submitted = submittedRaw;
  const approved = approvedRaw.filter((req) => {
    const endOrStart = req.endIso || req.startIso;
    if (!endOrStart) return true;
    return endOrStart >= firstOfThisMonthIso;
  });

  const timeOffPayload = {
    source: "cloudflare-pages-hubstaff-api",
    syncedAt: new Date().toISOString(),
    tabCounts: {
      submitted: submitted.length,
      approved: approvedRaw.length,
      denied: 0,
      all: submitted.length + approved.length,
      activeTab: "Submitted & Approved"
    },
    activeTab: "Submitted & Approved",
    requests: submitted,
    approvedRequests: approved
  };

  await fetch(FB_TIMEOFF_ENDPOINT, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(timeOffPayload)
  });

  return timeOffPayload;
}

async function runFullHubstaffSync(env) {
  const accessToken = await getHubstaffAccessToken(env);
  const { payload: sessionsPayload, debug } = await sync7DayWorkSessions(accessToken, env);

  let timeOffSummary = { skipped: true };
  try {
    const toPayload = await syncTimeOffRequests(accessToken, env);
    timeOffSummary = {
      submitted: toPayload.requests.length,
      approved: toPayload.approvedRequests.length
    };
  } catch (toErr) {
    timeOffSummary = { warning: toErr.message };
  }

  return {
    ok: true,
    sessionRowCount: sessionsPayload.rows.length,
    dateRangeLabel: sessionsPayload.dateRangeLabel,
    syncedAt: sessionsPayload.syncedAt,
    timeOff: timeOffSummary,
    debug
  };
}

export async function onRequestGet(context) {
  try {
    const result = await runFullHubstaffSync(context.env);
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: err.message || String(err) }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
}

export async function onRequestPost(context) {
  try {
    const result = await runFullHubstaffSync(context.env);
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: err.message || String(err) }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
}
