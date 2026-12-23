const TARGET_CHAT_ID = "CT_2243179554041037264_851333875";
const FB_BASE =
  "https://lva-dashboards-default-rtdb.asia-southeast1.firebasedatabase.app/kitsuneDashboard/siteData";
const FB_INBOX_BASE = `${FB_BASE}/cliqRoomInbox`;

let cachedMemoryToken = null;
let cachedMemoryExpiresAt = 0;

function toManilaDateParts(ms) {
  const d = new Date(Number(ms) || Date.now());
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(d);

  const getPart = (t) => (parts.find((p) => p.type === t) || {}).value || "";
  const dateIso = `${getPart("year")}-${getPart("month")}-${getPart("day")}`;
  const timeStr = d.toLocaleTimeString("en-US", {
    timeZone: "Asia/Manila",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
  });
  const weekdayName = d.toLocaleDateString("en-US", {
    timeZone: "Asia/Manila",
    weekday: "long"
  });
  return { dateIso, timeStr, weekdayName };
}

function manilaStartOfDayMs(dateIso) {
  // dateIso is YYYY-MM-DD; Asia/Manila is UTC+08:00 (no DST)
  return Date.parse(`${dateIso}T00:00:00+08:00`);
}

function isFromNorris(senderObj) {
  const name = String((senderObj && senderObj.name) || "").trim();
  return /^norris\b/i.test(name);
}

function cleanCliqEscapes(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\\([\\\-()*+.[\]!])/g, "$1")
    .trim();
}

function extractPlainMessageText(content, fallbackMsg = null) {
  if (typeof content === "string") return cleanCliqEscapes(content);

  if (content && typeof content === "object") {
    const commentCandidates = [
      content.comment,
      content.file && content.file.comment,
      content.attachment && content.attachment.comment,
      fallbackMsg && fallbackMsg.comment
    ];

    for (const c of commentCandidates) {
      if (typeof c === "string" && c.trim()) {
        return cleanCliqEscapes(c);
      }
    }

    const raw =
      content.text ||
      content.message ||
      (content.card && (content.card.title || content.card.text)) ||
      (content.attachment && (content.attachment.title || content.attachment.name)) ||
      (content.file && (content.file.name || content.file.title)) ||
      "";
    const cleaned = cleanCliqEscapes(raw);
    if (cleaned) return cleaned;
  }

  if (fallbackMsg && typeof fallbackMsg.text === "string" && fallbackMsg.text.trim()) {
    return cleanCliqEscapes(fallbackMsg.text);
  }

  return "";
}

function resolveRoomMessageText(m) {
  const extracted = extractPlainMessageText(m && m.content, m);
  if (extracted) return extracted;
  if (m && m.type && m.type !== "text") {
    return `[${String(m.type).toUpperCase()} message]`;
  }
  if (m && m.content && typeof m.content === "object") {
    const keys = Object.keys(m.content);
    if (keys.length > 0) {
      return `[${keys.join(", ")}]`;
    }
  }
  return "[Empty message]";
}

async function clearZohoTokenCache() {
  cachedMemoryToken = null;
  cachedMemoryExpiresAt = 0;
  try {
    await fetch(`${FB_BASE}/zohoTokenCache.json`, { method: "DELETE" });
  } catch (_) {}
}

