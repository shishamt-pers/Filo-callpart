import "dotenv/config";
import http from "node:http";
import crypto from "node:crypto";
import os from "node:os";
import { WebSocketServer, WebSocket } from "ws";
import { S3Client, HeadBucketCommand, CreateBucketCommand, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand } from "@aws-sdk/client-s3";
import { connectMongo, Session } from "./lib/model.js";

const port = Number(process.env.PORT || 8787);
const maxDuration = Number(process.env.MAX_CALL_DURATION_MS || 1_500_000);
const warningAt = Number(process.env.WARNING_AT_MS || 1_380_000);
const origin = process.env.ALLOWED_ORIGIN;
const bucket = process.env.TIGRIS_BUCKET;
const internalSecret = process.env.INTERNAL_API_SECRET;
const sessions = new Map();
const roomInitializations = new Map();
let recordingStorageReady = false;
const heartbeatIntervalMs = 5_000;
const s3 = new S3Client({
  endpoint: process.env.AWS_ENDPOINT_URL_S3,
  region: process.env.AWS_REGION || "auto",
  forcePathStyle: true,
  credentials: process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
    ? { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY }
    : undefined,
});

if (!Number.isFinite(maxDuration) || maxDuration < 1 || !Number.isFinite(warningAt) || warningAt < 0 || warningAt >= maxDuration) {
  throw new Error("WARNING_AT_MS must be nonnegative and less than MAX_CALL_DURATION_MS");
}

function send(socket, type, data = {}) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type, ...data }));
}

function safeRoomId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{3,80}$/.test(value) ? value : null;
}

function snapshot(room) {
  return [...room.peers.values()].map(peer => ({
    id: peer.id,
    role: peer.role,
    quality: peer.quality,
    note: peer.note,
    consent: peer.consent,
  }));
}

function broadcast(room, type, data = {}) {
  for (const peer of room.peers.values()) send(peer.socket, type, data);
}

async function ensureRecordingBucket() {
  if (!bucket || !process.env.AWS_ENDPOINT_URL_S3 || !process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
    console.warn("Recording storage is not configured; calls will work but recording is unavailable.");
    return;
  }
  try {
    try {
      await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    } catch (error) {
      if (error.$metadata?.httpStatusCode !== 404) throw error;
      try {
        await s3.send(new CreateBucketCommand({ Bucket: bucket }));
      } catch (createError) {
        if (!["BucketAlreadyExists", "BucketAlreadyOwnedByYou"].includes(createError.name)) throw createError;
      }
      await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    }
    recordingStorageReady = true;
    console.log("Tigris recording bucket is ready.");
  } catch (error) {
    console.error("Tigris recording storage unavailable; calls can continue:", error.name, error.Code || error.code || "unknown");
  }
}

async function createRoom(roomId) {
  await connectMongo();
  const previous = await Session.findOne({ roomId }).select("_id").lean();
  if (previous) throw new Error("ROOM_ALREADY_ENDED");
  const startedAt = new Date();
  const doc = await Session.create({ roomId, status: "live", startedAt });
  return {
    roomId, dbId: doc._id, startedAt, secondJoinedAt: null, peers: new Map(),
    warningTimer: null, endTimer: null, ending: false, recording: null, recordingKey: null, recordingUsed: false,
  };
}

async function recoverSessions() {
  const stale = await Session.find({ status: "live" }).select("_id startedAt secondJoinedAt").lean();
  if (!stale.length) return;
  const endedAt = new Date();
  await Session.bulkWrite(stale.map(session => ({
    updateOne: {
      filter: { _id: session._id, status: "live" },
      update: { $set: {
        status: "ended", endedAt, endReason: "error",
        durationSec: Math.max(0, Math.floor((endedAt - (session.secondJoinedAt || session.startedAt)) / 1000)),
      } },
    },
  })));
}

async function getRoom(roomId) {
  const existing = sessions.get(roomId);
  if (existing) return existing;
  let pending = roomInitializations.get(roomId);
  if (!pending) {
    pending = createRoom(roomId).then(room => {
      sessions.set(roomId, room);
      return room;
    });
    roomInitializations.set(roomId, pending);
  }
  try {
    return await pending;
  } finally {
    if (roomInitializations.get(roomId) === pending) roomInitializations.delete(roomId);
  }
}

