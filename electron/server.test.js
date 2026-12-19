// Server-mode check: Tailscale identity decides who gets in, with a fake whois.
// Run: node electron/server.test.js
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { Library } = require('./library');
const { RemoteServer } = require('./remoteServer');
const { ReadTogether } = require('./readTogether');

(async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-'));
	const library = new Library(dir, path.join(dir, 'lib'));
	let who = { id: 'nodeA', name: 'iphone' };
	const api = { commands: { 'dl:queue': () => [] }, dispatch: async () => [] };
	const rs = new RemoteServer({
		library, api, readTogether: new ReadTogether(), downloader: { snapshot: () => [] },
		whois: async () => who
	});
	rs.whoisCache = { get: () => null, set: () => {} }; // the test swaps identities
	const port = await rs.start();
	const call = (p, body) => fetch(`http://127.0.0.1:${port}${p}`, body ? { method: 'POST', body: JSON.stringify(body) } : {}).then(async (r) => ({ status: r.status, ...(await r.json()) }));

	assert.equal((await call('/api/dl:queue', {})).status, 401, 'unknown device is refused');
	assert.equal((await call('/whoami')).approved, false);
	const asked = await call('/pair', {});
	assert.ok(asked.pending, 'asking queues the device');
	assert.equal((await call('/pair', {})).requestId, asked.requestId, 'asking twice reuses the request');
	assert.ok(rs.approvePair(asked.requestId));
	assert.equal((await call('/api/dl:queue', {})).status, 200, 'approved device gets in, no token');
	const list = (await call('/api/devices:list', {})).result;
	assert.equal(list.devices[0].you, true);

	who = { id: 'nodeB', name: 'friend' };
	assert.equal((await call('/api/dl:queue', {})).status, 401, 'another Tailscale device is not let in');
	const b = await call('/pair', {});
	who = { id: 'nodeA', name: 'iphone' };
	assert.equal((await call('/api/devices:answer', { args: [b.requestId, false] })).result, true, 'an approved device can decline');
	assert.equal((await call('/api/devices:forget', { args: [list.devices[0].id] })).status, 200);
	assert.equal((await call('/api/dl:queue', {})).status, 401, 'forgotten device is out');

	who = null;
	assert.equal((await call('/pair', {})).status, 403, 'not on the tailnet: nothing');
	rs.stop();
	console.log('server mode: ok');
})().catch((e) => { console.error(e); process.exit(1); });
