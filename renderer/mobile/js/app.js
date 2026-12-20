// Router + boot: link screen until paired, then tab navigation with the
// browser history API so the phone's back button works naturally.

import {
	getToken, setToken, clearToken, pair, rpc, connectEvents, setQueue,
	sinceLastMutation, awayInfo, isGuest, joinAsGuest, whoami
} from './api.js';
import { h, clear, FOLLOW_STATUSES } from './util.js';
import { coverImg } from './api.js';
import { icon } from './icons.js';
import * as rt from './readTogether.js';
import * as home from './views/home.js';
import * as search from './views/search.js';
import * as library from './views/library.js';
import * as downloads from './views/downloads.js';
import * as detail from './views/detail.js';
import * as reader from './views/reader.js';
import * as devices from './views/devices.js';

const views = { home, search, library, downloads, detail, reader, devices };
const NAV_ICONS = { home: 'home', search: 'search', library: 'books', downloads: 'download', devices: 'phone' };

const content = document.getElementById('content');
const nav = document.getElementById('nav');

let current = null;
let linked = false;
let viewAbort = null;

export function navigate(name, params = {}, { replace = false } = {}) {
	if (!linked) return; // nothing is reachable until the phone is paired
	const state = { name, params };
	if (replace) history.replaceState(state, '');
	else history.pushState(state, '');
	render(state);
}

const ctx = {
	navigate,
	back: () => history.back(),
	openReader: (manga, chapters, index, page = 0) => navigate('reader', { manga, chapters, index, page })
};

async function render(state) {
	// Closing the reader means leaving the session. Turning to the next chapter
	// re-renders the reader too, and that mustn't count — so this lives here,
	// where both sides of the move are visible, rather than in the view.
	if (current?.name === 'reader' && state.name !== 'reader' && rt.getRole()) {
		rt.leave().catch(() => {});
	}
	viewAbort?.abort();
	viewAbort = new AbortController();
	current = state;
	document.body.classList.toggle('reading', state.name === 'reader');
	for (const btn of nav.querySelectorAll('button')) {
		btn.classList.toggle('active', btn.dataset.view === state.name);
	}
	clear(content);
	content.dataset.view = state.name;
	content.scrollTop = 0;
	try {
		await views[state.name].render(content, state.params, ctx, viewAbort.signal);
	} catch (err) {
		console.error(err);
	}
}

window.addEventListener('popstate', (e) => {
	if (linked) render(e.state || { name: 'home', params: {} });
});

for (const btn of nav.querySelectorAll('button')) {
	btn.querySelector('.nav-ic').replaceWith(icon(NAV_ICONS[btn.dataset.view], 21));
	btn.addEventListener('click', () => navigate(btn.dataset.view, {}, { replace: true }));
}

// downloads badge follows the live queue
const badge = document.getElementById('dl-badge');
window.addEventListener('queue-update', (e) => {
	const active = e.detail.filter((j) => j.status === 'queued' || j.status === 'downloading').length;
	badge.textContent = active;
	badge.classList.toggle('hidden', active === 0);
});

// something changed on the PC (or another phone) — refresh the current view
// if it shows that data. Skip echoes of changes this phone just made.
const AFFECTS = {
	library: ['home', 'library', 'detail'],
	follows: ['home', 'library', 'detail'],
	reading: ['home', 'library', 'detail'],
	updates: ['home']
};
window.addEventListener('remote-change', (e) => {
	if (!current || current.name === 'reader') return;
	if (sinceLastMutation() < 2500) return;
	if ((AFFECTS[e.detail] || []).includes(current.name)) render(current);
});

// ---------- read together ----------

// This phone is either a linked device (your own hardware, full access) or a
// guest someone invited to read one series with them. A guest never sees the
// tabs, the library, or anything else — just the reader.
//
// Drop a guest straight into the shared book. rt:join is what carries the
// chapter list; redeeming the invite already put them in the session.
async function openGuestSession() {
	document.body.classList.add('guest');
	linked = true;
	connectEvents();
	try {
		const session = await rt.join();
		if (!session?.chapters) throw new Error('That session has ended.');
		navigate('reader', { manga: session.manga, chapters: session.chapters, index: session.index }, { replace: true });
	} catch (err) {
		showGuestOver(err.message);
	}
}

