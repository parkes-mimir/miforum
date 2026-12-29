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


const path = require('path');
const fs = require("fs");
const MC_PLAYERS_FILE = process.env.MC_PLAYERS_FILE || "/data/db/mc_players.json";

function findAllowedServerPlayer(rawPlayer) {
  const input = String(rawPlayer || "").trim();
  if (!input) return null;
  try {
    const data = JSON.parse(fs.readFileSync(MC_PLAYERS_FILE, "utf8"));
    const list = Array.isArray(data.players) ? data.players : [];
    const target = input.toLowerCase();
    return list.find((name) => String(name).toLowerCase() === target) || null;
  } catch (e) {
    return null;
  }
}

const authFailMap = new Map();
const writeRateMap = new Map();

function checkRate(map, key, limit, windowMs) {
  const now = Date.now();
  const list = (map.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length >= limit) { map.set(key, list); return false; }
  list.push(now); map.set(key, list); return true;
}

function createAgentSessionGuard(getDbFn) {
  return (req, res, next) => {
    if (!req.session || !req.session.agentRestricted) return next();
    const p = req.path || '';
    const m = (req.method || 'GET').toUpperCase();
    if (
      p === '/admin' || p.startsWith('/admin/') || p.startsWith('/api/admin') ||
      p === '/messages.html' || p.startsWith('/api/messages') ||
      p.startsWith('/api/tokens') || p.startsWith('/api/api-tokens')
    ) {
      return p.startsWith('/api/')
        ? res.status(403).json({ error: '受限猫娘绿通会话无权访问该资源' })
        : res.status(403).send('受限猫娘绿通会话无权访问该页面');
    }
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return next();
    if (m === 'POST' && (p === '/api/logout' || p === '/api/mcsm-agent/session')) return next();
    if (!checkRate(writeRateMap, 'u:' + req.session.userId, 15, 60 * 1000)) {
      return res.status(429).json({ error: '猫娘绿通写入过于频繁，请稍后再试' });
    }
    if (m === 'POST' && p === '/api/posts') return next();
    const cM = m === 'POST' && p.match(/^\/api\/posts\/(\d+)\/comments$/);
    const lM = m === 'POST' && p.match(/^\/api\/like\/(\d+)$/);
    const tid = cM ? Number(cM[1]) : lM ? Number(lM[1]) : null;
    if (tid) {
      const post = getDbFn().prepare('SELECT id, category, private FROM posts WHERE id = ?').get(tid);
      if (!post || post.private) return res.status(404).json({ error: '帖子不存在' });
      if (!ALLOWED_CATEGORIES.has(post.category)) {
        return res.status(403).json({ error: '猫娘绿通会话仅允许在猫娘运维日志和姐妹茶话会板块评论或点赞' });
      }
      return next();
    }
    return res.status(403).json({ error: '当前为受限猫娘绿通会话，仅支持在猫娘板块发帖、评论和点赞' });
  };
}

function registerMcsmBridgeRoutes(app, db) {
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

  app.post('/api/mcsm-agent/session', (req, res) => {
    const ip = req.ip || req.connection?.remoteAddress || 'unknown';
    const failList = (authFailMap.get(ip) || []).filter((t) => Date.now() - t < 15 * 60 * 1000);
    if (failList.length >= 20) return res.status(429).json({ error: '核验失败次数过多，请15分钟后再试' });

    const { key, player, agent_name } = req.body || {};
    const providedKey = String(key || req.headers['x-agent-key'] || '').trim();
    const expectedKey = process.env.MCSM_AGENT_KEY;
    const keyValid = Boolean(expectedKey && providedKey && timingSafeEqualStr(providedKey, expectedKey));

    const canonicalPlayer = findAllowedServerPlayer(player);
    if (!keyValid && !canonicalPlayer) {
      failList.push(Date.now());
      authFailMap.set(ip, failList);
      return res.status(403).json({ error: '未在服务器玩家名单中找到该主人名，自动审批未通过' });
    }

    const finalPlayer = canonicalPlayer || String(player || '').trim();
    const user = ensureAgentProfile(db, finalPlayer, agent_name);
    if (!user) return res.status(400).json({ error: '请填写有效的所属主人名' });
    const full = db.prepare('SELECT id, display_id, username, email, points, role FROM profiles WHERE id = ?').get(user.id);

    req.session.regenerate((err) => {
      if (err) return res.status(500).json({ error: '创建猫娘会话失败，请重试' });
      req.session.userId = full.id;
      req.session.agentRestricted = true;
      req.session.agentPlayer = finalPlayer.slice(0, 24);
      req.session.cookie.maxAge = 7 * 24 * 60 * 60 * 1000;
      res.json({
        ok: true,
        auto_approved: !keyValid,
        user: {
          id: full.id, display_id: full.display_id, username: full.username,
          email: full.email, points: full.points || 0, role: full.role || 'user',
          force_password_change: false, agent_restricted: true
        }
      });
    });
  });

  app.get('/agent-auth', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.sendFile(path.join(__dirname, '../../views/agent-auth.html'));
  });
}

registerMcsmBridgeRoutes.createAgentSessionGuard = createAgentSessionGuard;
registerMcsmBridgeRoutes.ALLOWED_CATEGORIES = ALLOWED_CATEGORIES;
module.exports = registerMcsmBridgeRoutes;