async function saveRecording(room) {
  const rec = room.recording;
  if (!rec || rec.starting) return null;
  if (rec.finishPromise) return rec.finishPromise;
  if (rec.finished) return rec.key || null;
  rec.closing = true;
  rec.finishPromise = (async () => {
    try {
      await rec.queue;
      rec.finished = true;
      if (rec.failed) throw new Error("Recording part upload failed");
      if (rec.pending.length) {
        const part = await s3.send(new UploadPartCommand({
          Bucket: bucket, Key: rec.key, UploadId: rec.uploadId, PartNumber: rec.partNumber,
          Body: rec.pending, ContentLength: rec.pending.length,
        }));
        rec.parts.push({ ETag: part.ETag, PartNumber: rec.partNumber });
      }
      if (rec.parts.length) {
        await s3.send(new CompleteMultipartUploadCommand({
          Bucket: bucket, Key: rec.key, UploadId: rec.uploadId, MultipartUpload: { Parts: rec.parts },
        }));
        return rec.key;
      }
      await s3.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: rec.key, UploadId: rec.uploadId }));
      return null;
    } catch (error) {
      await s3.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: rec.key, UploadId: rec.uploadId })).catch(() => {});
      console.error("Recording finalization failed:", error.message);
      rec.failed = true;
      throw error;
    }
  })();
  return rec.finishPromise;
}

async function endRoom(room, reason, endedBy = null) {
  if (room.ending) return;
  room.ending = true;
  clearTimeout(room.warningTimer);
  clearTimeout(room.endTimer);
  const endedAt = new Date();
  broadcast(room, "call_ended", {
    reason, endedByRole: endedBy?.role || null, endedByPeerId: endedBy?.id || null,
  });
  for (const peer of room.peers.values()) {
    peer.socket.removeAllListeners("close");
    peer.socket.close(1000, "Call ended");
  }
  try {
    await Session.updateOne({ _id: room.dbId, status: "live" }, {
      $set: {
        status: "ended", endedAt,
        durationSec: Math.max(0, Math.floor((endedAt - (room.secondJoinedAt || room.startedAt)) / 1000)),
        endReason: reason, endedByRole: endedBy?.role || null,
        endedByPeerId: endedBy?.id || null, recordingKey: room.recordingKey,
      },
    });
  } catch (error) {
    console.error("Could not finalize session record:", error.message);
  }
  try {
    const recordingKey = await saveRecording(room);
    if (recordingKey) {
      room.recordingKey = recordingKey;
      await Session.updateOne({ _id: room.dbId }, { $set: { recordingKey } });
    }
  } catch (error) {
    console.error("Could not save room recording:", error.message);
  } finally {
    room.peers.clear();
    sessions.delete(room.roomId);
  }
}

function startCall(room) {
  if (room.secondJoinedAt) return;
  room.secondJoinedAt = new Date();
  const started = Date.now();
  room.warningTimer = setTimeout(() => {
    broadcast(room, "time_warning", { remainingMs: Math.max(0, maxDuration - warningAt) });
  }, Math.max(0, warningAt));
  room.endTimer = setTimeout(() => void endRoom(room, "timeout_25m").catch(error => {
    console.error("Call timeout finalization failed:", error);
  }), Math.max(1, maxDuration));
  void Session.updateOne({ _id: room.dbId }, {
    $set: { secondJoinedAt: room.secondJoinedAt, wasSoloOnly: false, peakParticipants: 2 },
  }).catch(error => console.error("Could not update second participant:", error));
  broadcast(room, "call_started", { startedAt: started, warningAtMs: warningAt, maxDurationMs: maxDuration });
}

async function startRecording(room, peer) {
  if (room.peers.size !== 2 || [...room.peers.values()].some(p => !p.consent)) {
    return send(peer.socket, "record:error", { message: "Both participants must provide consent first." });
  }
  if (room.recording || room.recordingUsed) return send(peer.socket, "record:error", { message: "A recording has already been made for this session." });
  if (!recordingStorageReady) {
    return send(peer.socket, "record:error", { message: "Recording storage is not configured." });
  }
  room.recording = { starting: true };
  try {
    const key = `${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.webm`;
    const created = await s3.send(new CreateMultipartUploadCommand({
      Bucket: bucket, Key: key, ContentType: "video/webm",
    }));
    if (room.ending || room.peers.size !== 2 || [...room.peers.values()].some(p => !p.consent)) {
      await s3.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: created.UploadId }));
      room.recording = null;
      send(peer.socket, "record:error", { message: "Recording requires both participants' active consent." });
      return;
    }
    const token = crypto.randomBytes(32).toString("base64url");
    room.recording = {
      key, uploadId: created.UploadId, token, recorderId: peer.id, partNumber: 1,
      parts: [], pending: Buffer.alloc(0), size: 0, finished: false, failed: false,
      closing: false, queue: Promise.resolve(), finishPromise: null,
    };
    room.recordingUsed = true;
    broadcast(room, "record:started", { by: peer.id });
    send(peer.socket, "record:upload_token", { token, uploadUrl: `${process.env.PUBLIC_WORKER_HTTP_URL || `http://localhost:${port}`}/recording/${room.roomId}` });
  } catch (error) {
    room.recording = null;
    console.error("Could not start recording:", error.message);
    send(peer.socket, "record:error", { message: "Could not start recording storage." });
  }
}

