// Transport to the PC: pairing trades the short-lived code from Settings for
// this phone's own session token, then every command goes to POST /api/<cmd>
// with it; live pushes (queue progress, change pings) arrive over SSE.

import { retryOnError } from '/shared/retryImage.js';

const TOKEN_KEY = 'mstoken';
const GUEST_KEY = 'msguest';

export function getToken() {
	return localStorage.getItem(TOKEN_KEY) || '';
}

// A guest holds a token that only works for one read-together session: the
// reader for one series and nothing else. Worth remembering across a reload so
// a dropped connection doesn't look like being thrown out.
export function isGuest() {
	return localStorage.getItem(GUEST_KEY) === '1';
}

// The cookie is what lets <img src="/file...">, <img src="/proxy...">, and the
// EventSource authenticate — those can't attach an Authorization header.
export function setToken(t) {
	localStorage.setItem(TOKEN_KEY, t);
	document.cookie = `mstoken=${t}; path=/; max-age=31536000; SameSite=Lax`;
}

export function clearToken() {
	localStorage.removeItem(TOKEN_KEY);
	localStorage.removeItem(GUEST_KEY);
	document.cookie = 'mstoken=; path=/; max-age=0';
}

// Redeem an invite to read along. Nothing here links a device — the token that
// comes back reaches the session and no other part of the PC.
export async function joinAsGuest(code) {
	let res;
	try {
		res = await fetch('/guest', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ code, name: deviceName() })
		});
	} catch {
		throw new Error('MangaShelf is unreachable. Is it open on the host PC?');
	}
	const data = await res.json().catch(() => ({}));
	if (!data.ok) throw new Error(data.error || `HTTP ${res.status}`);
	setToken(data.token);
	localStorage.setItem(GUEST_KEY, '1');
	return data.guest;
}

// the name this phone shows up as in the PC's linked-devices list
function deviceName() {
	const ua = navigator.userAgent;
	if (/iPhone/.test(ua)) return 'iPhone';
	if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
	if (/Android/.test(ua)) return 'Android phone';
	return 'Phone';
}

// Offer a pairing code. Throws 'bad-code' for a wrong or expired code and
// 'locked' after too many misses, so the link screen can word each case
// properly. Unless the PC has approval turned off, the code only gets us into a
// queue: onWaiting fires and we sit on /pairstatus until someone answers, which
// can come back 'denied' or 'expired'.
export async function pair(code, onWaiting) {
	let res;
	try {
		res = await fetch('/pair', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ code, name: deviceName() })
		});
	} catch {
		throw new Error('MangaShelf is unreachable. Is it open on your PC?');
	}
	const data = await res.json().catch(() => ({}));
	if (!data.ok) throw new Error(data.error || `HTTP ${res.status}`);
	if (!data.pending) {
		if (data.token) setToken(data.token); // server mode has no token: Tailscale says who we are
		return data.device;
	}
	onWaiting?.();
	return waitForApproval(data.requestId, data.expiresInMs);
}

const POLL_MS = 1500;

async function waitForApproval(requestId, expiresInMs) {
	const deadline = Date.now() + (expiresInMs || 120_000) + 5_000;
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, POLL_MS));
		let res;
		try {
			res = await fetch(`/pairstatus?id=${encodeURIComponent(requestId)}`);
		} catch {
			continue; // a dropped packet shouldn't abandon a request the user may be answering
		}
		const data = await res.json().catch(() => ({}));
		if (data.ok && data.state === 'pending') continue;
		if (data.ok && data.state === 'approved') {
			if (data.token) setToken(data.token);
			return data.device;
		}
		throw new Error(data.error || 'denied');
	}
	throw new Error('expired');
}

// Server mode: which Tailscale device this is, and whether it's let in yet
export async function whoami() {
	const res = await fetch('/whoami');
	return res.json();
}

// Where is this PC reachable from the internet, if anywhere? Authed: only a
// linked phone may ask. Used to hand this session to that origin (app.js).
export async function awayInfo() {
	let res;
	try {
		res = await fetch('/awayinfo', { headers: { 'Authorization': `Bearer ${getToken()}` } });
	} catch {
		throw new Error('MangaShelf is unreachable. Is it open on your PC?');
	}
	const data = await res.json().catch(() => ({}));
	if (!data.ok) throw new Error(data.error || `HTTP ${res.status}`);
	return data;
}

// Change pings echo back to the phone that made the change; remembering our
// own recent mutations lets the app skip pointless self-refreshes.
const MUTATING = new Set([
	'follows:set', 'follows:remove', 'follows:setNotify',
	'reading:set', 'reading:remove',
	'lib:removeChapter', 'lib:removeManga', 'updates:check'
]);
let lastMutationAt = 0;

export function sinceLastMutation() {
	return Date.now() - lastMutationAt;
}

export async function rpc(cmd, ...args) {
	let res;
	try {
		res = await fetch(`/api/${cmd}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getToken()}` },
			body: JSON.stringify({ args })
		});
	} catch {
		throw new Error('MangaShelf is unreachable. Is it open on your PC?');
	}
	if (res.status === 401) {
		window.dispatchEvent(new Event('remote-unauthorized'));
		throw new Error('Not linked');
	}
	const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
	if (!data.ok) throw new Error(data.error || 'Request failed');
	if (MUTATING.has(cmd)) lastMutationAt = Date.now();
	return data.result;
}

// Covers and pages on manga CDNs reject plain phone-browser requests, so the
// PC fetches them for us. Local library files (/file...) load directly.
export function img(url) {
	if (!url) return '';
	// scraped pages sometimes give a protocol-relative address; the proxy only
	// takes https, and the phone would otherwise resolve it against this origin
	const abs = url.startsWith('//') ? `https:${url}` : url;
	return abs.startsWith('http') ? `/proxy?url=${encodeURIComponent(abs)}` : abs;
}

// A cover that doesn't arrive first time is usually a busy moment, not a
// missing file — a home screen asks for fifty at once. A retry carries a
// different query string so it can't be answered from the browser's own memory
// of the failure.
export function coverImg(url, props = {}) {
	const src = img(url);
	const el = document.createElement('img');
	for (const [k, v] of Object.entries({ loading: 'lazy', decoding: 'async', alt: '', ...props })) {
		el.setAttribute(k, v);
	}
	retryOnError(el, src, { urlFor: (s, n) => `${s}${s.includes('?') ? '&' : '?'}r=${n}` });
	el.src = src;
	return el;
}

// ---------- live download queue ----------

let queue = [];

export function getQueue() {
	return queue;
}

export function setQueue(q) {
	queue = q || [];
	window.dispatchEvent(new CustomEvent('queue-update', { detail: queue }));
}

let es = null;

export function connectEvents() {
	es?.close();
	es = new EventSource('/events'); // cookie carries the token
	es.addEventListener('queue', (e) => setQueue(JSON.parse(e.data)));
	es.addEventListener('change', (e) => {
		window.dispatchEvent(new CustomEvent('remote-change', { detail: JSON.parse(e.data).domain }));
	});
	// server mode: another device is asking to join, and we may answer
	es.addEventListener('pair', (e) => {
		window.dispatchEvent(new CustomEvent('pair-request', { detail: JSON.parse(e.data) }));
	});
	es.addEventListener('rt', (e) => {
		window.dispatchEvent(new CustomEvent('rt-event', { detail: JSON.parse(e.data) }));
	});
	// EventSource reconnects on its own; nothing to do on transient errors
}
