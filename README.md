# librechat-attach-higgsfield-bridge

A small MCP server that lets a LibreChat agent hand a chat-attached image to
Higgsfield without asking the user to upload it again.

## The problem

In LibreChat, an uploaded image reaches the model only as an `image_url` vision
content part (`data:<mime>;base64,...`). The model sees pixels, not a filename or
path — so it cannot put the attachment into a tool argument. Higgsfield's MCP has
no tool that accepts base64 (`media_upload` needs a presigned PUT from a code
environment, `media_import_url` needs an HTTPS URL). The agent therefore either
opens `media_upload_widget` or invents a URL.

This bridge closes the gap: it reads the attachments of the current turn from
LibreChat's MongoDB and returns their public URLs, which the model passes to
Higgsfield's `media_import_url`.

## How it works

```
LibreChat agent ── MCP tools/call ──▶ higgsfield-bridge:3105/mcp
                                         │ reads messages.files[] from MongoDB
                                         ▼
                                   returns public URLs
LibreChat agent ── media_import_url ──▶ Higgsfield fetches the URL itself
```

One tool: `chat_file_paths`. No arguments. Returns a JSON array of the current
turn's attachments:

```json
[
  {
    "file_id": "3f2a9c1e-0000-4000-8000-000000000000",
    "filename": "IMG_3775.jpg",
    "filepath": "/images/<userId>/<uuid>__IMG_3775.png",
    "type": "image/png",
    "bytes": 1336038,
    "url": "https://chat.example.com/images/<userId>/<uuid>__IMG_3775.png",
    "from_user_message": true,
    "message_id": "a1b2c3d4-0000-4000-8000-000000000000"
  }
]
```

## Requirements

- LibreChat with `requestHeaders` placeholder support (`{{LIBRECHAT_USER_ID}}`,
  `{{LIBRECHAT_BODY_CONVERSATIONID}}`, `{{LIBRECHAT_BODY_MESSAGEID}}`,
  `{{LIBRECHAT_BODY_PARENTMESSAGEID}}`).
- `secureImageLinks: false` in `librechat.yaml` (top-level key) so the returned
  `/images/...` URLs are fetchable by Higgsfield without auth.
- MongoDB reachable from the bridge container by name (`mongodb` on network
  `librechat_default` in the default compose setup).
- A public HTTPS base URL for LibreChat (`PUBLIC_BASE`).

## Install

```bash
git clone https://github.com/makebriker/librechat-attach-higgsfield-bridge.git
cd librechat-attach-higgsfield-bridge
echo "PUBLIC_BASE=https://chat.example.com" > .env
docker compose up -d --build
```

## LibreChat configuration

Add this server to your LibreChat config for the group that should get it.

**Via `librechat.yaml`:**

```yaml
mcpServers:
  chat-attachments:
    type: streamable-http
    url: http://higgsfield-bridge:3105/mcp
    title: Chat Attachments
    serverInstructions: true
    requestHeaders:
      X-LibreChat-User: '{{LIBRECHAT_USER_ID}}'
      X-LibreChat-Conversation: '{{LIBRECHAT_BODY_CONVERSATIONID}}'
      X-LibreChat-Message: '{{LIBRECHAT_BODY_MESSAGEID}}'
      X-LibreChat-Parent: '{{LIBRECHAT_BODY_PARENTMESSAGEID}}'
```

> Put this in `librechat.yaml` (or a DB config managed through the admin API),
> not through the UI server editor — servers added through the UI lose these
> placeholders.

**Via the admin API (group config):**

```bash
curl -X PATCH "$LIBRECHAT/api/admin/config/group/<groupId>/fields" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "expectedRevision": "<docId>:<version>",
    "entries": [{
      "segments": ["mcpServers", "chat-attachments"],
      "value": {
        "type": "streamable-http",
        "url": "http://higgsfield-bridge:3105/mcp",
        "title": "Chat Attachments",
        "serverInstructions": true,
        "requestHeaders": {
          "X-LibreChat-User": "{{LIBRECHAT_USER_ID}}",
          "X-LibreChat-Conversation": "{{LIBRECHAT_BODY_CONVERSATIONID}}",
          "X-LibreChat-Message": "{{LIBRECHAT_BODY_MESSAGEID}}",
          "X-LibreChat-Parent": "{{LIBRECHAT_BODY_PARENTMESSAGEID}}"
        }
      }
    }]
  }'
```