// Nothing to go back to when the host closes the book, so say so plainly.
function showGuestOver(message) {
	linked = false;
	// a guest's token stops working when the host removes them
	if (message === 'Not linked') message = 'You\u2019re no longer in this session. Ask the host for a new invite.';
	clear(content);
	content.append(h('div', { class: 'link-screen' },
		h('div', { class: 'link-logo' }, icon('users', 40)),
		h('h1', {}, 'Session over'),
		h('p', { class: 'hint' }, message || 'The host closed the book. Ask them for a new invite to read along again.')
	));
}

// the host ended it while we were reading, or we lost our place in it
let rejoining = false;
window.addEventListener('rt-change', async () => {
	if (!isGuest() || !linked) return;
	if (!rt.getSession()) { showGuestOver(); return; }
	// Still a session, but we're not in it: a long spell in another app cost us
	// our place. The token is only good for this session, so holding it is proof
	// enough of the invite. A refusal means the host showed us out (or it just
	// ended), and saying so beats sitting in a reader that syncs with nobody.
	if (rt.getRole() === null && !rejoining) {
		rejoining = true;
		try { await rt.join(); }
		catch (err) { showGuestOver(err.message); }
		finally { rejoining = false; }
	}
});

// Coming back from another app is when a guest most likely lost their place,
// and a quiet session sends nothing to say so.
document.addEventListener('visibilitychange', () => {
	if (document.visibilityState !== 'visible' || !isGuest() || !linked) return;
	rt.refresh().catch(() => {});
});

// ---------- server mode: joining over Tailscale ----------

// No codes: the server knows this device by its Tailscale identity. Asking puts
// it in front of your other devices, and once one says yes it stays let in.
function showAskToJoin(me, message = '') {
	linked = false;
	document.body.classList.add('linking');
	clear(content);
	const status = h('div', { class: 'link-status' }, message);
	const ask = h('button', {
		class: 'btn primary link-btn',
		onclick: async () => {
			ask.disabled = true;
			status.textContent = 'Asking…';
			try {
				await pair('', () => { status.textContent = 'Waiting for approval. Tap Approve on a device that already uses MangaShelf.'; });
				startApp();
			} catch (err) {
				status.textContent = err.message === 'denied' ? 'This device was declined.'
					: err.message === 'expired' ? 'Nobody answered in time. Ask again.' : err.message;
				ask.disabled = false;
			}
		}
	}, 'Ask to join');
	content.append(h('div', { class: 'link-screen' },
		h('div', { class: 'link-logo' }, icon('phone', 40)),
		h('h1', {}, 'MangaShelf'),
		me.name
			? h('p', { class: 'hint' }, `This is ${me.name}. It isn't approved yet. Ask to join, then approve it from a device that already uses MangaShelf.`)
			: h('p', { class: 'hint' }, 'Turn on Tailscale on this device, then reload this page.'),
		me.name ? ask : null,
		status
	));
}

// another device is asking to join; anyone already in can answer
window.addEventListener('pair-request', async (e) => {
	if (!linked || isGuest()) return;
	const { requestId, name } = e.detail;
	const allow = window.confirm(`${name} wants to use MangaShelf. Allow it?`);
	await rpc('devices:answer', requestId, allow).catch(() => {});
});

// ---------- linking ----------

function showLink(message = '') {
	linked = false;
	document.body.classList.add('linking');
	clear(content);

	const status = h('div', { class: 'link-status' }, message);
	const input = h('input', {
		class: 'link-input',
		placeholder: 'ABCD-EFGH',
		autocapitalize: 'characters',
		autocomplete: 'off',
		spellcheck: false,
		maxLength: 9,
		oninput: () => { input.value = input.value.toUpperCase(); },
		onkeydown: (e) => { if (e.key === 'Enter') connect(); }
	});

	async function connect() {
		const code = input.value.replace(/[^A-Z0-9]/g, '');
		if (code.length < 6) {
			status.textContent = 'Enter the 8-character code from your PC.';
			return;
		}
		status.textContent = 'Linking…';
		input.disabled = true;
		try {
			await pair(code, () => { status.textContent = 'Waiting for someone to allow this device on your PC…'; });
			startApp();
		} catch (err) {
			status.textContent = pairErrorText(err);
			input.disabled = false;
		}
	}

	content.append(h('div', { class: 'link-screen' },
		h('div', { class: 'link-logo' }, icon('phone', 40)),
		h('h1', {}, 'MangaShelf'),
		h('p', { class: 'hint' },
			'Link this phone to MangaShelf on your PC: open Settings, turn on Phone remote, then scan the QR code with your camera or type the link code here.'),
		input,
		h('button', { class: 'btn primary link-btn', onclick: connect }, 'Link'),
		status
	));
}

