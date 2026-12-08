// API das contas do moksha.com.br: cadastro, login, personagem e progresso.
// Roda atrás do nginx (só escuta em 127.0.0.1). Configuração em variáveis de
// ambiente (ver moksha-api.env.exemplo).
"use strict";

const http = require("node:http");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { Pool } = require("pg");

const PORT = Number(process.env.PORT || 3310);
const SITE = (process.env.SITE_URL || "https://moksha.com.br").replace(/\/$/, "");
const COOKIE = "moksha_sess";
const SESSION_DAYS = 30;
const RESET_MINUTES = 60;
const MAX_BODY = 512 * 1024;

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
const scrypt = promisify(crypto.scrypt);

// --- senhas e tokens ----------------------------------------------------------------

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw.normalize("NFKC"), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}

async function checkPassword(pw, stored) {
  const [kind, salt, hash] = String(stored).split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64");
  const got = await scrypt(pw.normalize("NFKC"), Buffer.from(salt, "base64"), want.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(want, got);
}

// quem não existe também paga o custo do scrypt: o tempo de resposta não entrega quais e-mails têm conta
let DUMMY_HASH = null;
hashPassword("senha-que-ninguem-usa").then(h => { DUMMY_HASH = h; });

const newToken = () => crypto.randomBytes(32).toString("base64url");
const sha256 = s => crypto.createHash("sha256").update(s).digest("hex");

// --- limite de tentativas (memória; reinicia com o serviço, e tudo bem) ----------------

const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  let h = hits.get(key);
  if (!h || h.reset < now) h = { n: 0, reset: now + windowMs };
  h.n++;
  hits.set(key, h);
  return h.n > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, h] of hits) if (h.reset < now) hits.delete(k);
}, 60_000).unref();

// --- validação ---------------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// letras (com acento do português), números, espaço e hífen: é o que a fonte do jogo desenha
const NAME_RE = /^[A-Za-z0-9ÁÀÂÃÉÊÍÓÔÕÚÜÇáàâãéêíóôõúüç](?:[A-Za-z0-9ÁÀÂÃÉÊÍÓÔÕÚÜÇáàâãéêíóôõúüç -]*[A-Za-z0-9ÁÀÂÃÉÊÍÓÔÕÚÜÇáàâãéêíóôõúüç])?$/;

function cleanEmail(v) {
  const e = String(v || "").trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null;
}

// usuário para entrar: 3 a 20 letras sem acento, números, ponto, hífen ou sublinhado
const USER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,18}[A-Za-z0-9]$/;
function cleanUsername(v) {
  const u = String(v || "").trim();
  return USER_RE.test(u) ? u : null;
}

// quem entra digita o e-mail ou o usuário: com @ é e-mail
async function findAccount(login) {
  const l = String(login || "").trim();
  if (!l || l.length > 254) return null;
  const email = l.includes("@") ? cleanEmail(l) : null;
  if (l.includes("@") && !email) return null;
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.pass_hash, c.name FROM users u LEFT JOIN characters c ON c.user_id = u.id
      WHERE ${email ? "u.email = $1" : "lower(u.username) = lower($1)"}`, [email || l]);
  return rows[0] || null;
}

function passwordProblem(pw) {
  if (typeof pw !== "string" || pw.length < 8) return "senha_curta";
  if (pw.length > 200) return "senha_longa";
  return null;
}

function cleanName(v) {
  const n = String(v || "").normalize("NFC").replace(/\s+/g, " ").trim();
  if (n.length < 3 || n.length > 16 || !NAME_RE.test(n)) return null;
  return n;
}

// --- HTTP --------------------------------------------------------------------------

function send(res, status, body, headers = {}) {
  const data = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(data);
}

const fail = (res, status, code) => send(res, status, { erro: code });

// o corpo como veio (o webhook do Stripe assina os bytes exatos)
function readRaw(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", c => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("grande"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const raw = await readRaw(req);
  try { return raw ? JSON.parse(raw) : {}; }
  catch { throw Object.assign(new Error("json"), { status: 400 }); }
}

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionCookie(token, maxAgeSec) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

const ip = req => String(req.headers["x-real-ip"] || req.socket.remoteAddress || "");

// Pedidos que mudam algo precisam vir em JSON e do próprio site: um formulário
// de outro site não consegue mandar JSON sem pedir licença ao navegador antes.
function sameSiteWrite(req) {
  if (!String(req.headers["content-type"] || "").startsWith("application/json")) return false;
  const origin = req.headers.origin;
  // o nginx manda www para o endereço sem www, mas uma aba antiga ainda pode estar no www
  return !origin || origin === SITE || origin === SITE.replace("://", "://www.");
}

// "Chrome · Windows": guardamos só isto, não o texto inteiro que o navegador manda
function deviceName(ua) {
  const t = String(ua || "");
  const app = /Godot/i.test(t) ? "MOKSHA" : /Edg\//.test(t) ? "Edge" : /OPR\//.test(t) ? "Opera" : /SamsungBrowser/.test(t) ? "Samsung Internet"
    : /Firefox|FxiOS/.test(t) ? "Firefox" : /Chrome|CriOS/.test(t) ? "Chrome" : /Safari/.test(t) ? "Safari" : "";
  const os = /Android/.test(t) ? "Android" : /iPhone|iPad/.test(t) ? "iOS" : /Windows/.test(t) ? "Windows" : /Mac OS/.test(t) ? "macOS" : /Linux|X11/.test(t) ? "Linux" : "";
  return [app, os].filter(Boolean).join(" · ");
}

async function currentUser(req) {
  const token = cookies(req)[COOKIE];
  if (!token || token.length > 100) return null;
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.username, c.name, s.pid, s.seen_at < now() - interval '10 minutes' AS stale
       FROM sessions s JOIN users u ON u.id = s.user_id
       LEFT JOIN characters c ON c.user_id = u.id
      WHERE s.token_hash = $1 AND s.expires_at > now()`, [sha256(token)]);
  // "visto por último" com folga de 10 minutos: não grava a cada pedido
  if (rows[0] && rows[0].stale) pool.query(`UPDATE sessions SET seen_at = now() WHERE pid = $1`, [rows[0].pid]).catch(() => {});
  return rows[0] || null;
}