async function getZohoAccessToken(env, { forceRefresh = false } = {}) {
  const now = Date.now();
  const safetyBufferMs = 10 * 60 * 1000;

  if (!forceRefresh) {
    if (cachedMemoryToken && now < cachedMemoryExpiresAt - safetyBufferMs) {
      return cachedMemoryToken;
    }

    try {
      const cacheResp = await fetch(`${FB_BASE}/zohoTokenCache.json`);
      if (cacheResp.ok) {
        const cached = await cacheResp.json();
        if (cached && cached.access_token && now < Number(cached.expiresAt || 0) - safetyBufferMs) {
          cachedMemoryToken = cached.access_token;
          cachedMemoryExpiresAt = Number(cached.expiresAt);
          return cachedMemoryToken;
        }
      }
    } catch (_) {}
  }

  const clientId = String(env.ZOHO_CLIENT_ID || "").trim();
  const clientSecret = String(env.ZOHO_CLIENT_SECRET || "").trim();
  const refreshToken = String(env.ZOHO_REFRESH_TOKEN || "").trim();
  const accountsDomain = String(env.ZOHO_ACCOUNTS_DOMAIN || "https://accounts.zoho.com")
    .trim()
    .replace(/\/+$/, "");

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      "Missing ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, or ZOHO_REFRESH_TOKEN in Cloudflare Pages Environment Variables."
    );
  }

  const params = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken
  });

  const resp = await fetch(`${accountsDomain}/oauth/v2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString()
  });

  const data = await resp.json();
  if (!resp.ok || !data.access_token) {
    throw new Error(`Zoho OAuth refresh failed: ${JSON.stringify(data)}`);
  }

  const ttlMs = (Number(data.expires_in) || 3600) * 1000;
  cachedMemoryToken = data.access_token;
  cachedMemoryExpiresAt = now + ttlMs;

  try {
    await fetch(`${FB_BASE}/zohoTokenCache.json`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        access_token: cachedMemoryToken,
        expiresAt: cachedMemoryExpiresAt,
        updatedAt: now
      })
    });
  } catch (_) {}

  return cachedMemoryToken;
}

async function zohoCliqFetch(env, url, options = {}) {
  const doFetch = (token) =>
    fetch(url, {
      ...options,
      headers: {
        ...(options.headers || {}),
        Authorization: `Zoho-oauthtoken ${token}`
      }
    });

  let token = await getZohoAccessToken(env);
  let resp = await doFetch(token);

  if (resp.status === 401) {
    await clearZohoTokenCache();
    token = await getZohoAccessToken(env, { forceRefresh: true });
    resp = await doFetch(token);
  }

  return resp;
}

const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
const WEEKDAY_TO_DOW = {
  Sunday: 0,
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6
};

function getManilaNowInfo(nowMs = Date.now()) {
  const { dateIso, weekdayName } = toManilaDateParts(nowMs);
  const currentDow = WEEKDAY_TO_DOW[weekdayName] ?? 1;
  const todayStartMs = manilaStartOfDayMs(dateIso);
  const today5amMs = todayStartMs + 5 * 60 * 60 * 1000;
  return { dateIso, weekdayName, currentDow, todayStartMs, today5amMs };
}

function getFiveWeekdaysFromManilaToday(nowMs = Date.now()) {
  const { weekdayName } = getManilaNowInfo(nowMs);
  const startIdx = WEEKDAY_NAMES.indexOf(weekdayName);
  if (startIdx === -1) return [...WEEKDAY_NAMES];
  return [
    ...WEEKDAY_NAMES.slice(startIdx),
    ...WEEKDAY_NAMES.slice(0, startIdx)
  ];
}

function computeNextWeekday5amManila(dayName, nowMs = Date.now()) {
  const targetDow = WEEKDAY_TO_DOW[dayName];
  if (targetDow === undefined) {
    throw new Error(`Invalid weekday name: ${dayName}`);
  }

  const { currentDow, todayStartMs, today5amMs } = getManilaNowInfo(nowMs);
  let daysAhead = (targetDow - currentDow + 7) % 7;

  // If today matches the target day and PH time is already at/past 5:00 AM, push to next week
  if (daysAhead === 0 && nowMs >= today5amMs) {
    daysAhead = 7;
  }

  const targetMs = todayStartMs + daysAhead * 24 * 60 * 60 * 1000 + 5 * 60 * 60 * 1000;
  const { dateIso } = toManilaDateParts(targetMs);
  const compactDate = dateIso.replace(/-/g, "");
  return {
    dayName,
    dateIso,
    scheduleTime: `${compactDate}T050000`,
    scheduleTimezone: "Asia/Manila"
  };
}

function formatCliqBroadcastText(rawText) {
  const cleanedLines = String(rawText || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\B@(all|available)\b/gi, "").replace(/\s{2,}/g, " "))
    .filter((line, idx) => !(idx === 0 && line.trim() === ""))
    .map((line) => {
      const h2 = line.match(/^\s*##\s+(.*)$/);
      if (h2) return `*${h2[1].trim()}*`;
      const h1 = line.match(/^\s*#\s+(.*)$/);
      if (h1) return `# ${h1[1].trim()}`;
      return line;
    });

  return `{@all} {@available}\n${cleanedLines.join("\n").trim()}`;
}