function startApp() {
	linked = true;
	document.body.classList.remove('linking');
	connectEvents();
	rpc('dl:queue').then(setQueue).catch(() => {});
	// confirms this phone's identity in any running session, which is what the
	// banner and the reader's controls key off
	rt.refresh().catch(() => {});
	navigate('home', {}, { replace: true });
	drawSide();
}

// ---------- desktop sidebar: your shelves and what you read last ----------
// Only on a wide screen, where the tab bar is a sidebar with room to spare.
const wide = matchMedia('(min-width: 900px)');
const side = document.getElementById('side-extra');
async function drawSide() {
	if (!linked || !wide.matches || document.body.classList.contains('guest')) return;
	const [reading, follows, downloads] = await Promise.all([
		rpc('reading:all'), rpc('follows:all'), rpc('lib:all')
	]).catch(() => [[], [], []]);
	const link = (label, n, onclick) => h('button', { class: 'side-link', onclick },
		h('span', {}, label), h('span', { class: 'side-count' }, String(n)));
	const shelves = [
		...FOLLOW_STATUSES.map(([v, label]) => [v, label, follows.filter((f) => f.status === v).length]),
		['downloads', 'Downloaded', downloads.length]
	].filter(([, , n]) => n);
	clear(side);
	if (shelves.length) {
		side.append(h('div', { class: 'side-head' }, 'Shelves'),
			...shelves.map(([v, label, n]) => link(label, n, () => navigate('library', { tab: v }))));
	}
	if (reading.length) {
		side.append(h('div', { class: 'side-head' }, 'Recent'),
			...reading.slice(0, 6).map((r) => h('button', {
				class: 'side-recent', onclick: () => navigate('detail', { id: r.manga.id })
			},
				h('span', { class: 'side-cover' }, r.manga.coverUrl && coverImg(r.manga.coverUrl)),
				h('span', { class: 'side-text' },
					h('span', { class: 'side-title' }, r.manga.title),
					h('span', { class: 'side-sub' }, `Ch. ${r.chapterNum ?? '?'}`)))));
	}
}
wide.addEventListener('change', drawSide);
window.addEventListener('remote-change', (e) => {
	if (['library', 'follows', 'reading'].includes(e.detail)) drawSide();
});

// the PC unlinked us — back to the link screen
window.addEventListener('remote-unauthorized', () => {
	if (!linked) return;
	// A guest has no pairing code and nothing to relink: their token only ever
	// reached the one session, so losing it means that session is over for them.
	const wasGuest = isGuest();
	clearToken();
	rt.reset(); // relinking gets a different device id, so our old place is gone
	if (wasGuest) return showGuestOver('You\'re no longer in this session. Ask the host for a new invite.');
	if (document.body.classList.contains('server-mode')) return boot();
	showLink('This phone was unlinked. Scan the QR code on your PC to link again.');
});

// The code rotates every minute on the PC, so failures need distinct wording:
// stale scans are normal, lockout means stop and wait.
function guestErrorText(err) {
	if (err.message === 'bad-code') return 'That invite has expired or was already used up. Ask for a new one.';
	if (err.message === 'used-up') return 'That invite has already been used by as many people as it allowed.';
	if (err.message === 'locked') return 'Too many attempts. Wait a few minutes and try again.';
	return err.message;
}

function pairErrorText(err) {
	if (err.message === 'bad-code') return 'That code didn’t match or has expired. Check Settings on your PC for the current one.';
	if (err.message === 'locked') return 'Too many attempts. Wait a few minutes, then try the current code.';
	if (err.message === 'denied') return 'Your PC turned this device away.';
	if (err.message === 'expired') return 'Nobody answered on your PC. Try again when you’re next to it.';
	return err.message;
}

// Arriving via a QR code or link. Three kinds ride in the hash:
//   #link=…   a pairing code, to link this phone as a device
//   #token=…  a session handed over to the internet origin after linking
//   #guest=…  an invite to read along, which links nothing at all
// The fragment never leaves the browser, so nothing here goes on the wire.
let pendingCode = null;
let pendingToken = null;
let pendingGuest = null;
function consumeLinkHash() {
	const params = new URLSearchParams(location.hash.slice(1));
	const code = params.get('link');
	const token = params.get('token');
	const guest = params.get('guest');
	if (!code && !token && !guest) return false;
	if (code) pendingCode = code.replace(/-/g, '').toUpperCase();
	if (token) pendingToken = token;
	if (guest) pendingGuest = guest.replace(/-/g, '').toUpperCase();
	history.replaceState(null, '', location.pathname);
	return true;
}

