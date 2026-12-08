// Topo e rodapé de todas as páginas. Uso, logo depois do <body>:
//   <script src="topo.js" data-pagina="loja"></script>
// data-flutua: o topo fica por cima da capa (landing). data-sem-rodape: a página tem o dela.
// Os textos vêm nos dois idiomas e o CSS mostra um conforme <html lang>. Os botões PT/EN
// (data-set-lang) são ligados pelo script de cada página.
(function () {
  const me = document.currentScript, page = me.dataset.pagina || "";
  // no GitHub Pages não há conta, loja nem ranking: os links levam ao moksha.com.br
  const BASE = /github\.io$/.test(location.hostname) ? "https://moksha.com.br/" : "/";
  const here = p => BASE === "/" ? "/" + p : (p === "wiki.html" ? p : BASE + p);
  const root = document.documentElement;
  let lang = null;
  try { lang = localStorage.getItem("moksha-lang"); } catch (e) {}
  lang = lang || ((navigator.language || "").toLowerCase().startsWith("pt") ? "pt" : "en");
  root.lang = lang === "pt" ? "pt-BR" : "en";

  const t = (pt, en) => `<span class="t-pt">${pt}</span><span class="t-en">${en}</span>`;
  const link = (id, href, pt, en) => `<a href="${href}"${id === page ? ' aria-current="page"' : ""}>${t(pt, en)}</a>`;
  const LINKS = [["wiki", here("wiki.html"), "Wiki", "Wiki"], ["loja", here("loja.html"), "Loja", "Store"], ["ranking", here("ranking.html"), "Ranking", "Leaderboard"]];

  const head = document.createElement("header");
  head.className = "topo" + ("flutua" in me.dataset ? " flutua" : "");
  head.innerHTML = `
    <a class="topo-pular" href="#conteudo">${t("Pular para o conteúdo", "Skip to content")}</a>
    <a class="topo-marca" href="${BASE === "/" ? "/" : "./"}" aria-label="MOKSHA">MOKSHA</a>
    <nav class="topo-menu" id="topo-menu" aria-label="MOKSHA">
      <div class="topo-links">${LINKS.map(l => link(...l)).join("")}</div>
      <div class="topo-lang" role="group" aria-label="Idioma / Language">
        <button type="button" data-set-lang="pt" aria-pressed="${lang === "pt"}" aria-label="Português">PT</button>
        <button type="button" data-set-lang="en" aria-pressed="${lang === "en"}" aria-label="English">EN</button>
      </div>
      <a class="topo-conta" href="${here("conta.html")}"${page === "conta" ? ' aria-current="page"' : ""}></a>
    </nav>
    <a class="topo-jogar" href="${BASE}jogar/">${t("Jogar", "Play")}</a>
    <button class="topo-abre" type="button" aria-expanded="false" aria-controls="topo-menu" aria-label="Menu">
      <svg viewBox="0 0 16 16" width="20" height="20" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true"><path class="abre" d="M1 3h14v2H1zM1 7h14v2H1zM1 11h14v2H1z"/><path class="fecha" d="M2 2h2v2h2v2h4V4h2V2h2v2h-2v2h-2v4h2v2h2v2h-2v-2h-2v-2H6v2H4v2H2v-2h2v-2h2V6H4V4H2z"/></svg>
    </button>`;
  me.after(head);

  const acct = head.querySelector(".topo-conta"), toggle = head.querySelector(".topo-abre");
  function showName(name, logged) {
    acct.innerHTML = logged && !name ? t("Criar personagem", "Create character") : name ? "<b></b>" : t("Entrar", "Sign in");
    if (name) acct.firstChild.textContent = name;
  }
  // o nome da última visita aparece já, sem piscar "Entrar"
  let known = "";
  try { known = localStorage.getItem("moksha-nome") || ""; } catch (e) {}
  showName(known, Boolean(known));
  function refresh() {
    if (BASE !== "/") return Promise.resolve({ logado: false });
    return fetch("/api/me", { credentials: "same-origin" }).then(r => r.json()).then(r => {
      showName(r.nome, r.logado);
      try { if (r.nome) localStorage.setItem("moksha-nome", r.nome); else localStorage.removeItem("moksha-nome"); } catch (e) {}
      return r;
    }).catch(() => ({ logado: false, erro: "rede" }));
  }
  window.Topo = { me: refresh(), refresh, web: BASE === "/" };

  function open(on) {
    head.classList.toggle("aberto", on);
    toggle.setAttribute("aria-expanded", String(on));
  }
  toggle.addEventListener("click", () => open(!head.classList.contains("aberto")));
  addEventListener("keydown", e => { if (e.key === "Escape" && head.classList.contains("aberto")) { open(false); toggle.focus(); } });
  document.addEventListener("click", e => { if (!head.contains(e.target)) open(false); });

  if (!("semRodape" in me.dataset)) document.addEventListener("DOMContentLoaded", () => {
    const foot = document.createElement("footer");
    foot.className = "rodape";
    foot.innerHTML = `<nav aria-label="${lang === "pt" ? "Rodapé" : "Footer"}">${[["", BASE === "/" ? "/" : "./", "Início", "Home"], ...LINKS,
      ["", here("conta.html#ajuda"), "Bug ou sugestão", "Bug or suggestion"], ["", here("privacidade.html"), "Privacidade", "Privacy"],
      ["", "https://github.com/MrRobotS0/Roguevania", "GitHub", "GitHub"]].map(l => link(l[0] || "-", l[1], l[2], l[3])).join("")}</nav>
      <p>${t("Desenvolvido por", "Developed by")} <strong>Guilherme Belinelo</strong></p>`;
    document.body.append(foot);
  });
}());
