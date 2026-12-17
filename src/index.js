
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

function extractLikesSummary(payload) {
  if (!payload || typeof payload !== "object") return null;

  const oldLikes = payload.LikesBeforeCommand;
  const likesAdded = payload.LikesGivenByAPI;
  const newLikes = payload.LikesAfterCommand;

  const values = [oldLikes, likesAdded, newLikes];

  if (!values.every(value =>
    (typeof value === "number" && Number.isFinite(value)) ||
    (typeof value === "string" && /^\d+$/.test(value))
  )) {
    return null;
  }

  return {
    oldLikes: Number(oldLikes),
    likesAdded: Number(likesAdded),
    newLikes: Number(newLikes)
  };
}

function looksLikeUpstreamSuccess(payload) {
  return (
    payload &&
    typeof payload === "object" &&
    Number(payload.status) === 1
  );
}

async function deleteProcessingClaim(env, dayKey, uid, deviceId) {
  await env.DB.prepare(
    "DELETE FROM claims WHERE day_key = ? AND uid = ? AND status = 'processing'"
  ).bind(dayKey, uid).run();

  await env.DB.prepare(
    "DELETE FROM device_claims WHERE day_key = ? AND device_id = ? AND uid = ?"
  ).bind(dayKey, deviceId, uid).run();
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
  const deviceId = String(body.deviceId || "").trim();

  if (!/^[0-9]{6,20}$/.test(uid)) {
    return json({
      message: "Please enter a valid numeric Player UID."
    }, 400);
  }

  if (server !== "SG") {
    return json({
      message: "This server is not available."
    }, 400);
  }

  if (!/^[a-zA-Z0-9-]{20,100}$/.test(deviceId)) {
    return json({
      message: "Device identification is missing. Please refresh the website."
    }, 400);
  }

  const dayKey = serviceDayKey();
  const now = new Date().toISOString();

  // Check whether this UID has already claimed today.
  const existingUid = await env.DB.prepare(
    "SELECT status FROM claims WHERE day_key = ? AND uid = ?"
  ).bind(dayKey, uid).first();

  if (existingUid) {
    return json({
      message: "This UID has already claimed its free likes today. Please try again after the daily reset."
    }, 409);
  }

  // Reserve this device for the current service day.
  let deviceReservation;

  try {
    deviceReservation = await env.DB.prepare(`
      INSERT INTO device_claims (day_key, device_id, uid, created_at)
      SELECT ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM device_claims
        WHERE day_key = ? AND device_id = ?
      )
    `).bind(
      dayKey,
      deviceId,
      uid,
      now,
      dayKey,
      deviceId
    ).run();

  } catch (error) {
    console.error("DEVICE_RESERVATION_ERROR", error);

    return json({
      message: "Could not check this device. Please try again."
    }, 503);
  }

  if (!deviceReservation.meta || deviceReservation.meta.changes !== 1) {
    return json({
      message: "This phone has already claimed free likes today. Please try again after 1:30 AM."
    }, 409);
  }

  // Reserve one of the 15 daily user slots.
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
    console.error("DATABASE_RESERVATION_ERROR", error);

    await env.DB.prepare(
      "DELETE FROM device_claims WHERE day_key = ? AND device_id = ? AND uid = ?"
    ).bind(dayKey, deviceId, uid).run();

    return json({
      message: "Could not check the daily limit. Please try again."
    }, 503);
  }

  if (!reservation.meta || reservation.meta.changes !== 1) {
    await env.DB.prepare(
      "DELETE FROM device_claims WHERE day_key = ? AND device_id = ? AND uid = ?"
    ).bind(dayKey, deviceId, uid).run();

    const existing = await env.DB.prepare(
      "SELECT status FROM claims WHERE day_key = ? AND uid = ?"
    ).bind(dayKey, uid).first();

    if (existing) {
      return json({
        message: "This UID has already claimed its free likes today."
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
    let isJson = false;

    try {
      payload = JSON.parse(rawText);
      isJson = true;
    } catch {
      // Provider did not return valid JSON.
    }

    console.log("UPSTREAM_DEBUG", JSON.stringify({
      httpStatus: response.status,
      contentType: response.headers.get("content-type"),
      isJson,
      apiStatus: payload?.status ?? null,
      hasOldLikes: payload?.LikesBeforeCommand !== undefined,
      hasAddedLikes: payload?.LikesGivenByAPI !== undefined,
      hasNewLikes: payload?.LikesAfterCommand !== undefined
    }));

    if (!response.ok) {
      await deleteProcessingClaim(env, dayKey, uid, deviceId);

      return json({
        message: `Likes provider returned HTTP ${response.status}. Please try again later.`
      }, 502);
    }

    if (!looksLikeUpstreamSuccess(payload)) {
      await deleteProcessingClaim(env, dayKey, uid, deviceId);

      return json({
        message: "The likes provider did not confirm success. Please try again later."
      }, 502);
    }

    const likesSummary = extractLikesSummary(payload);

    if (!likesSummary) {
      await deleteProcessingClaim(env, dayKey, uid, deviceId);

      return json({
        message: "The provider returned an incomplete likes result."
      }, 502);
    }

    await env.DB.prepare(
      "UPDATE claims SET status = 'success' WHERE day_key = ? AND uid = ? AND status = 'processing'"
    ).bind(dayKey, uid).run();

    return json({
      message: "The likes provider confirmed success.",
      likesSummary
    }, 200);

  } catch (error) {
    console.error("UPSTREAM_FETCH_ERROR", error);

    try {
      await deleteProcessingClaim(env, dayKey, uid, deviceId);
    } catch (dbError) {
      console.error("CLAIM_CLEANUP_ERROR", dbError);
    }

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
      return json({
        message: "API route not found."
      }, 404);
    }

    return env.ASSETS.fetch(request);
  }
};
