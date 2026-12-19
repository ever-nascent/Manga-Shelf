# MangaShelf server mode: no windows, the phone web UI as the front end.
# See docs/server-mode.md.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY electron ./electron
COPY renderer ./renderer
ENV MANGASHELF_DATA=/data NODE_ENV=production
# not root: tailscaled gives a non-root caller read-only access (whois), nothing more
USER node
EXPOSE 8420
CMD ["node", "electron/server.js"]
