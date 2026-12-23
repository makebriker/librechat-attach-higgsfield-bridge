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

LibreChat sends `messageId` (user message) and `parentMessageId`. A saved assistant
reply's `parentMessageId` points at the user message carrying the files. The bridge
resolves both candidates against `messages.messageId` and returns files from whichever
has them. If an id IS supplied but no message with files is found → empty result,
never an older attachment. Only when no message id at all is supplied does it list
the whole conversation.

Filter: `type` must match `^(image|video|audio)/`, `bytes` ≤ 50 MB.

## Security notes

- The bridge lives on LibreChat's private Docker network and is not published to
  the host. Do not expose `/mcp` publicly.
- It trusts the `X-LibreChat-Conversation` header supplied by LibreChat for the live
  request; it does not authenticate requests itself.
- `secureImageLinks: false` makes `/images/...` publicly readable (unguessable UUID
  names). If you need short-lived links instead, front `/images` with a token route.
- This bridge does not hold any Higgsfield credentials; each user's OAuth stays with
  LibreChat.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `MONGO_URI` | `mongodb://mongodb:27017/LibreChat` | MongoDB connection string |
| `PUBLIC_BASE` | *(required)* | Base URL under which LibreChat serves `/images` |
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

## Rollback

Delete `mcpServers.chat-attachments` from the group config, then stop and remove the
container (`docker compose down` in this directory).

## Licence

MIT
