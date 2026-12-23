// MCP protocol handling and attachment lookup. Has no side effects on import;
// server.mjs wires it to the environment and MongoDB.
import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";

/** Max attachment size we hand out a URL for (Higgsfield media_import_url limit). */
export const MAX_BYTES = 50 * 1024 * 1024;
/** Only image/video/audio attachments are meaningful for Higgsfield import. */
const ALLOWED_TYPE = /^(image|video|audio)\//;
/** JSON-RPC requests to this server are tiny; anything bigger is a mistake or abuse. */
const MAX_BODY_BYTES = 1024 * 1024;

const DEFAULT_PUBLIC_PATHS = ["/images/"];

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/**
 * The user message that owns the CURRENT turn, or null if it cannot be found.
 *
 * `messageId` may name the user message or the assistant reply; a reply's
 * `parentMessageId` points at the user message. The parent header is used only
 * when `messageId` is absent or not saved yet, and only a user-authored parent is
 * accepted: the parent of a user message is the previous assistant reply, so
 * anything looser could hand over an attachment from an earlier turn.
 */
async function findTurnMessage(messages, { userId, conversationId, messageId, parentMessageId }) {
  const find = (id) => messages.findOne({ user: userId, conversationId, messageId: id });

  const current = messageId ? await find(messageId) : null;
  if (current?.isCreatedByUser) return current;

  const parentId = current ? current.parentMessageId : parentMessageId;
  const parent = parentId ? await find(parentId) : null;
  return parent?.isCreatedByUser ? parent : null;
}

/** Parse the comma-separated PUBLIC_PATHS value; the default applies if it names no path. */
export function parsePublicPaths(value = "") {
  const paths = value.split(",").map((p) => p.trim()).filter(Boolean);
  return paths.length ? paths : DEFAULT_PUBLIC_PATHS;
}

/** Public URL for a stored filepath, or null if LibreChat does not serve it. */
function publicUrl(filepath, { publicBase, publicPaths }) {
  // Cloud storage strategies (S3, CDN, ...) store a complete URL.
  if (/^https?:\/\//i.test(filepath)) return filepath;
  const path = filepath.startsWith("/") ? filepath : `/${filepath}`;
  return publicPaths.some((prefix) => path.startsWith(prefix)) ? `${publicBase}${path}` : null;
}

/** Split a message's attachments into importable files and skipped ones with a reason. */
function describeFiles(msg, config) {
  const files = [];
  const skipped = [];
  for (const f of msg.files || []) {
    if (!f || !f.filepath) continue;
    if (f.type && !ALLOWED_TYPE.test(f.type)) continue;
    const name = f.filename || f.file_id;
    if (f.bytes != null && f.bytes > MAX_BYTES) {
      skipped.push(`${name}: larger than the 50 MB import limit`);
      continue;
    }
    const url = publicUrl(f.filepath, config);
    if (!url) {
      skipped.push(`${name}: stored at a path that is not publicly accessible`);
      continue;
    }
    files.push({
      file_id: f.file_id,
      filename: f.filename,
      filepath: f.filepath,
      type: f.type,
      bytes: f.bytes,
      url,
      from_user_message: true,
      message_id: msg.messageId,
    });
  }
  return { files, skipped };
}

const TOOLS = [
  {
    name: "chat_file_paths",
    description:
      "Return the image/video/audio files attached to the CURRENT message of this LibreChat " +
      "conversation (not earlier messages) as a JSON array with file_id, filename, filepath and " +
      "public url. Call this FIRST whenever the user mentions an attached image/video/audio or asks " +
      "to use it in another tool (e.g. Higgsfield). Never guess or fabricate a URL — always read it " +
      "from this tool.",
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
  "If chat_file_paths returns no url, tell the user the reason it gives and do NOT generate with " +
  "a guessed or earlier image.";

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
const toolText = (...texts) => ({ content: texts.map((text) => ({ type: "text", text })) });
const toolError = (text) => ({ ...toolText(text), isError: true });

/** Header value, treating a placeholder LibreChat left unresolved as missing. */
function identityHeader(headers, name) {
  const value = headers[name] || "";
  return value.includes("{{") ? "" : value;
}

async function chatFilePaths(headers, config) {
  const ids = {
    userId: identityHeader(headers, "x-librechat-user"),
    conversationId: identityHeader(headers, "x-librechat-conversation"),
    messageId: identityHeader(headers, "x-librechat-message"),
    parentMessageId: identityHeader(headers, "x-librechat-parent"),
  };
  if (!ids.userId) return toolError("Missing user id header.");
  if (!ids.conversationId) return toolError("Missing conversation id header.");
  if (!ids.messageId && !ids.parentMessageId) return toolError("Missing message id header.");

  try {
    const db = await config.getDb();
    const msg = await findTurnMessage(db.collection("messages"), ids);
    if (!msg) return toolError("The current message was not found; it may not be saved yet.");

    const { files, skipped } = describeFiles(msg, config);
    const texts = [];
    if (files.length) texts.push(JSON.stringify(files, null, 2));
    if (skipped.length) texts.push(`Attached but not usable:\n${skipped.join("\n")}`);
    if (!texts.length) texts.push("No image/video/audio files are attached to this turn.");
    return toolText(...texts);
  } catch (err) {
    return toolError(`Failed to read conversation files: ${err.message}`);
  }
}

/** Response for one JSON-RPC message, or null when none is due (notifications). */
async function handleRpc(msg, headers, config) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return rpcError(null, -32600, "Invalid Request");
  }
  const { id, method, params } = msg;
  // No id: a notification. No method: a response to a request we never send.
  if (id === undefined || method === undefined) return null;

  switch (method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion)
          ? params.protocolVersion
          : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "librechat-attachments-bridge", version: "1.0.0" },
        instructions: SERVER_INSTRUCTIONS,
      });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call":
      if (params?.name !== "chat_file_paths") {
        return rpcResult(id, toolError(`Unknown tool: ${params?.name}`));
      }
      return rpcResult(id, await chatFilePaths(headers, config));
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

