// Loja (loja.html): vitrine, ficha de cada item, compra pelo Stripe e volta do pagamento.
// O catálogo e os preços vêm de /api/loja (servidor/api/server.js); as cores de cada manto, de
// dados/loja.json (tools/gerar_wiki.py). Aqui ficam só os textos de vitrine.
// Endereços: loja.html#mantos abre um tipo; loja.html#item=manto:aurora abre um item.
(function () {
  const MANTOS = {
    casa_oram: { pt: "As cores da Casa Oram, que guarda a cinza em jarros de vidro e chama isso de fé.", en: "House Oram's colours. They keep the ash in glass jars and call it faith." },
    casa_kael: { pt: "Kael nunca perdeu uma batalha. Perdeu todas as outras coisas.", en: "Kael never lost a battle. It lost everything else." },
    cinza_sagrada: { pt: "Coberto da cinza que as três Casas disputam. Nenhuma delas reconhece você.", en: "Covered in the ash the three Houses fight over. None of them claims you." },
    ouro_imperador: { pt: "Tecido para um imperador que não queria ver. Os olhos fechados vêm junto.", en: "Woven for an emperor who refused to see. The closed eyes come with it." },
    fulgurante: { pt: "Vidro que lembra de ter sido raio. Brilha mais quando você está com medo.", en: "Glass that remembers being lightning. It glows brighter when you're afraid." },
    ultima_pagina: { pt: "Escrita em todas as línguas, com uma frase só. Você sabe qual.", en: "Written in every language, a single sentence. You know which one." },
    abissal: { pt: "Do fundo da Catedral Submersa, onde a luz é coisa que os peixes fazem.", en: "From the depths of the Sunken Cathedral, where light is something fish make." },
    coral_morto: { pt: "Já foi vivo, colorido e cheio de gente pequena. Agora é só bonito.", en: "It was alive once, colourful and full of tiny folk. Now it is only beautiful." },
    voz_do_fundo: { pt: "Ninguém que ouviu a voz voltou para contar o que ela dizia.", en: "No one who heard the voice came back to say what it said." },
    constelacao: { pt: "Bordado com o mapa do céu de antes. Algumas estrelas já não estão lá.", en: "Embroidered with the map of the old sky. Some of those stars are gone." },
    aurora: { pt: "A luz que dança no céu dos Salões quando o inverno esquece de ser cruel.", en: "The light that dances over the Halls when winter forgets to be cruel." },
    sol_negro: { pt: "O sol que nasce em Carcosa. Não ilumina; só mostra onde está o resto.", en: "The sun that rises over Carcosa. It gives no light; it only shows where the rest is." },
    brasa_eterna: { nome: ["Brasa Eterna", "Eternal Ember"] },
    inverno_longo: { nome: ["Inverno Longo", "Long Winter"] },
  };
  const KIND_TEXT = {
    lamina: ["Muda a cor do arco do golpe e do clarão, e solta faíscas ao atacar.", "Changes the colour of your swing arc and flash, with sparks on every attack."],
    rastro: ["Silhuetas coloridas na rolagem e no mergulho, e partículas ao correr.", "Coloured afterimages when you roll and dive, and particles as you run."],
    filtro: ["Muda as cores da tela inteira. Liga e desliga quando quiser.", "Recolours the whole screen. Turn it on and off whenever you like."],
  };
  const TABS = [
    { id: "destaques", pt: "Destaques", en: "Featured", has: i => i.tipo === "conjunto" || i.tipo === "pacote",
      sub: ["Conjuntos e pacotes. O manto de cada conjunto só existe ali; os pacotes saem mais barato que comprar cada um.",
        "Sets and packs. Each set's cloak exists nowhere else; packs cost less than buying each item."] },
    { id: "mantos", pt: "Mantos", en: "Cloaks", has: i => i.tipo === "manto",
      sub: ["A aparência do herói. Cada manto já vem com as outras cores.", "The hero's look. Every cloak comes with its other colours."] },
    { id: "laminas", pt: "Lâminas", en: "Blades", has: i => i.tipo === "lamina", sub: KIND_TEXT.lamina },
    { id: "rastros", pt: "Rastros", en: "Trails", has: i => i.tipo === "rastro", sub: KIND_TEXT.rastro },
    { id: "filtros", pt: "Filtros", en: "Filters", has: i => i.tipo === "filtro", sub: KIND_TEXT.filtro },
  ];
  const PACK_TEXT = {
    "pacote:casas": ["Três estandartes da guerra pela cinza.", "Three banners from the war over the ash."],
    "pacote:profecia": ["O que o livro profético previu, em tecido.", "What the book of prophecy foretold, in cloth."],
    "pacote:abismo": ["O que mora no fundo da Catedral Submersa.", "What lives at the bottom of the Sunken Cathedral."],
    "pacote:ceu": ["O céu de antes dos deuses sumirem.", "The sky from before the gods vanished."],
    "pacote:laminas": ["As seis cores de golpe.", "All six swing colours."],
    "pacote:rastros": ["Os seis rastros: brasa, geada, pétalas, vazio, ouro e estrelas.", "All six trails: ember, frost, petals, void, gold and stars."],
    "pacote:filtros": ["Os seis filtros de tela.", "All six screen filters."],
    "conjunto:brasa": ["Manto Brasa Eterna + Corte de Brasa + Rastro de Brasas + Filtro Brasa.", "Eternal Ember cloak + Ember Cut + Ember Trail + Ember Filter."],
    "conjunto:geada": ["Manto Inverno Longo + Corte de Geada + Rastro de Geada + Filtro Inverno.", "Long Winter cloak + Frost Cut + Frost Trail + Winter Filter."],
    "pacote:completo": ["Todos os mantos (até os dos conjuntos), lâminas, rastros e filtros.", "Every cloak (set ones included), blade, trail and filter."],
  };
  const ERRORS = {
    loja_fechada: ["A loja abre em breve: o pagamento ainda está sendo configurado.", "The store opens soon: payments are still being set up."],
    ja_tem: ["Você já tem tudo o que vem nesse item.", "You already own everything in this item."],
    sem_personagem: ["Crie seu personagem antes de comprar.", "Create your character before buying."],
    muitas_tentativas: ["Muitas tentativas. Espere um pouco.", "Too many tries. Wait a bit."],
    rede: ["Sem conexão. Tente de novo.", "No connection. Try again."],
  };
  const STATUS = {
    aprovado: ["ok", "pagamento aprovado. Escolha o item em OS MANTOS, na Beira.", "payment approved. Pick it at THE CLOAKS, in the Edge."],
    apoio: ["ok", "apoio recebido. Muito obrigado!", "support received. Thank you so much!"],
    pendente: ["", "esperando a confirmação do pagamento. Esta página atualiza sozinha.", "waiting for the payment to be confirmed. This page updates by itself."],
    cancelado: ["", "compra cancelada. Nada foi cobrado.", "purchase cancelled. Nothing was charged."],
    recusado: ["err", "o pagamento não foi concluído e nada foi cobrado. Tente de novo ou use outro meio.", "the payment wasn't completed and nothing was charged. Try again or use another method."],
    estornado: ["err", "esse pedido foi estornado.", "this order was refunded."],
  };
  const MEIOS = { pix: ["Pix", "Pix"], card: ["cartão", "card"], apple_pay: ["Apple Pay", "Apple Pay"], google_pay: ["Google Pay", "Google Pay"], boleto: ["boleto", "boleto"] };

  const $ = id => document.getElementById(id);
  const QS = new URLSearchParams(location.search);
  const pedido = /^\d+$/.test(QS.get("pedido") || "") ? Number(QS.get("pedido")) : 0;
  const fromGame = QS.get("jogo") === "1";
  const LOGIN = "/conta.html?volta=/loja.html";
  let shop = null, colours = {}, buying = null, names = {}, single = {}, tab = TABS[0], openId = null, pushed = false;
  const pick = a => a[M.lang === "en" ? 1 : 0];
  const kindOf = id => (id.match(/^(lamina|rastro|filtro)_/) || [0, "manto"])[1];
  const nameOf = id => pick(names[id] || (MANTOS[id] && MANTOS[id].nome) || [id, id]);
  const owned = item => item.conteudo.filter(id => shop.tem.includes(id)).length;
  const src = id => kindOf(id) === "manto" ? "img/skins/" + id + ".png" : "img/loja/" + id + ".png";
  const pic = id => M.el("img", { src: src(id), alt: "", loading: "lazy", ...(kindOf(id) === "manto" ? { width: 58, height: 80 } : {}) });

  function notice(kind, text) {
    const e = $("notice");
    e.className = "msg" + (kind ? " " + kind : "");
    e.textContent = text;
    e.hidden = !text;
  }

  // a imagem do item, conforme o que vem dentro
  function visual(item) {
    const mantos = item.conteudo.filter(i => kindOf(i) === "manto"), fx = item.conteudo.filter(i => kindOf(i) !== "manto");
    const box = M.el("span", { class: "vis" });
    if (!mantos.length) {
      box.append(M.el("span", { class: "foto" + (fx.length > 1 ? " tres" : " um") }, ...fx.slice(0, 6).map(pic)));
      return box;
    }
    const step = Math.ceil(mantos.length / 4), show = mantos.filter((_, i) => i % step === 0);
    box.append(M.el("span", { class: "palco" + (show.length > 3 ? " muitos" : "") }, ...show.map(pic)));
    const one = ["lamina", "rastro", "filtro"].map(k => fx.find(i => kindOf(i) === k)).filter(Boolean);
    if (one.length) box.append(M.el("span", { class: "foto pilha" }, ...one.map(pic)));
    return box;
  }

  function describe(item) {
    if (item.conteudo.length > 1) return pick(PACK_TEXT[item.id] || ["", ""]);
    return (MANTOS[item.conteudo[0]] || {})[M.lang] || "";
  }

  function price(item) {
    const row = M.el("span", { class: "pe" }), have = owned(item), many = item.conteudo.length > 1;
    if (have === item.conteudo.length) {
      row.append(M.el("span", { class: "tem", text: M.t("✓ Você tem", "✓ Owned") }));
      return row;
    }
    row.append(M.el("span", { class: "valor", text: M.money(item.centavos) }));
    // o preço riscado só aparece quando dá para comprar cada peça separada
    const full = item.conteudo.reduce((a, id) => a + (single[id] || 0), 0);
    if (many && full > item.centavos && item.conteudo.every(id => single[id])) {
      row.append(M.el("span", {}, M.el("span", { class: "sr", text: M.t("separado: ", "separately: ") }), M.el("s", { text: M.money(full) })));
    }
    if (have) row.append(M.el("span", { class: "parte", text: M.t(`Você já tem ${have} de ${item.conteudo.length}`, `You own ${have} of ${item.conteudo.length}`) }));
    return row;
  }

  function card(item) {
    const wide = item.tipo === "conjunto";
    const txt = M.el("span", { class: "txt" }, M.el("b", { text: item[M.lang] }));
    const d = describe(item);
    if (d) txt.append(M.el("span", { class: "desc", text: d }));
    txt.append(price(item));
    const box = M.el("button", { type: "button", class: "it" + (wide ? " largo" : ""), "data-id": item.id }, visual(item), txt);
    box.addEventListener("click", () => { pushed = true; location.hash = "item=" + item.id; });
    return box;
  }

  function render() {
    if (!shop) return;
    $("who").replaceChildren(...(shop.nome ? [M.t("Comprando para ", "Buying for "), M.el("b", { text: shop.nome })]
      : [M.el("a", { href: LOGIN, text: shop.logado ? M.t("Crie seu personagem para comprar", "Create your character to buy") : M.t("Entre na conta para comprar", "Sign in to buy") })]));
    $("so").hidden = !shop.tem.length;
    $("tabs").replaceChildren(...TABS.map((x, i) => {
      const b = M.el("button", { type: "button", "aria-pressed": String(x === tab), text: x[M.lang] });
      b.addEventListener("click", () => { history.replaceState(null, "", "#" + x.id); tab = x; render(); $("tabs").children[i].focus(); });
      return b;
    }));
    $("sub").textContent = pick(tab.sub);
    const rank = i => i.tipo === "conjunto" ? 0 : i.id === "pacote:completo" ? 2 : 1;
    let items = shop.itens.filter(tab.has).sort((a, b) => rank(a) - rank(b));
    if ($("falta").checked) items = items.filter(i => owned(i) < i.conteudo.length);
    $("grade").replaceChildren(...(items.length ? items.map(card) : [M.el("p", { class: "empty", text: M.t("Você já tem tudo daqui.", "You already own everything here.") })]));
    $("grade").setAttribute("aria-busy", "false");
    $("apoio").hidden = !shop.itens.some(i => i.livre);
    const ways = (shop.meios || ["card"]).map(m => pick(MEIOS[m] || [m, m]));
    const list = new Intl.ListFormat(M.lang === "en" ? "en" : "pt-BR", { type: "disjunction" }).format(ways);
    $("meios").textContent = !shop.aberta ? pick(ERRORS.loja_fechada)
      : shop.pagamento === "mp" ? M.t(`Com ${list}, pelo Mercado Pago.`, `With ${list}, through Mercado Pago.`)
      : M.t(`Com ${list}, na página segura do Stripe. Na fatura aparece PRUMO DADOS, a empresa que recebe pelo MOKSHA.`,
        `With ${list}, on Stripe's secure page. Your statement shows PRUMO DADOS, the company that receives payments for MOKSHA.`);
    if (openId) sheet();
  }

  // a ficha do item
  function sheet() {
    const item = shop.itens.find(i => i.id === openId), dlg = $("item");
    if (!item || item.livre) { openId = null; if (dlg.open) dlg.close(); return; }
    const ids = item.conteudo, have = owned(item), all = have === ids.length;
    const close = M.el("button", { type: "button", class: "fecha", "aria-label": M.t("Fechar", "Close") });
    close.innerHTML = '<svg viewBox="0 0 16 16" width="18" height="18" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true"><path d="M2 2h2v2h2v2h4V4h2V2h2v2h-2v2h-2v4h2v2h2v2h-2v-2h-2v-2H6v2H4v2H2v-2h2v-2h2V6H4V4H2z"/></svg>';
    close.addEventListener("click", () => dlg.close());
    const info = M.el("div", { class: "info" }, M.el("div", { class: "alto" }, M.el("h2", { id: "item-t", text: item[M.lang] }), close));
    const d = describe(item) || pick(KIND_TEXT[kindOf(ids[0])] || ["", ""]);
    if (d) info.append(M.el("p", { text: d }));
    const vis = visual(item);

    // cores do manto: escolher uma troca a figura
    const cloaks = ids.filter(i => kindOf(i) === "manto"), set = cloaks.length === 1 ? colours[cloaks[0]] : null;
    if (set && set.length > 1) {
      const img = vis.querySelector(".palco img");
      const box = M.el("fieldset", { class: "cores" }, M.el("legend", { text: M.t("Cores que vêm junto", "Colours included") }));
      set.forEach((c, i) => {
        const dot = M.el("i");
        dot.style.background = c.cor;
        const b = M.el("button", { type: "button", "aria-pressed": String(!i) }, dot, c[M.lang]);
        b.addEventListener("click", () => {
          img.src = "img/skins/" + c.img + ".png";
          box.querySelectorAll("button").forEach(x => x.setAttribute("aria-pressed", String(x === b)));
        });
        box.append(b);
      });
      info.append(box);
    }
    if (ids.length > 1) info.append(M.el("ul", { class: "vem", tabindex: "0", "aria-label": M.t("O que vem", "What's included") }, ...ids.map(id => {
      const im = pic(id);
      if (kindOf(id) === "manto") im.className = "m";
      return M.el("li", {}, im, M.el("span", { text: nameOf(id) }), shop.tem.includes(id) ? M.el("span", { class: "tem", text: M.t("✓ Você tem", "✓ Owned") }) : "");
    })));

    const pay = M.el("div", { class: "compra" }, price(item));
    if (have && !all) {
      const miss = ids.filter(id => !shop.tem.includes(id)), apart = miss.every(id => single[id]) ? miss.reduce((a, id) => a + single[id], 0) : 0;
      pay.append(M.el("p", { class: "msg", text: M.t("O preço não diminui pelo que você já tem.", "The price doesn't drop for what you already own.")
        + (apart && apart <= item.centavos ? M.t(` Comprar só o que falta sai por ${M.money(apart)}.`, ` Buying only what's missing costs ${M.money(apart)}.`) : "") }));
    }
    if (all) pay.append(M.el("small", { text: M.t("Escolha em OS MANTOS, na Beira.", "Pick it at THE CLOAKS, in the Edge.") }));
    else if (!shop.nome) pay.append(M.el("a", { class: "btn full", href: LOGIN, text: shop.logado ? M.t("Criar personagem", "Create character") : M.t("Entrar para comprar", "Sign in to buy") }));
    else {
      const b = M.el("button", { type: "button", class: "btn full", text: !shop.aberta ? M.t("Em breve", "Soon") : buying ? M.t("Abrindo o pagamento…", "Opening payment…") : M.t("Comprar", "Buy") });
      b.disabled = Boolean(buying) || !shop.aberta;
      b.addEventListener("click", () => buy(item));
      pay.append(b);
    }
    pay.append(M.el("p", { class: "msg err", role: "alert", hidden: "" }));
    info.append(pay);
    dlg.replaceChildren(M.el("div", { class: "ficha" }, vis, info));
    if (!dlg.open) dlg.showModal();
  }

  function route() {
    let h = location.hash.slice(1);
    try { h = decodeURIComponent(h); } catch (e) {}
    openId = h.startsWith("item=") ? h.slice(5) : null;
    const t = TABS.find(x => x.id === h);
    if (t) tab = t;
    if (!openId && $("item").open) $("item").close();
    render();
  }
  // fechar volta para a vitrine (o "voltar" do navegador faz o mesmo)
  $("item").addEventListener("close", () => {
    if (!openId) return;
    const id = openId;
    openId = null;
    if (pushed) history.back(); else history.replaceState(null, "", location.pathname + location.search + "#" + tab.id);
    pushed = false;
    // o hashchange do "voltar" refaz a vitrine: o foco volta ao cartão depois disso
    setTimeout(() => { const c = document.querySelector(`.it[data-id="${CSS.escape(id)}"]`); if (c) c.focus({ preventScroll: true }); }, 60);
  });
  $("item").addEventListener("click", e => { if (e.target === e.currentTarget) e.currentTarget.close(); });
  addEventListener("hashchange", route);
  addEventListener("pageshow", e => { if (e.persisted) { buying = null; load(); } });   // voltou do Stripe pelo botão do navegador
  $("falta").addEventListener("change", render);

  function problem(text) {
    const box = $("item").open && $("item").querySelector(".msg.err");
    if (box) { box.textContent = text; box.hidden = false; return; }
    notice("err", text);
    $("notice").scrollIntoView({ block: "center" });
  }

  async function buy(item) {
    if (buying || !item) return;
    if (!shop.nome) { location.href = LOGIN; return; }
    buying = item.id;
    $("apoiar").disabled = true;
    render();
    const r = await M.api("POST", "/api/loja/comprar", { item: item.id, lang: M.lang });
    if (r.ok && r.url) { location.href = r.url; return; }
    buying = null;
    $("apoiar").disabled = false;
    render();
    if (r.status === 401) { location.href = LOGIN; return; }
    problem(pick(ERRORS[r.erro] || ["Não deu para abrir o pagamento. Tente de novo.", "Couldn't open the payment. Try again."]));
  }
  $("apoiar").addEventListener("click", () => buy(shop && shop.itens.find(i => i.livre)));

  async function load() {
    const [r, c] = await Promise.all([M.api("GET", "/api/loja"), fetch("dados/loja.json").then(x => x.json()).catch(() => ({}))]);
    $("apoiar").disabled = false;
    if (!r.ok) {
      $("grade").setAttribute("aria-busy", "false");
      notice("err", M.t("A loja não carregou. Recarregue a página.", "The store didn't load. Reload the page."));
      return;
    }
    shop = r; colours = c; names = {}; single = {};
    for (const i of shop.itens) if (i.conteudo.length === 1) { names[i.conteudo[0]] = [i.pt, i.en]; single[i.conteudo[0]] = i.centavos; }
    if (!shop.aberta && !pedido) notice("", pick(ERRORS.loja_fechada));
    route();
  }

  // voltou do pagamento: mostra a situação e pergunta de novo enquanto estiver pendente
  async function watchOrder(tries = 0) {
    const r = await M.api("GET", "/api/loja/pedido?id=" + pedido);
    if (!r.ok) return;
    const st = STATUS[r.cancelado ? "cancelado" : r.item === "apoio" && r.situacao === "aprovado" ? "apoio" : r.situacao] || STATUS.pendente;
    const back = fromGame && r.situacao !== "pendente" ? M.t(" Pode voltar ao jogo.", " You can go back to the game.") : "";
    notice(st[0], M.t(`Pedido #${r.pedido}: ${st[1]}`, `Order #${r.pedido}: ${st[2]}`) + back);
    if (r.situacao === "aprovado") await load();
    else if (r.situacao === "pendente" && tries < 40) setTimeout(() => watchOrder(tries + 1), tries < 10 ? 3000 : 8000);
  }

  M.onLang(render);
  document.addEventListener("DOMContentLoaded", async () => {
    await load();
    if (!pedido) return;
    if (QS.get("cancelado") === "1") await M.api("POST", "/api/loja/cancelar", { pedido });
    watchOrder();
  });
}());
