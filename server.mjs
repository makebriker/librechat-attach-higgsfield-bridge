#!/usr/bin/env node
// LibreChat chat-attachment bridge — MCP streamable-HTTP server.
//
// Why this exists: LibreChat sends an uploaded image to the model only as an
// `image_url` vision content part (base64 data URL). The model never sees the
// attachment's filepath/filename as text, and no Higgsfield tool accepts base64 —
// so the model cannot hand a chat attachment to an MCP tool. This bridge closes
// that gap: it reads the attachments of the current turn from MongoDB and returns
// their public URLs, which the model can pass to Higgsfield's `media_import_url`.
//
// LibreChat supplies identity via request-header placeholders resolved against
// the live request:
//   X-LibreChat-User         {{LIBRECHAT_USER_ID}}
//   X-LibreChat-Conversation {{LIBRECHAT_BODY_CONVERSATIONID}}
//   X-LibreChat-Message      {{LIBRECHAT_BODY_MESSAGEID}}
//   X-LibreChat-Parent       {{LIBRECHAT_BODY_PARENTMESSAGEID}}
//
// Tool: chat_file_paths — list image/video/audio attachments of the current turn.
//
// Env:
//   MONGO_URI      default mongodb://mongodb:27017/LibreChat
//   PUBLIC_BASE    required; base URL under which LibreChat serves /images
//                  e.g. https://chat.example.com
//   PUBLIC_PATHS   default /images/; comma-separated path prefixes that are
//                  publicly reachable under PUBLIC_BASE
//   BRIDGE_SECRET  optional; when set, requests must send it as X-Bridge-Secret
//   PORT           default 3105
//   HOST           default 0.0.0.0
import { MongoClient } from "mongodb";
import { createBridge } from "./bridge.mjs";

const MONGO_URI = process.env.MONGO_URI || "mongodb://mongodb:27017/LibreChat";
const PUBLIC_BASE = process.env.PUBLIC_BASE || "";
const PUBLIC_PATHS = (process.env.PUBLIC_PATHS || "/images/")
  .split(",")
  .map((p) => p.trim())
  .filter(Boolean);
const PORT = Number(process.env.PORT || 3105);
const HOST = process.env.HOST || "0.0.0.0";

if (!PUBLIC_BASE) {
  console.error("[higgsfield-bridge] PUBLIC_BASE is required (e.g. https://chat.example.com)");
  process.exit(1);
}

const client = new MongoClient(MONGO_URI);
// Log only the host: the URI may contain credentials.
const mongoHost = client.options.srvHost || client.options.hosts.join(",");

const server = createBridge({
  getDb: async () => (await client.connect()).db(),
  publicBase: PUBLIC_BASE,
  publicPaths: PUBLIC_PATHS,
  secret: process.env.BRIDGE_SECRET,
});

server.listen(PORT, HOST, () => {
  console.log(`[higgsfield-bridge] listening on ${HOST}:${PORT}, mongo=${mongoHost}`);
});
