/**
 * Telegram 传话筒机器人 · Cloudflare Workers 版（Webhook 模式）
 * =====================================================================
 * 别人发给机器人的任何消息（文字/图片/视频/文件/语音/贴纸/相册/位置/联系人/投票…）
 * 都会转交给管理员；管理员【回复】任意一条收到的消息，内容就原样送回对方，
 * 并带引用条（对方能看到自己回的是哪一条）。
 *
 * 与 Python 长轮询版的差别：
 *   - Workers 不能常驻，只能用 Webhook。Telegram 把每条消息 POST 到 /webhook。
 *   - 服务器在海外，直连 api.telegram.org，不需要任何代理。
 *   - 转发索引存 D1（SQLite），重启不丢，比文件更可靠。
 *
 * 环境变量（Cloudflare Worker → Settings → Variables and Secrets）：
 *   BOT_TOKEN       必填，@BotFather 给的 token
 *   ADMIN_CHAT_ID   必填，管理员 Chat ID（私聊是正整数；管理员群是 -100… 负数）
 *   WEBHOOK_SECRET  可选但强烈建议：自定义一串随机字符串，防伪造请求
 *   REPLY_QUOTE     可选，默认 true；设为 false 关闭引用条
 *   SEND_ACK        可选，默认 false；设为 true 给对方回「已收到」
 * D1 数据库绑定名必须为 DB。
 * =====================================================================
 */

const TG_API = 'https://api.telegram.org/bot';
const BOT_CMD_RE = /^\/(?:start|help|id|send)(?:@[\w_]+)?(?:\s|$)/i;

// ---------------------------------------------------------------- Telegram API
async function tg(env, method, payload) {
  const res = await fetch(`${TG_API}${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  let data;
  try { data = await res.json(); } catch { data = null; }
  if (!data || !data.ok) {
    throw new Error(`${method}: ${data?.description || 'HTTP ' + res.status}`);
  }
  return data.result;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// ---------------------------------------------------------------- D1 存储
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  // D1 的 exec() 对多语句 DDL 会报 "incomplete input"，
  // 必须逐条 prepare().run()，每条语句单独执行。
  const ddl = [
    `CREATE TABLE IF NOT EXISTS relay_map (
      msg_id TEXT PRIMARY KEY,
      chat_id INTEGER NOT NULL,
      origin_id INTEGER,
      created_at INTEGER DEFAULT (unixepoch())
    )`,
    `CREATE TABLE IF NOT EXISTS album_info (
      group_id TEXT PRIMARY KEY,
      info_msg_id INTEGER NOT NULL,
      created_at INTEGER DEFAULT (unixepoch())
    )`,
    `CREATE TABLE IF NOT EXISTS meta (
      k TEXT PRIMARY KEY,
      v TEXT
    )`,
  ];
  for (const sql of ddl) await env.DB.prepare(sql).run();
  schemaReady = true;
}

async function track(env, msgId, chatId, originId) {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO relay_map (msg_id, chat_id, origin_id, created_at)
     VALUES (?, ?, ?, unixepoch())`
  ).bind(String(msgId), chatId, originId ?? null).run();
  // 简单淘汰：超过 5000 条时删掉最旧的
  await env.DB.prepare(
    `DELETE FROM relay_map WHERE msg_id IN (
       SELECT msg_id FROM relay_map ORDER BY created_at ASC, rowid ASC LIMIT
       MAX(0, (SELECT COUNT(*) FROM relay_map) - 5000)
     )`
  ).run();
}

async function lookup(env, msgId) {
  return env.DB.prepare(
    'SELECT chat_id, origin_id FROM relay_map WHERE msg_id = ?'
  ).bind(String(msgId)).first();
}

// ---------------------------------------------------------------- 消息类型
function describe(msg) {
  if (msg.text) return '📝 文字';
  if (msg.photo) return '🖼️ 图片';
  if (msg.video) return '🎬 视频';
  if (msg.animation) return '🎞️ 动图 / GIF';
  if (msg.document) return '📎 文件';
  if (msg.voice) return '🎙️ 语音';
  if (msg.audio) return '🎵 音频';
  if (msg.video_note) return '📹 圆形视频';
  if (msg.sticker) return '😀 贴纸';
  if (msg.location) return '📍 位置';
  if (msg.contact) return '👤 联系人';
  if (msg.poll) return '📊 投票';
  if (msg.dice) return '🎲 骰子';
  if (msg.venue) return '🏠 地点';
  if (msg.game) return '🎮 游戏';
  return '📦 其他消息';
}