async function startSession(req, res, userId, status, body) {
  const token = newToken();
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at, agent) VALUES ($1, $2, now() + make_interval(days => $3), $4)`,
    [sha256(token), userId, SESSION_DAYS, deviceName(req.headers["user-agent"])]);
  send(res, status, body, { "Set-Cookie": sessionCookie(token, SESSION_DAYS * 86400) });
}

// --- e-mail -------------------------------------------------------------------------

let mailer = null;
if (process.env.SMTP_HOST) {
  mailer = require("nodemailer").createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT) === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
}

async function sendMail(to, subject, text) {
  await mailer.sendMail({ from: process.env.MAIL_FROM || "MOKSHA <nao-responda@moksha.com.br>", to, subject, text });
}

async function sendReset(email, link) {
  if (!mailer) {
    // sem SMTP configurado o link só aparece no log (journalctl -u moksha-api)
    console.log(`[redefinir senha] SMTP não configurado. Link para ${email}: ${link}`);
    return;
  }
  await sendMail(email, "MOKSHA: redefinir sua senha",
    `Alguém (talvez você) pediu para redefinir a senha da sua conta no MOKSHA.\n\n` +
    `Para criar uma senha nova, abra este link em até ${RESET_MINUTES} minutos:\n${link}\n\n` +
    `Se não foi você, ignore este e-mail: sua senha continua a mesma.`);
}

// --- rotas --------------------------------------------------------------------------

const routes = {
  // o nginx pergunta isto antes de entregar qualquer arquivo de /jogar/
  "GET /api/gate": async (req, res) => {
    const u = await currentUser(req);
    res.writeHead(u && u.name ? 204 : 401, { "Cache-Control": "no-store" });
    res.end();
  },

  "GET /api/me": async (req, res) => {
    const u = await currentUser(req);
    if (!u) return send(res, 200, { logado: false });
    send(res, 200, { logado: true, email: u.email, usuario: u.username || null, nome: u.name || null });
  },

  "POST /api/cadastro": async (req, res) => {
    const b = await readJson(req);
    if (limited("cad:" + ip(req), 10, 60 * 60_000)) return fail(res, 429, "muitas_tentativas");
    const email = cleanEmail(b.email);
    if (!email) return fail(res, 400, "email_invalido");
    const username = cleanUsername(b.usuario);
    if (!username) return fail(res, 400, "usuario_invalido");
    const p = passwordProblem(b.senha);
    if (p) return fail(res, 400, p);
    const hash = await hashPassword(b.senha);
    let rows;
    try {
      ({ rows } = await pool.query(
        `INSERT INTO users (email, username, pass_hash) VALUES ($1, $2, $3) RETURNING id`, [email, username, hash]));
    } catch (e) {
      if (e.code === "23505") return fail(res, 409, String(e.constraint).includes("username") ? "usuario_em_uso" : "email_em_uso");
      throw e;
    }
    await startSession(req, res, rows[0].id, 201, { ok: true, nome: null });
  },

  "POST /api/entrar": async (req, res) => {
    const b = await readJson(req);
    const login = String(b.login || b.email || "").trim().toLowerCase();
    if (limited("ent:" + ip(req), 30, 15 * 60_000) || (login && limited("ent:" + login, 10, 15 * 60_000)))
      return fail(res, 429, "muitas_tentativas");
    const u = await findAccount(login);
    const ok = await checkPassword(String(b.senha || ""), u ? u.pass_hash : DUMMY_HASH);
    if (!u || !ok) return fail(res, 401, "login_invalido");
    await startSession(req, res, u.id, 200, { ok: true, nome: u.name || null });
  },

  "POST /api/sair": async (req, res) => {
    const token = cookies(req)[COOKIE];
    if (token) await pool.query(`DELETE FROM sessions WHERE token_hash = $1`, [sha256(token)]);
    send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie("", 0) });
  },

  "POST /api/personagem": async (req, res) => {
    const u = await currentUser(req);
    if (!u) return fail(res, 401, "sem_sessao");
    if (u.name) return fail(res, 409, "ja_tem_personagem");
    const b = await readJson(req);
    const name = cleanName(b.nome);
    if (!name) return fail(res, 400, "nome_invalido");
    try {
      await pool.query(`INSERT INTO characters (user_id, name) VALUES ($1, $2)`, [u.id, name]);
    } catch (e) {
      if (e.code === "23505") return fail(res, 409, e.constraint === "characters_pkey" ? "ja_tem_personagem" : "nome_em_uso");
      throw e;
    }
    send(res, 201, { ok: true, nome: name });
  },

  "GET /api/save": async (req, res) => {
    const u = await currentUser(req);
    if (!u) return fail(res, 401, "sem_sessao");
    if (!u.name) return fail(res, 403, "sem_personagem");
    const { rows } = await pool.query(`SELECT data, rev FROM saves WHERE user_id = $1`, [u.id]);
    // cada abertura do jogo fica anotada (só a hora): mede quem volta e os primeiros minutos
    pool.query(`INSERT INTO openings (user_id) VALUES ($1)`, [u.id]).catch(() => {});
    // compras: aparências da loja. Vêm sempre daqui (o save do jogador não decide o que ele comprou).
    send(res, 200, { nome: u.name, data: rows[0] ? rows[0].data : null, rev: rows[0] ? Number(rows[0].rev) : 0,
      compras: await ownedSkins(u.id) });
  },

  "PUT /api/save": async (req, res) => {
    const u = await currentUser(req);
    if (!u) return fail(res, 401, "sem_sessao");
    if (!u.name) return fail(res, 403, "sem_personagem");
    const b = await readJson(req);
    const rev = Number(b.rev);
    if (!b.data || typeof b.data !== "object" || Array.isArray(b.data) || !Number.isSafeInteger(rev) || rev < 1)
      return fail(res, 400, "save_invalido");
    // os salvamentos podem chegar fora de ordem: só fica o mais novo
    const { rowCount } = await pool.query(
      `INSERT INTO saves (user_id, data, rev, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, rev = EXCLUDED.rev, updated_at = now()
       WHERE saves.rev < EXCLUDED.rev`, [u.id, b.data, rev]);
    send(res, 200, { ok: true, gravado: rowCount > 0 });
  },

  "POST /api/esqueci": async (req, res) => {
    const b = await readJson(req);
    const login = String(b.login || b.email || "").trim().toLowerCase();
    if (limited("esq:" + ip(req), 5, 60 * 60_000)) return fail(res, 429, "muitas_tentativas");
    // a resposta é a mesma com ou sem conta: não dá para descobrir quem é cadastrado
    send(res, 200, { ok: true });
    if (!login || limited("esq:" + login, 3, 60 * 60_000)) return;
    const acc = await findAccount(login);
    if (!acc) return;
    const token = newToken();
    await pool.query(
      `INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))`,
      [sha256(token), acc.id, RESET_MINUTES]);
    await sendReset(acc.email, `${SITE}/conta.html#redefinir=${token}`).catch(e => console.error("e-mail falhou:", e.message));
  },

  "POST /api/redefinir": async (req, res) => {
    const b = await readJson(req);
    if (limited("red:" + ip(req), 10, 60 * 60_000)) return fail(res, 429, "muitas_tentativas");
    const p = passwordProblem(b.senha);
    if (p) return fail(res, 400, p);
    const { rows } = await pool.query(
      `UPDATE password_resets SET used_at = now()
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`, [sha256(String(b.token || ""))]);
    if (!rows[0]) return fail(res, 400, "link_expirado");
    const uid = rows[0].user_id;
    await pool.query(`UPDATE users SET pass_hash = $1 WHERE id = $2`, [await hashPassword(b.senha), uid]);
    // senha nova derruba as sessões abertas em outros lugares
    await pool.query(`DELETE FROM sessions WHERE user_id = $1`, [uid]);
    const { rows: c } = await pool.query(`SELECT name FROM characters WHERE user_id = $1`, [uid]);
    await startSession(req, res, uid, 200, { ok: true, nome: c[0] ? c[0].name : null });
  },
};

// --- nome livre? (a página de conta pergunta enquanto a pessoa digita) -----------------
// Só usuário e nome de personagem: o nome do personagem já é público (ranking, perfil).
// E-mail não, para ninguém descobrir quem tem conta (ele é conferido só ao cadastrar).
routes["GET /api/disponivel"] = async (req, res) => {
  if (limited("disp:" + ip(req), 120, 10 * 60_000)) return fail(res, 429, "muitas_tentativas");
  const q = new URL(req.url, "http://x").searchParams;
  if (q.has("usuario")) {
    const u = cleanUsername(q.get("usuario"));
    if (!u) return send(res, 200, { livre: false, erro: "usuario_invalido" });
    const { rowCount } = await pool.query(`SELECT 1 FROM users WHERE lower(username) = lower($1)`, [u]);
    return send(res, 200, rowCount ? { livre: false, erro: "usuario_em_uso" } : { livre: true });
  }
  if (q.has("nome")) {
    const n = cleanName(q.get("nome"));
    if (!n) return send(res, 200, { livre: false, erro: "nome_invalido" });
    const { rowCount } = await pool.query(`SELECT 1 FROM characters WHERE lower(name) = lower($1)`, [n]);
    return send(res, 200, rowCount ? { livre: false, erro: "nome_em_uso" } : { livre: true });
  }
  fail(res, 400, "pedido_invalido");
};

// --- conta: trocar senha e excluir ---------------------------------------------------

