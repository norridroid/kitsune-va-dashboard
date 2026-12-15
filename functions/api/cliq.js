const TARGET_CHAT_ID = "CT_2243179554041037264_851333875";
const FB_BASE =
  "https://lva-dashboards-default-rtdb.asia-southeast1.firebasedatabase.app/kitsuneDashboard/siteData";
const FB_INBOX_BASE = `${FB_BASE}/cliqRoomInbox`;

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

function isNoiseMessage(text) {
  const t = String(text || "").trim();
  if (!t) return true;
  if (/^clocking\s*out[.!]*$/i.test(t)) return true;
  if (/@all\s+@available/i.test(t) && /CHECK-IN\s*\|/i.test(t)) return true;
  return false;
}

function extractPlainMessageText(content) {
  if (!content) return "";
  if (typeof content === "string") return content.trim();
  if (typeof content === "object") {
    const raw =
      content.text ||
      content.message ||
      (content.card && content.card.title) ||
      "";
    return String(raw || "").trim();
  }
  return String(content).trim();
}

async function getZohoAccessToken(env) {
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

  return data.access_token;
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
      if (h1) return `*${h1[1].trim().toUpperCase()}*`;
      return line;
    });

  return `{@all} {@available}\n${cleanedLines.join("\n").trim()}`;
}

async function postMessageToCliqChat(accessToken, cliqDomain, text) {
  const url = `${cliqDomain}/api/v2/chats/${TARGET_CHAT_ID}/message`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Zoho-oauthtoken ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      text,
      sync_message: true
    })
  });

  const raw = await resp.text();
  if (!resp.ok) {
    throw new Error(`Zoho Cliq Post failed (${resp.status}): ${raw}`);
  }
  return raw ? JSON.parse(raw) : { ok: true };
}

/**
 * Walks backward through Zoho Cliq message history using `totime` (messages BEFORE timestamp)
 * until reaching messages strictly earlier than `targetDateIso`.
 */
async function fetchAllMessagesForDate(accessToken, cliqDomain, targetDateIso) {
  const recordsMap = {};
  let beforeTimeMs = null;

  for (let page = 0; page < 25; page++) {
    const url = new URL(`${cliqDomain}/api/v2/chats/${TARGET_CHAT_ID}/messages`);
    url.searchParams.set("limit", "100");
    if (beforeTimeMs) {
      url.searchParams.set("totime", String(beforeTimeMs));
    }

    const resp = await fetch(url.toString(), {
      method: "GET",
      headers: {
        Authorization: `Zoho-oauthtoken ${accessToken}`,
        "Content-Type": "application/json"
      }
    });

    const payload = await resp.json();
    if (!resp.ok) {
      throw new Error(`Zoho Cliq API error (${resp.status}): ${JSON.stringify(payload)}`);
    }

    const messages = Array.isArray(payload.data) ? payload.data : [];
    if (!messages.length) break;

    let oldestMsInBatch = Infinity;

    for (const m of messages) {
      const msgTimeMs = Number(m.time || 0);
      if (!msgTimeMs) continue;
      if (msgTimeMs < oldestMsInBatch) oldestMsInBatch = msgTimeMs;

      const { dateIso, timeStr } = toManilaDateParts(msgTimeMs);
      if (dateIso !== targetDateIso) continue;

      const text = extractPlainMessageText(m.content);
      if (isNoiseMessage(text)) continue;

      const senderObj = m.sender || {};
      const senderId = String(senderObj.id || "unknown").split("_")[0].trim();
      const senderName = String(senderObj.name || "Unknown VA").trim();
      const rawMsgId = String(m.id || msgTimeMs).trim();
      const safeKey = `${senderId}_${rawMsgId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

      recordsMap[safeKey] = {
        senderId,
        senderName,
        text,
        timeStr,
        timestamp: msgTimeMs,
        dateIso
      };
    }

    if (!Number.isFinite(oldestMsInBatch)) break;
    const oldestDateIso = toManilaDateParts(oldestMsInBatch).dateIso;

    // Stop once we have walked strictly earlier than the target date
    if (oldestDateIso < targetDateIso) break;

    // Step backward before the oldest message in this batch
    if (beforeTimeMs && oldestMsInBatch >= beforeTimeMs) break;
    beforeTimeMs = oldestMsInBatch - 1;
  }

  return recordsMap;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const targetDateIso = String(url.searchParams.get("date") || "").trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDateIso)) {
    return new Response(
      JSON.stringify({ ok: false, error: "Provide ?date=YYYY-MM-DD" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  try {
    const cliqDomain = String(env.ZOHO_CLIQ_DOMAIN || "https://cliq.zoho.com")
      .trim()
      .replace(/\/+$/, "");
    const accessToken = await getZohoAccessToken(env);
    const recordsMap = await fetchAllMessagesForDate(accessToken, cliqDomain, targetDateIso);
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
        records: recordsMap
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
    const cliqDomain = String(env.ZOHO_CLIQ_DOMAIN || "https://cliq.zoho.com")
      .trim()
      .replace(/\/+$/, "");
    const accessToken = await getZohoAccessToken(env);

    // Mode 1: Direct text passed from posts.html ("Post Day to Cliq")
    if (body && typeof body.rawText === "string" && body.rawText.trim()) {
      const formatted = formatCliqBroadcastText(body.rawText);
      const result = await postMessageToCliqChat(accessToken, cliqDomain, formatted);
      return new Response(
        JSON.stringify({ ok: true, mode: "direct", dayName: body.dayName || "", result }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // Mode 2: Scheduled 5:00 AM Manila Cron — reads sodTemplates & auto-schedule toggle from Firebase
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
      return new Response(
        JSON.stringify({ ok: false, error: `No saved SOD template found for ${targetDay}` }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      );
    }

    const formatted = formatCliqBroadcastText(rawTemplate);
    const result = await postMessageToCliqChat(accessToken, cliqDomain, formatted);

    await fetch(`${FB_BASE}/cliqSodSchedule.json`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        lastPostedDateIso: dateIso,
        lastPostedDay: targetDay,
        lastPostedAt: Date.now()
      })
    });

    return new Response(
      JSON.stringify({ ok: true, mode: "cron", dateIso, dayName: targetDay, result }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: err.message || String(err) }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
}
