# LibreChat chat-attachment bridge — MCP streamable-HTTP server.
#
# Reads attachments of the current turn from MongoDB (same network as
# LibreChat) and returns their public URLs for the model to pass to Higgsfield.
#
# Build: docker compose up -d --build
FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.mjs bridge.mjs ./

ENV PORT=3105 \
    HOST=0.0.0.0 \
    MONGO_URI=mongodb://mongodb:27017/LibreChat

EXPOSE 3105

USER node

CMD ["node", "server.mjs"]