routes["POST /api/trocar-senha"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u) return fail(res, 401, "sem_sessao");
  const b = await readJson(req);
  if (limited("troca:" + u.id, 10, 60 * 60_000)) return fail(res, 429, "muitas_tentativas");
  const p = passwordProblem(b.nova);
  if (p) return fail(res, 400, p);
  const { rows } = await pool.query(`SELECT pass_hash FROM users WHERE id = $1`, [u.id]);
  if (!(await checkPassword(String(b.atual || ""), rows[0].pass_hash))) return fail(res, 401, "senha_atual_errada");
  await pool.query(`UPDATE users SET pass_hash = $1 WHERE id = $2`, [await hashPassword(b.nova), u.id]);
  // as outras sessões caem; esta continua
  const token = cookies(req)[COOKIE];
  await pool.query(`DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2`, [u.id, sha256(token)]);
  send(res, 200, { ok: true });
};

// tudo o que a página de conta mostra, de uma vez
routes["GET /api/conta"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u) return fail(res, 401, "sem_sessao");
  const [acc, sess, compras, troca] = await Promise.all([
    pool.query(`SELECT u.created_at AS desde, s.updated_at AS salvo_em, s.data->>'skin' AS aparencia, (s.data->>'runs')::int AS partidas,
        (s.data->>'wins')::int AS vitorias, (s.data->>'best_wave')::int AS melhor_wave, (s.data->'stats'->>'time')::float AS tempo_jogado
        FROM users u LEFT JOIN saves s ON s.user_id = u.id WHERE u.id = $1`, [u.id]),
    pool.query(`SELECT pid, agent, created_at, seen_at FROM sessions WHERE user_id = $1 AND expires_at > now() ORDER BY seen_at DESC LIMIT 30`, [u.id]),
    orders(u.id),
    pool.query(`SELECT email FROM email_changes WHERE user_id = $1 AND used_at IS NULL AND expires_at > now() ORDER BY expires_at DESC LIMIT 1`, [u.id]),
  ]);
  send(res, 200, {
    email: u.email, usuario: u.username || null, nome: u.name || null, ...acc.rows[0],
    admin: ADMINS.includes(u.email), email_ativo: Boolean(mailer), email_novo: troca.rows[0] ? troca.rows[0].email : null,
    sessoes: sess.rows.map(s => ({ id: Number(s.pid), aparelho: s.agent, desde: s.created_at, visto: s.seen_at, atual: s.pid === u.pid })),
    compras, tem: (await ownedSkins(u.id)).length,
  });
};

// mudar usuário ou e-mail pede a senha: quem achou o computador aberto não leva a conta
async function confirmPassword(req, res, u, senha) {
  if (limited("conf:" + u.id, 10, 60 * 60_000)) { fail(res, 429, "muitas_tentativas"); return false; }
  const { rows } = await pool.query(`SELECT pass_hash FROM users WHERE id = $1`, [u.id]);
  if (rows[0] && await checkPassword(String(senha || ""), rows[0].pass_hash)) return true;
  fail(res, 401, "senha_atual_errada");
  return false;
}

routes["POST /api/conta/usuario"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u) return fail(res, 401, "sem_sessao");
  const b = await readJson(req);
  const username = cleanUsername(b.usuario);
  if (!username) return fail(res, 400, "usuario_invalido");
  if (!(await confirmPassword(req, res, u, b.senha))) return;
  try { await pool.query(`UPDATE users SET username = $1 WHERE id = $2`, [username, u.id]); }
  catch (e) { if (e.code === "23505") return fail(res, 409, "usuario_em_uso"); throw e; }
  send(res, 200, { ok: true, usuario: username });
};

routes["POST /api/conta/email"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u) return fail(res, 401, "sem_sessao");
  if (!mailer) return fail(res, 503, "email_indisponivel");
  const b = await readJson(req);
  const email = cleanEmail(b.email);
  if (!email || email === u.email) return fail(res, 400, "email_invalido");
  if (!(await confirmPassword(req, res, u, b.senha))) return;
  if (limited("mail:" + u.id, 5, 60 * 60_000)) return fail(res, 429, "muitas_tentativas");
  const { rowCount } = await pool.query(`SELECT 1 FROM users WHERE email = $1`, [email]);
  if (rowCount) return fail(res, 409, "email_em_uso");
  const token = newToken();
  // só o último link vale
  await pool.query(`DELETE FROM email_changes WHERE user_id = $1`, [u.id]);
  await pool.query(`INSERT INTO email_changes (token_hash, user_id, email, expires_at) VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
    [sha256(token), u.id, email, RESET_MINUTES]);
  try {
    await sendMail(email, "MOKSHA: confirme seu e-mail novo",
      `A conta ${u.username || u.name || ""} do MOKSHA pediu para usar este e-mail.\n\n` +
      `Para confirmar, abra este link em até ${RESET_MINUTES} minutos:\n${SITE}/conta.html#email=${token}\n\n` +
      `Se não foi você, ignore este e-mail: nada muda.`);
  } catch (e) {
    console.error("e-mail falhou:", e.message);
    await pool.query(`DELETE FROM email_changes WHERE user_id = $1`, [u.id]);
    return fail(res, 502, "email_falhou");
  }
  send(res, 200, { ok: true, email_novo: email });
};

routes["POST /api/conta/email/confirmar"] = async (req, res) => {
  const b = await readJson(req);
  if (limited("mailc:" + ip(req), 20, 60 * 60_000)) return fail(res, 429, "muitas_tentativas");
  const { rows } = await pool.query(
    `UPDATE email_changes SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
      RETURNING user_id, email, (SELECT email FROM users WHERE id = user_id) AS antigo`, [sha256(String(b.token || ""))]);
  if (!rows[0]) return fail(res, 400, "link_expirado");
  try { await pool.query(`UPDATE users SET email = $1 WHERE id = $2`, [rows[0].email, rows[0].user_id]); }
  catch (e) { if (e.code === "23505") return fail(res, 409, "email_em_uso"); throw e; }
  // links de senha mandados para o endereço antigo deixam de valer
  await pool.query(`DELETE FROM password_resets WHERE user_id = $1`, [rows[0].user_id]);
  send(res, 200, { ok: true, email: rows[0].email });
  if (mailer) sendMail(rows[0].antigo, "MOKSHA: o e-mail da sua conta mudou",
    `O e-mail da sua conta no MOKSHA foi trocado e este endereço não serve mais para entrar.\n\n` +
    `Se não foi você, alguém entrou na sua conta: avise em github.com/MrRobotS0/Roguevania/issues (sem colocar dados pessoais lá).`).catch(e => console.error("e-mail falhou:", e.message));
};

// sai de um aparelho (id) ou de todos os outros (sem id); o atual continua
routes["POST /api/conta/desconectar"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u) return fail(res, 401, "sem_sessao");
  const b = await readJson(req);
  if (b.id !== undefined && !Number.isSafeInteger(b.id)) return fail(res, 400, "pedido_invalido");
  const { rowCount } = await pool.query(`DELETE FROM sessions WHERE user_id = $1 AND pid <> $2 AND ($3::bigint IS NULL OR pid = $3)`,
    [u.id, u.pid, b.id === undefined ? null : b.id]);
  send(res, 200, { ok: true, encerradas: rowCount });
};

// LGPD: cópia de tudo o que guardamos da conta (menos senha e tokens)
routes["GET /api/conta/dados"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u) return fail(res, 401, "sem_sessao");
  if (limited("dados:" + u.id, 10, 60 * 60_000)) return fail(res, 429, "muitas_tentativas");
  const all = async sql => (await pool.query(sql, [u.id])).rows;
  const [conta] = await all(`SELECT u.email, u.username AS usuario, u.created_at AS criada_em, c.name AS personagem, c.created_at AS personagem_criado_em
      FROM users u LEFT JOIN characters c ON c.user_id = u.id WHERE u.id = $1`);
  const [progresso] = await all(`SELECT data AS dados, updated_at AS salvo_em FROM saves WHERE user_id = $1`);
  const corpo = {
    gerado_em: new Date().toISOString(), conta, progresso: progresso || null, compras: await orders(u.id),
    partidas: await all(`SELECT created_at AS em, data AS resumo FROM runs WHERE user_id = $1 ORDER BY id`),
    aberturas_do_jogo: (await all(`SELECT at FROM openings WHERE user_id = $1 ORDER BY id`)).map(r => r.at),
    mensagens: await all(`SELECT created_at AS em, kind AS tipo, text AS texto, info FROM feedback WHERE user_id = $1 ORDER BY id`),
    aparelhos: await all(`SELECT agent AS aparelho, created_at AS desde, seen_at AS visto FROM sessions WHERE user_id = $1 ORDER BY pid`),
  };
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "Content-Disposition": 'attachment; filename="moksha-meus-dados.json"' });
  res.end(JSON.stringify(corpo, null, 2));
};

