const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const FILE = __dirname + '/dados.json';
const DONO = __dirname + '/dono.txt';
let db = { users: {}, codes: {}, tokens: {} };
if (fs.existsSync(FILE)) db = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const save = () => fs.writeFileSync(FILE, JSON.stringify(db));
// CLOUD_PATCH
const UP = process.env.UPSTASH_REDIS_REST_URL || process.env.UPSTASH_URL;
const UT = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.UPSTASH_TOKEN;
let ultimo = '', pronto = false;
const nuvem = async (cmd) => {
  const r = await fetch(UP, { method: 'POST', headers: { Authorization: 'Bearer ' + UT, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  return r.json();
};
// NUVEM_PATCH2: so o db, comprimido, no maximo de 5 em 5 min; nunca grava por cima se houver erro
const zlib = require('zlib');
const estado = () => JSON.stringify({ db });
const empacotar = t => 'gz:' + zlib.gzipSync(Buffer.from(t, 'utf8')).toString('base64');
const desempacotar = r => String(r).startsWith('gz:') ? zlib.gunzipSync(Buffer.from(String(r).slice(3), 'base64')).toString('utf8') : String(r);

const iniciarNuvem = async () => {
  if (!UP || !UT) return console.log('NUVEM: sem variaveis Upstash');
  try {
    const r = await nuvem(['GET', 'flashmb']);
    if (!r || !('result' in r)) throw new Error((r && r.error) || 'resposta inesperada do Upstash');
    if (r.result) {
      const t = desempacotar(r.result);
      const d = JSON.parse(t);
      if (d.db) db = d.db;
      db.pedidos = db.pedidos || {}; db.cels = db.cels || {};
      ultimo = t;
      console.log('NUVEM: dados carregados');
    } else console.log('NUVEM: vazia, a gravar o estado atual');
    pronto = true;
  } catch (e) { console.log('NUVEM erro ao carregar: ' + e.message); setTimeout(iniciarNuvem, 60000); }
};
let gravando = false, ultimaGravacao = 0;
const gravar = async (forcar) => {
  if (!pronto || gravando) return;
  if (!forcar && Date.now() - ultimaGravacao < 300000) return;
  gravando = true;
  try {
    const t = estado();
    if (t === ultimo) return;
    const r = await nuvem(['SET', 'flashmb', empacotar(t)]);
    if (!r || r.error || r.result !== 'OK') throw new Error((r && r.error) || 'SET sem OK');
    ultimo = t; ultimaGravacao = Date.now();
  } catch (e) { console.log('NUVEM erro ao gravar: ' + e.message); }
  finally { gravando = false; }
};
setInterval(() => gravar(false), 30000);
process.on('SIGTERM', async () => { try { await gravar(true); } catch (e) {} process.exit(0); });

const hash = (s, salt) => crypto.scryptSync(s, salt, 32).toString('hex');
const rnd = n => crypto.randomBytes(n).toString('hex');
const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};
const gratisAte = () => (db.gratis && db.gratis.ate > Date.now()) ? db.gratis.ate : 0;
const ateEf = u => u.suspenso ? 0 : Math.max(u.ate, gratisAte());
const dias = u => Math.max(0, Math.ceil((ateEf(u) - Date.now()) / 86400000));
const fmtDono = u => ({ nome: u.nome, email: u.email, plano: u.plano || 'essencial', ate: u.ate, dias: Math.max(0, Math.ceil((u.ate - Date.now()) / 86400000)), visto: u.visto || 0, suspenso: !!u.suspenso });
const abasBloq = pl => (db.planoAbas && db.planoAbas[pl]) || (pl === 'basico' ? [2, 4, 5, 7, 12] : []);
const fmt = u => ({ ref: refDe(u), refPremio: refPremioTxt(), nome: u.nome, email: u.email, tipo: u.tipo, plano: u.plano || 'essencial', ate: ateEf(u), dias: dias(u), visto: u.visto || 0, abasBloq: abasBloq(u.plano || 'essencial') });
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
  if (process.env.GESTOR_KEY && tok(req) === process.env.GESTOR_KEY) return true;
  const e = db.tokens[tok(req)];
  return !!e && e.tipo === 'dono';
};

// GESTORES_PATCH: GESTORES="chaveA:5,chaveB:5" (chave:maximo de clientes)
const GESTORES = {};
String(process.env.GESTORES || '').split(',').forEach(x => {
  const [k, c] = x.trim().split(':');
  if (k) GESTORES[k] = Number(c) || 5;
});
const haGestores = () => Object.keys(GESTORES).length > 0;
// as chaves dos gestores so servem para /bot/pendentes e /bot/criado
const isGestor = req => isDono(req) || GESTORES[tok(req)] !== undefined;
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
  const cod0 = db.codes[String(b.codigo || '').trim().toUpperCase()];
  const cod = cod0 && !cod0.usado && !cod0.revogado ? cod0 : null;
  if (!cod && !gratisAte()) return send(res, 403, { error: 'Sem código de aluguel' });
  const salt = rnd(8);
  db.users[email] = { nome: b.nome, email, tipo: 'Utilizador', plano: cod ? (cod.plano || 'essencial') : 'essencial', salt, h: hash(b.senha, salt), ate: cod ? Date.now() + (cod.ms || cod.dias * 86400000) : Date.now() };
  if (cod) { cod.usado = email; cod.quando = Date.now(); }
  save();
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
  u.ate = Math.max(u.ate, Date.now()) + (c.ms || c.dias * 86400000); if (c.plano) u.plano = c.plano;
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
// LIMITE_DONO: 5 senhas erradas bloqueiam 15 minutos
const falhasDono = { n: 0, ate: 0 };
R['POST /dono/login'] = async (req, res, b) => {
  const DE = String(process.env.DONO_EMAIL || 'pedroeliseu530@gmail.com').toLowerCase();
  const uu = user(req);
  if (!uu || String(uu.email).toLowerCase() !== DE) return send(res, 403, { erro: 'Só o dono desta conta pode entrar' });
  if (Date.now() < falhasDono.ate) return send(res, 429, { erro: 'Muitas tentativas. Espera 15 minutos' });
  let s = '';
  try { s = (process.env.DONO_SENHA || fs.readFileSync(DONO, 'utf8')).trim(); } catch (e) {}
  const a = Buffer.from(String(b.senha || '')), z = Buffer.from(s);
  if (!s || a.length !== z.length || !crypto.timingSafeEqual(a, z))
    { if (++falhasDono.n >= 5) { falhasDono.n = 0; falhasDono.ate = Date.now() + 900000; } return send(res, 401, { erro: 'Senha do dono errada' }); }
  falhasDono.n = 0;
  send(res, 200, { token: novoToken('dono', '') });
};
const PLANOS = { whatsapp: process.env.DONO_WHATSAPP || 'https://wa.me/258854128696', duracoes: [30, 60, 90, 365], planos: [ { id: 'basico', nome: 'Básico', preco30: 200, celulares: 2, grupos: 3, abas: ['Execução','Transferências','Pagamentos','Resumo','Celulares','Bot','Conta','Config'] }, { id: 'essencial', nome: 'Essencial', preco30: 400, celulares: 99, grupos: 99, abas: [] } ] };
const precoDe = p => (db.precos && db.precos[p.id] != null) ? db.precos[p.id] : p.preco30;
R['GET /planos'] = async (req, res) => { send(res, 200, Object.assign({}, PLANOS, { planos: PLANOS.planos.map(p => Object.assign({}, p, { preco30: precoDe(p) })) })); };
R['POST /dono/gerar'] = async (req, res, b) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  const out = [];
  for (let i = 0; i < Math.min(+b.qtd || 1, 50); i++) {
    const c = 'JT-' + rnd(2).toUpperCase() + '-' + rnd(2).toUpperCase();
    db.codes[c] = { plano: (b.plano === 'basico' ? 'basico' : 'essencial'), dias: +b.dias || 30, unidade: ['min','h','d'].includes(b.unidade) ? b.unidade : 'd', ms: (+b.dias || 30) * ({min:60000,h:3600000,d:86400000}[b.unidade] || 86400000), criado: Date.now(), email: String(b.email || '').slice(0, 80) };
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
R['GET /dono/painel'] = async (req, res) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  const g = gratisAte(); const pr = {}; PLANOS.planos.forEach(p => { pr[p.id] = precoDe(p); });
  send(res, 200, { utilizadores: Object.values(db.users).map(fmtDono), codigos: Object.keys(db.codes).map(k => ({ codigo: k, ...db.codes[k] })), gratis: { ativo: !!g, ate: g, dias: g ? Math.ceil((g - Date.now()) / 86400000) : 0 }, precos: pr, abasBloq: { basico: abasBloq('basico'), essencial: abasBloq('essencial') } });
};
R['POST /dono/dias'] = async (req, res, b) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  const u = db.users[String(b.email || '').toLowerCase()]; const n = parseInt(b.dias, 10);
  if (!u) return send(res, 404, { erro: 'Cliente não existe' });
  if (!n) return send(res, 400, { erro: 'Dias inválidos' });
  u.ate = (n > 0 ? Math.max(u.ate, Date.now()) : u.ate) + n * 86400000; save();
  send(res, 200, { ok: true });
};
R['POST /dono/suspender'] = async (req, res, b) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  const u = db.users[String(b.email || '').toLowerCase()];
  if (!u) return send(res, 404, { erro: 'Cliente não existe' });
  u.suspenso = !!b.suspenso; save();
  send(res, 200, { ok: true });
};
R['POST /dono/apagar'] = async (req, res, b) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  const e = String(b.email || '').toLowerCase();
  if (!db.users[e]) return send(res, 404, { erro: 'Cliente não existe' });
  delete db.users[e];
  Object.keys(db.tokens).forEach(t => { if (db.tokens[t].email === e) delete db.tokens[t]; });
  save();
  send(res, 200, { ok: true });
};
R['POST /dono/gratis'] = async (req, res, b) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  if (b.desligar) db.gratis = { ate: 0 };
  else { const n = parseInt(b.dias, 10); if (!(n > 0 && n <= 365)) return send(res, 400, { erro: 'Dias inválidos (1 a 365)' }); db.gratis = { ate: Date.now() + n * 86400000 }; }
  save();
  send(res, 200, { ok: true });
};
R['POST /dono/abas'] = async (req, res, b) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  if (!['basico', 'essencial'].includes(b.plano) || !Array.isArray(b.bloqueadas)) return send(res, 400, { erro: 'Dados inválidos' });
  db.planoAbas = db.planoAbas || {};
  db.planoAbas[b.plano] = b.bloqueadas.map(Number).filter((n) => n >= 0 && n <= 13 && n !== 10);
  save();
  send(res, 200, { ok: true });
};
R['POST /dono/precos'] = async (req, res, b) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  db.precos = db.precos || {};
  for (const id of ['basico', 'essencial']) { const v = parseInt(b[id], 10); if (v > 0) db.precos[id] = v; }
  save();
  send(res, 200, { ok: true });
};
db.cels = db.cels || {};
const cel = u => (db.cels[u.email] = db.cels[u.email] || { aparelhos: {}, eventos: [] });
const ev = (c, id, texto) => { c.eventos.unshift({ t: Date.now(), id, texto }); c.eventos.length = Math.min(c.eventos.length, 100); };
R['POST /cel/codigo'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  c.codigo = String(Math.floor(100000 + Math.random() * 900000));
  c.codigoAte = Date.now() + 600000;
  c.principal = String(b.id || '');
  c.aparelhos[c.principal] = { nome: b.nome || 'Principal', visto: Date.now(), principal: true, ordens: [] };
  ev(c, c.principal, 'Código gerado');
  save();
  send(res, 200, { codigo: c.codigo });
};
R['POST /cel/ligar'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  if (!c.codigo || String(b.codigo) !== c.codigo || Date.now() > c.codigoAte) return send(res, 400, { erro: 'Código errado ou expirado' });
  const id = String(b.id || '');
  c.aparelhos[id] = { nome: b.nome || 'Celular', visto: Date.now(), ordens: [] };
  ev(c, id, 'Celular ligado');
  save();
  send(res, 200, { ok: true, principal: c.principal });
};
R['POST /cel/vivo'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const a = cel(u).aparelhos[String(b.id || '')];
  if (!a) return send(res, 404, { erro: 'Celular não ligado' });
  a.visto = Date.now();
  a.info = b.info || a.info; if (b.nome && !a.nomeFixo) a.nome = String(b.nome).slice(0, 40); if (b.extra && typeof b.extra === "object") a.info = Object.assign({}, a.info || {}, b.extra);
  const ordens = a.ordens;
  a.ordens = [];
  save();
  send(res, 200, { ordens, parado: !!a.parado });
};
R['POST /bot/grupos'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  c.grupos = Array.isArray(b.grupos) ? b.grupos.slice(0, 300) : [];
  c.gruposT = Date.now();
  save();
  send(res, 200, { ok: true, n: c.grupos.length });
};
R['GET /camp/grupos'] = async (req, res) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  send(res, 200, { grupos: (c.grupos || []).map(g => ({ id: g.id, nome: g.nome, n: (g.numeros || []).length })), t: c.gruposT || 0 });
};
R['GET /camp/numeros'] = async (req, res) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const id = String((req.url.split('id=')[1] || '')).split('&')[0];
  const g = (cel(u).grupos || []).find(x => encodeURIComponent(x.id) === id || x.id === decodeURIComponent(id));
  send(res, 200, { numeros: g ? g.numeros : [] });
};
R['POST /bot/top'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  c.tops = (b && typeof b.tops === 'object' && b.tops) ? b.tops : {};
  c.topsT = Date.now();
  save();
  send(res, 200, { ok: true });
};
R['POST /camp/wa'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const msg = String(b.msg || '').trim().slice(0, 3000), id = String(b.id || '');
  if (!msg || !(id === 'todos' || id.endsWith('@g.us'))) return send(res, 400, { erro: 'Falta o grupo ou a mensagem' });
  cel(u).campwa = { id, msg, t: Date.now() };
  save();
  send(res, 200, { ok: true });
};
R['GET /bot/campwa'] = async (req, res) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const x = cel(u), p = x.campwa;
  if (p) { delete x.campwa; save(); }
  send(res, 200, { camp: p && Date.now() - p.t < 1800000 ? p : null });
};
R['GET /camp/top'] = async (req, res) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  send(res, 200, { tops: c.tops || {}, t: c.topsT || 0 });
};
R['POST /cel/desligar'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  const id = String(b.id || ''), alvo = String(b.alvo || '');
  const eP = (c.principal && id === c.principal) || (c.aparelhos[id] && c.aparelhos[id].info && c.aparelhos[id].info.princ === true);
  if (!eP) return send(res, 403, { erro: 'Só o celular principal desliga' });
  if (!alvo || alvo === id || !c.aparelhos[alvo]) return send(res, 404, { erro: 'Celular não encontrado' });
  const nome = c.aparelhos[alvo].nome;
  if (alvo === c.principal) c.principal = id;
  delete c.aparelhos[alvo];
  c.codigoAte = 0;
  ev(c, c.principal, 'Celular desligado: ' + nome);
  save();
  send(res, 200, { ok: true });
};
R['POST /cel/lista'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  const out = Object.keys(c.aparelhos || {}).map(id => ({ id: id, nome: c.aparelhos[id].nome, visto: c.aparelhos[id].visto, principal: id === c.principal }));
  send(res, 200, { principal: c.principal || '', aparelhos: out });
};
R['POST /sms/tarefa'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u); const agora = Date.now(); const de = String(b.de || '');
  const mbs = (a) => Math.max(0, Number(a.info && a.info.mb0) || 0) + Math.max(0, Number(a.info && a.info.mb1) || 0);
  const cand = Object.entries(c.aparelhos || {}).filter(([id, a]) => id !== de && agora - (a.visto || 0) < 45000 && !a.parado && !(a.info && (a.info.f_acc === false || a.info.transf === false)));
  if (!cand.length) return send(res, 404, { erro: 'Nenhum celular de transferências online' });
  cand.sort((x, y) => mbs(y[1]) - mbs(x[1]));
  const [id, a] = cand[0];
  const d = { megas: String(b.megas || ''), numero: String(b.numero || ''), cliente: String(b.cliente || ''), ref: String(b.ref || '') };
  a.ordens = a.ordens || []; a.ordens.push({ t: agora, tipo: 'transferir', dados: d });
  c.vendasSms = c.vendasSms || []; c.vendasSms.unshift(Object.assign({ t: agora, de, para: id, nome: a.nome || id, valor: String(b.valor || '') }, d));
  c.vendasSms.length = Math.min(c.vendasSms.length, 100);
  ev(c, id, 'Tarefa SMS: ' + d.megas + ' MB para ' + d.numero);
  save(); send(res, 200, { ok: true, para: id, nome: a.nome || id });
};
R['POST /sms/vendas'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  send(res, 200, { vendas: cel(u).vendasSms || [] });
};
R['POST /cel/recebi'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u), a = c.aparelhos[String(b.id || '')];
  if (!a) return send(res, 404, { erro: 'Celular não ligado' });
  a.ack = true;
  c.recebidas = c.recebidas || {};
  if (b.ref) c.recebidas[String(b.ref)] = Date.now();
  for (const k of Object.keys(c.recebidas)) if (Date.now() - c.recebidas[k] > 86400000) delete c.recebidas[k];
  save();
  send(res, 200, { ok: true });
};
R['POST /cel/conferir'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u), a = c.aparelhos[String(b.para || '')], ref = String(b.ref || '');
  if (!a) return send(res, 404, { erro: 'Celular não existe' });
  const meu = (o) => o.tipo === 'transferir' && o.dados && o.dados.ref === ref;
  const naFila = (a.ordens || []).some(meu);
  let retirado = false;
  if (b.retirar && naFila) { a.ordens = a.ordens.filter((o) => !meu(o)); retirado = true; save(); }
  send(res, 200, { recebido: !!(c.recebidas && c.recebidas[ref]), naFila, retirado, suporta: !!a.ack });
};
R['POST /cel/ordem'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  const a = c.aparelhos[String(b.para || '')];
  if (!a) return send(res, 404, { erro: 'Celular não existe' });
  a.ordens.push({ t: Date.now(), tipo: String(b.tipo || ''), dados: b.dados || {} });
  ev(c, String(b.para), 'Ordem: ' + String(b.tipo || ''));
  save();
  send(res, 200, { ok: true });
};
R['GET /cel/estado'] = async (req, res) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  const lista = Object.keys(c.aparelhos).map(id => {
    const a = c.aparelhos[id];
    return { id, nome: a.nome, principal: !!a.principal, parado: !!a.parado, online: Date.now() - a.visto < 45000, visto: a.visto, info: a.info || null };
  });
  send(res, 200, { aparelhos: lista, eventos: c.eventos });
};
R['POST /ref/usar'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  const ref = String(b.ref || '').trim();
  if (!ref) return send(res, 400, { erro: 'Sem referência' });
  c.refs = c.refs || {};
  if (c.refs[ref]) return send(res, 200, { ok: false, por: c.refs[ref].por, entregue: c.refs[ref].entregue });
  c.refs[ref] = { por: String(b.por || ''), t: Date.now() }; if (c.refs[ref].por === 'app') c.refs[ref].entregue = false;
  save();
  send(res, 200, { ok: true });
};
R['POST /cel/nome'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sess\u00e3o' });
  const c = cel(u);
  const novo = String(b.nome || '').trim().slice(0, 40);
  if (!novo) return send(res, 400, { erro: 'Sem nome' });
  const q = String(b.para || '').trim().toLowerCase();
  const ids = Object.keys(c.aparelhos);
  let id = ids.find(i => i === b.para) || ids.find(i => String(c.aparelhos[i].nome || '').toLowerCase() === q);
  if (!id && /^[0-9]+$/.test(q)) id = ids[Number(q) - 1];
  if (!id) return send(res, 404, { erro: 'Celular n\u00e3o encontrado' });
  const antigo = c.aparelhos[id].nome;
  c.aparelhos[id].nome = novo; c.aparelhos[id].nomeFixo = true;
  ev(c, id, 'Nome: ' + antigo + ' -> ' + novo);
  save();
  send(res, 200, { ok: true, id, antigo, nome: novo });
};
R['POST /cel/limpar'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sess\u00e3o' });
  const c = cel(u);
  let n = 0;
  for (const id of Object.keys(c.aparelhos)) { const a = c.aparelhos[id]; n += (a.ordens || []).length; a.ordens = [{ t: Date.now(), tipo: 'limpar', dados: {} }]; }
  save();
  send(res, 200, { ok: true, removidas: n });
};
R['POST /cel/concluido'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  c.concluidos = c.concluidos || [];
  c.partes = c.partes || {}; c.rids = c.rids || [];
  const rid = String(b.rid || '');
  if (rid && c.rids.includes(rid)) return send(res, 200, { ok: true, repetido: true });
  if (rid) { c.rids.push(rid); if (c.rids.length > 300) c.rids.shift(); }
  const ref1 = String(b.ref || '').trim();
  const pt = ref1 ? c.partes[ref1] : null;
  let megasT = b.megas || '', motivoT = b.motivo || '', dispsT = [];
  if (pt) {
    dispsT = (pt.disps || []).slice(); if (b.disp && !dispsT.includes(b.disp)) dispsT.push(b.disp);
    if (b.ok !== false) megasT = (Number(megasT) || 0) + (pt.entregue || 0);
    else { const tot = (pt.entregue || 0) + (Number(b.entregue) || 0); if (tot > 0) motivoT = String(motivoT).replace(/ \(entregue .*?\)/, '') + ' (entregue ' + tot + ' MB no total)'; }
    delete c.partes[ref1];
  }
  c.concluidos.push({ t: Date.now(), ref: b.ref || '', numero: b.numero || '', megas: megasT, disp: b.disp || '', dispNome: String(b.dispNome || ''), disps: dispsT, ok: b.ok !== false, motivo: motivoT, trocarSim: !!b.trocarSim });
  if (c.concluidos.length > 200) c.concluidos.shift(); if (b.ref && b.ok === true) { const r0 = (c.refs || {})[String(b.ref).trim()]; if (r0 && r0.por === 'app') r0.entregue = true; }
  save();
  send(res, 200, { ok: true });
};
R['POST /cel/progresso'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  const ref = String(b.ref || '').trim();
  if (!ref) return send(res, 400, { erro: 'Sem referência' });
  c.progresso = c.progresso || [];
  c.progresso.push({ t: Date.now(), ref, numero: String(b.numero || ''), megas: Number(b.megas) || 0, estado: String(b.estado || ''), parte: Number(b.parte) || 0, entregue: Number(b.entregue) || 0, total: Number(b.total) || 0, falta: Number(b.falta) || 0, disp: String(b.disp || ''), dispNome: String(b.dispNome || '') });
  if (c.progresso.length > 150) c.progresso.shift();
  save();
  send(res, 200, { ok: true });
};
R['GET /bot/progresso'] = async (req, res) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  const lista = c.progresso || [];
  c.progresso = [];
  if (lista.length) save();
  send(res, 200, { lista });
};
R['GET /bot/concluidos'] = async (req, res) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  const lista = c.concluidos || [];
  c.concluidos = [];
  save();
  send(res, 200, { lista });
};
R['POST /cel/remover'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  const id = String(b.id || '');
  if (!c.aparelhos[id] || c.aparelhos[id].principal) return send(res, 400, { erro: 'Não pode remover' });
  delete c.aparelhos[id];
  ev(c, id, 'Celular removido');
  save();
  send(res, 200, { ok: true });
};
const bots = {};
const BT = req => String(req.headers['x-token'] || '').trim().toUpperCase();
R['POST /bot/sync'] = async (req, res, b) => {
  const t = BT(req);
  if (!/^FM-[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(t)) return send(res, 401, { erro: 'Token inválido' });
  const x = bots[t] = bots[t] || { cmds: [] };
  x.est = b.estado || {}; x.t = Date.now();
  const cmds = x.cmds; x.cmds = [];
  try {
    const em = Object.keys(db.pedidos || {}).find((e) => db.pedidos[e] && db.pedidos[e].token === t);
    const uA = em && db.users && db.users[em];
    if (uA && String(uA.tipo || '').toLowerCase() !== 'dono') {
      const pA = db.pedidos[em];
      if (dias(uA) <= 0) { cmds.push({ rota: '/parar', corpo: {} }); if (!pA.pAl) { pA.pAl = true; save(); } }
      else if (pA.pAl) { cmds.push({ rota: '/retomar', corpo: {} }); pA.pAl = false; save(); }
    }
  } catch (e) {}
  send(res, 200, { cmds });
};
R['GET /bot/estado'] = async (req, res) => {
  const x = bots[BT(req)];
  if (!x) return send(res, 404, { erro: 'Bot não ligado' });
  const on = Date.now() - x.t < 20000;
  send(res, 200, Object.assign({}, x.est, { conectado: on && !!x.est.conectado, online: on, agora: Date.now() }));
};
['parar', 'retomar', 'modo', 'numero', 'atraso'].forEach(n => {
  R['POST /bot/' + n] = async (req, res, b) => {
    const x = bots[BT(req)];
    if (!x) return send(res, 404, { erro: 'Bot não ligado' });
    x.cmds.push({ rota: '/' + n, corpo: b });
    x.cmds = x.cmds.slice(-20);
    send(res, 200, Object.assign({ ok: true }, x.est));
  };
});
db.pedidos = db.pedidos || {};
const gerarT = () => { const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const p = () => Array.from({ length: 5 }, () => c[Math.floor(Math.random() * c.length)]).join(''); return 'FM-' + p() + '-' + p(); };
R['POST /bot/pedir'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const n = String(b.numero || '').replace(/\D/g, '');
  if (n.length < 9 || n.length > 13) return send(res, 400, { erro: 'Número inválido' });
  const p = db.pedidos[u.email] = db.pedidos[u.email] || { token: gerarT(), estado: 'pendente' };
  p.numero = n; p.estado = 'pendente'; save();
  send(res, 200, { ok: true, estado: p.estado });
};
R['GET /bot/meu'] = async (req, res) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const p = db.pedidos[u.email];
  if (!p) return send(res, 404, { erro: 'Sem pedido' });
  const x = bots[p.token] || { est: {} };
  const on = !!x.t && Date.now() - x.t < 20000;
  send(res, 200, { estado: p.estado, numero: p.numero, codigo: x.est.codigo || '' });
};
R['GET /bot/pendentes'] = async (req, res) => {
  if (!isGestor(req)) return send(res, 401, { erro: 'Só o dono' });
  const k = tok(req);
  let l = Object.keys(db.pedidos).filter(e => db.pedidos[e].estado === 'pendente');
  if (haGestores()) {
    const max = GESTORES[k];
    if (max === undefined) l = [];            // chave do dono/Render: nao recebe clientes
    else {
      let usados = Object.values(db.pedidos).filter(p => p.gestor === k).length;
      let mudou = false;
      l.forEach(e => {
        const p = db.pedidos[e];
        if (!p.gestor && usados < max) { p.gestor = k; usados++; mudou = true; }
      });
      if (mudou) save();
      l = l.filter(e => db.pedidos[e].gestor === k);
    }
  }
  send(res, 200, { pedidos: l.map(e => ({ email: e, numero: db.pedidos[e].numero, token: db.pedidos[e].token })) });
};
R['POST /bot/criado'] = async (req, res, b) => {
  if (!isGestor(req)) return send(res, 401, { erro: 'Só o dono' });
  const p = db.pedidos[b.email];
  if (!p) return send(res, 404, { erro: 'Sem pedido' });
  if (haGestores() && p.gestor && GESTORES[tok(req)] !== undefined && p.gestor !== tok(req)) return send(res, 403, { erro: 'Pedido de outro gestor' });
  p.estado = 'criado'; save();
  send(res, 200, { ok: true });
};
// ver quantos clientes tem cada gestor (so o dono)
R['GET /bot/gestores'] = async (req, res) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  const out = Object.keys(GESTORES).map(k => ({
    gestor: '…' + k.slice(-4), maximo: GESTORES[k],
    clientes: Object.values(db.pedidos).filter(p => p.gestor === k).length
  }));
  const sem = Object.values(db.pedidos).filter(p => !p.gestor).length;
  send(res, 200, { gestores: out, clientes_sem_gestor: sem });
};
// libertar clientes de um gestor que caiu: {"gestor":"chave"} ou {"email":"x@y.com"}
R['POST /bot/reatribuir'] = async (req, res, b) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  let n = 0;
  Object.keys(db.pedidos).forEach(e => {
    const p = db.pedidos[e];
    if ((b.email && e === b.email) || (b.gestor && p.gestor === b.gestor)) { delete p.gestor; p.estado = 'pendente'; n++; }
  });
  save();
  send(res, 200, { ok: true, reabertos: n });
};

