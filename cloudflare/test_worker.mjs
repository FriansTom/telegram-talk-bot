/**
 * Worker 离线冒烟测试：用内存 mock 模拟 D1 + Telegram API，不联网。
 * 运行：node cloudflare/test_worker.mjs
 */
import assert from 'node:assert/strict';

// ---------------------------------------------------------------- 内存 D1 mock
function makeDB() {
  const store = { relay_map: new Map(), album_info: new Map(), meta: new Map() };
  const apiLog = [];
  const db = {
    store,
    apiLog,
    async exec(sql) { apiLog.push(['exec', sql.slice(0, 40)]); },
    prepare(sql) {
      let args = [];
      return {
        bind(...a) { args = a; return this; },
        async run() {
          apiLog.push(['run', sql.slice(0, 60), args]);
          if (/INSERT OR REPLACE INTO relay_map/.test(sql)) {
            store.relay_map.set(String(args[0]), { msg_id: String(args[0]), chat_id: args[1], origin_id: args[2] ?? null });
          } else if (/INSERT OR REPLACE INTO album_info/.test(sql)) {
            store.album_info.set(String(args[0]), { group_id: String(args[0]), info_msg_id: args[1] });
          } else if (/INSERT OR REPLACE INTO meta/.test(sql)) {
            store.meta.set(String(args[0]), String(args[1]));
          } else if (/DELETE FROM relay_map/.test(sql)) {
            // 测试数据量小，淘汰逻辑无需真实执行
          }
        },
        async first() {
          apiLog.push(['first', sql.slice(0, 60), args]);
          if (/FROM relay_map/.test(sql)) return store.relay_map.get(String(args[0])) ?? null;
          if (/FROM album_info/.test(sql)) return store.album_info.get(String(args[0])) ?? null;
          if (/FROM meta/.test(sql)) {
            const v = store.meta.get(String(args[0]));
            return v === undefined ? null : { v };
          }
          return null;
        },
      };
    },
  };
  return db;
}

// ---------------------------------------------------------------- Telegram API mock
function makeFetch(calls) {
  return async (url, opts) => {
    const method = url.split('/').pop();
    const payload = opts?.body ? JSON.parse(opts.body) : {};
    calls.push({ method, payload });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 9000 + calls.length } }),
    };
  };
}

const ADMIN = 8128875103;
const USER = 555000111;
const TOKEN = '123456:TEST';
const SECRET = 'test-secret';

function makeEnv() {
  return { DB: makeDB(), BOT_TOKEN: TOKEN, ADMIN_CHAT_ID: String(ADMIN), WEBHOOK_SECRET: SECRET };
}
function makeCtx() {
  const jobs = [];
  return { jobs, waitUntil(p) { jobs.push(p); } };
}
function msg(overrides = {}) {
  return {
    message_id: 100,
    chat: { id: USER, type: 'private' },
    from: { id: USER, first_name: '测试用户', username: 'tester' },
    text: '你好',
    ...overrides,
  };
}

// ---------------------------------------------------------------- 载入 Worker
const mod = await import('./worker.js');
const worker = mod.default;

async function post(env, update) {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = makeFetch(calls);
  const ctx = makeCtx();
  const res = await worker.fetch(
    new Request('https://example.workers.dev/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET, 'content-type': 'application/json' },
      body: JSON.stringify(update),
    }),
    env,
    ctx,
  );
  await Promise.all(ctx.jobs);
  globalThis.fetch = originalFetch;
  return { status: res.status, calls };
}

let passed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { console.error(`  ❌ ${name}\n     ${e.message}`); process.exitCode = 1; }
}

console.log('=== Cloudflare Worker 冒烟测试 ===');