// LGPD: apaga conta, personagem, saves, partidas e sessões (ON DELETE CASCADE)
routes["POST /api/excluir-conta"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u) return fail(res, 401, "sem_sessao");
  const b = await readJson(req);
  if (limited("exc:" + u.id, 5, 60 * 60_000)) return fail(res, 429, "muitas_tentativas");
  const { rows } = await pool.query(`SELECT pass_hash FROM users WHERE id = $1`, [u.id]);
  if (!(await checkPassword(String(b.senha || ""), rows[0].pass_hash))) return fail(res, 401, "senha_atual_errada");
  // o pedido fica (registro financeiro), mas sem o texto que a pessoa escreveu
  await pool.query(`UPDATE purchases SET refund_reason = NULL WHERE user_id = $1`, [u.id]);
  await pool.query(`DELETE FROM users WHERE id = $1`, [u.id]);
  console.log(`[conta excluída] id ${u.id}`);
  send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie("", 0) });
};

// --- telemetria: um resumo por partida ------------------------------------------------

routes["POST /api/partida"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u || !u.name) return fail(res, 401, "sem_sessao");
  if (limited("part:" + u.id, 120, 60 * 60_000)) return fail(res, 429, "muitas_tentativas");
  const b = await readJson(req);
  if (!b || typeof b !== "object" || Array.isArray(b) || JSON.stringify(b).length > 8000) return fail(res, 400, "pedido_invalido");
  await pool.query(`INSERT INTO runs (user_id, data) VALUES ($1, $2)`, [u.id, b]);
  send(res, 201, { ok: true });
};

// --- ranking (vem dos saves: o jogo já guarda o melhor de cada desafio) -----------------

const RANK_LIMIT = 50;
routes["GET /api/ranking"] = async (req, res) => {
  const q = new URL(req.url, "http://x").searchParams;
  const tipo = q.get("tipo");
  let rows;
  if (tipo === "ondas") {
    ({ rows } = await pool.query(
      `SELECT c.name AS nome, (s.data->>'best_wave')::int AS wave
         FROM saves s JOIN characters c USING (user_id)
        WHERE (s.data->>'best_wave')::int > 0
        ORDER BY wave DESC, s.updated_at ASC LIMIT ${RANK_LIMIT}`));
  } else if (tipo === "dia" || tipo === "semana") {
    const chave = String(q.get("chave") || "");
    if (!(tipo === "dia" ? /^\d{4}-\d{2}-\d{2}$/ : /^S\d{3,6}$/).test(chave)) return fail(res, 400, "chave_invalida");
    const campo = tipo === "dia" ? "daily" : "weekly";
    // quem venceu vem primeiro (menor tempo); depois quem foi mais fundo
    ({ rows } = await pool.query(
      `SELECT c.name AS nome,
              NULLIF((s.data->'${campo}'->$1->>'best_time')::float, 0) AS tempo,
              (s.data->'${campo}'->$1->>'best_depth')::int AS andares,
              (s.data->'${campo}'->$1->>'tries')::int AS tentativas
         FROM saves s JOIN characters c USING (user_id)
        WHERE s.data->'${campo}' ? $1
        ORDER BY tempo ASC NULLS LAST, andares DESC, tentativas ASC LIMIT ${RANK_LIMIT}`, [chave]));
  } else {
    return fail(res, 400, "tipo_invalido");
  }
  send(res, 200, { tipo, linhas: rows });
};

// --- perfil público do personagem ----------------------------------------------------

routes["GET /api/perfil"] = async (req, res) => {
  const nome = String(new URL(req.url, "http://x").searchParams.get("nome") || "").normalize("NFC").trim();
  if (!nome || nome.length > 16) return fail(res, 404, "nao_encontrado");
  const { rows } = await pool.query(
    `SELECT c.name, c.created_at, s.data FROM characters c LEFT JOIN saves s USING (user_id) WHERE lower(c.name) = lower($1)`, [nome]);
  if (!rows[0]) return fail(res, 404, "nao_encontrado");
  const d = rows[0].data || {};
  const st = d.stats || {};
  const sum = o => Object.values(o || {}).reduce((a, v) => a + Number(v || 0), 0);
  send(res, 200, {
    nome: rows[0].name,
    desde: rows[0].created_at,
    partidas: Number(d.runs || 0), vitorias: Number(d.wins || 0), mortes: Number(d.deaths || 0),
    abates: sum(st.kills_by), andar_mais_fundo: Number(st.deepest || 0), tempo_jogado: Number(st.time || 0),
    melhor_tempo: Number(d.best_time || 0), melhor_wave: Number(d.best_wave || 0),
    brasas: Number(d.heat || 0), ciclo: Number(d.plus || 0), desperto: Boolean(d.awake),
    conquistas: Array.isArray(d.feats) ? d.feats : [],
    aparencia: d.skin || "andarilho",
    guardioes: Object.keys(st.kills_by || {}),
  });
};

// --- feedback e bugs (do jogo e do site) ---------------------------------------------

routes["POST /api/feedback"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u) return fail(res, 401, "sem_sessao");
  if (limited("fb:" + u.id, 10, 60 * 60_000)) return fail(res, 429, "muitas_tentativas");
  const b = await readJson(req);
  const tipo = ["bug", "ideia", "outro"].includes(b.tipo) ? b.tipo : "outro";
  const texto = String(b.texto || "").trim().slice(0, 4000);
  if (texto.length < 5) return fail(res, 400, "texto_curto");
  const info = String(b.info || "").slice(0, 500);
  await pool.query(`INSERT INTO feedback (user_id, kind, text, info) VALUES ($1, $2, $3, $4)`, [u.id, tipo, texto, info]);
  send(res, 201, { ok: true });
  discord(`**${tipo.toUpperCase()}** de **${u.name || u.email}**\n${texto}`);
};

function discord(content) {
  if (!process.env.DISCORD_WEBHOOK) return;
  fetch(process.env.DISCORD_WEBHOOK, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: content.slice(0, 1900), allowed_mentions: { parse: [] } }) }).catch(e => console.error("discord:", e.message));
}

// --- painel do dono (e-mails em ADMIN_EMAILS) -----------------------------------------

