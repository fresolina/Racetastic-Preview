// Serves the build the user has accepted from the browser's cache, and downloads another one only when the page asks
// for it (index.html). version.json, written by the build (WebVersionStamp.cs), names a build and lists its files.
//
// This file is the same from build to build, so that a deployment does not make the browser fetch anything by itself.
// A download takes only what has changed: the build's unchanged files are copied from the build in use.

const scope = self.registration.scope;
// Every project's site on the same github.io account, and every version on one, shares the browser's caches, so each
// keeps to names with its own address in them.
const buildPrefix = 'build ' + scope + ' ';
const stateCache = 'state ' + scope;
const currentKey = new URL('current-version', scope).href;
const versionUrl = new URL('version.json', scope).href;

// A changed version of this file waits until the pages using the one before it are closed: such a page may be about to
// ask the worker it knows for a download, and would get no answer from a replaced one.
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

// The scope's own address and index.html are the same page. Cloudflare Pages redirects the latter to the former, and a
// redirected response cannot answer a navigation, so the page is stored under the folder's address.
function cacheKey(address) {
    const url = new URL(address, scope);
    url.search = '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/index\.html$/, '/');
    return url.href;
}

async function currentVersion() {
    const stored = await (await caches.open(stateCache)).match(currentKey);
    return stored ? stored.text() : null;
}

self.addEventListener('fetch', e => {
    const request = e.request;
    if (request.method !== 'GET' || !request.url.startsWith(scope)) return;
    const key = cacheKey(request.url);
    if (key === versionUrl) return; // Always from the server.

    e.respondWith((async () => {
        const version = await currentVersion();
        if (version) {
            const cached = await (await caches.open(buildPrefix + version)).match(key);
            if (cached) return cached;
        }
        return fetch(request);
    })());
});

self.addEventListener('message', e => {
    const port = e.ports[0];
    if (e.data.type === 'current') {
        e.waitUntil(currentVersion().then(version => port.postMessage({ version })));
    } else if (e.data.type === 'download') {
        e.waitUntil(download(e.data.manifest, port).then(
            () => port.postMessage({ done: true }),
            error => port.postMessage({ error: String(error) })));
    }
});

// All files of a build, or none: the build in use is replaced only when every file has arrived.
async function download(manifest, port) {
    const name = buildPrefix + manifest.version;
    const total = manifest.files.reduce((sum, file) => sum + file.size, 0) || 1;
    let done = 0;
    const current = await currentVersion();
    const kept = current && current !== manifest.version ? await caches.open(buildPrefix + current) : null;
    await caches.delete(name);
    try {
        const cache = await caches.open(name);
        for (const file of manifest.files) {
            const key = cacheKey(file.path);
            // A file named by a hash of its content (Name Files As Hashes) is the same file as one already here.
            const same = kept && /^Build\/[0-9a-f]{32}\./.test(file.path) ? await kept.match(key) : null;
            if (same) {
                await cache.put(key, same);
                done += file.size;
                port.postMessage({ progress: done / total });
                continue;
            }
            const response = await fetch(key, { cache: 'reload' });
            if (!response.ok) throw new Error(`${file.path}: ${response.status}`);
            // Just after a deployment the server can still answer with the one before it. The build's files have names of
            // their own (Name Files As Hashes), so a missing one shows as the front page, and the page names its build.
            const isPage = (response.headers.get('content-type') || '').startsWith('text/html');
            if (isPage !== file.path.endsWith('.html')) throw new Error(`${file.path}: not on the server yet`);
            if (key === scope && !(await response.clone().text()).includes(manifest.version)) throw new Error('The page is of another build.');

            const reader = response.clone().body.getReader();
            const stored = cache.put(key, response);
            let received = 0;
            for (let part = await reader.read(); !part.done; part = await reader.read()) {
                // Counted after the browser's decompression, so it can pass the file's size.
                received = Math.min(received + part.value.length, file.size);
                port.postMessage({ progress: (done + received) / total });
            }
            await stored;
            done += file.size;
        }

        // Another deployment while this one was downloading would have mixed the two.
        const latest = await (await fetch(versionUrl, { cache: 'no-store' })).json();
        if (latest.version !== manifest.version) throw new Error('A newer build arrived during the download.');

        await (await caches.open(stateCache)).put(currentKey, new Response(manifest.version));
    } catch (error) {
        await caches.delete(name);
        throw error;
    }
    for (const other of await caches.keys()) {
        if (other.startsWith(buildPrefix) && other !== name) await caches.delete(other);
    }
}
