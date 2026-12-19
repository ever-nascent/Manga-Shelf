# Server mode

MangaShelf can run with no windows on an always-on machine (a home server in
Docker). The server keeps the library and does the work: downloads, new-chapter
checks for followed series, and Read Together. Phones and browsers use the
phone web UI on port 8420.

## Access: Tailscale only

The server only lets in devices on your Tailscale network. It asks Tailscale who
each connection is from, so there are no pairing codes:

1. Open `http://<server's Tailscale name>:8420` on a device with Tailscale on.
2. Tap **Ask to join**.
3. Approve it from a device that's already in (a prompt appears, and the
   **Devices** tab lists it), or on the server for the very first device:
   `docker exec mangashelf node electron/server.js approve`
   (this lists waiting devices; add the first 8 characters of one to let it in).

A device stays approved until it's forgotten in the Devices tab. Approval is
tied to the Tailscale device, so a copied cookie is useless anywhere else.
Friends need Tailscale too: share the server with them from the Tailscale admin
console, then approve their device.

Never forward port 8420 on the router. UPnP is always off in server mode.

## Run

```yaml
services:
  mangashelf:
    build: .
    container_name: mangashelf
    restart: unless-stopped
    ports:
      - "<tailscale-ip>:8420:8420"   # reachable over Tailscale only
    environment:
      MANGASHELF_URL: http://<tailscale-name>:8420
      MANGASHELF_NOTIFY_FILE: /data/notify.jsonl
    volumes:
      - ./data:/data                 # owned by uid 1000
      - /var/run/tailscale/tailscaled.sock:/var/run/tailscale/tailscaled.sock
```

| Variable | Default | Meaning |
|---|---|---|
| `MANGASHELF_DATA` | `/data` | settings, library db, cache |
| `MANGASHELF_LIBRARY` | `$MANGASHELF_DATA/library` | downloaded chapters |
| `MANGASHELF_URL` | none | address used in Read Together invite links |
| `MANGASHELF_NOTIFY_FILE` | none | one JSON line `{level,title,text}` per alert (new chapters, a device asking to join), for the host to relay |
| `TAILSCALE_SOCKET` | `/var/run/tailscale/tailscaled.sock` | tailscaled's socket |

`docker stop` saves the download queue; it resumes on the next start.

Without Docker: `npm ci --omit=dev && MANGASHELF_DATA=./data node electron/server.js`.