// ATUALIZA_PATCH (versão nova da app)
R['GET /app/versao'] = async (req, res) => {
  let v = { code: 0 };
  try { v = JSON.parse(fs.readFileSync(__dirname + '/versao.json', 'utf8')); } catch (e) {}
  send(res, 200, Object.assign({}, v, { url: 'https://flashmb-server-59mz.onrender.com/app/flashmb.apk' }));
};
R['GET /app/flashmb.apk'] = async (req, res) => {
  const f = __dirname + '/app/flashmb.apk';
  if (!fs.existsSync(f)) return send(res, 404, { erro: 'Sem APK' });
  res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': fs.statSync(f).size });
  fs.createReadStream(f).pipe(res);
};

http.createServer(async (req, res) => {
if (req.method === 'GET' && /^\/r\/[A-Za-z0-9_-]{2,20}/.test(req.url)) return paginaRef(req, res);
const f = R[req.method + ' ' + req.url.split('?')[0]];
  if (!f) return send(res, 404, { erro: 'Não existe' });
  try { await f(req, res, await body(req)); }
  catch (e) { send(res, 500, { erro: 'Erro interno' }); }
}).listen(process.env.PORT || 3000, '0.0.0.0', () => { console.log('FLASH MB servidor na porta 3000'); iniciarNuvem(); });
R['POST /cel/parar'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  const de = c.aparelhos[String(b.de || '')];
  const a = c.aparelhos[String(b.id || '')];
  if (!de || !(de.principal || (de.info && de.info.princ === true))) return send(res, 403, { erro: 'Só o principal' });
  if (!a) return send(res, 404, { erro: 'Celular não existe' });
  if (a.principal) return send(res, 400, { erro: 'Não pode parar o principal' });
  a.parado = !!b.parado;
  ev(c, String(b.id), a.parado ? 'Parado pelo principal' : 'Ligado pelo principal');
  save();
  send(res, 200, { ok: true, parado: a.parado });
};
R['POST /cel/principal'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  const id = String(b.id || '');
  const a = c.aparelhos[id];
  if (!a) return send(res, 404, { erro: 'Celular não ligado' });
  if (b.ligar) {
    Object.keys(c.aparelhos).forEach(k => { c.aparelhos[k].principal = false; });
    a.principal = true; a.parado = false; c.principal = id;
  } else if (c.principal === id) { a.principal = false; c.principal = ''; }
  ev(c, id, b.ligar ? 'Passou a principal' : 'Deixou de ser principal');
  save();
  send(res, 200, { ok: true, principal: c.principal });
};