const ADMINS = String(process.env.ADMIN_EMAILS || "").toLowerCase().split(",").map(s => s.trim()).filter(Boolean);
routes["GET /api/admin/resumo"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u || !ADMINS.includes(u.email)) return fail(res, 403, "proibido");
  const one = async (sql, args = []) => (await pool.query(sql, args)).rows;
  const [contas] = await one(`SELECT
      (SELECT count(*) FROM users)::int AS contas,
      (SELECT count(*) FROM characters)::int AS personagens,
      (SELECT count(*) FROM users WHERE created_at > now() - interval '1 day')::int AS contas_24h,
      (SELECT count(*) FROM users WHERE created_at > now() - interval '7 days')::int AS contas_7d,
      (SELECT count(DISTINCT user_id) FROM openings WHERE at > now() - interval '1 day')::int AS jogaram_24h,
      (SELECT count(DISTINCT user_id) FROM openings WHERE at > now() - interval '7 days')::int AS jogaram_7d,
      (SELECT count(*) FROM runs)::int AS partidas,
      (SELECT count(*) FROM runs WHERE created_at > now() - interval '1 day')::int AS partidas_24h`);
  const onde = await one(`SELECT data->>'onde' AS onde, count(*)::int AS mortes FROM runs
      WHERE NOT (data->>'venceu')::boolean AND created_at > now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC LIMIT 15`);
  const quem = await one(`SELECT data->>'morto_por' AS quem, count(*)::int AS mortes FROM runs
      WHERE coalesce(data->>'morto_por', '') <> '' AND created_at > now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC LIMIT 15`);
  const andares = await one(`SELECT (data->>'andares')::int AS andares, count(*)::int AS partidas FROM runs
      WHERE data->>'modo' = 'normal' AND created_at > now() - interval '30 days' GROUP BY 1 ORDER BY 1`);
  // primeiros minutos: quanto tempo da primeira abertura até a primeira partida terminada, e quem nunca terminou uma
  const [inicio] = await one(`WITH f AS (
        SELECT u.id, (SELECT min(at) FROM openings o WHERE o.user_id = u.id) AS abriu,
               (SELECT min(created_at) FROM runs r WHERE r.user_id = u.id) AS jogou
          FROM users u JOIN characters c ON c.user_id = u.id)
      SELECT count(*) FILTER (WHERE abriu IS NOT NULL)::int AS abriram_o_jogo,
             count(*) FILTER (WHERE abriu IS NOT NULL AND jogou IS NULL)::int AS nunca_terminaram_partida,
             round(extract(epoch FROM percentile_cont(0.5) WITHIN GROUP (ORDER BY jogou - abriu)) / 60)::int AS minutos_ate_1a_partida
        FROM f`);
  const fb = await one(`SELECT f.id, f.kind AS tipo, f.text AS texto, f.info, f.created_at AS em, c.name AS nome
      FROM feedback f LEFT JOIN characters c USING (user_id) ORDER BY f.id DESC LIMIT 50`);
  send(res, 200, { contas, mortes_por_andar: onde, quem_mais_mata: quem, andares_alcancados: andares, primeiros_minutos: inicio, feedback: fb });
};

// --- loja: aparências (só visual) pagas com Pix ou cartão pelo Mercado Pago ------------
// O preço vale o que está AQUI, nunca o que o navegador manda. Sem MP_ACCESS_TOKEN
// a vitrine aparece, mas o botão de comprar avisa que ainda não abriu.
// Fluxo: POST /api/loja/comprar cria o pedido e a preferência do Checkout Pro →
// o jogador paga no Mercado Pago → o webhook avisa → buscamos o pagamento na API
// deles (a fonte da verdade) e marcamos o pedido como aprovado (ou estornado).

// tipo: "pacote" | "conjunto" | "manto" | "lamina" | "rastro" | "filtro". conteudo: ids que o jogo entende
// (aparências em content/skins, efeitos em scripts/combat/cosmetics.gd).
const MANTOS = {
  casa_oram: ["Estandarte de Oram", "Banner of Oram"], casa_kael: ["Estandarte de Kael", "Banner of Kael"],
  cinza_sagrada: ["Cinza Sagrada", "Sacred Ash"], ouro_imperador: ["Ouro do Imperador", "Emperor's Gold"],
  fulgurante: ["Fulgurante", "Fulgurite"], ultima_pagina: ["A Última Página", "The Last Page"],
  abissal: ["Abissal", "Abyssal"], coral_morto: ["Coral Morto", "Dead Coral"], voz_do_fundo: ["Voz do Fundo", "Voice from Below"],
  constelacao: ["Constelação", "Constellation"], aurora: ["Aurora", "Aurora"], sol_negro: ["Sol Negro", "Black Sun"],
};
const LAMINAS = {
  lamina_brasa: ["Corte de Brasa", "Ember Cut"], lamina_geada: ["Corte de Geada", "Frost Cut"], lamina_vazio: ["Corte do Vazio", "Void Cut"],
  lamina_ouro: ["Corte Dourado", "Golden Cut"], lamina_sangue: ["Corte de Sangue", "Blood Cut"], lamina_espectro: ["Corte Espectral", "Spectral Cut"],
};
const RASTROS = {
  rastro_brasa: ["Rastro de Brasas", "Ember Trail"], rastro_geada: ["Rastro de Geada", "Frost Trail"], rastro_petalas: ["Rastro de Pétalas", "Petal Trail"],
  rastro_vazio: ["Rastro do Vazio", "Void Trail"], rastro_ouro: ["Rastro Dourado", "Golden Trail"], rastro_estrelas: ["Rastro de Estrelas", "Star Trail"],
};
const FILTROS = {
  filtro_pergaminho: ["Filtro Pergaminho", "Parchment Filter"], filtro_luto: ["Filtro Luto", "Mourning Filter"],
  filtro_fosforo: ["Filtro Fósforo", "Phosphor Filter"], filtro_sonho: ["Filtro Sonho", "Dream Filter"],
  filtro_brasa: ["Filtro Brasa", "Ember Filter"], filtro_inverno: ["Filtro Inverno", "Winter Filter"],
};
const SO_CONJUNTO = ["brasa_eterna", "inverno_longo"];   // mantos que só vêm nos conjuntos
const LOJA = {
  "pacote:casas": { tipo: "pacote", pt: "Pacote Guerra das Casas", en: "War of the Houses Pack", centavos: 990, conteudo: ["casa_oram", "casa_kael", "cinza_sagrada"] },
  "pacote:profecia": { tipo: "pacote", pt: "Pacote Profecia", en: "Prophecy Pack", centavos: 990, conteudo: ["ouro_imperador", "fulgurante", "ultima_pagina"] },
  "pacote:abismo": { tipo: "pacote", pt: "Pacote Abismo", en: "Abyss Pack", centavos: 990, conteudo: ["abissal", "coral_morto", "voz_do_fundo"] },
  "pacote:ceu": { tipo: "pacote", pt: "Pacote Céu Antigo", en: "Old Sky Pack", centavos: 990, conteudo: ["constelacao", "aurora", "sol_negro"] },
  "pacote:laminas": { tipo: "pacote", pt: "Arsenal de Lâminas", en: "Blade Arsenal", centavos: 990, conteudo: Object.keys(LAMINAS) },
  "pacote:rastros": { tipo: "pacote", pt: "Coleção de Rastros", en: "Trail Collection", centavos: 990, conteudo: Object.keys(RASTROS) },
  "pacote:filtros": { tipo: "pacote", pt: "Caixa de Filtros", en: "Filter Box", centavos: 690, conteudo: Object.keys(FILTROS) },
  "conjunto:brasa": { tipo: "conjunto", pt: "Conjunto Brasa Eterna", en: "Eternal Ember Set", centavos: 1290,
    conteudo: ["brasa_eterna", "lamina_brasa", "rastro_brasa", "filtro_brasa"] },
  "conjunto:geada": { tipo: "conjunto", pt: "Conjunto Inverno Longo", en: "Long Winter Set", centavos: 1290,
    conteudo: ["inverno_longo", "lamina_geada", "rastro_geada", "filtro_inverno"] },
  "pacote:completo": { tipo: "pacote", pt: "Tudo da Loja", en: "Everything", centavos: 3990,
    conteudo: [...Object.keys(MANTOS), ...SO_CONJUNTO, ...Object.keys(LAMINAS), ...Object.keys(RASTROS), ...Object.keys(FILTROS)] },
};
for (const [grupo, tipo, centavos] of [[MANTOS, "manto", 490], [LAMINAS, "lamina", 290], [RASTROS, "rastro", 290], [FILTROS, "filtro", 190]])
  for (const [id, [pt, en]] of Object.entries(grupo)) LOJA[`${tipo}:${id}`] = { tipo, pt, en, centavos, conteudo: [id] };
// os pedidos antigos usavam "skin:<id>"
for (const id of Object.keys(MANTOS)) LOJA[`skin:${id}`] = { ...LOJA[`manto:${id}`], oculto: true };
// apoio com valor livre: quem paga escolhe quanto na página do Stripe. Não dá item.
LOJA["apoio"] = { tipo: "apoio", pt: "Apoiar o MOKSHA", en: "Support MOKSHA", centavos: 0, livre: true, conteudo: [] };
const MP_TOKEN = process.env.MP_ACCESS_TOKEN || "";
const MP_API = "https://api.mercadopago.com";

