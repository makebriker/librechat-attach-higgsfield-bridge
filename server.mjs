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
//   PORT           default 3105
//   HOST           default 0.0.0.0
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { MongoClient } = require("mongodb");

const MONGO_URI = process.env.MONGO_URI || "mongodb://mongodb:27017/LibreChat";
const PUBLIC_BASE = (process.env.PUBLIC_BASE || "").replace(/\/$/, "");
const PORT = Number(process.env.PORT || 3105);
const HOST = process.env.HOST || "0.0.0.0";

if (!PUBLIC_BASE) {
  console.error("[higgsfield-bridge] PUBLIC_BASE is required (e.g. https://chat.example.com)");
  process.exit(1);
}

const client = new MongoClient(MONGO_URI);
let db;
async function connectDb() {
  if (db) return db;
  await client.connect();
  db = client.db();
  return db;
}

/** Max attachment size we hand out a URL for (Higgsfield media_import_url limit). */
const MAX_BYTES = 50 * 1024 * 1024;
/** Only image/video/audio attachments are meaningful for Higgsfield import. */
const ALLOWED_TYPE = /^(image|video|audio)\//;

/**
 * Attachments of the CURRENT turn.
 *
 * LibreChat puts the user message id in `messageId` and the assistant reply id in
 * `responseMessageId`; when the reply has been saved its `parentMessageId` points
 * at the user message that carries the files. We accept either and resolve to the
 * user message that owns them.
 *
 * If a message id IS supplied but no message with files is found, we return none —
 * never fall back to the whole conversation, or an earlier image would be silently
 * handed to Higgsfield for a turn that attached nothing. Only when no message id
 * at all is supplied do we list the conversation.
 */
async function turnFiles(userId, conversationId, messageId, parentMessageId) {
  const database = await connectDb();
  const messages = database.collection("messages");

  const candidates = [messageId, parentMessageId].filter(Boolean);
  const targets = [];
  for (const candidate of candidates) {
    const msg = await messages.findOne({ conversationId, messageId: candidate });
    if (msg && msg.files && msg.files.length) targets.push(msg);
  }

  if (!targets.length) {
    if (candidates.length) return [];
    const all = await messages.find({ conversationId }).sort({ createdAt: 1 }).toArray();
    targets.push(...all);
  }

  const files = [];
  for (const msg of targets) {
    for (const f of msg.files || []) {
      if (!f || !f.filepath) continue;
      if (f.type && !ALLOWED_TYPE.test(f.type)) continue;
      if (f.bytes != null && f.bytes > MAX_BYTES) continue;
      files.push({
        file_id: f.file_id,
        filename: f.filename,
        filepath: f.filepath,
        type: f.type,
        bytes: f.bytes,
        url: `${PUBLIC_BASE}${f.filepath}`,
        from_user_message: !!msg.isCreatedByUser,
        message_id: msg.messageId,
      });
    }
  }
  return files;
}

const TOOLS = [
  {
    name: "chat_file_paths",
    description:
      "Return every file attached to the current LibreChat conversation as a JSON array with " +
      "file_id, filename, filepath and public url. Call this FIRST whenever the user mentions an " +
      "attached image/video/audio or asks to use it in another tool (e.g. Higgsfield). Never guess " +
      "or fabricate a URL — always read it from this tool.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

const SERVER_INSTRUCTIONS =
  "This server exposes the files attached to the CURRENT turn of this LibreChat conversation. " +
  "If the user attached an image/video/audio to their message, you do NOT see its URL directly — " +
  "call chat_file_paths first to get the real public URL(s). Never invent a URL such as " +
  "/images/<anything>/image.png. When you need to pass an attachment to Higgsfield, call " +
  "chat_file_paths, take the url field of the matching file, and pass that exact URL to " +
  "media_import_url. Do NOT use media_upload_widget when chat_file_paths returns a url. " +
  "If chat_file_paths reports no files, tell the user no attachment was found for this message " +
  "and do NOT generate with a guessed image.";

const emitJson = (res, status, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
};

/** SSE frame for a JSON-RPC message. */
const emitSse = (res, payload) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
  res.end();
};

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

async function handleRpc(msg, headers) {
  const { id, method, params } = msg;

  if (method === "initialize") {
    return rpcResult(id, {
      protocolVersion: params?.protocolVersion || "2024-11-05",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "librechat-attachments-bridge", version: "1.0.0" },
      instructions: SERVER_INSTRUCTIONS,
    });
  }
  if (method === "notifications/initialized") return null;
  if (method === "tools/list") return rpcResult(id, { tools: TOOLS });

  if (method === "tools/call") {
    const name = params?.name;
    if (name !== "chat_file_paths") {
      return rpcResult(id, {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
      });
    }
    const userId = headers["x-librechat-user"] || "";
    const conversationId = headers["x-librechat-conversation"] || "";
    const messageId = headers["x-librechat-message"] || "";
    const parentMessageId = headers["x-librechat-parent"] || "";
    if (!conversationId) {
      return rpcResult(id, {
        content: [{ type: "text", text: "Missing conversation id header." }],
        isError: true,
      });
    }
    try {
      const files = await turnFiles(userId, conversationId, messageId, parentMessageId);
      if (!files.length) {
        return rpcResult(id, {
          content: [{ type: "text", text: "No image/video/audio files are attached to this turn." }],
        });
      }
      return rpcResult(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify(files, null, 2),
          },
        ],
      });
    } catch (err) {
      return rpcResult(id, {
        content: [{ type: "text", text: `Failed to read conversation files: ${err.message}` }],
        isError: true,
      });
    }
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  if (req.method !== "POST") {
    emitJson(res, 405, { message: "Method not allowed" });
    return;
  }
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    try {
      const msg = JSON.parse(raw);
      const result = await handleRpc(msg, req.headers);
      if (result === null) {
        res.writeHead(202).end();
        return;
      }
      const wantsSse = (req.headers.accept || "").includes("text/event-stream");
      if (wantsSse) emitSse(res, result);
      else emitJson(res, 200, result);
    } catch (err) {
      emitJson(res, 400, { message: err.message });
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[higgsfield-bridge] listening on ${HOST}:${PORT}, mongo=${MONGO_URI}`);
});
