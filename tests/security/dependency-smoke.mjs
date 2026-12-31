import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const supabaseRequire = createRequire(require.resolve('@supabase/supabase-js'));
const realtimeRequire = createRequire(supabaseRequire.resolve('@supabase/realtime-js'));
const WebSocket = realtimeRequire('ws');
const { WebSocketServer } = WebSocket;
const { RealtimeClient } = supabaseRequire('@supabase/realtime-js');
const { getManifest } = require('workbox-build');

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, message) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await pause(25);
  }
  assert.fail(message);
}

test('Patched WebSocket transport joins both app channels after reconnect', { timeout: 20000 }, async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  let client;
  let connectionCount = 0;
  let joinCount = 0;
  const subscribed = new Map();
  try {
    await once(server, 'listening');
    server.on('connection', (socket) => {
      connectionCount++;
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.event === 'phx_join') {
          joinCount++;
          const postgres_changes = message.payload.config.postgres_changes.map((filter, i) => ({ ...filter, id: i + 1 }));
          socket.send(JSON.stringify({ topic: message.topic, event: 'phx_reply', ref: message.ref,
            payload: { status: 'ok', response: { postgres_changes } } }));
        } else if (message.event === 'heartbeat' || message.event === 'phx_leave') {
          socket.send(JSON.stringify({ topic: message.topic, event: 'phx_reply', ref: message.ref,
            payload: { status: 'ok', response: {} } }));
        }
      });
    });
    client = new RealtimeClient(`ws://127.0.0.1:${server.address().port}/realtime/v1`, {
      transport: WebSocket, vsn: '1.0.0', params: { apikey: 'local-test' },
      timeout: 3000, reconnectAfterMs: () => 50, heartbeatIntervalMs: 5000,
    });
    for (const [name, table] of [['tasks-updates', 'tasks'], ['logs-updates', 'log_entries']]) {
      client.channel(name).on('postgres_changes', { event: '*', schema: 'public', table }, () => {})
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') subscribed.set(name, (subscribed.get(name) ?? 0) + 1);
        });
    }
    await waitFor(() => subscribed.size === 2, 'Initial channel subscriptions did not succeed');
    assert.equal(connectionCount, 1);
    for (const socket of server.clients) socket.close(1012, 'test restart');
    await waitFor(() => connectionCount >= 2 && joinCount >= 4 &&
      [...subscribed.values()].every(count => count >= 2), 'Both channels did not resubscribe');
  } finally {
    client?.disconnect();
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Workbox precache filters only expected app file types', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rat-workbox-smoke-'));
  try {
    await mkdir(join(dir, 'assets'));
    await writeFile(join(dir, 'index.html'), '<!doctype html>');
    await writeFile(join(dir, 'assets', 'app.js'), 'console.log("test")');
    await writeFile(join(dir, 'assets', 'app.css'), 'body {}');
    await writeFile(join(dir, 'assets', 'app.js.map'), '{}');
    await writeFile(join(dir, 'robots.txt'), 'test');
    await writeFile(join(dir, 'assets', 'excluded.js'), '/* skipped */');
    const { manifestEntries } = await getManifest({
      globDirectory: dir, globPatterns: ['**/*.{js,css,html,ico,png,svg}'],
      globIgnores: ['assets/excluded.js']
    });
    assert.deepEqual(manifestEntries.map(({ url }) => url).sort(),
      ['assets/app.css', 'assets/app.js', 'index.html']);
  } finally {
    // Only the directory created by mkdtemp above is removed.
    await rm(dir, { recursive: true, force: true });
  }
});
