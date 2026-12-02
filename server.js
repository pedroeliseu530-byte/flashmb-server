const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const FILE = __dirname + '/dados.json';
const DONO = __dirname + '/dono.txt';
let db = { users: {}, codes: {}, tokens: {} };
if (fs.existsSync(FILE)) db = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const save = () => fs.writeFileSync(FILE, JSON.stringify(db));
const hash = (s, salt) => crypto.scryptSync(s, salt, 32).toString('hex');
const rnd = n => crypto.randomBytes(n).toString('hex');
const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};
const dias = u => Math.max(0, Math.ceil((u.ate - Date.now()) / 86400000));
const fmt = u => ({ nome: u.nome, email: u.email, tipo: u.tipo, ate: u.ate, dias: dias(u), visto: u.visto || 0 });
const body = req => new Promise(ok => {
  let d = '';
  req.on('data', c => { d += c; if (d.length > 1e5) req.destroy(); });
  req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch (e) { ok({}); } });
});
const tok = req => (req.headers.authorization || '').replace('Bearer ', '');
const user = req => {
  const e = db.tokens[tok(req)];
  return e && e.tipo === 'user' ? db.users[e.email] : null;
};
const isDono = req => {
  const e = db.tokens[tok(req)];
  return !!e && e.tipo === 'dono';
};
const novoToken = (tipo, email) => {
  const t = rnd(24);
  db.tokens[t] = { tipo, email };
  save();
  return t;
};
const R = {};
R['POST /registo'] = async (req, res, b) => {
  const email = String(b.email || '').trim().toLowerCase();
  if (!email.includes('@') || String(b.senha || '').length < 6 || !b.nome)
    return send(res, 400, { erro: 'Dados inválidos (senha com 6+ caracteres)' });
  if (db.users[email]) return send(res, 409, { erro: 'Email já registado' });
  const salt = rnd(8);
  db.users[email] = { nome: b.nome, email, tipo: 'Utilizador', salt, h: hash(b.senha, salt), ate: 0 };
  send(res, 200, { token: novoToken('user', email), conta: fmt(db.users[email]) });
};
R['POST /login'] = async (req, res, b) => {
  const u = db.users[String(b.email || '').trim().toLowerCase()];
  if (!u || hash(String(b.senha || ''), u.salt) !== u.h)
    return send(res, 401, { erro: 'Email ou senha errados' });
  send(res, 200, { token: novoToken('user', u.email), conta: fmt(u) });
};
R['GET /conta'] = async (req, res) => {
  const u = user(req);
  if (u) { u.visto = Date.now(); save(); }
  u ? send(res, 200, fmt(u)) : send(res, 401, { erro: 'Sessão inválida' });
};
R['POST /ativar'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sessão inválida' });
  const c = db.codes[String(b.codigo || '').trim().toUpperCase()];
  if (!c || c.usado || c.revogado)
    return send(res, 400, { erro: 'Senha inválida ou já usada' });
  c.usado = u.email;
  c.quando = Date.now();
  u.ate = Math.max(u.ate, Date.now()) + c.dias * 86400000;
  save();
  send(res, 200, fmt(u));
};
R['POST /senha'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sessão inválida' });
  if (hash(String(b.atual || ''), u.salt) !== u.h)
    return send(res, 400, { erro: 'Senha atual errada' });
  if (String(b.nova || '').length < 6)
    return send(res, 400, { erro: 'Nova senha curta (6+)' });
  u.salt = rnd(8);
  u.h = hash(b.nova, u.salt);
  save();
  send(res, 200, { ok: true });
};
R['POST /sair'] = async (req, res) => {
  delete db.tokens[tok(req)];
  save();
  send(res, 200, { ok: true });
};
R['POST /dono/login'] = async (req, res, b) => {
  let s = '';
  try { s = (process.env.DONO_SENHA || fs.readFileSync(DONO, 'utf8')).trim(); } catch (e) {}
  const a = Buffer.from(String(b.senha || '')), z = Buffer.from(s);
  if (!s || a.length !== z.length || !crypto.timingSafeEqual(a, z))
    return send(res, 401, { erro: 'Senha do dono errada' });
  send(res, 200, { token: novoToken('dono', '') });
};
R['POST /dono/gerar'] = async (req, res, b) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  const out = [];
  for (let i = 0; i < Math.min(+b.qtd || 1, 50); i++) {
    const c = 'JT-' + rnd(2).toUpperCase() + '-' + rnd(2).toUpperCase();
    db.codes[c] = { dias: +b.dias || 30, criado: Date.now(), email: String(b.email || '').slice(0, 80) };
    out.push(c);
  }
  save();
  send(res, 200, { codigos: out });
};
R['GET /dono/utilizadores'] = async (req, res) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  send(res, 200, { utilizadores: Object.values(db.users).map(fmt) });
};
R['POST /dono/revogar'] = async (req, res, b) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  const c = db.codes[String(b.codigo || '').toUpperCase()];
  if (!c) return send(res, 404, { erro: 'Código não existe' });
  c.revogado = true;
  save();
  send(res, 200, { ok: true });
};
R['GET /dono/codigos'] = async (req, res) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  send(res, 200, { codigos: Object.keys(db.codes).map(k => ({ codigo: k, ...db.codes[k] })) });
};
R['POST /dono/repor'] = async (req, res, b) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  const c = db.codes[String(b.codigo || '').toUpperCase()];
  if (!c) return send(res, 404, { erro: 'Código não existe' });
  delete c.revogado;
  save();
  send(res, 200, { ok: true });
};
http.createServer(async (req, res) => {
  const f = R[req.method + ' ' + req.url.split('?')[0]];
  if (!f) return send(res, 404, { erro: 'Não existe' });
  try { await f(req, res, await body(req)); }
  catch (e) { send(res, 500, { erro: 'Erro interno' }); }
}).listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('FLASH MB servidor na porta 3000'));
