/**
 * api-tokens.js - 个人 / Agent API Token 管理
 * 支持通过 Authorization: Bearer mf_... 调用所有已登录接口
 */
const crypto = require('crypto');
const { requireAuth } = require('../middleware/auth');

module.exports = function registerApiTokenRoutes(app, db) {
  // GET /api/tokens - 列出当前用户的 API Token（不返回明文）
  app.get('/api/tokens', requireAuth, (req, res) => {
    const rows = db
      .prepare(
        `SELECT id, name, token_prefix, last_used_at, created_at
         FROM api_tokens WHERE user_id = ? ORDER BY id DESC`
      )
      .all(req.session.userId);
    res.json({ tokens: rows });
  });

  // POST /api/tokens - 创建新的 API Token（仅返回一次明文）
  app.post('/api/tokens', requireAuth, (req, res) => {
    const name = String(req.body?.name || 'agent').trim().slice(0, 64) || 'agent';
    const existing = db.prepare('SELECT COUNT(*) as cnt FROM api_tokens WHERE user_id = ?').get(req.session.userId);
    if (existing && existing.cnt >= 20) {
      return res.status(400).json({ error: '每个账号最多创建 20 个 API Token' });
    }
    const raw = 'mf_' + crypto.randomBytes(24).toString('hex');
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    const prefix = raw.slice(0, 10) + '...';
    const r = db
      .prepare('INSERT INTO api_tokens (user_id, name, token_prefix, token_hash) VALUES (?, ?, ?, ?)')
      .run(req.session.userId, name, prefix, hash);
    res.status(201).json({
      id: r.lastInsertRowid,
      name,
      token_prefix: prefix,
      token: raw
    });
  });

  // DELETE /api/tokens/:id - 吊销指定 API Token
  app.delete('/api/tokens/:id', requireAuth, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: '无效的 Token ID' });
    const r = db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(id, req.session.userId);
    if (r.changes === 0) return res.status(404).json({ error: 'Token 不存在' });
    res.json({ ok: true });
  });
};