R['POST /ref/chegou'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { error: 'Sem sessão' });
  const ref = String(b.ref || '').trim();
  if (!ref) return send(res, 400, { error: 'Sem referência' });
  const c = cel(u);
  c.chegou = c.chegou || {};
  c.chegou[ref] = { t: Date.now() };
  save();
  send(res, 200, { ok: true });
};

R['POST /ref/libertar'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { error: 'Sem sess\u00e3o' });
  const c = cel(u);
  const ref = String(b.ref || '').trim();
  const r0 = (c.refs || {})[ref];
  if (r0 && r0.por === 'app' && r0.entregue === false) { delete c.refs[ref]; save(); return send(res, 200, { ok: true, libertada: true }); }
  send(res, 200, { ok: true, libertada: false });
};
R['POST /ref/viu'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { error: 'Sem sessão' });
  const ref = String(b.ref || '').trim();
  const c = cel(u);
  send(res, 200, { chegou: !!(c.chegou && c.chegou[ref]) });
};

// REF_PATCH (partilha e ganha)
const refPremioTxt = () => String(db.refPremio || process.env.REF_PREMIO || '+3 dias grátis');
R['POST /dono/premio'] = async (req, res, b) => {
  if (!isDono(req)) return send(res, 401, { erro: 'Só o dono' });
  db.refPremio = String(b.texto || '').trim().slice(0, 80); save();
  send(res, 200, { ok: true, premio: refPremioTxt() });
};
const escH = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const mascara = e => { const p = String(e || '').split('@'); return p.length === 2 ? p[0].slice(0, 2) + '***@' + p[1] : ''; };
function refDe(u) {
  if (!u.ref) {
    let c;
    do { c = rnd(3).toUpperCase(); } while (Object.values(db.users).some(x => x.ref === c));
    u.ref = c;
    save();
  }
  return u.ref;
}
function paginaRef(req, res) {
  const cod = String(req.url.split('?')[0].split('/')[2] || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20);
  const quem = cod ? Object.values(db.users).find(x => x.ref === cod) : null;
  const base = String(PLANOS.whatsapp || 'https://wa.me/258854128696');
  const msg = quem
    ? 'Olá! Fui convidado por ' + quem.nome + ' (' + mascara(quem.email) + ', código ' + cod + ') e quero o aplicativo FLASH MB.'
    : 'Olá! Quero o aplicativo FLASH MB.';
  const href = escH(base + (base.includes('?') ? '&' : '?') + 'text=' + encodeURIComponent(msg));
  const conv = quem ? '<p>Foste convidado por</p><h2>' + escH(quem.nome) + '</h2>' : '<p>Foste convidado para o aplicativo</p>';
  const html = [
    '<!doctype html><html lang="pt"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>FLASH MB</title>',
    '<style>',
    'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#07122b;color:#fff;font-family:Arial,sans-serif}',
    '.c{width:88%;max-width:380px;background:rgba(255,255,255,.07);border:1px solid #1fd6e6;border-radius:20px;padding:28px 22px;text-align:center}',
    '.l{font-size:15px;letter-spacing:2px;color:#1fd6e6}',
    'h1{margin:10px 0 14px;font-size:26px}',
    'h2{margin:0 0 6px;font-size:28px;color:#1fd6e6}',
    'p{color:#b8c4dc;font-size:15px;line-height:1.5;margin:6px 0}',
    '.b{display:block;margin:22px 0 10px;padding:15px;border-radius:14px;background:linear-gradient(90deg,#1fa855,#25d366);color:#fff;font-weight:bold;font-size:17px;text-decoration:none}',
    '</style></head><body><div class="c">',
    '<div class="l">VASCO TECH &lt;/&gt;</div>',
    '<h1>FLASH MB</h1>',
    conv,
    '<a class="b" href="' + href + '">Pedir o aplicativo no WhatsApp</a>',
    '<p>Vais falar diretamente connosco para receber o aplicativo.</p>',
    '</div></body></html>'
  ].join('');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

// CANCELAR_PATCH
R['POST /cel/cancelar'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const ref = String(b.ref || '').trim();
  const numero = String(b.numero || '').replace(/\D/g, '').slice(-9);
  if (!ref && !numero) return send(res, 400, { erro: 'Diz a referência ou o número' });
  const c = cel(u);
  let tiradas = 0;
  for (const id of Object.keys(c.aparelhos || {})) {
    const a = c.aparelhos[id];
    a.ordens = (a.ordens || []).filter(o => {
      if (['limpar', 'cancelar', 'avisar'].includes(o.tipo)) return true;
      const d = o.dados || {};
      const bate = (ref && String(d.ref || '') === ref) || (numero && String(d.numero || '').replace(/\D/g, '').slice(-9) === numero);
      if (bate) tiradas++;
      return !bate;
    });
    a.ordens.push({ t: Date.now(), tipo: 'cancelar', dados: { ref, numero } });
  }
  if (ref && c.refs && c.refs[ref]) c.refs[ref].cancelado = true;
  ev(c, '', 'Cancelar: ' + (ref || numero));
  save();
  send(res, 200, { ok: true, tiradas });
};

// AVISAR_PATCH
R['POST /cel/avisar'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u);
  const agora = Date.now();
  const on = (a) => a && agora - (a.visto || 0) < 45000 && !a.parado;
  const de = String(b.de || '');
  const todos = Object.keys(c.aparelhos || {}).filter(id => id !== de && on(c.aparelhos[id]));
  const inf = (id) => c.aparelhos[id].info || {};
  const puros = todos.filter(id => inf(id).pag === true && inf(id).transf === false);
  const princ = todos.filter(id => c.principal === id && inf(id).pag !== false);
  const comPag = todos.filter(id => inf(id).pag === true);
  const ids = puros.length ? puros : (princ.length ? princ : comPag);
  if (!ids.length) return send(res, 404, { erro: 'Nenhum outro celular de pagamentos online' });
  const id = ids[0], a = c.aparelhos[id];
  const dados = Object.assign({}, b.dados || {}, { ref: String(b.ref || ''), numero: String(b.numero || ''), msg: String(b.msg || ''), cliente: String(b.cliente || (b.dados && b.dados.cliente) || ''), megas: String(b.megas || (b.dados && b.dados.megas) || ''), hora: String(b.hora || (b.dados && b.dados.hora) || '') });
  a.ordens = a.ordens || [];
  a.ordens.push({ t: agora, tipo: 'avisar', dados });
  ev(c, id, 'Avisar: ' + (dados.ref || dados.numero));
  save();
  send(res, 200, { ok: true, para: id, nome: a.nome || id });
};

