const DAILY_LIMIT = 15;
const RESET_HOUR = 1;
const RESET_MINUTE = 30;
const TIME_ZONE = "Asia/Colombo";
const UPSTREAM_URL = "https://freelikes.chamaa.dev/freelike";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}

function getSriLankaParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(date);
  return Object.fromEntries(parts.map(p => [p.type, p.value]));
}

// A service day starts at 01:30 Sri Lanka time, not at midnight.
function serviceDayKey(date = new Date()) {
  const p = getSriLankaParts(date);
  let y = Number(p.year), m = Number(p.month), d = Number(p.day);
  const hour = Number(p.hour), minute = Number(p.minute);
  if (hour < RESET_HOUR || (hour === RESET_HOUR && minute < RESET_MINUTE)) {
    const previous = new Date(Date.UTC(y, m - 1, d) - 86400000);
    y = previous.getUTCFullYear();
    m = previous.getUTCMonth() + 1;
    d = previous.getUTCDate();
  }
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}


function findNumberByAliases(value, aliases) {
  const wanted = new Set(aliases.map(x => x.toLowerCase()));
  const queue = [value];
  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== "object") continue;
    for (const [key, val] of Object.entries(current)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (wanted.has(normalized) && (typeof val === "number" || (typeof val === "string" && /^\d+$/.test(val)))) {
        return Number(val);
      }
      if (val && typeof val === "object") queue.push(val);
    }
  }
  return null;
}

function extractLikesSummary(payload) {
  if (!payload || typeof payload !== "object") return null;
  const oldLikes = findNumberByAliases(payload, [
    "old_likes", "oldLikes", "before_likes", "beforeLikes",
    "likes_before", "likesBefore", "previous_likes", "previousLikes",
    "old_like", "oldLike"
  ]);
  const addedLikes = findNumberByAliases(payload, [
    "likes_added", "likesAdded", "added_likes", "addedLikes",
    "increase", "increased", "sent_likes", "sentLikes",
    "likes_sent", "likesSent", "added", "likes"
  ]);
  const newLikes = findNumberByAliases(payload, [
    "new_likes", "newLikes", "after_likes", "afterLikes",
    "likes_after", "likesAfter", "current_likes", "currentLikes",
    "total_likes", "totalLikes"
  ]);
  if (oldLikes === null && addedLikes === null && newLikes === null) return null;
  return { oldLikes, addedLikes, newLikes };
}

function looksLikeUpstreamSuccess(payload, rawText) {
  if (payload && typeof payload === "object") {
    if (typeof payload.success === "boolean") return payload.success;
    if (typeof payload.status === "string") {
      const status = payload.status.toLowerCase();
      if (["success", "successful", "ok", "completed", "done"].includes(status)) return true;
      if (["error", "failed", "failure", "invalid"].includes(status)) return false;
    }
    if (typeof payload.error === "string" && payload.error.trim()) return false;
    if (payload.error === true) return false;
    if (typeof payload.message === "string" &&
        /\b(fail(ed|ure)?|error|invalid|already|limit exceeded)\b/i.test(payload.message)) return false;
  }
  // Some simple APIs return plain-text success messages.
  if (/\b(success|successfully|likes sent|completed)\b/i.test(rawText)) return true;
  if (/\b(fail(ed|ure)?|error|invalid|already|limit exceeded)\b/i.test(rawText)) return false;
  // An HTTP 2xx response with an unfamiliar format is not treated as success.
  return false;
}

async function sendLikes(request, env) {
  if (request.method !== "POST") return json({ message: "Method not allowed." }, 405);
  if (!env.DB) return json({ message: "Database is not configured yet." }, 503);
  if (!env.FREE_LIKES_API_KEY) return json({ message: "Likes API secret is not configured." }, 503);

  let body;
  try { body = await request.json(); }
  catch { return json({ message: "Invalid request body." }, 400); }

  const uid = String(body.uid || "").trim();
  const server = String(body.server || "").trim().toUpperCase();
  if (!/^[0-9]{6,20}$/.test(uid)) return json({ message: "Please enter a valid numeric Player UID." }, 400);
  if (server !== "SG") return json({ message: "This server is not available." }, 400);

  const dayKey = serviceDayKey();
  const now = new Date().toISOString();

  // Reserve a daily slot atomically. The unique key prevents a UID claiming twice.
  let reservation;
  try {
    reservation = await env.DB.prepare(`
      INSERT INTO claims (day_key, uid, status, created_at)
      SELECT ?, ?, 'processing', ?
      WHERE
        (SELECT COUNT(*) FROM claims WHERE day_key = ?) < ?
        AND NOT EXISTS (
          SELECT 1 FROM claims WHERE day_key = ? AND uid = ?
        )
    `).bind(dayKey, uid, now, dayKey, DAILY_LIMIT, dayKey, uid).run();
  } catch (error) {
    return json({ message: "Could not check the daily limit. Please try again." }, 503);
  }

  if (!reservation.meta || reservation.meta.changes !== 1) {
    const existing = await env.DB.prepare(
      "SELECT status FROM claims WHERE day_key = ? AND uid = ?"
    ).bind(dayKey, uid).first();

    if (existing) return json({ message: "This UID has already claimed its free likes today. Please try again after the daily reset." }, 409);

    const countRow = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM claims WHERE day_key = ?"
    ).bind(dayKey).first();
    const used = Number(countRow?.total || 0);
    return json({ message: `Today's free likes limit has been reached (${used}/${DAILY_LIMIT}). Please try again after the daily reset.` }, 429);
  }

  try {
    const upstream = new URL(UPSTREAM_URL);
    upstream.searchParams.set("api_key", env.FREE_LIKES_API_KEY);
    upstream.searchParams.set("uid", uid);
    upstream.searchParams.set("server_name", server);

    const response = await fetch(upstream.toString(), {
      method: "GET",
      headers: { "Accept": "application/json, text/plain" }
    });
    const rawText = await response.text();
    let payload = null;
    try { payload = JSON.parse(rawText); } catch {}

    if (!response.ok || !looksLikeUpstreamSuccess(payload, rawText)) {
      await env.DB.prepare(
        "DELETE FROM claims WHERE day_key = ? AND uid = ? AND status = 'processing'"
      ).bind(dayKey, uid).run();

      const safeMessage = (payload && typeof payload.message === "string")
        ? payload.message.slice(0, 180)
        : "The likes provider did not confirm success. No daily claim was saved; please try again later.";
      return json({ message: safeMessage }, 502);
    }

    await env.DB.prepare(
      "UPDATE claims SET status = 'success' WHERE day_key = ? AND uid = ?"
    ).bind(dayKey, uid).run();

    return json({
      message: "The likes provider confirmed success.",
      likesSummary: extractLikesSummary(payload)
    }, 200);
  } catch (error) {
    await env.DB.prepare(
      "DELETE FROM claims WHERE day_key = ? AND uid = ? AND status = 'processing'"
    ).bind(dayKey, uid).run();
    return json({ message: "The likes service is temporarily unavailable. Please try again later." }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/send") return sendLikes(request, env);
    if (url.pathname.startsWith("/api/")) return json({ message: "API route not found." }, 404);
    return env.ASSETS.fetch(request);
  }
};
