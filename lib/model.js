import mongoose from "mongoose";

const sessionSchema = new mongoose.Schema({
  roomId: { type: String, required: true, index: true },
  status: { type: String, enum: ["live", "ended"], required: true },
  startedAt: { type: Date, required: true },
  secondJoinedAt: Date,
  endedAt: Date,
  durationSec: { type: Number, default: 0 },
  wasSoloOnly: { type: Boolean, default: true },
  peakParticipants: { type: Number, enum: [1, 2], default: 1 },
  endReason: {
    type: String,
    enum: ["peer_left", "intentional_leave", "network_issue", "connection_lost", "timeout_25m", "error", "closed"],
  },
  endedByRole: { type: String, enum: ["host", "participant"], default: null },
  endedByPeerId: { type: String, default: null },
  recordingKey: { type: String, default: null },
}, { versionKey: false });

sessionSchema.index({ status: 1, startedAt: -1 });
sessionSchema.index({ endedAt: -1 });

export const Session = mongoose.models.Session || mongoose.model("Session", sessionSchema);

const throttleSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  count: { type: Number, default: 0 },
  windowEnds: { type: Date, required: true, index: { expires: 0 } },
}, { versionKey: false });

export const LoginThrottle = mongoose.models.LoginThrottle || mongoose.model("LoginThrottle", throttleSchema);

export async function connectMongo() {
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required");
  if (mongoose.connection.readyState === 1) return;
  await mongoose.connect(process.env.MONGO_URI, {
    maxPoolSize: 20,
    serverSelectionTimeoutMS: 8000,
    autoIndex: true,
  });
}