function hasContent(msg) {
  return !!(msg.text || msg.photo || msg.video || msg.animation || msg.document
    || msg.voice || msg.audio || msg.video_note || msg.sticker || msg.location
    || msg.contact || msg.poll || msg.dice || msg.venue || msg.game);
}

function senderCard(msg) {
  const from = msg.from || {};
  const name = esc(from.full_name || [from.first_name, from.last_name].filter(Boolean).join(' ') || '未知用户');
  const username = from.username ? esc(from.username) : '无用户名';
  const uid = from.id ?? '?';
  const chatId = msg.chat.id;
  const extra = msg.media_group_id ? '\n🖼️ 相册消息（多条已合并显示）' : '';
  return `📨 <b>新消息 · ${describe(msg)}</b>${extra}\n`
    + `👤 ${name}  @${username}\n`
    + `🆔 用户 <code>${uid}</code>   💬 会话 <code>${chatId}</code>\n`
    + `↩️ 回复本条或上方那条消息，即可把内容传回给对方`;
}

// ---------------------------------------------------------------- 复制消息（带可选引用）
async function copyTo(env, fromChatId, toChatId, messageId, replyToId) {
  const payload = { chat_id: toChatId, from_chat_id: fromChatId, message_id: messageId };
  if (replyToId) {
    payload.reply_parameters = { message_id: replyToId, allow_sending_without_reply: true };
  }
  try {
    const sent = await tg(env, 'copyMessage', payload);
    return sent.message_id;
  } catch (e) {
    // 引用目标失效（比如对方删了原消息）→ 去掉引用重发，绝不丢消息
    if (replyToId) {
      delete payload.reply_parameters;
      const sent = await tg(env, 'copyMessage', payload);
      return sent.message_id;
    }
    throw e;
  }
}

// ---------------------------------------------------------------- 用户 → 管理员
async function forwardToAdmin(env, msg) {
  if (!hasContent(msg)) return;                       // 服务消息跳过
  if (msg.text && BOT_CMD_RE.test(msg.text)) return;  // 机器人命令交给命令处理

  const adminId = Number(env.ADMIN_CHAT_ID);
  const userChatId = msg.chat.id;
  const originId = msg.message_id;
  const deliveredIds = [];

  // 1) 优先真·转发（保留原发送者头像与链接）
  try {
    const fwd = await tg(env, 'forwardMessage', {
      chat_id: adminId, from_chat_id: userChatId, message_id: originId,
    });
    deliveredIds.push(fwd.message_id);
  } catch (e) {
    // 2) 对方开启「禁止转发」→ 用复制
    try {
      deliveredIds.push(await copyTo(env, userChatId, adminId, originId, null));
    } catch (e2) {
      // 3) 最后兜底：至少把文字内容送过去
      try {
        const snippet = esc((msg.text || msg.caption || '').slice(0, 800)) || '（无文字内容）';
        const who = esc(msg.from?.first_name || '未知发送者');
        const failed = await tg(env, 'sendMessage', {
          chat_id: adminId,
          parse_mode: 'HTML',
          text: `⚠️ 有一条${describe(msg)}无法转发（对方可能开启了禁止转发）\n`
            + `来自 ${who} · <code>${userChatId}</code>\n内容：${snippet}`,
        });
        await track(env, failed.message_id, userChatId, originId);
      } catch (e3) {
        console.error('兜底告警也失败：', e3.message);
      }
      return;
    }
  }

  for (const mid of deliveredIds) await track(env, mid, userChatId, originId);

  // 4) 发送者信息卡；同一个相册只发一次
  const groupId = msg.media_group_id;
  if (groupId) {
    const old = await env.DB.prepare(
      'SELECT info_msg_id FROM album_info WHERE group_id = ?'
    ).bind(groupId).first();
    if (old) {
      await track(env, old.info_msg_id, userChatId); // 后续图片不再覆盖引用目标
      return;
    }
  }
  try {
    const info = await tg(env, 'sendMessage', {
      chat_id: adminId,
      text: senderCard(msg),
      parse_mode: 'HTML',
    });
    await track(env, info.message_id, userChatId, originId);
    if (groupId) {
      await env.DB.prepare(
        'INSERT OR REPLACE INTO album_info (group_id, info_msg_id, created_at) VALUES (?, ?, unixepoch())'
      ).bind(groupId, info.message_id).run();
    }
  } catch (e) {
    console.error('发送信息卡失败：', e.message);
  }

  // 5) 可选回执
  if ((env.SEND_ACK || '').toLowerCase() === 'true') {
    if (!groupId) {
      try { await tg(env, 'sendMessage', { chat_id: userChatId, text: '✅ 已收到，已转交给管理员。' }); }
      catch { /* 忽略 */ }
    }
  }
}