async function postMessageToCliqChat(env, cliqDomain, text, { scheduleTime = null, scheduleTimezone = "Asia/Manila" } = {}) {
  const url = scheduleTime
    ? `${cliqDomain}/api/v3/chats/${TARGET_CHAT_ID}/messages`
    : `${cliqDomain}/api/v2/chats/${TARGET_CHAT_ID}/message`;
  const payload = scheduleTime
    ? {
        text,
        schedule_time: scheduleTime,
        schedule_timezone: scheduleTimezone
      }
    : {
        text,
        sync_message: true
      };

  const resp = await zohoCliqFetch(env, url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  const raw = await resp.text();
  if (!resp.ok) {
    throw new Error(`Zoho Cliq Post failed (${resp.status}): ${raw}`);
  }
  return raw ? JSON.parse(raw) : { ok: true };
}

/**
 * Shared pagination helper for Zoho Cliq chat history (/api/v2/chats/:id/messages).
 * Steps backward through history until stopBeforeMs is safely passed or maxPages is reached.
 */
async function paginateChatMessages(
  env,
  cliqDomain,
  chatId,
  { initialBeforeMs = null, maxPages = 25, stopBeforeMs = null, onBatch }
) {
  let beforeTimeMs =
    Number.isFinite(Number(initialBeforeMs)) && Number(initialBeforeMs) > 0
      ? Number(initialBeforeMs)
      : null;

  let pagesFetched = 0;
  let rawDataLengthTotal = 0;
  let firstBatchCount = 0;
  let newestMsSeen = -Infinity;
  let oldestMsSeen = Infinity;
  let hasMore = false;
  let nextBeforeTimeMs = null;

  for (let page = 0; page < maxPages; page++) {
    const url = new URL(`${cliqDomain}/api/v2/chats/${encodeURIComponent(chatId)}/messages`);
    url.searchParams.set("limit", "100");
    if (beforeTimeMs) {
      url.searchParams.set("totime", String(beforeTimeMs));
    }

    const resp = await zohoCliqFetch(env, url.toString(), {
      method: "GET",
      headers: {
        "Content-Type": "application/json"
      }
    });

    const payload = await resp.json();
    if (!resp.ok) {
      throw new Error(`Zoho Cliq API error (${resp.status}): ${JSON.stringify(payload)}`);
    }

    pagesFetched++;
    const messages = Array.isArray(payload.data) ? payload.data : [];
    if (page === 0) firstBatchCount = messages.length;
    rawDataLengthTotal += messages.length;
    if (!messages.length) break;

    let oldestMsInBatch = Infinity;

    for (const m of messages) {
      const msgTimeMs = Number(m.time || 0);
      if (!msgTimeMs) continue;
      if (msgTimeMs < oldestMsInBatch) oldestMsInBatch = msgTimeMs;
      if (msgTimeMs < oldestMsSeen) oldestMsSeen = msgTimeMs;
      if (msgTimeMs > newestMsSeen) newestMsSeen = msgTimeMs;
    }

    if (typeof onBatch === "function") {
      onBatch(messages, page);
    }

    if (!Number.isFinite(oldestMsInBatch)) break;
    if (beforeTimeMs && oldestMsInBatch >= beforeTimeMs) break;

    const candidateBeforeMs = oldestMsInBatch - 1;

    // Give a 12-hour safety buffer past stopBeforeMs so out-of-order timestamps don't cut off a date
    const passedTargetWindow =
      Number.isFinite(Number(stopBeforeMs)) &&
      oldestMsInBatch < Number(stopBeforeMs) - 12 * 60 * 60 * 1000;

    if (passedTargetWindow) {
      break;
    }

    if (page === maxPages - 1) {
      hasMore = true;
      nextBeforeTimeMs = candidateBeforeMs;
      break;
    }

    beforeTimeMs = candidateBeforeMs;
  }

  return {
    pagesFetched,
    rawDataLengthTotal,
    firstBatchCount,
    newestDateIso: Number.isFinite(newestMsSeen) ? toManilaDateParts(newestMsSeen).dateIso : null,
    oldestDateIso: Number.isFinite(oldestMsSeen) ? toManilaDateParts(oldestMsSeen).dateIso : null,
    hasMore,
    nextBeforeTimeMs
  };
}

async function fetchAllMessagesForDate(env, cliqDomain, targetDateIso, initialBeforeMs = null) {
  const recordsMap = {};
  const targetStartMs = manilaStartOfDayMs(targetDateIso);
  let targetDateRawCount = 0;
  let skippedNorrisCount = 0;
  const samples = [];

  const pageMeta = await paginateChatMessages(env, cliqDomain, TARGET_CHAT_ID, {
    initialBeforeMs,
    maxPages: 25,
    stopBeforeMs: targetStartMs,
    onBatch: (messages) => {
      for (const m of messages) {
        const msgTimeMs = Number(m.time || 0);
        if (!msgTimeMs) continue;

        const { dateIso, timeStr } = toManilaDateParts(msgTimeMs);
        if (dateIso !== targetDateIso) continue;

        targetDateRawCount++;
        const senderObj =
          m.sender && typeof m.sender === "object"
            ? m.sender
            : { id: m.sender, name: m.sender_name || m.nname || "" };
        const fromNorris = isFromNorris(senderObj);
        const text = resolveRoomMessageText(m);
        const comment =
          (m.content &&
            typeof m.content === "object" &&
            (cleanCliqEscapes(m.content.comment) ||
              (m.content.file && cleanCliqEscapes(m.content.file.comment)))) ||
          "";

        if (samples.length < 30) {
          const contentKeys =
            m.content && typeof m.content === "object" ? Object.keys(m.content) : [];
          let contentSnippet = "";
          try {
            contentSnippet = JSON.stringify(m.content || "").slice(0, 140);
          } catch (_) {}

          samples.push({
            rawTime: m.time,
            dateIso,
            timeStr,
            sender: senderObj.name || "",
            senderId: senderObj.id || "",
            skippedNorris: fromNorris,
            contentType: typeof m.content,
            contentKeys,
            msgType: m.type || null,
            textPreview: text.slice(0, 80),
            contentSnippet
          });
        }

        if (fromNorris) {
          skippedNorrisCount++;
          continue;
        }

        const senderId = String(senderObj.id || "unknown").split("_")[0].trim();
        const senderName = String(senderObj.name || "Unknown VA").trim();
        const rawMsgId = String(m.id || msgTimeMs).trim();
        const safeKey = `${senderId}_${rawMsgId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

        recordsMap[safeKey] = {
          senderId,
          senderName,
          text,
          ...(comment ? { comment } : {}),
          timeStr,
          timestamp: msgTimeMs,
          dateIso
        };
      }
    }
  });

  const uniqueSenders = new Set(
    Object.values(recordsMap)
      .filter((r) => r && r.senderName)
      .map((r) => r.senderName)
  );

  const rawDebug = {
    pagesFetched: pageMeta.pagesFetched,
    rawDataLengthTotal: pageMeta.rawDataLengthTotal,
    firstBatchCount: pageMeta.firstBatchCount,
    newestDateIso: pageMeta.newestDateIso,
    oldestDateIso: pageMeta.oldestDateIso,
    targetDateRawCount,
    skippedNorrisCount,
    uniqueSendersCount: uniqueSenders.size,
    hasMore: pageMeta.hasMore,
    nextBeforeTimeMs: pageMeta.nextBeforeTimeMs,
    samples
  };

  return { recordsMap, rawDebug };
}

async function listRecentDirectChats(env, cliqDomain) {
  const url = new URL(`${cliqDomain}/api/v2/chats`);
  url.searchParams.set("limit", "100");
  const resp = await zohoCliqFetch(env, url.toString(), {
    method: "GET",
    headers: {
      "Content-Type": "application/json"
    }
  });
  const payload = await resp.json();
  if (!resp.ok) {
    throw new Error(`Zoho Cliq Chats list failed (${resp.status}): ${JSON.stringify(payload)}`);
  }

  const chats = Array.isArray(payload.chats)
    ? payload.chats
    : Array.isArray(payload.data)
    ? payload.data
    : [];

  return chats
    .filter((c) => {
      const chid = String(c.chat_id || c.id || "").trim();
      const type = String(c.type || "").toLowerCase();
      if (!chid || chid.startsWith("CT_") || chid.includes("-B")) return false;
      return !type || type === "buddy" || type === "direct" || type === "personal";
    })
    .map((c) => ({
      chid: String(c.chat_id || c.id || "").trim(),
      name: String(c.name || c.title || "").trim()
    }));
}

async function fetchDirectMessagesForRange(
  env,
  cliqDomain,
  chid,
  vaFullName,
  fromIso,
  toIso,
  initialBeforeMs = null
) {
  const byDate = {};
  const fromStartMs = manilaStartOfDayMs(fromIso);

  const pageMeta = await paginateChatMessages(env, cliqDomain, chid, {
    initialBeforeMs,
    maxPages: 25,
    stopBeforeMs: fromStartMs,
    onBatch: (messages) => {
      for (const m of messages) {
        const msgTimeMs = Number(m.time || 0);
        if (!msgTimeMs) continue;

        const { dateIso, timeStr } = toManilaDateParts(msgTimeMs);
        if (dateIso < fromIso || dateIso > toIso) continue;

        let text = extractPlainMessageText(m.content, m);
        if (!text && m.type && m.type !== "text") {
          text = `[Shared ${m.type}]`;
        }
        if (!text) continue;

        const senderObj = m.sender || {};
        const senderName = String(senderObj.name || vaFullName || "Sender").trim();
        const senderLabel = isFromNorris(senderObj) ? "Norris (TL)" : senderName;

        if (!byDate[dateIso]) byDate[dateIso] = [];
        byDate[dateIso].push({
          ts: msgTimeMs,
          line: `${senderLabel}${timeStr ? ` (${timeStr})` : ""}: ${text}`
        });
      }
    }
  });

  const sortedByDate = {};
  Object.keys(byDate)
    .sort()
    .forEach((iso) => {
      sortedByDate[iso] = byDate[iso]
        .sort((a, b) => a.ts - b.ts)
        .map((item) => item.line);
    });

  return {
    messagesByDate: sortedByDate,
    hasMore: pageMeta.hasMore,
    nextBeforeTimeMs: pageMeta.nextBeforeTimeMs
  };
}

async function summarizeDmTranscriptWithWorkersAi(env, transcriptText) {
  if (!env.AI) {
    throw new Error(
      "Workers AI binding 'AI' is missing. Add it under Cloudflare Dashboard → Workers & Pages → kitsune-va-dashboard → Settings → Bindings → Add → Workers AI (Variable name: AI)."
    );
  }

  const systemInstruction = [
    "You are a concise executive operations assistant summarizing 1:1 Zoho Cliq coaching and daily check-in conversations between Team Lead Norris and each Virtual Assistant (VA).",
    "For each VA and each active date section in the transcript, write ONE summary line strictly formatted as:",
    "VA_ID | DD Month YYYY: [2-3 concise, factual sentences summarizing tasks discussed, blockers/concerns, coaching feedback, and action items]",
    "Rules:",
    "1. Strictly respect the GENDER/PRONOUNS specified in each VA's header (e.g., she/her, he/him, they/them).",
    "2. Use the exact VA_ID and exact DD Month YYYY date shown in the transcript.",
    "3. Output ONLY the formatted summary lines (no markdown headers, no bullet points, no intro/outro text)."
  ].join("\n");

  const model = String(env.WORKERS_AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast").trim();

  const result = await env.AI.run(model, {
    messages: [
      { role: "system", content: systemInstruction },
      {
        role: "user",
        content: `Summarize the following Zoho Cliq 1:1 conversation transcript:\n\n${transcriptText}`
      }
    ],
    temperature: 0.2,
    max_tokens: 4096
  });

  const text = String((result && result.response) || "").trim();
  if (!text) {
    throw new Error("Workers AI returned an empty summary.");
  }

  return text;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const action = String(url.searchParams.get("action") || "room").trim();

  try {
    const cliqDomain = String(env.ZOHO_CLIQ_DOMAIN || "https://cliq.zoho.com")
      .trim()
      .replace(/\/+$/, "");

    if (action === "list_dm_chats") {
      const chats = await listRecentDirectChats(env, cliqDomain);
      return new Response(
        JSON.stringify({ ok: true, chats }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (action === "dm_messages") {
      const chid = String(url.searchParams.get("chid") || "").trim();
      const fromIso = String(url.searchParams.get("from") || "").trim();
      const toIso = String(url.searchParams.get("to") || "").trim();
      const vaName = String(url.searchParams.get("vaName") || "").trim();
      const beforeMsParam = url.searchParams.get("beforeMs") || url.searchParams.get("totime");
      const beforeMs = beforeMsParam ? Number(beforeMsParam) : null;

      if (!chid || !/^\d{4}-\d{2}-\d{2}$/.test(fromIso) || !/^\d{4}-\d{2}-\d{2}$/.test(toIso)) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: "Provide ?action=dm_messages&chid=...&from=YYYY-MM-DD&to=YYYY-MM-DD"
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const dmResult = await fetchDirectMessagesForRange(
        env,
        cliqDomain,
        chid,
        vaName,
        fromIso,
        toIso,
        beforeMs
      );

      return new Response(
        JSON.stringify({
          ok: true,
          chid,
          fromIso,
          toIso,
          messagesByDate: dmResult.messagesByDate,
          hasMore: dmResult.hasMore,
          nextBeforeTimeMs: dmResult.nextBeforeTimeMs
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    const targetDateIso = String(url.searchParams.get("date") || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDateIso)) {
      return new Response(
        JSON.stringify({ ok: false, error: "Provide ?date=YYYY-MM-DD" }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    const beforeMsParam = url.searchParams.get("beforeMs") || url.searchParams.get("totime");
    const beforeMs = beforeMsParam ? Number(beforeMsParam) : null;

    const { recordsMap, rawDebug } = await fetchAllMessagesForDate(
      env,
      cliqDomain,
      targetDateIso,
      beforeMs
    );
    const matchedCount = Object.keys(recordsMap).length;

    recordsMap._lastFetchMeta = {
      fetchedAt: Date.now(),
      targetDateIso,
      matchedCount,
      source: "cloudflare-pages-api"
    };

    const fbResp = await fetch(
      `${FB_INBOX_BASE}/${encodeURIComponent(targetDateIso)}.json`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(recordsMap)
      }
    );

    if (!fbResp.ok) {
      const errTxt = await fbResp.text();
      throw new Error(`Firebase PATCH failed (${fbResp.status}): ${errTxt}`);
    }

    return new Response(
      JSON.stringify({
        ok: true,
        dateIso: targetDateIso,
        matchedCount,
        records: recordsMap,
        rawDebug
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: err.message || String(err) }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  try {
    const body = await request.json().catch(() => ({}));

    if (body && body.action === "summarize_dm_batch") {
      const transcript = String(body.transcript || "").trim();
      if (!transcript) {
        return new Response(
          JSON.stringify({ ok: false, error: "Empty transcript provided." }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }
      const summaryText = await summarizeDmTranscriptWithWorkersAi(env, transcript);
      return new Response(
        JSON.stringify({ ok: true, text: summaryText }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    const cliqDomain = String(env.ZOHO_CLIQ_DOMAIN || "https://cliq.zoho.com")
      .trim()
      .replace(/\/+$/, "");

    if (body && body.action === "schedule_week") {
      const nowMs = Date.now();
      const siteResp = await fetch(`${FB_BASE}/sodTemplates.json`);
      const storedTemplates = (await siteResp.json()) || {};
      const overrides = body.overrideTemplates && typeof body.overrideTemplates === "object"
        ? body.overrideTemplates
        : {};
      const templates = { ...storedTemplates, ...overrides };

      const orderedDays = getFiveWeekdaysFromManilaToday(nowMs);
      const scheduled = [];
      const skipped = [];

      for (const dayName of orderedDays) {
        const rawTemplate = String(templates[dayName] || "").trim();
        if (!rawTemplate) {
          skipped.push({ dayName, reason: "Empty template" });
          continue;
        }

        const slot = computeNextWeekday5amManila(dayName, nowMs);
        const formatted = formatCliqBroadcastText(rawTemplate);
        const result = await postMessageToCliqChat(env, cliqDomain, formatted, {
          scheduleTime: slot.scheduleTime,
          scheduleTimezone: slot.scheduleTimezone
        });

        scheduled.push({
          dayName,
          dateIso: slot.dateIso,
          scheduleTime: slot.scheduleTime,
          scheduleTimezone: slot.scheduleTimezone,
          result
        });
      }

      return new Response(
        JSON.stringify({ ok: true, mode: "schedule_week", scheduled, skipped }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (body && typeof body.rawText === "string" && body.rawText.trim()) {
      const formatted = formatCliqBroadcastText(body.rawText);
      const result = await postMessageToCliqChat(env, cliqDomain, formatted);
      return new Response(
        JSON.stringify({ ok: true, mode: "direct", dayName: body.dayName || "", result }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    const { dateIso, weekdayName } = toManilaDateParts(Date.now());
    const siteResp = await fetch(`${FB_BASE}.json`);
    const siteData = (await siteResp.json()) || {};
    const scheduleCfg = siteData.cliqSodSchedule || {};

    if (body.force !== true && scheduleCfg.enabled !== true) {
      return new Response(
        JSON.stringify({ ok: true, skipped: true, reason: "Auto-schedule toggle is disabled" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (body.force !== true && scheduleCfg.lastPostedDateIso === dateIso) {
      return new Response(
        JSON.stringify({ ok: true, skipped: true, reason: `Already posted for ${dateIso}` }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    const targetDay = body.dayName || weekdayName;
    const templates = siteData.sodTemplates || {};
    const rawTemplate = String(templates[targetDay] || "").trim();

    if (!rawTemplate) {
      const missingErr = `No saved SOD template found for ${targetDay}`;
      await fetch(`${FB_BASE}/cliqSodSchedule.json`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lastError: missingErr, lastErrorAt: Date.now() })
      }).catch(() => {});
      return new Response(
        JSON.stringify({ ok: false, error: missingErr }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      );
    }

    try {
      const formatted = formatCliqBroadcastText(rawTemplate);
      const result = await postMessageToCliqChat(env, cliqDomain, formatted);

      await fetch(`${FB_BASE}/cliqSodSchedule.json`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lastPostedDateIso: dateIso,
          lastPostedDay: targetDay,
          lastPostedAt: Date.now(),
          lastError: null,
          lastErrorAt: null
        })
      });

      return new Response(
        JSON.stringify({ ok: true, mode: "cron", dateIso, dayName: targetDay, result }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (cronErr) {
      const errMsg = cronErr.message || String(cronErr);
      await fetch(`${FB_BASE}/cliqSodSchedule.json`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lastError: errMsg, lastErrorAt: Date.now() })
      }).catch(() => {});
      throw cronErr;
    }
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: err.message || String(err) }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
}
