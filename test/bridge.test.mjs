import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createBridge, MAX_BYTES, parsePublicPaths } from "../bridge.mjs";

const image = (name, extra = {}) => ({
  file_id: name,
  filename: name,
  filepath: `/images/alice/${name}`,
  type: "image/png",
  bytes: 10,
  ...extra,
});
const message = (messageId, parentMessageId, isCreatedByUser, files) => ({
  user: "alice",
  conversationId: "c1",
  messageId,
  parentMessageId,
  isCreatedByUser,
  files,
});

const MESSAGES = [
  message("u1", "root", true, [image("first.png")]),
  message("a1", "u1", false, undefined),
  message("u2", "a1", true, []),
  message("a2", "u2", false, [image("generated.png")]),
  message("u3", "a2", true, [image("third.png")]),
  message("odd", "u1", true, []),
  message("s3", "a2", true, [image("s3.png", { filepath: "https://b.example.com/s3.png?sig=1" })]),
  message("mixed", "a2", true, [
    image("ok.png", { bytes: MAX_BYTES }),
    image("big.mp4", { type: "video/mp4", bytes: MAX_BYTES + 1 }),
    image("clip.mp4", { type: "video/mp4", filepath: "/uploads/alice/clip.mp4" }),
    image("doc.pdf", { type: "application/pdf" }),
  ]),
];

const db = {
  collection: () => ({
    findOne: async (query) =>
      MESSAGES.find((m) => Object.entries(query).every(([k, v]) => m[k] === v)) ?? null,
  }),
};

const servers = [];
after(() => servers.forEach((s) => s.close()));