// ---------------------------------------------------------------- 管理员 → 用户
async function replyToUser(env, msg) {
  const repliedId = msg.reply_to_message.message_id;
  let entry = await lookup(env, repliedId);
  let target = entry?.chat_id ?? null;
  let originId = entry?.origin_id ?? null;

  if (target === null) {
    // 兼容旧机制：索引缺失但被回复的消息带 forward_from
    const f = msg.reply_to_message.forward_from?.id;
    target = f ?? null;
    originId = null;
  }
  if (target === null) {
    await tg(env, 'sendMessage', {
      chat_id: msg.chat.id,
      text: '⚠️ 找不到这条消息对应的用户。\n请回复一条由机器人转交过来的消息（或它下面的发送者信息）。',
    });
    return;
  }

  const quote = (env.REPLY_QUOTE || 'true').toLowerCase() !== 'false';
  try {
    await copyTo(env, msg.chat.id, target, msg.message_id, quote ? originId : null);
    const ack = await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: '✅ 已送达对方' });
    await track(env, ack.message_id, target, originId); // 顺着确认消息还能继续追问
  } catch (e) {
    console.error('回传失败：', e.message);
    try {
      await tg(env, 'sendMessage', {
        chat_id: msg.chat.id,
        text: `❌ 回传失败：${e.message}\n常见原因：对方把机器人拉黑了，或从未点过 /start 建立会话。`,
      });
    } catch { /* 忽略 */ }
  }
}

// ---------------------------------------------------------------- 命令
async function handleCommand(env, msg, cmd, args) {
  const chatId = msg.chat.id;
  const adminId = Number(env.ADMIN_CHAT_ID);
  const isAdmin = chatId === adminId;

  if (cmd === 'start') {
    await tg(env, 'sendMessage', {
      chat_id: chatId,
      text: '👋 你好，我是传话筒机器人。\n\n'
        + '直接把想说的话发给我就行：文字、图片、视频、文件、语音、贴纸……都可以，\n'
        + '我会原样转交给管理员，对方的回复也会送到你这里。',
    });
  } else if (cmd === 'help') {
    let text = '📖 使用说明\n\n• 直接发消息 → 自动转交管理员\n• /id 查看自己的 Chat ID\n';
    if (isAdmin) {
      text += '\n👑 管理员用法\n'
        + '• 回复任意一条收到的消息（含「发送者信息」那条）→ 回复内容送回对方\n'
        + '• /send <用户ID> <文字> → 主动给某人发一条文字\n';
    }
    await tg(env, 'sendMessage', { chat_id: chatId, text });
  } else if (cmd === 'id') {
    await tg(env, 'sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: `🆔 你的 Chat ID：<code>${chatId}</code>\n👤 用户 ID：<code>${msg.from?.id ?? '?'}</code>`,
    });
  } else if (cmd === 'send') {
    if (!isAdmin) return;
    if (args.length < 2 || !/^-?\d+$/.test(args[0])) {
      await tg(env, 'sendMessage', { chat_id: chatId, text: '用法：/send <用户ChatID> <要发送的文字>' });
      return;
    }
    const target = Number(args[0]);
    const text = args.slice(1).join(' ');
    try {
      await tg(env, 'sendMessage', { chat_id: target, text });
      await tg(env, 'sendMessage', { chat_id: chatId, text: `✅ 已发送给 ${target}` });
    } catch (e) {
      await tg(env, 'sendMessage', { chat_id: chatId, text: `❌ 发送失败：${e.message}` });
    }
  }
}

async function adminHint(env, msg) {
  const now = Date.now();
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'last_hint_at'").first();
  if (row && now - Number(row.v) < 60000) return; // 60 秒节流
  await env.DB.prepare(
    "INSERT OR REPLACE INTO meta (k, v) VALUES ('last_hint_at', ?)"
  ).bind(String(now)).run();
  await tg(env, 'sendMessage', {
    chat_id: msg.chat.id,
    text: '💡 想回话给对方，请【回复】一条由机器人转交过来的消息；\n'
      + '想主动发文字，用 /send <用户ID> <文字>。',
  });
}