// 1. 用户文字消息 → 转发 + 信息卡 + 建索引
{
  const env = makeEnv();
  const { status, calls } = await post(env, { update_id: 1, message: msg() });
  check('用户消息返回 200', () => assert.equal(status, 200));
  check('调用 forwardMessage 转发给管理员', () => {
    const c = calls.find(c => c.method === 'forwardMessage');
    assert.ok(c, '缺少 forwardMessage');
    assert.equal(c.payload.chat_id, ADMIN);
    assert.equal(c.payload.from_chat_id, USER);
  });
  check('发送发送者信息卡', () => {
    const c = calls.find(c => c.method === 'sendMessage');
    assert.ok(c && c.payload.text.includes('新消息'));
    assert.ok(c.payload.text.includes('tester'));
  });
  check('索引登记了转发消息', () => {
    assert.ok(env.DB.store.relay_map.size >= 1);
  });
}

// 2. 管理员回复 → 带引用回传 + ✅
{
  const env = makeEnv();
  env.DB.store.relay_map.set('777', { msg_id: '777', chat_id: USER, origin_id: 42 });
  const adminMsg = {
    message_id: 888,
    chat: { id: ADMIN, type: 'private' },
    from: { id: ADMIN, first_name: '管理员' },
    text: '收到，马上处理',
    reply_to_message: { message_id: 777 },
  };
  const { calls } = await post(env, { update_id: 2, message: adminMsg });
  check('回传给对方用 copyMessage', () => {
    const c = calls.find(c => c.method === 'copyMessage');
    assert.ok(c, '缺少 copyMessage');
    assert.equal(c.payload.chat_id, USER);
    assert.equal(c.payload.from_chat_id, ADMIN);
  });
  check('回传带引用条', () => {
    const c = calls.find(c => c.method === 'copyMessage');
    assert.equal(c.payload.reply_parameters.message_id, 42);
    assert.equal(c.payload.reply_parameters.allow_sending_without_reply, true);
  });
  check('回复后给出已送达确认', () => {
    assert.ok(calls.some(c => c.method === 'sendMessage' && c.payload.text.includes('已送达')));
  });
}

// 3. 命令 /id
{
  const env = makeEnv();
  const { calls } = await post(env, { update_id: 3, message: msg({ text: '/id' }) });
  check('/id 返回 Chat ID', () => {
    const c = calls.find(c => c.method === 'sendMessage');
    assert.ok(c && c.payload.text.includes(String(USER)));
  });
  check('/id 不会被转发给管理员', () => {
    assert.ok(!calls.some(c => c.method === 'forwardMessage'));
  });
}

// 4. WEBHOOK_SECRET 校验
{
  const env = makeEnv();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = makeFetch([]);
  const res = await worker.fetch(
    new Request('https://example.workers.dev/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'wrong' },
      body: JSON.stringify({ update_id: 9, message: msg() }),
    }),
    env, makeCtx(),
  );
  globalThis.fetch = originalFetch;
  check('错误 secret 被拒绝（403）', () => assert.equal(res.status, 403));
}

// 5. 相册去重
{
  const env = makeEnv();
  const group = 'album-abc';
  await post(env, { update_id: 4, message: msg({ message_id: 201, photo: [{ file_id: 'a' }], text: undefined, media_group_id: group }) });
  const before = env.DB.store.album_info.size;
  await post(env, { update_id: 5, message: msg({ message_id: 202, photo: [{ file_id: 'b' }], text: undefined, media_group_id: group }) });
  check('相册只发一次信息卡', () => {
    assert.equal(env.DB.store.album_info.size, 1);
    assert.equal(before, 1);
  });
}

// 6. 管理员非回复消息 → 提示用法
{
  const env = makeEnv();
  const adminMsg = {
    message_id: 999,
    chat: { id: ADMIN, type: 'private' },
    from: { id: ADMIN, first_name: '管理员' },
    text: '随便说一句',
  };
  const { calls } = await post(env, { update_id: 6, message: adminMsg });
  check('管理员非回复消息给出用法提示', () => {
    assert.ok(calls.some(c => c.method === 'sendMessage' && c.payload.text.includes('回复')));
  });
  check('管理员消息不会自我转发', () => {
    assert.ok(!calls.some(c => c.method === 'forwardMessage'));
  });
}

console.log(`\n完成：${passed} 项通过`);
if (process.exitCode) process.exit(process.exitCode);