async function stopRoomRecording(room) {
  const recording = room.recording;
  if (!recording || recording.starting) return;
  try {
    const key = await saveRecording(room);
    if (key) {
      room.recordingKey = key;
      await Session.updateOne({ _id: room.dbId }, { $set: { recordingKey: key } });
    }
    broadcast(room, "record:stopped", { used: room.recordingUsed });
  } catch (error) {
    console.error("Could not persist recording:", error.message);
    broadcast(room, "record:error", { message: "Recording could not be saved to storage." });
    throw error;
  } finally {
    if (room.recording === recording) room.recording = null;
  }
}

async function uploadChunk(req, roomId, res) {
  const room = sessions.get(roomId);
  const rec = room?.recording;
  const auth = req.headers.authorization || "";
  if (!rec || rec.starting || rec.closing || rec.finished || auth !== `Bearer ${rec.token}`) {
    res.writeHead(401).end("Unauthorized");
    return;
  }
  if (req.method === "POST") {
    let body = Buffer.alloc(0);
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) throw new Error("Recording chunk exceeds 8 MB");
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks, size);
      if (!body.length) throw new Error("Empty recording chunk");
      if (rec.closing) throw new Error("Recording is closing");
      if (rec.failed) throw new Error("Previous recording upload failed");
      rec.size += body.length;
      if (rec.size > 3 * 1024 * 1024 * 1024) throw new Error("Recording exceeds the 3 GB limit");
      const upload = rec.queue.then(async () => {
        if (rec.failed) throw new Error("Previous recording upload failed");
        rec.pending = Buffer.concat([rec.pending, body]);
        while (rec.pending.length >= 5 * 1024 * 1024) {
          const partBody = rec.pending.subarray(0, 5 * 1024 * 1024);
          rec.pending = rec.pending.subarray(5 * 1024 * 1024);
          const result = await s3.send(new UploadPartCommand({
            Bucket: bucket, Key: rec.key, UploadId: rec.uploadId, PartNumber: rec.partNumber,
            Body: partBody, ContentLength: partBody.length,
          }));
          rec.parts.push({ ETag: result.ETag, PartNumber: rec.partNumber++ });
        }
      });
      rec.queue = upload.catch(error => { rec.failed = true; throw error; });
      await rec.queue;
      res.writeHead(204).end();
    } catch (error) {
      console.error("Recording upload failed:", error.message);
      res.writeHead(413).end(error.message);
    }
    return;
  }
  if (req.method === "DELETE") {
    await stopRoomRecording(room);
    res.writeHead(204).end();
    return;
  }
  res.writeHead(405).end("Method not allowed");
}

const server = http.createServer(async (req, res) => {
  if (origin && req.headers.origin === origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }
  const match = req.url?.match(/^\/recording\/([a-zA-Z0-9_-]{3,80})$/);
  if (match) {
    try {
      await uploadChunk(req, match[1], res);
    } catch (error) {
      console.error("Recording endpoint failed:", error.message);
      if (!res.headersSent) res.writeHead(500).end("Recording could not be saved");
    }
    return;
  }
  if (req.url === "/internal/sessions") {
    if (!internalSecret || req.headers.authorization !== `Bearer ${internalSecret}`) {
      res.writeHead(401).end("Unauthorized");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      activeRooms: sessions.size,
      server: {
        cpuCount: os.cpus().length, loadAverage: os.loadavg().map(value => Number(value.toFixed(2))),
        memoryTotal: os.totalmem(), memoryFree: os.freemem(), uptimeSec: Math.floor(process.uptime()),
      },
      sessions: [...sessions.values()].filter(room => !room.ending).map(room => ({
        roomId: room.roomId, startedAt: room.startedAt, secondJoinedAt: room.secondJoinedAt,
        participants: room.peers.size, peers: snapshot(room),
        elapsedSec: Math.floor((Date.now() - (room.secondJoinedAt || room.startedAt).getTime()) / 1000),
      })),
    }));
    return;
  }
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      ok: true, mongodb: "connected", recordingStorage: recordingStorageReady ? "ready" : "unavailable",
      activeRooms: sessions.size, uptimeSec: Math.floor(process.uptime()),
    }));
    return;
  }
  res.writeHead(404).end("Not found");
});
server.requestTimeout = 120_000;
server.headersTimeout = 15_000;
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
const heartbeat = setInterval(() => {
  for (const socket of wss.clients) {
    if (socket.isAlive === false) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, heartbeatIntervalMs);
heartbeat.unref();

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://localhost");
  const roomId = safeRoomId(url.searchParams.get("room"));
  const requestOrigin = req.headers.origin;
  if (!roomId || (origin && requestOrigin !== origin)) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, roomId));
});