// Just linked at home. The internet address is a separate origin with its own
// storage, so the session here is invisible there — the phone has to visit it
// once carrying the token. Whether that's possible from inside the house is up
// to the router (NAT loopback), and many home routers don't allow it, so
// rather than gamble on a silent redirect that could dead-end, we always show
// the sign-in link to save and open once away. Internet access off → nothing
// to set up, straight into the app.
async function goSetUpAway() {
	let url = null;
	try { url = (await awayInfo()).url; } catch { /* treat as not available */ }
	if (!url) return startApp();
	showAwayLink(`${url}/#token=${encodeURIComponent(getToken())}`);
}

// The token rides in the link's hash fragment, which never goes over the wire —
// opening the link from any network signs this phone in there. Re-scanning the
// QR on the PC brings this screen back, so a dismissed link is never lost.
function showAwayLink(link) {
	document.body.classList.add('linking');
	clear(content);
	const input = h('input', {
		class: 'link-input away-link',
		readOnly: true,
		value: link,
		onclick: () => input.select()
	});
	const status = h('div', { class: 'link-status' }, '');
	content.append(h('div', { class: 'link-screen' },
		h('div', { class: 'link-logo' }, icon('phone', 40)),
		h('h1', {}, 'Linked!'),
		h('p', { class: 'hint' },
			'This phone works with MangaShelf on your Wi-Fi now. To also read when you’re away from home, save this link and open it once from cellular or another network — it signs this phone in from anywhere, so treat it like a key and don’t share it. You can re-scan the QR on your PC to get it again.'),
		input,
		h('button', {
			class: 'btn primary link-btn',
			onclick: () => {
				input.select();
				try { document.execCommand('copy'); status.textContent = 'Copied — paste it somewhere safe, like your notes.'; }
				catch { status.textContent = 'Copy didn’t work — long-press the link to copy it.'; }
			}
		}, 'Copy link'),
		h('button', { class: 'btn link-btn', onclick: () => startApp() }, 'Use on Wi-Fi for now'),
		status
	));
}

async function boot() {
	consumeLinkHash();

	// An invite wins over everything: it's someone else's phone being handed a
	// book to read, and it must never turn into a linked device.
	if (pendingGuest) {
		const code = pendingGuest;
		pendingGuest = null;
		try {
			await joinAsGuest(code);
			return openGuestSession();
		} catch (err) {
			return showGuestOver(guestErrorText(err));
		}
	}
	// already a guest, just reloading
	if (isGuest() && getToken()) return openGuestSession();

	// a handed-over session (paired at the home address, delivered here in the
	// hash) replaces whatever this origin had — we're now on the internet origin,
	// already linked, so drop straight into the app below
	if (pendingToken) {
		setToken(pendingToken);
		pendingToken = null;
	}
	const scannedCode = Boolean(pendingCode);
	// an existing session wins over a scanned code — re-scanning the QR on an
	// already-linked phone shouldn't register it twice
	// server mode answers without a token (Tailscale identity), so always try
	const me = await whoami().catch(() => ({}));
	document.body.classList.toggle('server-mode', Boolean(me.tailnet));
	if (me.tailnet) {
		if (me.approved) return startApp();
		return showAskToJoin(me);
	}
	if (getToken()) {
		try {
			await rpc('dl:queue');
			pendingCode = null;
			// a deliberate (re-)scan offers away setup; a normal app open doesn't
			return scannedCode ? goSetUpAway() : startApp();
		} catch (err) {
			if (err.message !== 'Not linked') { pendingCode = null; return showLink(err.message); }
			clearToken();
		}
	}
	if (pendingCode) {
		const code = pendingCode;
		pendingCode = null;
		try {
			await pair(code, () => showLink('Waiting for someone to allow this device on your PC…'));
			return goSetUpAway(); // offers away setup when internet is on, else starts
		} catch (err) {
			return showLink(pairErrorText(err));
		}
	}
	showLink();
}

// scanning the QR into an already-open tab only changes the hash — no reload
window.addEventListener('hashchange', () => {
	if (consumeLinkHash()) boot();
});

boot();