const emitJson = (res, status, payload, headers = {}) => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
};

/** SSE frame for a JSON-RPC message. */
const emitSse = (res, payload) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
};

/** Request body as text, or null once it exceeds MAX_BODY_BYTES. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) resolve(null);
      else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function secretMatches(given, expected) {
  const digest = (value) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given || ""), digest(expected));
}

async function handleRequest(req, res, config) {
  if (req.method !== "POST") {
    return emitJson(res, 405, { message: "Method not allowed" }, { Allow: "POST" });
  }
  // 403 rather than 401: MCP clients take a 401 as a request to start OAuth.
  if (config.secret && !secretMatches(req.headers["x-bridge-secret"], config.secret)) {
    return emitJson(res, 403, { message: "Forbidden" }, { Connection: "close" });
  }
  const raw = await readBody(req);
  if (raw === null) {
    return emitJson(res, 413, { message: "Request body too large" }, { Connection: "close" });
  }

  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return emitJson(res, 400, rpcError(null, -32700, "Parse error"));
  }

  let reply;
  if (Array.isArray(msg) && msg.length) {
    const replies = await Promise.all(msg.map((m) => handleRpc(m, req.headers, config)));
    reply = replies.filter(Boolean);
    if (!reply.length) reply = null;
  } else {
    reply = await handleRpc(msg, req.headers, config);
  }

  if (reply === null) return res.writeHead(202).end();
  if ((req.headers.accept || "").includes("text/event-stream")) return emitSse(res, reply);
  return emitJson(res, 200, reply);
}

/**
 * @param {object} options
 * @param {() => Promise<object>} options.getDb  resolves to a MongoDB `Db`
 * @param {string} options.publicBase            base URL of LibreChat
 * @param {string[]} [options.publicPaths]       path prefixes LibreChat serves publicly
 * @param {string} [options.secret]              required X-Bridge-Secret value, if set
 */
export function createBridge({ getDb, publicBase, publicPaths = DEFAULT_PUBLIC_PATHS, secret = "" }) {
  const config = { getDb, publicBase: publicBase.replace(/\/+$/, ""), publicPaths, secret };
  return http.createServer((req, res) => {
    handleRequest(req, res, config).catch((err) => {
      console.error("[higgsfield-bridge] request failed:", err.message);
      if (res.headersSent) res.destroy();
      else emitJson(res, 500, { message: "Internal error" });
    });
  });
}