// Stripe: quando há chave, é ele que cobra (o Mercado Pago fica só para os pedidos antigos).
// Todo item é cobrado no produto "Moksha" (preço montado aqui, nunca o que o cliente manda);
// o apoio usa o preço de valor livre. A conta do Stripe é dividida com outro site: tudo que
// é nosso leva metadata app=moksha, e o resto é ignorado.
const ST_KEY = process.env.STRIPE_SECRET_KEY || "";
const ST_API = process.env.STRIPE_API || "https://api.stripe.com/v1";   // só os testes trocam
const ST_HOOK = process.env.STRIPE_WEBHOOK_SECRET || "";
const ST_PRODUCT = process.env.STRIPE_PRODUCT || "prod_VeuT1gQAqv8rQ0";
const ST_PRICE_FREE = process.env.STRIPE_PRICE_APOIO || "price_1UdbIxH9yAgBXFNg6AWBPO7j";
const GATEWAY = ST_KEY ? "stripe" : (MP_TOKEN ? "mp" : "");
const vendavel = i => !i.oculto && (!i.livre || GATEWAY === "stripe");

const REFUND_DAYS = 7;   // direito de arrependimento (CDC, art. 49)

// pedidos da conta, do mais novo para o mais velho (os que nem chegaram a ser pagos ficam de fora depois de um dia)
async function orders(userId) {
  const { rows } = await pool.query(`SELECT id, item, amount_cents, status, created_at, refund_asked_at, mp_payment = 'presente' AS presente,
      (status = 'aprovado' AND amount_cents > 0 AND refund_asked_at IS NULL AND updated_at > now() - make_interval(days => $2)) AS pode_reembolso
      FROM purchases WHERE user_id = $1 AND (status IN ('aprovado', 'estornado') OR created_at > now() - interval '1 day')
      ORDER BY id DESC LIMIT 100`, [userId, REFUND_DAYS]);
  return rows.map(r => ({ pedido: Number(r.id), item: r.item, pt: (LOJA[r.item] || {}).pt || r.item, en: (LOJA[r.item] || {}).en || r.item,
    centavos: r.amount_cents, situacao: r.status, em: r.created_at, presente: Boolean(r.presente),
    reembolso_pedido_em: r.refund_asked_at, pode_reembolso: r.pode_reembolso }));
}

// aparências que a conta tem (pedidos aprovados)
async function ownedSkins(userId) {
  const { rows } = await pool.query(`SELECT item FROM purchases WHERE user_id = $1 AND status = 'aprovado'`, [userId]);
  const out = new Set();
  for (const r of rows) for (const s of (LOJA[r.item] || { conteudo: [] }).conteudo) out.add(s);
  return [...out];
}

async function mp(method, path, body) {
  const r = await fetch(MP_API + path, {
    method, headers: { Authorization: `Bearer ${MP_TOKEN}`, "Content-Type": "application/json",
      ...(method === "POST" ? { "X-Idempotency-Key": crypto.randomUUID() } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`mercado pago ${r.status}: ${JSON.stringify(data).slice(0, 300)}`), { mp: true });
  return data;
}

// --- Stripe (API por formulário; sem biblioteca) ---
function stForm(obj, prefix = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") stForm(v, key, out); else out.append(key, String(v));
  }
  return out;
}

async function stripe(method, path, body) {
  const r = await fetch(ST_API + path, {
    method, headers: { Authorization: `Bearer ${ST_KEY}`, "Content-Type": "application/x-www-form-urlencoded",
      ...(method === "POST" ? { "Idempotency-Key": crypto.randomUUID() } : {}) },
    body: body ? stForm(body).toString() : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`stripe ${r.status}: ${JSON.stringify(data.error || data).slice(0, 300)}`);
  return data;
}

// cabeçalho Stripe-Signature: t=...,v1=... (HMAC-SHA256 de "t.corpo"); vale por 5 minutos
function stripeSigned(raw, header) {
  if (!ST_HOOK) return true;   // sem segredo: seguimos só pelo que buscamos na API deles
  const parts = Object.fromEntries(String(header || "").split(",").map(p => p.split("=")).filter(p => p.length === 2)
    .map(([k, v]) => [k.trim(), v.trim()]));
  const sigs = String(header || "").split(",").filter(p => p.trim().startsWith("v1=")).map(p => p.trim().slice(3));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > 300 || !sigs.length) return false;
  const want = Buffer.from(crypto.createHmac("sha256", ST_HOOK).update(`${t}.${raw}`).digest("hex"));
  return sigs.some(s => s.length === want.length && crypto.timingSafeEqual(Buffer.from(s), want));
}

// Meios de pagamento ligados na conta do Stripe: a loja só anuncia o que funciona.
// Pergunta de hora em hora; se o Stripe não responder, fica só o cartão.
const MEIOS = ["pix", "card", "apple_pay", "google_pay", "boleto"];
let meios = { em: 0, lista: ["card"] };
async function paymentMethods() {
  if (GATEWAY === "mp") return ["pix", "card"];
  if (GATEWAY !== "stripe") return [];
  if (Date.now() - meios.em > 3600_000) {
    meios.em = Date.now();
    try {
      const r = await stripe("GET", "/payment_method_configurations?limit=100");
      const c = (r.data || []).find(x => x.is_default && !x.application) || {};
      const on = MEIOS.filter(m => c[m] && c[m].available && (c[m].display_preference || {}).value === "on");
      meios.lista = on.length ? on : ["card"];
    } catch (e) { console.error("[loja] meios de pagamento:", e.message); }
  }
  return meios.lista;
}

routes["GET /api/loja"] = async (req, res) => {
  const u = await currentUser(req);
  const itens = Object.entries(LOJA).filter(([, i]) => vendavel(i))
    .map(([id, i]) => ({ id, tipo: i.tipo, pt: i.pt, en: i.en, centavos: i.centavos, livre: Boolean(i.livre), conteudo: i.conteudo }));
  send(res, 200, { itens, aberta: Boolean(GATEWAY), pagamento: GATEWAY, meios: await paymentMethods(), logado: Boolean(u), nome: u ? u.name : null,
    tem: u ? await ownedSkins(u.id) : [] });
};

routes["POST /api/loja/comprar"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u) return fail(res, 401, "sem_sessao");
  if (!u.name) return fail(res, 403, "sem_personagem");
  if (!GATEWAY) return fail(res, 503, "loja_fechada");
  if (limited("loja:" + u.id, 20, 60 * 60_000)) return fail(res, 429, "muitas_tentativas");
  const b = await readJson(req);
  const item = LOJA[b.item];
  if (!item || !vendavel(item)) return fail(res, 400, "item_invalido");
  const tem = new Set(await ownedSkins(u.id));
  if (!item.livre && item.conteudo.every(s => tem.has(s))) return fail(res, 409, "ja_tem");
  const { rows } = await pool.query(
    `INSERT INTO purchases (user_id, item, amount_cents, gateway) VALUES ($1, $2, $3, $4) RETURNING id`,
    [u.id, b.item, item.centavos, GATEWAY]);
  const id = rows[0].id;
  // o jogo pede a volta para a página que diz "pode voltar ao jogo"
  const volta = `${SITE}/loja.html?pedido=${id}${b.origem === "jogo" ? "&jogo=1" : ""}`;
  const en = b.lang === "en";
  if (GATEWAY === "stripe") {
    const nome = en ? item.en : item.pt;
    const line = item.livre ? { price: ST_PRICE_FREE, quantity: 1 }
      : { price_data: { currency: "brl", unit_amount: item.centavos, product: ST_PRODUCT }, quantity: 1 };
    const meta = { app: "moksha", pedido: String(id), item: b.item };
    const s = await stripe("POST", "/checkout/sessions", {
      mode: "payment",
      line_items: [line],
      client_reference_id: String(id),
      customer_email: u.email,
      metadata: meta,
      payment_intent_data: { metadata: meta, description: `MOKSHA · ${item.pt}`, statement_descriptor_suffix: "MOKSHA" },
      custom_text: { submit: { message: item.livre
        ? (en ? "Thank you! You choose the amount. Support does not unlock items." : "Obrigado! Você escolhe o valor. O apoio não libera itens.")
        : (en ? `${nome}: cosmetic only, it changes looks and nothing else.` : `${nome}: item cosmético, só muda o visual.`) } },
      locale: en ? "en" : "pt-BR",
      success_url: volta, cancel_url: volta + "&cancelado=1",
    });
    await pool.query(`UPDATE purchases SET gw_ref = $1 WHERE id = $2`, [s.id, id]);
    return send(res, 201, { ok: true, pedido: Number(id), url: s.url });
  }
  const pref = await mp("POST", "/checkout/preferences", {
    items: [{ id: b.item, title: `MOKSHA · ${item.pt}`, description: "Item cosmético para o herói (só visual)",
      quantity: 1, currency_id: "BRL", unit_price: item.centavos / 100 }],
    payer: { email: u.email },
    external_reference: String(id),
    notification_url: `${SITE}/api/loja/webhook`,
    back_urls: { success: volta, pending: volta, failure: volta },
    auto_return: "approved",
    statement_descriptor: "MOKSHA",
  });
  await pool.query(`UPDATE purchases SET mp_preference = $1 WHERE id = $2`, [pref.id, id]);
  send(res, 201, { ok: true, pedido: Number(id), url: pref.init_point });
};

