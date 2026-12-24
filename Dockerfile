# Node.js 22 + FFmpeg + Built OwnWatch SPA
FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json ./
RUN npm install || npm install --legacy-peer-deps
COPY . .
RUN npm run build

FROM node:22-alpine
RUN apk add --no-cache ffmpeg ca-certificates tzdata
WORKDIR /app
ENV NODE_ENV=production
ENV OWNWATCH_DATA_DIR=/data
ENV OWNWATCH_PORT=3000

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/server ./server

VOLUME ["/data"]
EXPOSE 3000
CMD ["node", "server.ts"]
