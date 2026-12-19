// Server mode: MangaShelf with no windows, for an always-on box (Docker).
// Plain Node, no Electron: everything below main.js is plain Node already.
// The phone web UI is the front end; devices reach it over Tailscale and are
// known by their Tailscale identity (see remoteServer.js, "Server mode").
//
//   node electron/server.js                 run the server
//   node electron/server.js approve [id]    list devices waiting to join, or let one in
//
// Environment:
//   MANGASHELF_DATA         settings, library db, cache (default /data)
//   MANGASHELF_LIBRARY      where chapters are saved (default $MANGASHELF_DATA/library)
//   MANGASHELF_URL          the address devices use, e.g. http://homelab-umi:8420 (invite links)
//   MANGASHELF_NOTIFY_FILE  append one JSON line per alert here (the host relays them)
//   TAILSCALE_SOCKET        tailscaled's socket (default /var/run/tailscale/tailscaled.sock)

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const DATA = process.env.MANGASHELF_DATA || '/data';
const LIBRARY = process.env.MANGASHELF_LIBRARY || path.join(DATA, 'library');
const TS_SOCKET = process.env.TAILSCALE_SOCKET || '/var/run/tailscale/tailscaled.sock';
const ADMIN_PORT = 8419; // loopback only, for the approve command (8420-8429 is the web port range)
const ADMIN_SECRET_FILE = path.join(DATA, '.admin-secret');

// ---------- Tailscale: who is on the other end ----------

function tailscaleWhois(ip, port) {
	const addr = ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`;
	return new Promise((resolve) => {
		const req = http.get({
			socketPath: TS_SOCKET,
			path: `/localapi/v0/whois?addr=${encodeURIComponent(addr)}`,
			headers: { Host: 'local-tailscaled.sock' },
			timeout: 3000
		}, (res) => {
			let body = '';
			res.on('data', (c) => { body += c; });
			res.on('end', () => {
				if (res.statusCode !== 200) return resolve(null);
				try {
					const { Node: n } = JSON.parse(body);
					resolve({
						id: n.StableID || String(n.ID),
						name: n.ComputedName || n.Hostinfo?.Hostname || String(n.Name).split('.')[0]
					});
				} catch { resolve(null); }
			});
		});
		req.on('timeout', () => req.destroy());
		req.on('error', () => resolve(null)); // not on the tailnet, or no socket: nobody gets in
	});
}

// ---------- approve command (talks to the running server over loopback) ----------

async function approveCli(id) {
	const secret = fs.readFileSync(ADMIN_SECRET_FILE, 'utf-8').trim();
	const res = await fetch(`http://127.0.0.1:${ADMIN_PORT}/${id ? 'approve' : 'pending'}`, {
		method: 'POST',
		headers: { 'Authorization': `Bearer ${secret}` },
		body: JSON.stringify({ id })
	});
	const data = await res.json();
	if (!data.ok) throw new Error(data.error);
	if (id) return console.log(`Approved ${data.name}.`);
	if (!data.pending.length) return console.log('No device is waiting. Open MangaShelf on it and tap "Ask to join".');
	for (const p of data.pending) console.log(`${p.requestId.slice(0, 8)}  ${p.name}  (${p.addr})`);
	console.log('\nApprove one with: node electron/server.js approve <first 8 characters>');
}

if (process.argv[2] === 'approve') {
	approveCli(process.argv[3]).catch((err) => { console.error(err.message); process.exit(1); });
} else {
	main();
}

// ---------- the server ----------