// situação de um pedido (a página volta do Mercado Pago com ?pedido=N)
routes["GET /api/loja/pedido"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u) return fail(res, 401, "sem_sessao");
  const id = Number(new URL(req.url, "http://x").searchParams.get("id"));
  if (!Number.isSafeInteger(id)) return fail(res, 400, "pedido_invalido");
  let { rows } = await pool.query(`SELECT id, item, status, gateway, gw_ref FROM purchases WHERE id = $1 AND user_id = $2`, [id, u.id]);
  if (!rows[0]) return fail(res, 404, "nao_encontrado");
  // o webhook pode demorar: enquanto pendente, pergunta direto ao Stripe ou ao Mercado Pago
  if (rows[0].status === "pendente" && rows[0].gateway === "stripe" && rows[0].gw_ref && ST_KEY
      && !limited("ped:" + id, 60, 10 * 60_000)) {
    const s = await stripe("GET", `/checkout/sessions/${encodeURIComponent(rows[0].gw_ref)}`).catch(() => null);
    if (s) await applyStripeSession(s);
    ({ rows } = await pool.query(`SELECT id, item, status FROM purchases WHERE id = $1`, [id]));
  } else if (rows[0].status === "pendente" && rows[0].gateway !== "stripe" && MP_TOKEN && !limited("ped:" + id, 30, 10 * 60_000)) {
    const busca = await mp("GET", `/v1/payments/search?external_reference=${id}&sort=date_created&criteria=desc`).catch(() => null);
    for (const p of (busca && busca.results) || []) await applyPayment(p);
    ({ rows } = await pool.query(`SELECT id, item, status FROM purchases WHERE id = $1`, [id]));
  }
  // o jogo só conhece "recusado": a desistência vai como recusado + cancelado
  const cancelado = rows[0].status === "cancelado";
  send(res, 200, { pedido: Number(rows[0].id), item: rows[0].item, situacao: cancelado ? "recusado" : rows[0].status, cancelado });
};

// desistiu na página do Stripe e voltou: fecha o pedido (e a página de pagamento, para ninguém pagar depois sem querer)
routes["POST /api/loja/cancelar"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u) return fail(res, 401, "sem_sessao");
  const b = await readJson(req);
  if (!Number.isSafeInteger(b.pedido)) return fail(res, 400, "pedido_invalido");
  const { rows } = await pool.query(`UPDATE purchases SET status = 'cancelado', updated_at = now()
      WHERE id = $1 AND user_id = $2 AND status = 'pendente' AND gateway = 'stripe' RETURNING gw_ref`, [b.pedido, u.id]);
  if (rows[0] && rows[0].gw_ref && ST_KEY) {
    const ref = encodeURIComponent(rows[0].gw_ref);
    // já tinha pago em outra aba: o Stripe não deixa fechar, e o pedido volta a valer
    await stripe("POST", `/checkout/sessions/${ref}/expire`).catch(async () => {
      const s = await stripe("GET", `/checkout/sessions/${ref}`).catch(() => null);
      if (s) await applyStripeSession(s);
      // Pix gerado e ainda não pago: continua esperando
      if (s && s.status === "complete" && s.payment_status !== "paid")
        await pool.query(`UPDATE purchases SET status = 'pendente' WHERE id = $1 AND status = 'cancelado'`, [b.pedido]);
    });
  }
  send(res, 200, { ok: true });
};

// pedir o dinheiro de volta: fica marcado no pedido e aparece no painel; quem devolve é o dono, no Stripe
routes["POST /api/loja/reembolso"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u) return fail(res, 401, "sem_sessao");
  if (limited("reemb:" + u.id, 10, 60 * 60_000)) return fail(res, 429, "muitas_tentativas");
  const b = await readJson(req);
  if (!Number.isSafeInteger(b.pedido)) return fail(res, 400, "pedido_invalido");
  const motivo = String(b.motivo || "").trim().slice(0, 1000);
  const { rows } = await pool.query(`UPDATE purchases SET refund_asked_at = now(), refund_reason = $3
      WHERE id = $1 AND user_id = $2 AND status = 'aprovado' AND amount_cents > 0 AND refund_asked_at IS NULL
        AND updated_at > now() - make_interval(days => $4) RETURNING item, amount_cents`, [b.pedido, u.id, motivo, REFUND_DAYS]);
  if (!rows[0]) return fail(res, 409, "reembolso_indisponivel");
  console.log(`[loja] pedido ${b.pedido}: reembolso pedido`);
  send(res, 200, { ok: true });
  discord(`**REEMBOLSO** pedido #${b.pedido} (${rows[0].item}, R$ ${(rows[0].amount_cents / 100).toFixed(2)}) de **${u.name || u.email}**\n${motivo}`);
};

// o pagamento (vindo da API do Mercado Pago) muda o pedido
async function applyPayment(p) {
  const id = Number(p.external_reference);
  if (!Number.isSafeInteger(id)) return;
  const { rows } = await pool.query(`SELECT item, amount_cents, status FROM purchases WHERE id = $1`, [id]);
  if (!rows[0]) return;
  let status = null;
  if (p.status === "approved") {
    const pago = Math.round(Number(p.transaction_amount) * 100);
    if (p.currency_id !== "BRL" || pago < rows[0].amount_cents) {
      console.error(`[loja] pedido ${id}: valor não confere (${p.transaction_amount} ${p.currency_id})`);
      return;
    }
    status = "aprovado";
  } else if (p.status === "refunded" || p.status === "charged_back") {
    status = "estornado";
  } else if ((p.status === "rejected" || p.status === "cancelled") && rows[0].status === "pendente") {
    status = "recusado";
  }
  if (!status || status === rows[0].status) return;
  await pool.query(`UPDATE purchases SET status = $1, mp_payment = $2, updated_at = now() WHERE id = $3`, [status, String(p.id), id]);
  console.log(`[loja] pedido ${id} (${rows[0].item}): ${status}`);
}

// aviso do Mercado Pago. Não confiamos no conteúdo: só no id, que buscamos na API deles.
routes["POST /api/loja/webhook"] = async (req, res) => {
  const q = new URL(req.url, "http://x").searchParams;
  const b = await readJson(req).catch(() => ({}));
  const tipo = b.type || q.get("type") || q.get("topic");
  const pid = String((b.data && b.data.id) || q.get("data.id") || q.get("id") || "");
  send(res, 200, { ok: true });
  if (!MP_TOKEN || tipo !== "payment" || !/^\d{1,20}$/.test(pid)) return;
  try { await applyPayment(await mp("GET", `/v1/payments/${pid}`)); }
  catch (e) { console.error("[loja] webhook:", e.message); }
};

