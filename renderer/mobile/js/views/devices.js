// Server mode only: the devices allowed to use MangaShelf, and any asking to.
// A device stays approved until someone forgets it here.

import { h, clear, toast, fmtDate } from '../util.js';
import { rpc } from '../api.js';
import { icon } from '../icons.js';

export async function render(root, params, ctx, signal) {
	root.append(h('div', { class: 'view-head' }, h('h1', {}, 'Devices')));
	const body = h('div', { class: 'view-body' });
	root.append(body);

	const act = (cmd, ...args) => rpc(cmd, ...args).then(paint).catch((e) => toast(e.message, 'error'));

	async function paint() {
		const { devices, pending } = await rpc('devices:list');
		if (signal.aborted) return;
		clear(body);
		if (pending.length) {
			body.append(h('div', { class: 'dev-head' }, 'Asking to join'));
			for (const p of pending) {
				body.append(h('div', { class: 'dev-row' },
					h('div', { class: 'dev-info' }, h('div', {}, p.name), h('div', { class: 'dev-sub' }, p.addr)),
					h('button', { class: 'btn small', onclick: () => act('devices:answer', p.requestId, false) }, 'Decline'),
					h('button', { class: 'btn small primary', onclick: () => act('devices:answer', p.requestId, true) }, 'Approve')
				));
			}
		}
		body.append(h('div', { class: 'dev-head' }, 'Approved'));
		for (const d of devices) {
			body.append(h('div', { class: 'dev-row' },
				h('div', { class: 'dev-info' },
					h('div', {}, d.name + (d.you ? ' (this device)' : '')),
					h('div', { class: 'dev-sub' }, d.connected ? 'Connected now' : `Last seen ${fmtDate(d.lastSeenAt)}`)),
				h('button', {
					class: 'icon-btn',
					'aria-label': 'Forget',
					onclick: () => {
						if (window.confirm(`Forget ${d.name}? It will have to ask to join again.`)) act('devices:forget', d.id);
					}
				}, icon('trash', 18))
			));
		}
	}

	await paint();
	window.addEventListener('remote-change', (e) => { if (e.detail === 'devices') paint().catch(() => {}); }, { signal });
	window.addEventListener('pair-request', () => paint().catch(() => {}), { signal });
}