async function start(options = {}) {
  const server = createBridge({
    getDb: async () => db,
    publicBase: "https://chat.example.com/",
    ...options,
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}/mcp`;
}
const url = await start();

const post = (body, headers = {}, target = url) =>
  fetch(target, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const rpc = async (method, params) =>
  (await post({ jsonrpc: "2.0", id: 1, method, params })).json();

async function callTool({ user = "alice", conversation = "c1", msg, parent }, target) {
  const headers = {};
  if (user) headers["X-LibreChat-User"] = user;
  if (conversation) headers["X-LibreChat-Conversation"] = conversation;
  if (msg) headers["X-LibreChat-Message"] = msg;
  if (parent) headers["X-LibreChat-Parent"] = parent;
  const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_file_paths" } };
  const { result } = await (await post(body, headers, target)).json();
  const texts = result.content.map((c) => c.text);
  const files = texts[0].startsWith("[") ? JSON.parse(texts[0]) : [];
  return { files, names: files.map((f) => f.filename), text: texts.join("\n"), isError: !!result.isError };
}

test("returns the current user message's files", async () => {
  const { files } = await callTool({ msg: "u3", parent: "a2" });
  assert.equal(files.length, 1);
  assert.equal(files[0].url, "https://chat.example.com/images/alice/third.png");
  assert.equal(files[0].message_id, "u3");
});

test("does not return another user's files", async () => {
  const result = await callTool({ user: "bob", msg: "u1" });
  assert.deepEqual(result.names, []);
  assert.equal(result.isError, true);
});

test("a message without files never falls back to an earlier one", async () => {
  for (const ids of [
    { msg: "u2", parent: "a1" },
    { msg: "odd", parent: "u1" },
    { msg: "u2", parent: "u1" },
  ]) {
    const result = await callTool(ids);
    assert.deepEqual(result.names, []);
    assert.match(result.text, /No image\/video\/audio files/);
  }
});

test("a reply id resolves to the user message it answers", async () => {
  assert.deepEqual((await callTool({ msg: "a1" })).names, ["first.png"]);
  // a2 carries a file itself and its own user message has none.
  assert.deepEqual((await callTool({ msg: "a2", parent: "u1" })).names, []);
});

test("an unsaved or missing message id uses the parent only if a user wrote it", async () => {
  assert.deepEqual((await callTool({ msg: "unsaved", parent: "u1" })).names, ["first.png"]);
  assert.deepEqual((await callTool({ parent: "u1" })).names, ["first.png"]);
  const result = await callTool({ msg: "unsaved", parent: "a2" });
  assert.deepEqual(result.names, []);
  assert.match(result.text, /not found/);
});

test("missing or unresolved identity headers are errors", async () => {
  for (const ids of [
    { user: "", msg: "u1" },
    { conversation: "", msg: "u1" },
    {},
    { msg: "{{LIBRECHAT_BODY_MESSAGEID}}" },
    { user: "{{LIBRECHAT_USER_ID}}", msg: "u1" },
  ]) {
    const result = await callTool(ids);
    assert.equal(result.isError, true);
    assert.match(result.text, /^Missing .* header/);
  }
});

test("full storage URLs are returned unchanged", async () => {
  const { files } = await callTool({ msg: "s3" });
  assert.equal(files[0].url, "https://b.example.com/s3.png?sig=1");
});

test("oversized and non-public files are reported, other types ignored", async () => {
  const { names, text } = await callTool({ msg: "mixed" });
  assert.deepEqual(names, ["ok.png"]);
  assert.match(text, /big\.mp4: larger than/);
  assert.match(text, /clip\.mp4: .*not publicly accessible/);
  assert.doesNotMatch(text, /doc\.pdf/);
});

test("publicPaths allows further paths", async () => {
  const target = await start({ publicPaths: ["/images/", "/uploads/"] });
  const { files } = await callTool({ msg: "mixed" }, target);
  assert.equal(files[1].url, "https://chat.example.com/uploads/alice/clip.mp4");
});

test("PUBLIC_PATHS falls back to /images/ when it names no path", () => {
  for (const value of [undefined, "", "  ", ",", " , "]) {
    assert.deepEqual(parsePublicPaths(value), ["/images/"]);
  }
  assert.deepEqual(parsePublicPaths("/images/, /uploads/,"), ["/images/", "/uploads/"]);
});

test("a database failure is a tool error", async () => {
  const target = await start({ getDb: async () => { throw new Error("db down"); } });
  const result = await callTool({ msg: "u1" }, target);
  assert.equal(result.isError, true);
  assert.match(result.text, /db down/);
});

test("ping is answered and unknown methods are rejected", async () => {
  assert.deepEqual((await rpc("ping")).result, {});
  assert.equal((await rpc("nope")).error.code, -32601);
});

test("initialize negotiates a supported protocol version", async () => {
  const version = async (v) => (await rpc("initialize", { protocolVersion: v })).result.protocolVersion;
  assert.equal(await version("2024-11-05"), "2024-11-05");
  assert.equal(await version("1999-01-01"), "2025-06-18");
});

test("notifications get an empty 202", async () => {
  const res = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(res.status, 202);
  assert.equal(await res.text(), "");
});

test("batches answer each request", async () => {
  const res = await post([
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ]);
  assert.deepEqual((await res.json()).map((r) => r.id), [1, 2]);
});

test("malformed input gets JSON-RPC errors", async () => {
  const bad = await post("{");
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, -32700);
  for (const body of ["null", "[]", "1"]) {
    assert.equal((await (await post(body)).json()).error.code, -32600);
  }
});

test("oversized bodies are refused", async () => {
  assert.equal((await post("x".repeat(1024 * 1024 + 1))).status, 413);
});

test("responds with SSE when accepted", async () => {
  const res = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Accept: "text/event-stream" });
  assert.equal(await res.text(), 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n');
});

test("a configured secret is required", async () => {
  const target = await start({ secret: "s3cret" });
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  assert.equal((await post(ping, {}, target)).status, 403);
  assert.equal((await post(ping, { "X-Bridge-Secret": "wrong" }, target)).status, 403);
  assert.equal((await post(ping, { "X-Bridge-Secret": "s3cret" }, target)).status, 200);
});

test("server.mjs starts without logging database credentials", async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server.mjs", import.meta.url))], {
    env: {
      ...process.env,
      MONGO_URI: "mongodb://root:hunter2@db.internal:27017/LibreChat",
      PUBLIC_BASE: "https://chat.example.com",
      HOST: "127.0.0.1",
      PORT: "0",
    },
  });
  try {
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    const [out] = await Promise.race([
      once(child.stdout, "data"),
      once(child, "exit").then(() => { throw new Error(`exited early: ${stderr}`); }),
    ]);
    assert.match(String(out), /mongo=db\.internal:27017/);
    assert.doesNotMatch(String(out), /hunter2/);
  } finally {
    child.kill();
  }
});