// A sessão do Checkout (buscada na API do Stripe, nunca a do corpo do aviso) muda o pedido.
async function applyStripeSession(s) {
  if (!s || !s.metadata || s.metadata.app !== "moksha") return;
  const id = Number(s.metadata.pedido || s.client_reference_id);
  if (!Number.isSafeInteger(id)) return;
  const { rows } = await pool.query(`SELECT item, amount_cents, status, gw_ref FROM purchases WHERE id = $1`, [id]);
  if (!rows[0] || (rows[0].gw_ref && rows[0].gw_ref !== s.id)) return;
  let status = null;
  if (s.payment_status === "paid") {
    if (s.currency !== "brl" || Number(s.amount_total) < rows[0].amount_cents) {
      console.error(`[loja] pedido ${id}: valor não confere (${s.amount_total} ${s.currency})`);
      return;
    }
    status = "aprovado";
  } else if (s.status === "expired" && rows[0].status === "pendente") {
    status = "recusado";
  }
  if (!status || status === rows[0].status) return;
  const pi = typeof s.payment_intent === "string" ? s.payment_intent : (s.payment_intent && s.payment_intent.id) || null;
  // no apoio o valor é o que a pessoa escolheu
  await pool.query(`UPDATE purchases SET status = $1, gw_payment = $2, amount_cents = GREATEST(amount_cents, $3),
      updated_at = now() WHERE id = $4`, [status, pi, status === "aprovado" ? Number(s.amount_total) : 0, id]);
  console.log(`[loja] pedido ${id} (${rows[0].item}): ${status}`);
}

// estorno ou disputa: o item sai da conta
async function stripeChargeBack(chargeId) {
  const ch = await stripe("GET", `/charges/${encodeURIComponent(chargeId)}`);
  // só mexe em pedido nosso: o PaymentIntent precisa estar gravado num pedido da loja
  const pi = typeof ch.payment_intent === "string" ? ch.payment_intent : (ch.payment_intent && ch.payment_intent.id);
  if (!pi || !(ch.refunded || ch.disputed)) return;
  const { rowCount } = await pool.query(`UPDATE purchases SET status = 'estornado', updated_at = now()
      WHERE gateway = 'stripe' AND gw_payment = $1 AND status = 'aprovado'`, [pi]);
  if (rowCount) console.log(`[loja] pagamento ${pi}: estornado`);
}

// aviso do Stripe. Confere a assinatura e, mesmo assim, só usa o id do que busca na API deles.
routes["POST /api/loja/stripe"] = async (req, res) => {
  const raw = await readRaw(req);
  if (!ST_KEY || !stripeSigned(raw, req.headers["stripe-signature"])) return fail(res, 400, "assinatura");
  let ev;
  try { ev = JSON.parse(raw); } catch { return fail(res, 400, "json"); }
  send(res, 200, { ok: true });
  const obj = (ev.data && ev.data.object) || {};
  try {
    if (String(ev.type).startsWith("checkout.session.") && /^cs_[A-Za-z0-9_]+$/.test(obj.id || ""))
      await applyStripeSession(await stripe("GET", `/checkout/sessions/${obj.id}`));
    else if (ev.type === "charge.refunded" && /^(ch|py)_[A-Za-z0-9_]+$/.test(obj.id || ""))
      await stripeChargeBack(obj.id);
    else if (ev.type === "charge.dispute.created" && /^(ch|py)_[A-Za-z0-9_]+$/.test(obj.charge || ""))
      await stripeChargeBack(obj.charge);
  } catch (e) { console.error("[loja] stripe:", e.message); }
};

// o dono dá um item de presente (testes, sorteios, suporte): vira um pedido aprovado de R$ 0
routes["POST /api/admin/presentear"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u || !ADMINS.includes(u.email)) return fail(res, 403, "proibido");
  const b = await readJson(req);
  if (!LOJA[b.item]) return fail(res, 400, "item_invalido");
  const { rows } = await pool.query(`SELECT user_id FROM characters WHERE lower(name) = lower($1)`, [String(b.nome || "").trim()]);
  if (!rows[0]) return fail(res, 404, "nao_encontrado");
  await pool.query(`INSERT INTO purchases (user_id, item, amount_cents, status, mp_payment) VALUES ($1, $2, 0, 'aprovado', 'presente')`,
    [rows[0].user_id, b.item]);
  console.log(`[loja] presente ${b.item} para ${b.nome} (por ${u.email})`);
  send(res, 201, { ok: true });
};

routes["GET /api/admin/vendas"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u || !ADMINS.includes(u.email)) return fail(res, 403, "proibido");
  const { rows } = await pool.query(`SELECT p.id, p.item, p.amount_cents AS centavos, p.status AS situacao, p.created_at AS em, c.name AS nome,
      p.gw_payment AS pagamento, p.refund_asked_at AS reembolso_em, p.refund_reason AS motivo
      FROM purchases p LEFT JOIN characters c USING (user_id) ORDER BY (p.refund_asked_at IS NOT NULL AND p.status = 'aprovado') DESC, p.id DESC LIMIT 100`);
  const { rows: [tot] } = await pool.query(`SELECT coalesce(sum(amount_cents), 0)::int AS centavos, count(*)::int AS pedidos
      FROM purchases WHERE status = 'aprovado' AND amount_cents > 0`);
  send(res, 200, { total: tot, pedidos: rows });
};

// procurar uma conta (nome, usuário ou e-mail): para dar suporte
routes["GET /api/admin/contas"] = async (req, res) => {
  const u = await currentUser(req);
  if (!u || !ADMINS.includes(u.email)) return fail(res, 403, "proibido");
  const q = String(new URL(req.url, "http://x").searchParams.get("busca") || "").trim().slice(0, 100);
  const like = "%" + q.replace(/[\\%_]/g, "\\$&") + "%";
  const { rows } = await pool.query(`SELECT u.email, u.username AS usuario, u.created_at AS desde, c.name AS nome,
        (SELECT max(at) FROM openings o WHERE o.user_id = u.id) AS jogou_em,
        (SELECT count(*) FROM runs r WHERE r.user_id = u.id)::int AS partidas,
        (SELECT count(*) FROM purchases p WHERE p.user_id = u.id AND p.status = 'aprovado')::int AS compras
      FROM users u LEFT JOIN characters c ON c.user_id = u.id
      WHERE c.name ILIKE $1 OR u.username ILIKE $1 OR u.email ILIKE $1 ORDER BY u.id DESC LIMIT 30`, [like]);
  send(res, 200, { contas: rows });
};

const server = http.createServer(async (req, res) => {
  const path = req.url.split("?")[0];
  const handler = routes[`${req.method} ${path}`];
  if (!handler) return fail(res, 404, "nao_encontrado");
  // o webhook vem do Mercado Pago (outro site); ele não confia no corpo, só no id que busca na API deles
  if (req.method !== "GET" && path !== "/api/loja/webhook" && path !== "/api/loja/stripe" && !sameSiteWrite(req))
    return fail(res, 403, "origem_invalida");
  try {
    await handler(req, res);
  } catch (e) {
    if (res.headersSent) return console.error(e);
    if (e.status) return fail(res, e.status, e.status === 413 ? "grande_demais" : "pedido_invalido");
    console.error(e);
    fail(res, 500, "erro_interno");
  }
});

// limpeza diária do que venceu
setInterval(() => {
  pool.query(`DELETE FROM sessions WHERE expires_at < now()`).catch(() => {});
  pool.query(`DELETE FROM email_changes WHERE expires_at < now() - interval '1 day'`).catch(() => {});
  pool.query(`DELETE FROM password_resets WHERE expires_at < now() - interval '1 day'`).catch(() => {});
}, 24 * 3600_000).unref();

server.listen(PORT, "127.0.0.1", () => console.log(`moksha-api ouvindo em 127.0.0.1:${PORT}`));
