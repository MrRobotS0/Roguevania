// Testes da API num banco descartável, com Stripe e e-mail falsos.
//   DATABASE_URL=postgres://.../moksha_teste node --test teste.js
// Recusa qualquer banco que não se chame moksha_teste: o teste apaga tudo.
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Pool } = require("pg");

const DB = process.env.DATABASE_URL || "";
if (!/^postgres(ql)?:\/\/[^/]*(127\.0\.0\.1|localhost)(:\d+)?\/moksha_teste$/.test(DB)) throw new Error("DATABASE_URL precisa ser um moksha_teste local");
const PORT = 3399, BASE = `http://127.0.0.1:${PORT}`;
const pool = new Pool({ connectionString: DB });
const sessions = {}, mails = [];
let api, st, smtp, clients = 0;

const listen = s => new Promise(r => s.listen(0, "127.0.0.1", () => r(s.address().port)));

before(async () => {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  await pool.query(schema);
  await pool.query(schema);   // tem que poder rodar de novo
  st = http.createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; }).on("end", () => {
      const out = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      const f = new URLSearchParams(body);
      let m;
      if (req.url === "/checkout/sessions") {
        const id = "cs_" + (Object.keys(sessions).length + 1);
        sessions[id] = { id, status: "open", payment_status: "unpaid", currency: "brl", amount_total: Number(f.get("line_items[0][price_data][unit_amount]")),
          metadata: { app: "moksha", pedido: f.get("metadata[pedido]") }, cancel_url: f.get("cancel_url"), payment_intent: "pi_" + id, url: "https://pagar/" + id };
        return out(200, sessions[id]);
      }
      if ((m = req.url.match(/^\/checkout\/sessions\/(\w+)\/expire$/))) {
        const s = sessions[m[1]];
        if (s.status !== "open") return out(400, { error: { message: "não está aberta" } });
        s.status = "expired";
        return out(200, s);
      }
      if ((m = req.url.match(/^\/checkout\/sessions\/(\w+)$/))) return out(200, sessions[m[1]]);
      if (req.url.startsWith("/payment_method_configurations")) return out(200, { data: [{ is_default: true, application: null,
        card: { available: true, display_preference: { value: "on" } }, pix: { available: false, display_preference: { value: "off" } } }] });
      out(404, {});
    });
  });
  smtp = net.createServer(c => {
    let data = null;
    c.write("220 ok\r\n");
    c.on("data", d => {
      for (const l of d.toString().split("\r\n")) {
        if (data !== null) { if (l === ".") { mails.push(data); data = null; c.write("250 ok\r\n"); } else data += l + "\n"; continue; }
        if (/^DATA/.test(l)) { data = ""; c.write("354 go\r\n"); } else if (/^QUIT/.test(l)) c.end("221 tchau\r\n"); else if (l) c.write("250 ok\r\n");
      }
    }).on("error", () => {});
  });
  const stPort = await listen(st), mailPort = await listen(smtp);
  api = spawn(process.execPath, [path.join(__dirname, "server.js")], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env,
    PORT: String(PORT), DATABASE_URL: DB, SITE_URL: BASE, ADMIN_EMAILS: "dona@exemplo.com", STRIPE_SECRET_KEY: "sk_falsa", STRIPE_WEBHOOK_SECRET: "x",
    STRIPE_API: `http://127.0.0.1:${stPort}`, SMTP_HOST: "127.0.0.1", SMTP_PORT: String(mailPort), SMTP_USER: "", MP_ACCESS_TOKEN: "", DISCORD_WEBHOOK: "" } });
  await new Promise(r => api.stdout.on("data", d => String(d).includes("ouvindo") && r()));
});
after(async () => { api.kill(); st.close(); smtp.close(); await pool.end(); });

