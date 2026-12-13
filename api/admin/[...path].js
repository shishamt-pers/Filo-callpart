import "dotenv/config";
import crypto from "node:crypto";
import os from "node:os";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { connectMongo, LoginThrottle, Session } from "../../lib/model.js";

const cookieName = "filo_admin";
const sessionMs = 8 * 60 * 60 * 1000;
const bucket = process.env.TIGRIS_BUCKET;
const s3 = new S3Client({
  endpoint: process.env.AWS_ENDPOINT_URL_S3,
  region: process.env.AWS_REGION || "auto",
  forcePathStyle: true,
  credentials: process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
    ? { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY }
    : undefined,
});

function reply(res, status, data, headers = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    ...headers,
  });
  res.end(JSON.stringify(data));
}

function secret() {
  const value = process.env.ADMIN_SESSION_SECRET;
  if (!value || value.length < 32) throw new Error("ADMIN_SESSION_SECRET must be at least 32 characters");
  return value;
}

function sign(payload) {
  return crypto.createHmac("sha256", secret()).update(payload).digest("base64url");
}

function parseCookies(header = "") {
  return Object.fromEntries(header.split(";").map(item => item.trim().split("=")).filter(pair => pair.length === 2));
}

function isAdmin(req) {
  try {
    const token = parseCookies(req.headers.cookie)[cookieName];
    if (!token) return false;
    const [payload, signature] = token.split(".");
    if (!payload || !signature) return false;
    const expected = Buffer.from(sign(payload));
    const received = Buffer.from(signature);
    if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) return false;
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return session.exp > Date.now() && session.v === 1;
  } catch {
    return false;
  }
}

async function bodyJson(req) {
  if (req.body && typeof req.body === "object") return req.body;
  let raw = "";
  for await (const chunk of req) {
    raw += chunk.toString();
    if (raw.length > 4096) throw new Error("Request too large");
  }
  return JSON.parse(raw || "{}");
}

async function allowLogin(req) {
  await connectMongo();
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  const key = crypto.createHmac("sha256", secret()).update(ip).digest("hex");
  const now = new Date();
  try {
    await LoginThrottle.updateOne({ key }, {
      $setOnInsert: { key, count: 0, windowEnds: new Date(now.getTime() + 15 * 60_000) },
    }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
  await LoginThrottle.updateOne({ key, windowEnds: { $lte: now } }, {
    $set: { count: 0, windowEnds: new Date(now.getTime() + 15 * 60_000) },
  });
  const attempt = await LoginThrottle.findOneAndUpdate(
    { key, windowEnds: { $gt: now }, count: { $lt: 10 } },
    { $inc: { count: 1 } },
    { new: true, projection: { count: 1 } },
  ).lean();
  return Boolean(attempt);
}

function cookie(value, req, maxAge) {
  const secure = process.env.NODE_ENV === "production" || req.headers["x-forwarded-proto"] === "https";
  return `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export default async function handler(req, res) {
  try {
    const path = new URL(req.url, "http://localhost").pathname.replace(/^\/api\/admin\/?/, "").split("/").filter(Boolean);
    if (path[0] === "login" && req.method === "POST") {
      if (process.env.ALLOWED_ORIGIN && req.headers.origin && req.headers.origin !== process.env.ALLOWED_ORIGIN) {
        return reply(res, 403, { error: "Origin not allowed" });
      }
      if (!process.env.ADMIN_PASSWORD) return reply(res, 503, { error: "Admin authentication is not configured" });
      if (!await allowLogin(req)) return reply(res, 429, { error: "Too many login attempts. Try again in 15 minutes." });
      let body;
      try { body = await bodyJson(req); } catch { return reply(res, 400, { error: "Invalid request body" }); }
      if (typeof body.password !== "string" || body.password.length > 512) {
        return reply(res, 400, { error: "Invalid password" });
      }
      const supplied = crypto.createHash("sha256").update(body.password).digest();
      const expected = crypto.createHash("sha256").update(process.env.ADMIN_PASSWORD).digest();
      if (!crypto.timingSafeEqual(supplied, expected)) return reply(res, 401, { error: "Incorrect password" });
      const payload = Buffer.from(JSON.stringify({ v: 1, exp: Date.now() + sessionMs })).toString("base64url");
      const token = `${payload}.${sign(payload)}`;
      return reply(res, 200, { ok: true }, { "set-cookie": cookie(token, req, sessionMs / 1000) });
    }

    if (path[0] === "logout" && req.method === "POST") {
      return reply(res, 200, { ok: true }, { "set-cookie": cookie("", req, 0) });
    }
    if (path[0] === "session" && req.method === "GET") {
      return reply(res, 200, { authenticated: isAdmin(req) });
    }
    if (!isAdmin(req)) return reply(res, 401, { error: "Authentication required" });
    await connectMongo();

    if (path[0] === "live" && req.method === "GET") {
      const base = process.env.PUBLIC_WORKER_HTTP_URL;
      const headers = process.env.INTERNAL_API_SECRET
        ? { authorization: `Bearer ${process.env.INTERNAL_API_SECRET}` } : {};
      let live = { activeRooms: 0, sessions: [], unavailable: true };
      if (base && process.env.INTERNAL_API_SECRET) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2500);
        try {
          const workerRes = await fetch(`${base.replace(/\/$/, "")}/internal/sessions`, { headers, signal: controller.signal });
          if (!workerRes.ok) throw new Error(`Worker returned ${workerRes.status}`);
          live = await workerRes.json();
        } finally {
          clearTimeout(timeout);
        }
      }
      return reply(res, 200, {
        ...live,
        server: live.server || {
          cpuCount: os.cpus().length,
          loadAverage: os.loadavg().map(value => Number(value.toFixed(2))),
          memoryTotal: os.totalmem(),
          memoryFree: os.freemem(),
          apiUptimeSec: Math.floor(process.uptime()),
        },
      });
    }

    if (path[0] === "sessions" && req.method === "GET") {
      const status = new URL(req.url, "http://localhost").searchParams.get("status") === "live" ? "live" : "ended";
      const docs = await Session.find({ status })
        .select("roomId status startedAt secondJoinedAt endedAt durationSec wasSoloOnly peakParticipants endReason endedByRole endedByPeerId recordingKey")
        .sort(status === "live" ? { startedAt: -1 } : { endedAt: -1 })
        .limit(100).lean();
      return reply(res, 200, { sessions: docs });
    }

    if (path[0] === "recording" && path.length === 2 && req.method === "GET") {
      if (!/^[a-f\d]{24}$/i.test(path[1])) return reply(res, 400, { error: "Invalid session id" });
      const doc = await Session.findById(path[1]).select("recordingKey").lean();
      if (!doc?.recordingKey) return reply(res, 404, { error: "Recording not found" });
      if (!bucket || !process.env.AWS_ENDPOINT_URL_S3 || !process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
        return reply(res, 503, { error: "Recording storage is not configured" });
      }
      const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: doc.recordingKey }), { expiresIn: 300 });
      return reply(res, 200, { url, expiresIn: 300 });
    }
    return reply(res, 404, { error: "Not found" });
  } catch (error) {
    console.error("Admin API request failed:", error.message);
    return reply(res, 500, { error: "Internal server error" });
  }
}