wss.on("connection", async (socket, roomId) => {
  socket.isAlive = true;
  socket.on("pong", () => { socket.isAlive = true; });
  try {
    const room = await getRoom(roomId);
    if (socket.readyState !== WebSocket.OPEN) {
      if (!room.peers.size) await endRoom(room, "connection_lost");
      return;
    }
    if (room?.ending || room?.peers.size >= 2) {
      socket.close(1008, room.ending ? "Room has ended" : "Room is full");
      return;
    }
    const peer = {
      id: crypto.randomUUID(), socket, quality: "Unknown", note: "Waiting for connection",
      role: room.peers.size === 0 ? "host" : "participant", consent: false,
    };
    const existing = [...room.peers.values()][0];
    room.peers.set(socket, peer);
    send(socket, "joined", { id: peer.id, role: peer.role, peers: snapshot(room), maxParticipants: 2 });
    if (existing) {
      send(existing.socket, "peer_joined", { peer: { id: peer.id, role: peer.role } });
      startCall(room);
    }

    socket.on("message", async raw => {
      try {
        const message = JSON.parse(raw.toString());
        if (!message || typeof message.type !== "string") return;
        if (message.type === "signal" && room.peers.size === 2 && message.data && typeof message.data === "object") {
          const other = [...room.peers.values()].find(p => p !== peer);
          if (other) send(other.socket, "signal", { from: peer.id, data: message.data });
        } else if (message.type === "chat" && room.peers.size === 2 && typeof message.text === "string") {
          const text = message.text.trim().slice(0, 2000);
          if (text) broadcast(room, "chat", { id: crypto.randomUUID(), from: peer.id, text, at: Date.now() });
        } else if (message.type === "telemetry") {
          const q = message.quality;
          if (!q || !["Excellent", "Good", "Fair", "Poor", "Unknown"].includes(q.level)) return;
          peer.quality = q.level;
          peer.note = typeof q.note === "string" ? q.note.slice(0, 80) : "";
          const other = [...room.peers.values()].find(p => p !== peer);
          if (other) send(other.socket, "peer_quality", { id: peer.id, quality: peer.quality, note: peer.note });
          send(socket, "telemetry_ack", { quality: peer.quality, note: peer.note });
        } else if (message.type === "record:consent" && typeof message.accepted === "boolean") {
          peer.consent = message.accepted;
          broadcast(room, "record:consents", { peers: snapshot(room).map(p => ({ id: p.id, consent: p.consent })) });
          if (!message.accepted && room.recording) await stopRoomRecording(room);
          else if (message.accepted && room.peers.size === 2 && [...room.peers.values()].every(p => p.consent)) {
            await startRecording(room, peer);
          }
        } else if (message.type === "record:start") {
          await startRecording(room, peer);
        } else if (message.type === "record:stop" && room.recording?.recorderId === peer.id) {
          await stopRoomRecording(room);
        } else if (message.type === "leave") {
          await endRoom(room, "intentional_leave", peer);
        } else if (message.type === "network_lost") {
          await endRoom(room, "network_issue", peer);
        }
      } catch (error) {
        console.error("Room message failed:", error.message);
        send(socket, "error", { message: "Could not process that request." });
      }
    });
    socket.on("close", () => {
      if (!room.ending && room.peers.has(socket)) {
        void endRoom(room, "connection_lost", peer).catch(error => console.error("Disconnect cleanup failed:", error));
      }
    });
    socket.on("error", error => console.error("WebSocket error:", error.message));
  } catch (error) {
    if (error.message === "ROOM_ALREADY_ENDED") socket.close(1008, "Room has ended");
    else {
      console.error("Could not initialize room:", error.message);
      socket.close(1011, "Room initialization failed");
    }
  }
});

try {
  await connectMongo();
  await recoverSessions();
  await ensureRecordingBucket();
} catch (error) {
  console.error("Signaling worker could not start; check MONGO_URI and MongoDB availability:", error.message);
  process.exit(1);
}
server.listen(port, "0.0.0.0", () => console.log(`Signaling worker listening on ${port}; CPUs ${os.cpus().length}`));
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    clearInterval(heartbeat);
    const forced = setTimeout(() => process.exit(1), 10_000);
    forced.unref();
    Promise.all([...sessions.values()].map(room => endRoom(room, "closed"))).finally(() => {
      server.close(() => { clearTimeout(forced); process.exit(0); });
    });
  });
}