function client(ua = "Mozilla/5.0 (Windows NT 10.0) Chrome/130") {
  let cookie = "";
  const addr = "10.0.0." + (++clients);   // o limite de cadastros é por IP
  return async (method, url, body) => {
    const r = await fetch(BASE + url, { method, headers: { "User-Agent": ua, "X-Real-IP": addr, Cookie: cookie, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: r.status, headers: r.headers, ...(await r.json().catch(() => ({}))) };
  };
}
async function account(name, c = client()) {
  assert.equal((await c("POST", "/api/cadastro", { email: name + "@exemplo.com", usuario: name, senha: "senha-boa-1" })).status, 201);
  assert.equal((await c("POST", "/api/personagem", { nome: name })).status, 201);
  return c;
}
const lastLink = async re => {
  for (let i = 0; i < 50; i++) {
    // o texto vem em quoted-printable: emenda as linhas quebradas
    const m = (mails.at(-1) || "").replace(/=\n/g, "").replace(/=3D/g, "=").match(re);
    if (m) return m[1];
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error("o e-mail não chegou");
};

test("aparelhos: lista, marca o atual, desconecta um e depois todos os outros", async () => {
  const a = await account("ana");
  const cel = client("Mozilla/5.0 (iPhone) Safari"), tv = client("Mozilla/5.0 (X11; Linux) Firefox/130");
  for (const c of [cel, tv]) assert.equal((await c("POST", "/api/entrar", { login: "ana", senha: "senha-boa-1" })).status, 200);
  let r = await a("GET", "/api/conta");
  assert.equal(r.sessoes.length, 3);
  assert.deepEqual(r.sessoes.filter(s => s.atual).map(s => s.aparelho), ["Chrome · Windows"]);
  const other = await account("intruso");
  const iphone = r.sessoes.find(s => s.aparelho === "Safari · iOS").id;
  assert.equal((await other("POST", "/api/conta/desconectar", { id: iphone })).encerradas, 0, "ninguém desconecta a conta dos outros");
  assert.equal((await a("POST", "/api/conta/desconectar", { id: iphone })).encerradas, 1);
  assert.equal((await cel("GET", "/api/me")).logado, false);
  assert.equal((await a("POST", "/api/conta/desconectar", {})).encerradas, 1);
  assert.equal((await tv("GET", "/api/me")).logado, false);
  assert.equal((await a("GET", "/api/me")).logado, true);
});

test("usuário: pede a senha, recusa repetido, troca", async () => {
  const c = await account("bia");
  assert.equal((await c("POST", "/api/conta/usuario", { usuario: "bia2", senha: "errada" })).erro, "senha_atual_errada");
  assert.equal((await c("POST", "/api/conta/usuario", { usuario: "ANA", senha: "senha-boa-1" })).erro, "usuario_em_uso");
  assert.equal((await c("POST", "/api/conta/usuario", { usuario: "bia2", senha: "senha-boa-1" })).status, 200);
  assert.equal((await client()("POST", "/api/entrar", { login: "bia2", senha: "senha-boa-1" })).status, 200);
});

test("e-mail: só muda depois do link, que vale uma vez", async () => {
  const c = await account("caio");
  assert.equal((await c("POST", "/api/conta/email", { email: "ana@exemplo.com", senha: "senha-boa-1" })).erro, "email_em_uso");
  assert.equal((await c("POST", "/api/conta/email", { email: "novo@exemplo.com", senha: "errada" })).erro, "senha_atual_errada");
  assert.equal((await c("POST", "/api/conta/email", { email: "novo@exemplo.com", senha: "senha-boa-1" })).status, 200);
  const r = await c("GET", "/api/conta");
  assert.equal(r.email, "caio@exemplo.com");
  assert.equal(r.email_novo, "novo@exemplo.com");
  const token = await lastLink(/#email=([\w-]+)/);
  assert.equal((await client()("POST", "/api/conta/email/confirmar", { token })).email, "novo@exemplo.com");
  assert.equal((await client()("POST", "/api/conta/email/confirmar", { token })).erro, "link_expirado");
  assert.equal((await c("GET", "/api/conta")).email, "novo@exemplo.com");
});

test("loja: desistir fecha o pedido, pagar libera, reembolso só uma vez e só do dono", async () => {
  const c = await account("davi");
  assert.deepEqual((await c("GET", "/api/loja")).meios, ["card"], "Pix desligado no Stripe não é anunciado");
  const p1 = await c("POST", "/api/loja/comprar", { item: "manto:aurora" });
  assert.equal(p1.status, 201);
  assert.match(sessions.cs_1.cancel_url, /cancelado=1/);
  assert.equal((await (await account("edu"))("POST", "/api/loja/cancelar", { pedido: p1.pedido })).status, 200);
  assert.equal((await c("GET", "/api/loja/pedido?id=" + p1.pedido)).situacao, "pendente", "outra conta não cancela");
  await c("POST", "/api/loja/cancelar", { pedido: p1.pedido });
  assert.equal(sessions.cs_1.status, "expired");
  let r = await c("GET", "/api/loja/pedido?id=" + p1.pedido);
  assert.deepEqual([r.situacao, r.cancelado], ["recusado", true]);

  // pagou numa aba e cancelou na outra: vale o pagamento
  const p2 = await c("POST", "/api/loja/comprar", { item: "manto:aurora" });
  Object.assign(sessions.cs_2, { status: "complete", payment_status: "paid" });
  await c("POST", "/api/loja/cancelar", { pedido: p2.pedido });
  assert.equal((await c("GET", "/api/loja/pedido?id=" + p2.pedido)).situacao, "aprovado");
  assert.deepEqual((await c("GET", "/api/loja")).tem, ["aurora"]);

  // Pix gerado e não pago: continua esperando
  const p3 = await c("POST", "/api/loja/comprar", { item: "manto:abissal" });
  Object.assign(sessions.cs_3, { status: "complete" });
  await c("POST", "/api/loja/cancelar", { pedido: p3.pedido });
  assert.equal((await c("GET", "/api/loja/pedido?id=" + p3.pedido)).situacao, "pendente");

  r = await c("GET", "/api/conta");
  const bought = r.compras.find(x => x.pedido === p2.pedido);
  assert.deepEqual([bought.pt, bought.centavos, bought.pode_reembolso], ["Aurora", 490, true]);
  assert.equal((await (await account("fabi"))("POST", "/api/loja/reembolso", { pedido: p2.pedido })).status, 409);
  assert.equal((await c("POST", "/api/loja/reembolso", { pedido: p2.pedido, motivo: "me arrependi" })).status, 200);
  assert.equal((await c("POST", "/api/loja/reembolso", { pedido: p2.pedido })).status, 409);
  assert.equal((await c("GET", "/api/conta")).compras.find(x => x.pedido === p2.pedido).pode_reembolso, false);

  const p4 = await c("POST", "/api/loja/comprar", { item: "lamina:lamina_ouro" });
  Object.assign(sessions.cs_4, { status: "complete", payment_status: "paid" });
  await c("GET", "/api/loja/pedido?id=" + p4.pedido);
  await pool.query("UPDATE purchases SET updated_at = now() - interval '8 days' WHERE id = $1", [p4.pedido]);
  assert.equal((await c("POST", "/api/loja/reembolso", { pedido: p4.pedido })).status, 409, "depois de 7 dias não");
});

test("meus dados: traz tudo, sem senha nem token", async () => {
  const c = await account("gabi");
  await c("PUT", "/api/save", { rev: 1, data: { runs: 3, skin: "andarilho" } });
  await c("POST", "/api/feedback", { tipo: "bug", texto: "um bug qualquer" });
  const r = await c("GET", "/api/conta/dados");
  assert.match(r.headers.get("content-disposition"), /attachment/);
  assert.equal(r.progresso.dados.runs, 3);
  assert.equal(r.mensagens.length, 1);
  assert.doesNotMatch(JSON.stringify(r), /scrypt|pass_hash|token/);
  assert.equal((await client()("GET", "/api/conta/dados")).status, 401);
});

test("painel: só o dono; busca não trata % como curinga", async () => {
  const c = await account("hugo");
  for (const u of ["/api/admin/contas?busca=a", "/api/admin/vendas", "/api/admin/resumo"]) assert.equal((await c("GET", u)).status, 403);
  const d = await account("dona");
  assert.deepEqual((await d("GET", "/api/admin/contas?busca=hug")).contas.map(x => x.usuario), ["hugo"]);
  assert.equal((await d("GET", "/api/admin/contas?busca=%25")).contas.length, 0);
  const v = await d("GET", "/api/admin/vendas");
  assert.equal(v.pedidos[0].motivo, "me arrependi", "reembolso pedido vem primeiro");
  assert.equal((await d("POST", "/api/admin/presentear", { nome: "hugo", item: "manto:abissal" })).status, 201);
  const h = await c("GET", "/api/conta");
  assert.deepEqual([h.compras[0].presente, h.compras[0].pode_reembolso, h.tem], [true, false, 1]);
});

test("excluir a conta apaga sessões e mantém o pedido sem dono", async () => {
  const c = await account("iris");
  const p = await c("POST", "/api/loja/comprar", { item: "manto:aurora" });
  assert.equal((await c("POST", "/api/excluir-conta", { senha: "senha-boa-1" })).status, 200);
  assert.equal((await pool.query("SELECT user_id FROM purchases WHERE id = $1", [p.pedido])).rows[0].user_id, null);
});
