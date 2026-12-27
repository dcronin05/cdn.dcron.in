// How files are delivered. `npm test` uses a temporary folder. With S3_ENDPOINT and
// the other S3_* settings set to a throwaway server, it tests that way of storing.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const port = 20000 + (process.pid % 10000), base = `http://127.0.0.1:${port}`, s3 = !!process.env.S3_ENDPOINT;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdn-test-'));
let server;

async function put(name, body) {
  const form = new FormData();
  form.append('folder', 'a b');
  // The sender claims HTML every time: that must never count.
  form.append('file', new Blob([body], { type: 'text/html' }), name);
  const r = await fetch(`${base}/api/upload`, { method: 'POST', headers: { authorization: 'Bearer test' }, body: form });
  assert.equal(r.status, 200, await r.text());
}
const get = (name, headers = {}, method = 'GET') => fetch(`${base}/a%20b/${name}`, { headers, method });

before(async () => {
  server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), stdio: 'inherit', env: { ...process.env, PORT: port, CDN_ADMIN_PASSWORD: 'test', STORAGE_DRIVER: s3 ? 's3' : 'filesystem', STORAGE_DIR: dir } });
  for (let i = 0; i < 100; i++) { try { await fetch(`${base}/api/config`); break; } catch { await new Promise(r => setTimeout(r, 50)); } }
  await Promise.all([['one.pdf', '0123456789'], ['two.HTML', '<script>1</script>'], ['three.svg', '<svg/>'], ['four.md', '# hi'], ['five.epub', 'x'], ['six', 'x'], ['seven.mp4', 'video'], ['eight.txt', ''], ['nine.constructor', 'x']].map(f => put(...f)));
});
after(() => { server.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

test('safe files get their type; everything else can only be downloaded', async () => {
  for (const [name, type, attached] of [['one.pdf', 'application/pdf'], ['three.svg', 'image/svg+xml'], ['four.md', 'text/plain; charset=utf-8'], ['seven.mp4', 'video/mp4'],
    ['two.HTML', 'application/octet-stream', true], ['five.epub', 'application/octet-stream', true], ['six', 'application/octet-stream', true], ['nine.constructor', 'application/octet-stream', true]]) {
    const r = await get(name);
    assert.equal(r.status, 200, name);
    assert.equal(r.headers.get('content-type'), type, name);
    assert.equal(!!r.headers.get('content-disposition')?.startsWith('attachment'), !!attached, name);
    assert.equal(r.headers.get('x-content-type-options'), name === 'six' ? null : 'nosniff', name);
  }
  assert.match((await get('three.svg')).headers.get('content-security-policy'), /default-src 'none'.*sandbox/);
});
test('?download=1 downloads what would open', async () => {
  const r = await get('one.pdf?download=1');
  assert.equal(r.headers.get('content-disposition'), 'attachment; filename="one.pdf"');
  assert.equal(r.headers.get('content-type'), 'application/pdf');
});
test('a part of a file', async () => {
  for (const [range, status, body, said] of [['bytes=0-1', 206, '01', 'bytes 0-1/10'], ['bytes=4-', 206, '456789', 'bytes 4-9/10'], ['bytes=-3', 206, '789', 'bytes 7-9/10'], ['bytes=8-99', 206, '89', 'bytes 8-9/10'], ['bytes=10-', 416, '', 'bytes */10'], ['bytes=5-2', 416, '', 'bytes */10'], ['bytes=0-1,4-5', 200, '0123456789', null], ['lines=1-2', 200, '0123456789', null]]) {
    const r = await get('one.pdf', { range });
    assert.deepEqual([r.status, await r.text(), r.headers.get('content-range')], [status, body, said], range);
  }
});
test('whole files, empty files, HEAD and nothing there', async () => {
  const r = await get('one.pdf');
  assert.deepEqual([await r.text(), r.headers.get('content-length'), r.headers.get('accept-ranges')], ['0123456789', '10', 'bytes']);
  assert.deepEqual([(await get('eight.txt')).status, await (await get('eight.txt')).text()], [200, '']);
  const head = await get('one.pdf', {}, 'HEAD');
  assert.deepEqual([head.status, head.headers.get('content-length')], [200, '10']);
  assert.equal((await get('gone.pdf')).status, 404);
  assert.equal((await fetch(`${base}/..%2fserver.js`)).status, 404);
});
