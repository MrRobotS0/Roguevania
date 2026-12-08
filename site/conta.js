// Conta (conta.html): entrar, criar, recuperar a senha, personagem e o painel da conta.
// Endereços: conta.html#compras, #seguranca, #dados e #ajuda abrem a aba. O jogo e os textos antigos
// usam #feedback, #trocar e #excluir: continuam valendo.
(function () {
  const $ = id => document.getElementById(id);
  const E = {
    senha_atual_errada: ["Senha atual errada.", "Wrong current password."],
    texto_curto: ["Escreva um pouco mais (pelo menos 5 letras).", "Write a bit more (at least 5 letters)."],
    email_invalido: ["Esse e-mail não parece certo.", "That email doesn't look right."],
    email_igual: ["Esse já é o e-mail da conta.", "That's already the account's email."],
    email_em_uso: ["Esse e-mail já tem conta. Entre com ele ou use \"Esqueci a senha\".", "That email already has an account. Sign in or use \"Forgot password\"."],
    email_falhou: ["O e-mail não saiu. Confira o endereço e tente de novo.", "The email couldn't be sent. Check the address and try again."],
    email_indisponivel: ["A troca de e-mail está fora do ar. Mande uma mensagem em Ajuda.", "Changing the email is unavailable right now. Send a message under Help."],
    senha_curta: ["A senha precisa de pelo menos 8 caracteres.", "The password needs at least 8 characters."],
    senha_longa: ["Senha longa demais.", "Password too long."],
    login_invalido: ["E-mail/usuário ou senha errados.", "Wrong email/username or password."],
    usuario_invalido: ["De 3 a 20 letras sem acento, números, ponto, hífen ou sublinhado. Começa e termina com letra ou número.", "3 to 20 letters (no accents), numbers, dot, hyphen or underscore. Start and end with a letter or number."],
    usuario_em_uso: ["Esse nome de usuário já tem dono. Tente outro.", "That username is taken. Try another."],
    usuario_curto: ["Pelo menos 3 caracteres.", "At least 3 characters."],
    nome_curto: ["Pelo menos 3 letras.", "At least 3 letters."],
    nome_invalido: ["Use de 3 a 16 letras ou números (espaço e hífen podem, mas não no começo nem no fim).", "Use 3 to 16 letters or numbers (spaces and hyphens are fine, but not at the start or end)."],
    nome_em_uso: ["Esse nome já tem dono. Tente outro.", "That name is taken. Try another."],
    muitas_tentativas: ["Muitas tentativas. Espere alguns minutos e tente de novo.", "Too many attempts. Wait a few minutes and try again."],
    link_expirado: ["Esse link venceu ou já foi usado. Peça outro.", "That link expired or was already used. Ask for a new one."],
    sem_sessao: ["Sua sessão acabou. Entre de novo.", "Your session ended. Sign in again."],
    reembolso_indisponivel: ["Esse pedido não aceita mais reembolso por aqui. Mande uma mensagem em Ajuda.", "This order can't be refunded from here any more. Send a message under Help."],
    rede: ["Não deu para falar com o servidor. Confira sua internet.", "Couldn't reach the server. Check your connection."],
    origem_invalida: ["Abra o site pelo endereço moksha.com.br e tente de novo.", "Open the site at moksha.com.br and try again."],
    livre: ["✓ Disponível", "✓ Available"],
    conferindo: ["Conferindo…", "Checking…"],
    outro: ["Algo deu errado. Tente de novo.", "Something went wrong. Try again."],
  };
  const err = code => M.t(...(E[code] || E.outro));
  const STATUS = { aprovado: ["Pago", "Paid"], pendente: ["Esperando o pagamento", "Waiting for payment"], estornado: ["Dinheiro devolvido", "Refunded"],
    recusado: ["Não concluído", "Not completed"], cancelado: ["Cancelado", "Cancelled"] };
  const TABS = ["resumo", "compras", "seguranca", "dados", "ajuda"];
  const ALIAS = { feedback: "ajuda", trocar: "seguranca", excluir: "dados" };

  // para onde ir depois de entrar: só caminhos deste site
  const params = new URLSearchParams(location.search), raw = params.get("volta") || "";
  const volta = /^\/(?!\/)[\w\-./]*$/.test(raw) ? raw : "";
  // links que chegam por e-mail: conta.html#redefinir=... e #email=...
  const link = location.hash.match(/^#(redefinir|email)=([\w-]+)$/);
  if (link) history.replaceState(null, "", location.pathname + location.search);
  let acc = null;   // GET /api/conta

  // --- telas -------------------------------------------------------------------------
  function show(view) {
    $("loading").hidden = true;
    $("porta").hidden = view === "painel";
    $("painel").hidden = view !== "painel";
    document.querySelectorAll("[data-view]").forEach(s => { s.hidden = s.dataset.view !== view; });
    document.querySelectorAll("#porta .msg").forEach(x => { x.hidden = true; });
    const first = document.querySelector(`[data-view="${view}"] input`);
    if (first && matchMedia("(pointer: fine)").matches) first.focus();
  }
  document.querySelectorAll("[data-go]").forEach(b => b.addEventListener("click", () => show(b.dataset.go)));

  function openTab() {
    const h = location.hash.slice(1), id = ALIAS[h] || (TABS.includes(h) ? h : "resumo");
    document.querySelectorAll("[data-aba]").forEach(s => { s.hidden = s.dataset.aba !== id; });
    document.querySelectorAll(".abas a").forEach(a => {
      if (a.hash === "#" + id) { a.setAttribute("aria-current", "page"); a.scrollIntoView({ block: "nearest", inline: "center" }); } else a.removeAttribute("aria-current");
    });
  }
  addEventListener("hashchange", () => {
    if (acc) { openTab(); reload(); }   // aparelhos e pedidos podem ter mudado
    else if (!document.querySelector('[data-view="email"]').hidden) refresh();
  });

  // --- campos ------------------------------------------------------------------------
  // qual campo cada erro aponta (fica vermelho e recebe o foco)
  const FIELD = { email_invalido: "email", email_igual: "email", email_em_uso: "email", usuario_invalido: "usuario", usuario_em_uso: "usuario",
    senha_curta: "nova", senha_longa: "nova", nome_invalido: "nome", nome_em_uso: "nome", senha_atual_errada: "senha" };

  function fieldMsg(input, text, ok) {
    const label = input.closest("label, .campo");
    let m = label.querySelector(".field-msg");
    if (!m) {
      m = M.el("span", { class: "field-msg", id: "fm-" + input.form.id + "-" + input.name, "aria-live": "polite" });
      label.append(m);
      input.setAttribute("aria-describedby", m.id);
    }
    m.textContent = text || "";
    m.classList.toggle("ok", Boolean(ok));
    m.hidden = !text;
    if (text && !ok) input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid");
  }

  function fail(form, code) {
    const input = FIELD[code] && form.elements[FIELD[code]], box = form.querySelector(".msg.err");
    if (input) { fieldMsg(input, err(code)); input.focus(); return; }
    box.textContent = err(code);
    box.hidden = false;
  }

  // Usuário: tira acento e troca espaço por _ enquanto digita (era o erro mais comum no cadastro)
  const USER_OK = /^[A-Za-z0-9][A-Za-z0-9._-]{1,18}[A-Za-z0-9]$/, MAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const cleanUser = v => v.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, "_").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 20);

  // usuário e nome do personagem: confere o formato e se está livre enquanto digita
  function liveCheck(input, kind) {
    let timer = 0, seq = 0;
    input.addEventListener("input", () => {
      clearTimeout(timer);
      const mine = ++seq;
      if (kind === "usuario") { const c = cleanUser(input.value); if (c !== input.value) input.value = c; }
      const v = input.value.normalize("NFC").replace(/\s+/g, " ").trim();
      if (!v || (kind === "usuario" && acc && v.toLowerCase() === (acc.usuario || "").toLowerCase())) { fieldMsg(input, ""); return; }
      timer = setTimeout(async () => {
        if (v.length < 3) { fieldMsg(input, err(kind + "_curto")); return; }
        if (kind === "usuario" && !USER_OK.test(v)) { fieldMsg(input, err("usuario_invalido")); return; }
        fieldMsg(input, err("conferindo"), true);
        const r = await M.api("GET", "/api/disponivel?" + kind + "=" + encodeURIComponent(v));
        if (mine !== seq) return;           // a pessoa já digitou outra coisa
        if (!r.ok) fieldMsg(input, ""); else fieldMsg(input, err(r.livre ? "livre" : r.erro), r.livre);
      }, 450);
    });
  }
  liveCheck($("f-criar").elements.usuario, "usuario");
  liveCheck($("f-usuario").elements.usuario, "usuario");
  liveCheck($("f-personagem").elements.nome, "nome");

  document.querySelectorAll("form input").forEach(inp => {
    if (inp.name !== "usuario" && inp.name !== "nome") inp.addEventListener("input", () => { if (inp.getAttribute("aria-invalid")) fieldMsg(inp, ""); });
    if (inp.type !== "password") return;
    // mostrar a senha: no lugar do "repita a senha"
    const wrap = M.el("span", { class: "pass" }), b = M.el("button", { type: "button", "aria-pressed": "false" });
    inp.before(wrap);
    wrap.append(inp, b);
    const paint = () => {
      const on = inp.type === "text";
      b.textContent = on ? M.t("Esconder", "Hide") : M.t("Mostrar", "Show");
      b.setAttribute("aria-label", on ? M.t("Esconder a senha", "Hide password") : M.t("Mostrar a senha", "Show password"));
      b.setAttribute("aria-pressed", String(on));
    };
    b.addEventListener("click", e => { e.preventDefault(); inp.type = inp.type === "text" ? "password" : "text"; paint(); });
    M.onLang(paint);
  });

  function wire(form, handler) {
    form = typeof form === "string" ? $(form) : form;
    form.addEventListener("submit", async ev => {
      ev.preventDefault();
      form.querySelectorAll(".msg").forEach(x => { x.hidden = true; });
      const b = form.querySelector("button[type=submit]");
      b.disabled = true;
      try { await handler(form, Object.fromEntries(new FormData(form))); } finally { b.disabled = false; }
    });
  }
  const done = (form, reset) => {
    if (reset) form.reset();
    form.querySelectorAll(".field-msg").forEach(m => { m.hidden = true; });
    form.querySelector(".msg.ok").hidden = false;
  };

  // --- fora da conta -----------------------------------------------------------------
  wire("f-entrar", async (form, v) => {
    const r = await M.api("POST", "/api/entrar", { login: v.login, senha: v.senha });
    if (!r.ok) return fail(form, r.erro);
    form.reset();
    await refresh();
  });
  wire("f-criar", async (form, v) => {
    const email = v.email.trim(), usuario = cleanUser(v.usuario.trim()).replace(/^[._-]+|[._-]+$/g, "");
    if (!MAIL_OK.test(email)) return fail(form, "email_invalido");
    if (!USER_OK.test(usuario)) return fail(form, "usuario_invalido");
    if (v.nova.length < 8) return fail(form, "senha_curta");
    const r = await M.api("POST", "/api/cadastro", { email, usuario, senha: v.nova });
    if (!r.ok) return fail(form, r.erro);
    form.reset();
    await refresh();
  });
  wire("f-esqueci", async (form, v) => {
    const r = await M.api("POST", "/api/esqueci", { login: v.login });
    if (!r.ok) return fail(form, r.erro);
    done(form);
  });
  wire("f-redefinir", async (form, v) => {
    if (v.nova.length < 8) return fail(form, "senha_curta");
    const r = await M.api("POST", "/api/redefinir", { token: link[2], senha: v.nova });
    if (!r.ok) return fail(form, r.erro);
    await refresh();
  });
  wire("f-personagem", async (form, v) => {
    const r = await M.api("POST", "/api/personagem", { nome: v.nome });
    if (!r.ok && r.status !== 401 && r.erro !== "ja_tem_personagem") return fail(form, r.erro);
    await refresh();
  });

  // --- painel ------------------------------------------------------------------------
  function paint() {
    if (!acc) return;
    $("nome").textContent = acc.nome;
    $("quem").textContent = (acc.usuario ? "@" + acc.usuario + " · " : "") + acc.email;
    const img = $("figura");
    img.onerror = () => { img.onerror = null; img.src = "img/skins/andarilho.png"; };
    img.src = "img/skins/" + encodeURIComponent(acc.aparencia || "andarilho") + ".png";
    $("meu-perfil").href = "perfil.html?nome=" + encodeURIComponent(acc.nome);
    $("admin").hidden = !acc.admin;
    const stats = [[acc.partidas || 0, "Partidas", "Runs"], [acc.vitorias || 0, "Vitórias", "Wins"],
      [M.clock(acc.tempo_jogado), "Tempo jogado", "Time played"], [acc.melhor_wave || 0, "Melhor wave", "Best wave"], [acc.tem, "Itens da loja", "Store items"]];
    $("stats").replaceChildren(...stats.map(([v, pt, en]) => M.el("div", {}, M.el("dt", { text: M.t(pt, en) }), M.el("dd", { text: String(v) }))));
    $("salvo").textContent = M.t("Conta criada em ", "Account created on ") + M.date(acc.desde) + ". " + (acc.salvo_em ? M.t("Progresso salvo em ", "Progress saved on ") + M.date(acc.salvo_em, true) + "."
      : M.t("Você ainda não jogou. O progresso é salvo na conta sozinho.", "You haven't played yet. Progress is saved to your account by itself."));
    paintOrders();

    $("f-usuario").elements.usuario.value = acc.usuario || "";
    $("email-atual").textContent = acc.email;
    $("f-email").hidden = !acc.email_ativo;
    $("email-off").hidden = acc.email_ativo;
    const wait = $("email-novo");
    wait.hidden = !acc.email_novo;
    if (acc.email_novo) wait.textContent = M.t(`Falta confirmar: abra o link que mandamos para ${acc.email_novo}. Até lá, vale o e-mail atual.`,
      `Waiting for confirmation: open the link we sent to ${acc.email_novo}. Until then, the current email stays.`);

    $("aparelhos").replaceChildren(...acc.sessoes.map(s => {
      const side = M.el("span", { class: "lado" });
      if (s.atual) side.append(M.el("span", { class: "st-aprovado", text: M.t("Este aparelho", "This device") }));
      else {
        const b = M.el("button", { type: "button", class: "btn quiet", text: M.t("Desconectar", "Sign out") });
        b.addEventListener("click", () => signOut(b, s.id));
        side.append(b);
      }
      return M.el("li", {}, M.el("b", { text: s.aparelho || M.t("Aparelho desconhecido", "Unknown device") }),
        M.el("small", { text: M.t("Visto em ", "Last seen ") + M.date(s.visto, true) }), side);
    }));
    $("sair-todos").hidden = acc.sessoes.length < 2;
  }

  function paintOrders() {
    $("sem-compras").hidden = acc.compras.length > 0;
    $("pedidos").replaceChildren(...acc.compras.map(p => {
      const li = M.el("li", {}, M.el("b", { text: p[M.lang] })), small = M.el("small", { text: `#${p.pedido} · ${M.date(p.em)} · ` });
      const asked = p.reembolso_pedido_em && p.situacao === "aprovado";
      small.append(M.el("span", { class: "st-" + (asked ? "pendente" : p.situacao), text: asked ? M.t("Reembolso pedido", "Refund requested")
        : p.presente ? M.t("Presente", "Gift") : M.t(...(STATUS[p.situacao] || [p.situacao, p.situacao])) }));
      const side = M.el("span", { class: "lado" });
      if (p.centavos) side.append(M.el("span", { class: "preco", text: M.money(p.centavos) }));
      if (p.pode_reembolso) {
        const b = M.el("button", { type: "button", class: "btn quiet", "aria-expanded": "false", text: M.t("Pedir reembolso", "Ask for a refund") });
        b.addEventListener("click", () => refundForm(li, p, b));
        side.append(b);
      }
      li.append(small, side);
      return li;
    }));
  }

  function refundForm(li, p, b) {
    const old = li.querySelector("form");
    b.setAttribute("aria-expanded", String(!old));
    if (old) { old.remove(); return; }
    const text = M.el("textarea", { name: "motivo", maxlength: "1000" });
    const form = M.el("form", { novalidate: "" },
      M.el("label", {}, M.t("Quer contar o motivo? (opcional)", "Want to tell us why? (optional)"), text),
      M.el("p", { class: "hint", style: "margin:0", text: M.t("O dinheiro volta pelo mesmo meio do pagamento, e o item sai da conta.", "The money goes back the way you paid, and the item leaves your account.") }),
      M.el("p", { class: "msg err", role: "alert", hidden: "" }),
      M.el("div", {}, M.el("button", { type: "submit", class: "btn quiet", text: M.t("Confirmar pedido de reembolso", "Confirm refund request") })));
    wire(form, async (f, v) => {
      const r = await M.api("POST", "/api/loja/reembolso", { pedido: p.pedido, motivo: v.motivo });
      if (!r.ok) return fail(f, r.erro);
      await reload();
    });
    li.append(form);
    text.focus();
  }

  async function signOut(b, id) {
    b.disabled = true;
    const r = await M.api("POST", "/api/conta/desconectar", id ? { id } : {});
    b.disabled = false;
    const box = $("aparelhos-msg");
    box.hidden = r.ok;
    if (!r.ok) { box.textContent = err(r.erro); return; }
    await reload();
  }
  $("sair-todos").addEventListener("click", e => signOut(e.target));

  wire("f-usuario", async (form, v) => {
    if (!USER_OK.test(v.usuario)) return fail(form, "usuario_invalido");
    const r = await M.api("POST", "/api/conta/usuario", v);
    if (!r.ok) return fail(form, r.erro);
    done(form, true);
    await reload();
  });
  wire("f-email", async (form, v) => {
    const email = v.email.trim().toLowerCase();
    if (!MAIL_OK.test(email)) return fail(form, "email_invalido");
    if (email === acc.email) return fail(form, "email_igual");
    const r = await M.api("POST", "/api/conta/email", { email, senha: v.senha });
    if (!r.ok) return fail(form, r.erro);
    form.reset();
    await reload();
  });
  wire("f-trocar", async (form, v) => {
    if (v.nova.length < 8) return fail(form, "senha_curta");
    const r = await M.api("POST", "/api/trocar-senha", { atual: v.senha, nova: v.nova });
    if (!r.ok) return fail(form, r.erro);
    done(form, true);
    await reload();
  });
  wire("f-feedback", async (form, v) => {
    const info = `${navigator.userAgent.slice(0, 200)} · ${innerWidth}x${innerHeight}`;
    const r = await M.api("POST", "/api/feedback", { tipo: v.tipo, texto: v.texto, info });
    if (!r.ok) return fail(form, r.erro);
    done(form, true);
  });
  wire("f-excluir", async (form, v) => {
    const r = await M.api("POST", "/api/excluir-conta", { senha: v.senha });
    if (!r.ok) return fail(form, r.erro);
    acc = null;
    show("excluida");
    Topo.refresh();
  });
  document.querySelectorAll("[data-sair]").forEach(b => b.addEventListener("click", async () => {
    const r = await M.api("POST", "/api/sair", {});
    if (!r.ok) return;
    acc = null;
    history.replaceState(null, "", location.pathname);
    show("entrar");
    Topo.refresh();
  }));

  // --- chegada -----------------------------------------------------------------------
  async function reload() {
    const r = await M.api("GET", "/api/conta");
    if (r.status === 401) { acc = null; show("entrar"); fail($("f-entrar"), "sem_sessao"); Topo.refresh(); return; }
    if (r.ok) { acc = r; paint(); }
  }

  async function refresh(me) {
    me = me || await Topo.refresh();
    if (me.erro) { show("entrar"); fail($("f-entrar"), "rede"); return; }
    if (!me.logado) { show(params.get("modo") === "criar" ? "criar" : "entrar"); return; }
    if (!me.nome) { show("personagem"); return; }
    if (volta) { location.replace(volta); return; }
    const r = await M.api("GET", "/api/conta");
    if (!r.ok) { show("entrar"); fail($("f-entrar"), r.erro || "rede"); return; }
    acc = r;
    paint();
    show("painel");
    openTab();
  }

  async function confirmEmail() {
    const r = await M.api("POST", "/api/conta/email/confirmar", { token: link[2] });
    show("email");
    $("email-res").textContent = r.ok ? M.t("Pronto. O e-mail da conta agora é ", "Done. The account's email is now ") + r.email + "." : err(r.erro);
  }

  M.onLang(paint);
  document.addEventListener("DOMContentLoaded", () => {
    if (link && link[1] === "redefinir") show("redefinir");
    else if (link) confirmEmail();
    else Topo.me.then(refresh);
  });
}());
