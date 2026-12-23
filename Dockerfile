# LibreChat chat-attachment bridge — MCP streamable-HTTP server.
#
# Reads attachments of the current conversation from MongoDB (same network as
# LibreChat) and returns their public URLs for the model to pass to Higgsfield.
#
# Build: docker compose up -d --build
FROM node:22-slim

WORKDIR /app

RUN npm install --omit=dev mongodb@7

COPY server.mjs ./

ENV PORT=3105 \
    HOST=0.0.0.0 \
    MONGO_URI=mongodb://mongodb:27017/LibreChat

EXPOSE 3105

CMD ["node", "server.mjs"]
