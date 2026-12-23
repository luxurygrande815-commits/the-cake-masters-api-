FROM node:24-slim

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY uploads ./uploads

RUN mkdir -p /app/data /app/backups /app/uploads

ENV PORT=4000
ENV DB_PATH=/app/data/bakery.db
ENV BACKUP_DIR=/app/backups
ENV UPLOADS_DIR=/app/uploads

EXPOSE 4000

CMD ["node", "src/server.js"]
