# Build from repository root so frontend/ is included (server serves ../frontend).
FROM node:20-alpine

WORKDIR /app/backend

COPY backend/package.json backend/package-lock.json* ./
RUN npm install --production

COPY backend/ ./
COPY frontend/ ../frontend/

ENV PORT=4000
EXPOSE 4000

CMD ["node", "server.js"]
