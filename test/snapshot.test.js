import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { it } from 'node:test';
import { createApp } from '../src/app.ts';
import { writeObject } from '../src/git.ts';
import { exportSnapshot, parseSnapshot } from '../src/snapshot.ts';
import { Store } from '../src/store.ts';

function request(server, method, endpoint, chunks = []) {
  return new Promise((resolve) => {
    const req = Readable.from(chunks);
    Object.assign(req, { method, url: `/__sandbox/${endpoint}`, headers: {} });
    const parts = [];
    const res = {
      headersSent: false,
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
        this.headersSent = true;
      },
      write(text) {
        parts.push(text);
        return true;
      },
      end(text = '') {
        parts.push(text);
        resolve({ status: this.status, headers: this.headers, text: parts.join('') });
      },
    };
    server.emit('request', req, res);
  });
}

it('imports a large blob and exports identical canonical JSON bytes', async () => {
  const store = new Store();
  const repo = store.createRepo('demo', 'Unicode: ☃ 🐈; escaped: "\\\n', false);
  const blob = Buffer.alloc(5 * 1024 * 1024 + 1, 0xab);
  const sha = writeObject(repo, 'blob', blob);
  writeObject(repo, 'blob', Buffer.from('another object'));
  repo.refs.set('refs/tags/large', sha);
  store.createRepo('empty', '', true);
  store.traceIncompleteReason = 'Unicode: 🐈';
  const text = `${JSON.stringify(exportSnapshot(store))}\n`;
  const bytes = Buffer.from(text);
  // Split a multibyte character across chunks, as HTTP can do.
  const split = bytes.indexOf(Buffer.from('☃')) + 1;
  const server = createApp({ agentToken: '', evaluatorToken: '' });
  const imported = await request(server, 'POST', 'snapshot', [bytes.subarray(0, split), bytes.subarray(split)]);
  assert.equal(imported.status, 200, imported.text);
  const exported = await request(server, 'GET', 'snapshot');
  assert.equal(exported.status, 200);
  assert.equal(exported.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(exported.headers['content-length'], bytes.length);
  assert.equal(exported.text, text);
});

it('strictly validates base64 and rejects invalid imports without replacing the world', async () => {
  const store = new Store();
  const repo = store.createRepo('demo', '', false);
  writeObject(repo, 'blob', Buffer.from('keep'));
  const snapshot = exportSnapshot(store);
  const canonical = `${JSON.stringify(snapshot)}\n`;
  const server = createApp({ agentToken: '', evaluatorToken: '' });
  assert.equal((await request(server, 'POST', 'snapshot', [Buffer.from(canonical)])).status, 200);
  for (const data of ['A', 'AAA', 'A===', 'AA=A', 'A=AA', '====', 'AA-=', 'AA_=', 'AA=\n', 'AA==\n', 'AAA\n', 'AA==AAAA', 'AB==', 'AAB=']) {
    snapshot.repos[0].objects[0].data = data;
    assert.equal(typeof parseSnapshot(snapshot), 'string', data);
    const result = await request(server, 'POST', 'snapshot', [Buffer.from(JSON.stringify(snapshot))]);
    assert.equal(result.status, 400, data);
  }
  assert.equal((await request(server, 'GET', 'snapshot')).text, canonical);
  for (const data of ['', 'AA==', 'AAA=', 'AAAA', '/+8=', '////']) {
    snapshot.repos[0].objects[0].data = data;
    const parsed = parseSnapshot(snapshot);
    assert.equal(typeof parsed, 'object', data);
    assert.equal(parsed.repos[0].objects.values().next().value.data.toString('base64'), data);
  }
});