Then reload config (`POST /api/admin/config/reload`).

### Request-scoped behaviour (expected)

Because the server URL/headers carry `{{LIBRECHAT_BODY_*}}` placeholders, LibreChat
marks it `requestScoped: true`. `/api/mcp/tools` lists it with `tools: []`; its tool
is resolved only during a live chat turn (`requestScopedConnections` in
`ToolService.js`). An empty catalog entry is normal, not a failure.

### Server instructions

`serverInstructions: true` makes LibreChat pull the bridge's own
`initialize.instructions`, which tell the model to call `chat_file_paths` first,
never invent `/images/<anything>/image.png`, and report clearly when no attachment
exists for the turn.

## Turn scoping

The bridge looks for the one user message that owns the current turn, among messages
belonging to `X-LibreChat-User`:

1. `X-LibreChat-Message` names a user message → that message, even if it has no files.
2. It names an assistant reply → the user message that reply answers.
3. It is absent or not saved yet → `X-LibreChat-Parent`, but only if that is a user
   message.

Attachments from earlier turns are never returned. If the user, conversation or both
message ids are missing, or the message cannot be found, the tool returns an error.

Only files whose `type` matches `^(image|video|audio)/` are considered. Files over
50 MB, or stored at a path that is not publicly served, are reported with the reason
instead of a URL. Files whose `filepath` is already a full URL (S3, CDN) are returned
with that URL unchanged.

LibreChat's local storage may keep video and audio outside `/images`. If you serve
another path publicly under `PUBLIC_BASE`, add it to `PUBLIC_PATHS`, e.g.
`PUBLIC_PATHS=/images/,/uploads/`. Think before exposing `/uploads/`: it can hold
other users' documents too.

## Security notes

- The bridge lives on LibreChat's private Docker network and is not published to
  the host. Do not expose `/mcp` publicly.
- Results are limited to messages owned by `X-LibreChat-User`, but the bridge trusts
  that header. Any container on the network could forge it, so set `BRIDGE_SECRET` to
  accept only callers that send the same value as `X-Bridge-Secret`. In LibreChat, add
  it under `headers` (not `requestHeaders`, which is omitted during tool discovery):

  ```yaml
      headers:
        X-Bridge-Secret: '${BRIDGE_SECRET}'
  ```

- The bridge only reads from MongoDB. If your MongoDB uses authentication, give it a
  user with the `read` role only.
- `secureImageLinks: false` makes `/images/...` publicly readable (unguessable UUID
  names). If you need short-lived links instead, front `/images` with a token route.
- This bridge does not hold any Higgsfield credentials; each user's OAuth stays with
  LibreChat.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `MONGO_URI` | `mongodb://mongodb:27017/LibreChat` | MongoDB connection string |
| `PUBLIC_BASE` | *(required)* | Base URL under which LibreChat serves `/images` |
| `PUBLIC_PATHS` | `/images/` | Comma-separated path prefixes publicly reachable under `PUBLIC_BASE` |
| `BRIDGE_SECRET` | *(unset)* | If set, required in the `X-Bridge-Secret` header |
| `PORT` | `3105` | Listen port |
| `HOST` | `0.0.0.0` | Bind address |

## Verify manually

```bash
docker exec LibreChat-API curl -s -X POST http://higgsfield-bridge:3105/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'X-LibreChat-User: <userId>' \
  -H 'X-LibreChat-Conversation: <conversationId>' \
  -H 'X-LibreChat-Message: <userMessageId>' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"chat_file_paths","arguments":{}}}'
```

If `BRIDGE_SECRET` is set, also pass `-H 'X-Bridge-Secret: <secret>'`.

## Tests

```bash
npm ci
npm test
```

## Rollback

Delete `mcpServers.chat-attachments` from the group config, then stop and remove the
container (`docker compose down` in this directory).

## Licence

MIT