function main() {
	const { Library } = require('./library');
	const { Downloader } = require('./downloader');
	const { ApiCache } = require('./cache');
	const { checkForUpdates } = require('./updates');
	const { createApi } = require('./api');
	const { RemoteServer } = require('./remoteServer');
	const { ReadTogether } = require('./readTogether');

	fs.mkdirSync(DATA, { recursive: true });
	const library = new Library(DATA, LIBRARY);
	// a settings file brought over from a PC points at a Windows folder, and
	// UPnP has no business on a server that Tailscale already reaches
	library.setSettings({ libraryPath: LIBRARY, remoteEnabled: true, remoteAnywhere: false });

	const notify = (level, title, text = '') => {
		console.log(`[${level}] ${title}${text ? ': ' + text : ''}`);
		const file = process.env.MANGASHELF_NOTIFY_FILE;
		if (file) fs.appendFile(file, JSON.stringify({ level, title, text }) + '\n', () => {});
	};

	let remoteServer = null;
	const cache = new ApiCache(path.join(DATA, 'api-cache.json'));
	const downloader = new Downloader(library, (queue) => remoteServer?.broadcastQueue(queue));
	const readTogether = new ReadTogether();
	readTogether.onEvent = (evt) => remoteServer?.broadcastReadTogether(evt);
	const api = createApi({
		library, downloader, cache, readTogether,
		onChange: (domain) => remoteServer?.broadcastChange(domain),
		onDevicesChanged: () => remoteServer?.broadcastChange('devices')
	});

	if (!fs.existsSync(TS_SOCKET)) console.warn(`No Tailscale socket at ${TS_SOCKET}: no device will be let in.`);
	remoteServer = new RemoteServer({ library, api, downloader, readTogether, whois: tailscaleWhois });
	remoteServer.awayUrl = () => process.env.MANGASHELF_URL || null;
	remoteServer.onInfoChanged = () => remoteServer.broadcastChange('devices');
	remoteServer.onPairRequest = ({ requestId, name }) => {
		notify('info', 'MangaShelf: a device wants to join',
			`${name} is asking. Approve it from a device you've already let in, or on the server: ` +
			`docker exec mangashelf node electron/server.js approve ${requestId.slice(0, 8)}`);
	};
	remoteServer.start().then((port) => console.log(`MangaShelf server on port ${port}`));

	// ---- loopback admin port for the approve command ----
	const secret = crypto.randomBytes(32).toString('hex');
	fs.writeFileSync(ADMIN_SECRET_FILE, secret, { mode: 0o600 });
	const tokenOk = (req) => {
		const given = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, ''));
		const want = Buffer.from(secret);
		return given.length === want.length && crypto.timingSafeEqual(given, want);
	};
	http.createServer(async (req, res) => {
		const reply = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
		if (req.method !== 'POST' || !tokenOk(req)) return reply(403, { ok: false, error: 'forbidden' });
		const pending = remoteServer.pendingPairList();
		if (req.url === '/pending') return reply(200, { ok: true, pending });
		let body = '';
		for await (const c of req) body += c;
		const prefix = String(JSON.parse(body || '{}').id || '');
		const matches = pending.filter((p) => prefix && p.requestId.startsWith(prefix));
		if (matches.length !== 1) return reply(404, { ok: false, error: matches.length ? 'More than one match; give more characters.' : 'No waiting device with that id.' });
		remoteServer.approvePair(matches[0].requestId);
		reply(200, { ok: true, name: matches[0].name });
	}).listen(ADMIN_PORT, '127.0.0.1');

	// resume whatever was downloading when the container last stopped
	const paused = library.takePendingQueue();
	if (paused.length) console.log(`Resumed ${downloader.restore(paused)} downloads.`);

	setTimeout(() => {
		api.dispatch('md:home').catch(() => {});
		api.dispatch('md:tags').catch(() => {});
	}, 1000);

	// new chapters for followed series: shortly after start, then every 2h
	const runAutoCheck = async (minIntervalMs) => {
		const last = library.db.meta.lastUpdateCheckAt;
		if (last && Date.now() - new Date(last).getTime() < minIntervalMs) return;
		try {
			const result = await checkForUpdates(library);
			if (!result.added) return;
			remoteServer.broadcastChange('updates');
			const fresh = (result.fresh || []).filter((f) => f.notify);
			if (fresh.length && library.getSettings().notifications) {
				notify('info', 'MangaShelf: new chapters',
					fresh.slice(0, 8).map((f) => `${f.title} (Ch. ${f.nums[0]})`).join(', ') + (fresh.length > 8 ? '…' : ''));
			}
		} catch (err) {
			console.error('Update check failed:', err.message);
		}
	};
	setTimeout(() => runAutoCheck(6 * 60 * 60 * 1000), 12_000);
	setInterval(() => runAutoCheck(90 * 60 * 1000), 2 * 60 * 60 * 1000);

	// docker stop: keep the queue for next start instead of losing it
	const stop = () => {
		library.savePendingQueue(downloader.pendingJobs());
		process.exit(0);
	};
	process.on('SIGTERM', stop);
	process.on('SIGINT', stop);
}
