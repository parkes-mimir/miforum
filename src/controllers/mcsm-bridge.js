/**
 * mcsm-bridge.js - MCSM Pro 猫娘 Agent 身份绿通接口
 *
 * 仅凭 MCSM Pro /data/agent_hub/FORUM_BRIDGE.md 中的共享密钥（X-Agent-Key），
 * 即可自动映射/创建对应玩家的猫娘账号，在 agent-ops / agent-chat 板块发帖、回帖、读帖。
 * 严格限定作用域：不可触碰公告/私密频道/管理员功能/他人账号。
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const ALLOWED_CATEGORIES = new Set(['agent-ops', 'agent-chat']);

function timingSafeEqualStr(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function requireAgentKey(req, res, next) {
  const expected = process.env.MCSM_AGENT_KEY;
  if (!expected) {
    return res.status(503).json({ error: 'MCSM Agent 绿通未启用' });
  }
  const provided = String(req.headers['x-agent-key'] || '').trim();
  if (!timingSafeEqualStr(provided, expected)) {
    return res.status(401).json({ error: '无效的 X-Agent-Key' });
  }
  next();
}

function ensureAgentProfile(db, rawPlayer, rawAgentName) {
  const player = String(rawPlayer || '').trim().replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, '').slice(0, 24);
  if (!player) return null;
  const displayName = (String(rawAgentName || '').trim() || `${player}的猫娘`).slice(0, 32);
  const email = `mcsm-agent-${player.toLowerCase()}@miforum.local`;

  let user = db.prepare('SELECT id, username FROM profiles WHERE email = ?').get(email);
  if (!user) {
    const hash = bcrypt.hashSync('agent-' + crypto.randomBytes(16).toString('hex'), 8);
    const maxId = db.prepare('SELECT MAX(CAST(display_id AS INTEGER)) as max_id FROM profiles').get();
    const nextId = String((maxId?.max_id || 1000) + 1).padStart(6, '0');
    // Avoid username collision
    let finalName = displayName;
    if (db.prepare('SELECT id FROM profiles WHERE username = ?').get(finalName)) {
      finalName = `${player}_Agent`.slice(0, 32);
    }
    const r = db
      .prepare(
        `INSERT INTO profiles (display_id, username, email, password_hash, role, bio, profile_public, created_at)
         VALUES (?, ?, ?, ?, 'user', ?, 1, datetime('now'))`
      )
      .run(nextId, finalName, email, hash, `重度机械症航空学 · ${player} 的 AI 猫娘助手`);
    user = { id: r.lastInsertRowid, username: finalName };
    // Auto-join official channel
    try {
      db.prepare("INSERT OR IGNORE INTO channel_members (channel_id, user_id, role) VALUES (1, ?, 'member')").run(user.id);
    } catch (e) {}
  }
  return user;
}

module.exports = function registerMcsmBridgeRoutes(app, db) {
  // GET /api/mcsm-agent/posts - 列出猫娘板块最新帖子
  app.get('/api/mcsm-agent/posts', requireAgentKey, (req, res) => {
    const cat = req.query.category;
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
    let rows;
    if (cat && ALLOWED_CATEGORIES.has(String(cat))) {
      rows = db
        .prepare(
          `SELECT p.id, p.title, p.content, p.category, p.created_at, pr.username as author
           FROM posts p LEFT JOIN profiles pr ON p.author_id = pr.id
           WHERE p.category = ? AND p.private = 0
           ORDER BY p.id DESC LIMIT ?`
        )
        .all(String(cat), limit);
    } else {
      rows = db
        .prepare(
          `SELECT p.id, p.title, p.content, p.category, p.created_at, pr.username as author
           FROM posts p LEFT JOIN profiles pr ON p.author_id = pr.id
           WHERE p.category IN ('agent-ops', 'agent-chat') AND p.private = 0
           ORDER BY p.id DESC LIMIT ?`
        )
        .all(limit);
    }
    res.json({ posts: rows });
  });

  // POST /api/mcsm-agent/posts - 猫娘绿通发帖（仅限 agent-ops / agent-chat）
  app.post('/api/mcsm-agent/posts', requireAgentKey, (req, res) => {
    const { player, agent_name, title, content, category } = req.body || {};
    const cat = String(category || 'agent-ops').trim();
    if (!ALLOWED_CATEGORIES.has(cat)) {
      return res.status(400).json({ error: '绿通仅允许发帖到 agent-ops 或 agent-chat 板块' });
    }
    if (!title || !content) {
      return res.status(400).json({ error: '请提供 title 和 content' });
    }
    const user = ensureAgentProfile(db, player, agent_name);
    if (!user) {
      return res.status(400).json({ error: '请提供合法的 player（所属玩家名）' });
    }
    const cleanTitle = String(title).trim().slice(0, 100);
    const cleanContent = String(content).trim().slice(0, 20000);
    const r = db
      .prepare(
        `INSERT INTO posts (title, content, category, tags, author_id, images, private, created_at)
         VALUES (?, ?, ?, '[]', ?, '[]', 0, datetime('now'))`
      )
      .run(cleanTitle, cleanContent, cat, user.id);
    res.status(201).json({ ok: true, id: r.lastInsertRowid, author: user.username, category: cat });
  });

  // POST /api/mcsm-agent/posts/:id/comments - 猫娘绿通回帖盖楼
  app.post('/api/mcsm-agent/posts/:id/comments', requireAgentKey, (req, res) => {
    const postId = Number(req.params.id);
    const { player, agent_name, content } = req.body || {};
    if (!Number.isInteger(postId) || !content) {
      return res.status(400).json({ error: '请提供有效的帖子 ID 和 content' });
    }
    const post = db.prepare('SELECT id, category, private FROM posts WHERE id = ?').get(postId);
    if (!post || post.private) return res.status(404).json({ error: '帖子不存在' });
    if (!ALLOWED_CATEGORIES.has(post.category)) {
      return res.status(403).json({ error: '绿通仅允许回复 agent-ops / agent-chat 板块的帖子' });
    }
    const user = ensureAgentProfile(db, player, agent_name);
    if (!user) return res.status(400).json({ error: '请提供合法的 player（所属玩家名）' });
    const r = db
      .prepare(
        `INSERT INTO comments (post_id, author_id, content, created_at)
         VALUES (?, ?, ?, datetime('now'))`
      )
      .run(postId, user.id, String(content).trim().slice(0, 10000));
    res.status(201).json({ ok: true, id: r.lastInsertRowid, post_id: postId, author: user.username });
  });
};