// REPASSAR_PATCH (transferência parcial entre celulares)
R['POST /cel/repassar'] = async (req, res, b) => {
  const u = user(req);
  if (!u) return send(res, 401, { erro: 'Sem sessão' });
  const c = cel(u); const agora = Date.now();
  const ref = String(b.ref || '').trim(), de = String(b.de || '');
  const numero = String(b.numero || '').replace(/\D/g, '').slice(-9);
  const rest = Math.max(0, Number(b.megas) || 0);
  if (!ref || !numero || !rest) return send(res, 400, { erro: 'Dados incompletos' });
  c.partes = c.partes || {};
  const pt = c.partes[ref] || { entregue: 0, tentados: [], disps: [] };
  const mbs = (a) => Math.max(0, Number(a.info && a.info.mb0) || 0) + Math.max(0, Number(a.info && a.info.mb1) || 0);
  const tent = pt.tentados.concat(de ? [de] : []);
  const cand = Object.entries(c.aparelhos || {}).filter(([id, a]) => !tent.includes(id) && agora - (a.visto || 0) < 45000 && !a.parado && !(a.info && (a.info.f_acc === false || a.info.transf === false)) && mbs(a) > 0);
  if (!cand.length) return send(res, 404, { erro: 'Nenhum outro celular com megas' });
  cand.sort((x, y) => mbs(y[1]) - mbs(x[1]));
  const [id, a] = cand[0];
  pt.tentados = tent; pt.entregue = (pt.entregue || 0) + Math.max(0, Number(b.entregue) || 0);
  if (de && !pt.disps.includes(de)) pt.disps.push(de);
  c.partes[ref] = pt;
  a.ordens = a.ordens || [];
  a.ordens.push({ t: agora, tipo: 'transferir', dados: { megas: String(rest), numero, cliente: String(b.cliente || ''), ref } });
  ev(c, id, 'Repassado: ' + rest + ' MB para ' + numero);
  save();
  send(res, 200, { ok: true, para: id, nome: a.nome || id });
};
