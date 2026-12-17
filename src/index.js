
const DAILY_LIMIT = 15;
const RESET_HOUR = 1;
const RESET_MINUTE = 30;
const TIME_ZONE = "Asia/Colombo";
const UPSTREAM_URL = "https://freelikes.chamaa.dev/freelike";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function getSriLankaParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);

  return Object.fromEntries(parts.map(p => [p.type, p.value]));
}

function serviceDayKey(date = new Date()) {
  const p = getSriLankaParts(date);

  let y = Number(p.year);
  let m = Number(p.month);
  let d = Number(p.day);

  const hour = Number(p.hour);
  const minute = Number(p.minute);

  if (
    hour < RESET_HOUR ||
    (hour === RESET_HOUR && minute < RESET_MINUTE)
  ) {
    const previous = new Date(Date.UTC(y, m - 1, d) - 86400000);
    y = previous.getUTCFullYear();
    m = previous.getUTCMonth() + 1;
    d = previous.getUTCDate();
  }

  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// Exact response fields from Chamaa API
function extractLikesSummary(payload) {
  if (!payload || typeof payload !== "object") return null;

  return {
    oldLikes: Number(payload.LikesBeforeCommand ?? 0),
    likesAdded: Number(payload.LikesGivenByAPI ?? 0),
    newLikes: Number(payload.LikesAfterCommand ?? 0)
  };
}

// Chamaa API confirms success using status: 1
function looksLikeUpstreamSuccess(payload) {
  return (
    payload &&
    typeof payload === "object" &&
    Number(payload.status) === 1
  );
}

async function sendLikes(request, env) {
  if (request.method !== "POST") {
    return json({ message: "Method not allowed." }, 405);
  }

  if (!env.DB) {
    return json({ message: "Database is not configured yet." }, 503);
  }

  if (!env.FREE_LIKES_API_KEY) {
    return json({ message: "Likes API secret is not configured." }, 503);
  }

  let body;

  try {
    body = await request.json();
  } catch {
    return json({ message: "Invalid request body." }, 400);
  }

  const uid = String(body.uid || "").trim();
  const server = String(body.server || "").trim().toUpperCase();

  if (!/^[0-9]{6,20}$/.test(uid)) {
    return json({ message: "Please enter a valid numeric Player UID." }, 400);
  }

  if (server !== "SG") {
    return json({ message: "This server is not available." }, 400);
  }

  const dayKey = serviceDayKey();
  const now = new Date().toISOString();

  // Reserve one daily slot and prevent duplicate UID claims.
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
    `).bind(
      dayKey,
      uid,
      now,
      dayKey,
      DAILY_LIMIT,
      dayKey,
      uid
    ).run();
  } catch (error) {
    return json({
      message: "Could not check the daily limit. Please try again."
    }, 503);
  }

  if (!reservation.meta || reservation.meta.changes !== 1) {
    const existing = await env.DB.prepare(
      "SELECT status FROM claims WHERE day_key = ? AND uid = ?"
    ).bind(dayKey, uid).first();

    if (existing) {
      return json({
        message: "This UID has already claimed its free likes today. Please try again after the daily reset."
      }, 409);
    }

    const countRow = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM claims WHERE day_key = ?"
    ).bind(dayKey).first();

    const used = Number(countRow?.total || 0);

    return json({
      message: `Today's free likes limit has been reached (${used}/${DAILY_LIMIT}). Please try again after the daily reset.`
    }, 429);
  }

  try {
    const upstream = new URL(UPSTREAM_URL);

    upstream.searchParams.set("api_key", env.FREE_LIKES_API_KEY);
    upstream.searchParams.set("uid", uid);
    upstream.searchParams.set("server_name", server);

    const response = await fetch(upstream.toString(), {
      method: "GET",
      headers: {
        "Accept": "application/json, text/plain"
      }
    });

    const rawText = await response.text();

    let payload = null;

    try {
      payload = JSON.parse(rawText);
    } catch {}

    if (!response.ok || !looksLikeUpstreamSuccess(payload)) {
      await env.DB.prepare(
        "DELETE FROM claims WHERE day_key = ? AND uid = ? AND status = 'processing'"
      ).bind(dayKey, uid).run();

      const safeMessage =
        payload && typeof payload.message === "string"
          ? payload.message.slice(0, 180)
          : "The likes provider did not confirm success. Please try again later.";

      return json({ message: safeMessage }, 502);
    }

    const likesSummary = extractLikesSummary(payload);

    if (!likesSummary) {
      await env.DB.prepare(
        "DELETE FROM claims WHERE day_key = ? AND uid = ? AND status = 'processing'"
      ).bind(dayKey, uid).run();

      return json({
        message: "The likes provider returned an invalid result."
      }, 502);
    }

    await env.DB.prepare(
      "UPDATE claims SET status = 'success' WHERE day_key = ? AND uid = ?"
    ).bind(dayKey, uid).run();

    return json({
      message: "The likes provider confirmed success.",
      likesSummary
    }, 200);

  } catch (error) {
    await env.DB.prepare(
      "DELETE FROM claims WHERE day_key = ? AND uid = ? AND status = 'processing'"
    ).bind(dayKey, uid).run();

    return json({
      message: "The likes service is temporarily unavailable. Please try again later."
    }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/send") {
      return sendLikes(request, env);
    }

    if (url.pathname.startsWith("/api/")) {
      return json({ message: "API route not found." }, 404);
    }

    return env.ASSETS.fetch(request);
  }
};