// ---------------------------------------------------------------- Update 分派
async function handleUpdate(env, update) {
  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat) return;

  const adminId = Number(env.ADMIN_CHAT_ID);
  const isAdmin = msg.chat.id === adminId;

  if (msg.text) {
    const m = msg.text.match(/^\/(\w+)(?:@[\w_]+)?\s*([\s\S]*)$/);
    if (m) {
      const cmd = m[1].toLowerCase();
      if (['start', 'help', 'id', 'send'].includes(cmd)) {
        await handleCommand(env, msg, cmd, m[2].trim().split(/\s+/).filter(Boolean));
        return;
      }
      // 未知命令：管理员当普通消息（走回复提示），其他人照常转发
    }
  }

  if (isAdmin) {
    if (msg.reply_to_message) await replyToUser(env, msg);
    else await adminHint(env, msg);
    return;
  }

  await forwardToAdmin(env, msg);
}

// ---------------------------------------------------------------- HTTP 入口
async function setupPage(request, env) {
  await ensureSchema(env);
  const origin = new URL(request.url).origin;
  const hookUrl = `${origin}/webhook`;
  const errs = [];
  if (!env.BOT_TOKEN) errs.push('BOT_TOKEN 未配置');
  if (!env.ADMIN_CHAT_ID) errs.push('ADMIN_CHAT_ID 未配置');

  let hookResult = '（未自动注册，见下方说明）';
  if (!errs.length) {
    const body = { url: hookUrl };
    if (env.WEBHOOK_SECRET) body.secret_token = env.WEBHOOK_SECRET;
    try {
      const r = await fetch(`${TG_API}${env.BOT_TOKEN}/setWebhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      hookResult = d.ok
        ? `✅ 已注册：<code>${esc(hookUrl)}</code>`
        : `❌ 注册失败：${esc(d.description || '未知错误')}`;
    } catch (e) {
      hookResult = `❌ 注册异常：${esc(e.message)}`;
    }
  }

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>传话筒机器人 · 部署状态</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:680px;margin:48px auto;padding:0 20px;line-height:1.7;color:#222}
h1{font-size:22px}.card{background:#f6f7f9;border-radius:12px;padding:20px;margin:18px 0}
code{background:#eceff3;padding:2px 6px;border-radius:4px;font-size:13px}li{margin:6px 0}.ok{color:#1a7f37}.bad{color:#c0392b}</style>
</head><body><h1>🐚 传话筒机器人 · Cloudflare 部署状态</h1>
<div class="card">
<p>Webhook 地址：<code>${esc(hookUrl)}</code></p>
<p>${errs.length ? `<span class="bad">配置问题：${errs.map(esc).join('、')}</span>` : '<span class="ok">✅ 必需配置齐全</span>'}</p>
<p>${hookResult}</p>
</div>
<div class="card"><b>接下来：</b>
<ol><li>在 Telegram 给机器人发一条消息测试</li>
<li>管理员收到转发后【回复】它，验证内容带引用回到对方</li>
<li>确认无误后，停掉手机上的长轮询机器人（两者不能同时开）</li></ol>
</div>
<p style="color:#888;font-size:13px">此页面仅用于初始化自检。每次打开会重新注册一次 Webhook（幂等，无副作用）。</p>
</body></html>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 根路径 /setup：建表 + 自动注册 Webhook + 显示状态
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/setup')) {
      return setupPage(request, env);
    }

    if (url.pathname !== '/webhook' || request.method !== 'POST') {
      return new Response('not found', { status: 404 });
    }

    // 校验 Telegram 的密钥，防伪造请求
    if (env.WEBHOOK_SECRET) {
      const got = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
      if (got !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
    }

    let update;
    try { update = await request.json(); }
    catch { return new Response('bad json', { status: 400 }); }

    try {
      await ensureSchema(env);
      // waitUntil 里的异常不会被外层 try 捕获，必须内部兜住，避免未处理拒绝
      ctx.waitUntil(
        handleUpdate(env, update).catch(e => console.error('处理消息失败：', e.message))
      );
    } catch (e) {
      console.error('初始化失败：', e.message);
    }
    // 立刻回 200，避免 Telegram 重试
    return new Response('ok', { headers: { 'content-type': 'text/plain' } });
  },
};
