import { h, clear, spinner, errorBox } from '../util.js';
import { rpc, coverImg } from '../api.js';

function card(m, ctx, sub = null) {
	return h('div', { class: 'm-card', onclick: () => ctx.navigate('detail', { id: m.id }) },
		h('div', { class: 'm-cover' }, m.coverUrl && coverImg(m.coverUrl)),
		h('div', { class: 'm-title' }, m.title),
		sub && h('div', { class: 'm-sub' }, sub)
	);
}

function section(title, cards) {
	return h('div', { class: 'h-section' },
		h('h2', {}, title),
		h('div', { class: 'h-scroll' }, cards)
	);
}

function hero(r, ctx) {
	const open = () => ctx.navigate('detail', { id: r.manga.id });
	return h('div', { class: 'hero desk-only', onclick: open },
		h('div', { class: 'hero-bg' }, r.manga.coverUrl && coverImg(r.manga.coverUrl, { loading: 'eager' })),
		h('div', { class: 'hero-cover' }, r.manga.coverUrl && coverImg(r.manga.coverUrl, { loading: 'eager' })),
		h('div', { class: 'hero-info' },
			h('div', { class: 'hero-eyebrow' }, 'Continue reading'),
			h('div', { class: 'hero-title' }, r.manga.title),
			h('div', { class: 'hero-sub' }, `Chapter ${r.chapterNum ?? '?'} · page ${(r.page || 0) + 1}`),
			h('button', { class: 'btn accent' }, 'Open series'))
	);
}

// newest chapter per series, newest first
function newChapters(updates) {
	const seen = new Set();
	return updates.filter((u) => !seen.has(u.mangaId) && seen.add(u.mangaId)).slice(0, 20);
}

export async function render(root, params, ctx, signal) {
	root.append(h('div', { class: 'view-head' }, h('h1', {}, 'MangaShelf')));
	const body = h('div', { class: 'view-body' }, spinner());
	root.append(body);

	try {
		const [reading, sections, updates] = await Promise.all([
			rpc('reading:all'), rpc('md:home'), rpc('updates:feed').catch(() => [])
		]);
		if (signal.aborted) return;
		clear(body);
		// desktop only (hidden on a phone): the series you're on, big, and what's
		// new in the ones you follow
		if (reading.length) body.append(hero(reading[0], ctx));
		if (reading.length) {
			body.append(section('Continue reading', reading.map((r) =>
				card(r.manga, ctx, `Ch. ${r.chapterNum ?? '?'} · page ${(r.page || 0) + 1}`))));
		}
		const fresh = newChapters(updates);
		if (fresh.length) {
			const row = section('New chapters', fresh.map((u) => card(
				{ id: u.mangaId, title: u.mangaTitle, coverUrl: u.coverUrl }, ctx, `Ch. ${u.num}`)));
			row.classList.add('desk-only');
			body.append(row);
		}
		body.append(
			section('Popular', sections.popular.map((m) => card(m, ctx))),
			section('Top rated', sections.topRated.map((m) => card(m, ctx))),
			section('Recently updated', sections.recent.map((m) => card(m, ctx)))
		);
	} catch (err) {
		if (signal.aborted) return;
		clear(body);
		body.append(errorBox(`Couldn't load: ${err.message}`, () => render(clearRoot(root), params, ctx, signal)));
	}
}

function clearRoot(root) {
	clear(root);
	return root;
}
