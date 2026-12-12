/* MT RSS Feed — RSS reader (web app + Android app) */
(() => {
  "use strict";
  const PAGE = 40;
  // Our own Cloudflare Worker (cloudflare-worker.js) — it only answers requests from PriceDrop QA sites.
  const PROXIES = [
    (u) => "https://pd-feed-proxy.mathewdev84.workers.dev/?url=" + encodeURIComponent(u),
  ];
  const $ = (id) => document.getElementById(id);
  const WEB_VERSION = "2.0";   // raise this with every change to the web app

  // ---------- safe storage ----------
  const store = {
    get(k, d) { try { const v = localStorage.getItem("pdn." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("pdn." + k, JSON.stringify(v)); } catch {} },
  };

  const state = {
    data: { updated: 0, sources: [], items: [] },
    ott: { updated: 0, releases: [] },        // release dates from ott.json
    ottOpen: { out: true, soon: true, exp: false },
    custom: store.get("custom", []),          // [{id,name,url,cat}]
    customItems: [],
    customStatus: {},
    off: new Set(store.get("off", [])),       // disabled source ids
    saved: store.get("saved", []),            // full item objects
    read: new Set(store.get("read", [])),
    tab: "all",
    sub: "",          // Tech tab filter ("android", "apple") or OTT language ("ott-ml", "ott-ta", "ott-hi", "ott-en")
    source: "",
    q: "",
    shown: PAGE,
  };

  // ---------- helpers ----------
  const esc = (s = "") => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const ago = (t) => {
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return "now";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    if (s < 86400) return Math.floor(s / 3600) + "h ago";
    return Math.floor(s / 86400) + "d ago";
  };
  const dayLabel = (t) => {
    const d = new Date(t), now = new Date();
    const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((start(now) - start(d)) / 864e5);
    if (diff === 0) return "Today";
    if (diff === 1) return "Yesterday";
    return d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" });
  };
  const initials = (name = "") => name.replace(/[^A-Za-z0-9 ]/g, "").split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "N";
  const hash = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return "c" + (h >>> 0).toString(36); };

  function allSources() {
    return [...state.data.sources, ...state.custom.map((c) => ({
      ...c, custom: true, site: safeOrigin(c.url),
      status: state.customStatus[c.id] || "loading",
      count: state.customItems.filter((i) => i.s === c.id).length,
    }))];
  }
  function srcById(id) { return allSources().find((s) => s.id === id) || { name: id, cat: "tech" }; }
  function safeOrigin(u) { try { return new URL(u).origin; } catch { return ""; } }

  function toast(msg) {
    const t = $("toast");
    t.textContent = msg; t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), 2200);
  }

  // ---------- data ----------
  async function loadMain() {
    const res = await fetch("data/news.json?v=" + Math.floor(Date.now() / 60000), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    state.data = await res.json();
  }

  // Release dates for the OTT tab (ott.json, published as data/ott.json). If it fails, the tab still shows the headlines.
  async function loadOtt() {
    try {
      const res = await fetch("data/ott.json?v=" + Math.floor(Date.now() / 60000), { cache: "no-store" });
      if (!res.ok) return;
      const j = await res.json();
      if (j && Array.isArray(j.releases)) state.ott = j;
    } catch {}
  }

  function parseXml(text, feed) {
    const doc = new DOMParser().parseFromString(text, "text/xml");
    if (doc.querySelector("parsererror")) throw new Error("not a valid RSS feed");
    const nodes = [...doc.querySelectorAll("item, entry")].slice(0, 30);
    if (!nodes.length) throw new Error("no stories found");
    const txt = (el, sel) => { const n = el.getElementsByTagName(sel)[0]; return n ? n.textContent.trim() : ""; };
    const strip = (h) => { const d = document.createElement("div"); d.innerHTML = h; return (d.textContent || "").replace(/\s+/g, " ").trim(); };
    return nodes.map((n) => {
      let link = txt(n, "link");
      if (!link) { const l = n.querySelector("link[href]"); link = l ? l.getAttribute("href") : txt(n, "guid"); }
      const html = txt(n, "description") || txt(n, "summary") || txt(n, "content");
      let x = strip(html); if (x.length > 220) x = x.slice(0, 217).replace(/\s+\S*$/, "") + "…";
      const m = n.getElementsByTagName("media:thumbnail")[0] || n.getElementsByTagName("media:content")[0];
      const imgMatch = html.match(/<img[^>]+src=["']([^"']+)/i);
      const i = (m && m.getAttribute("url")) || (imgMatch ? imgMatch[1] : "");
      const d = Date.parse(txt(n, "pubDate") || txt(n, "published") || txt(n, "updated")) || Date.now();
      return { t: strip(txt(n, "title")), l: link, s: feed.id, d, x, i, c: [feed.cat] };
    }).filter((it) => it.t && /^https?:/.test(it.l));
  }

  async function fetchViaProxy(url) {
    let lastErr;
    for (const p of PROXIES) {
      try {
        const res = await fetch(p(url));
        if (!res.ok) throw new Error("HTTP " + res.status);
        return await res.text();
      } catch (e) { lastErr = e; }
    }
    throw lastErr;
  }

  // Accepts a feed link, or a normal website address: then it looks for the site's
  // <link rel="alternate" type="application/rss+xml"> and uses that feed instead.
  async function loadCustomFeed(feed) {
    const text = await fetchViaProxy(feed.url);
    if (/<(rss|feed|rdf:RDF)[\s>]/i.test(text.slice(0, 2000))) return parseXml(text, feed);
    const doc = new DOMParser().parseFromString(text, "text/html");
    const link = doc.querySelector('link[rel~="alternate"][type*="rss"], link[rel~="alternate"][type*="atom"]');
    if (!link) throw new Error("no RSS feed found on that page");
    feed.url = new URL(link.getAttribute("href"), feed.url).href;
    return parseXml(await fetchViaProxy(feed.url), feed);
  }

  async function loadCustom() {
    const results = await Promise.all(state.custom.map(async (f) => {
      try { const items = await loadCustomFeed(f); state.customStatus[f.id] = "ok"; return items; }
      catch (e) { state.customStatus[f.id] = e.message || "could not load"; return []; }
    }));
    state.customItems = results.flat();
  }

  // ---------- live refresh (refresh button) ----------
  // The news file is rebuilt every hour. The refresh button also reads every site's feed right now
  // through our Cloudflare proxy, and adds any stories that came out since the last hourly update.
  const ANDROID_RE = /\b(android|pixel|galaxy|samsung|one ?ui|oneplus|xiaomi|redmi|poco|oppo|vivo|realme|honor|huawei|motorola|moto g|nothing phone|qualcomm|snapdragon|wear ?os|chromebook|gemini)\b/i;
  const APPLE_RE = /\b(iphone|ipad|ios|ipados|macos|apple|mac|macbook|imac|airpods|apple watch|watchos|vision pro|siri|app store)\b/i;
  const OTT_LANGS = [["ott-ml", /\b(malayalam|mollywood|manorama ?max)\b/i], ["ott-ta", /\b(tamil|kollywood)\b/i], ["ott-hi", /\b(hindi|bollywood)\b/i], ["ott-en", /\b(english|hollywood)\b/i]];
  const titleKey = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 70);

  async function liveFeed(feed) {
    let items = null;
    for (const url of [feed.url, feed.fallback].filter(Boolean)) {
      try { items = parseXml(await fetchViaProxy(url), feed); break; } catch {}
    }
    if (!items) return [];
    const out = [];
    for (const it of items) {
      if (feed.trim) it.t = it.t.replace(new RegExp(`\\s*[-|–]\\s*(${feed.trim})\\s*$`, "i"), "");
      it.x = it.x.replace(/\s*submitted by\s+\/u\/[\s\S]*$/i, "").replace(/\b(The post|Read more|Continue reading)\b[\s\S]*$/i, "").trim();
      const text = `${it.t} ${it.x}`;
      if (feed.match && !new RegExp(feed.match, "i").test(text)) continue;
      if (feed.skip && new RegExp(feed.skip, "i").test(text)) continue;
      const cats = new Set([feed.cat]);
      if (feed.cat === "ott") { OTT_LANGS.forEach(([k, re]) => re.test(text) && cats.add(k)); if (feed.lang) cats.add(feed.lang); }
      else { if (ANDROID_RE.test(text)) cats.add("android"); if (APPLE_RE.test(text)) cats.add("apple"); }
      it.c = [...cats];
      out.push(it);
    }
    return out;
  }

  async function loadLive() {
    let feeds;
    try { feeds = await (await fetch("feeds.json?v=" + Math.floor(Date.now() / 60000), { cache: "no-store" })).json(); } catch { return 0; }
    feeds = feeds.filter((f) => !state.off.has(f.id));
    const found = [];
    let next = 0;
    const worker = async () => { while (next < feeds.length) { const f = feeds[next++]; found.push(...await liveFeed(f).catch(() => [])); } };
    await Promise.all(Array.from({ length: 8 }, worker));   // 8 sites at a time
    const links = new Set(state.data.items.map((it) => it.l.replace(/[?#].*$/, "").replace(/\/$/, "")));
    const titles = new Set(state.data.items.map((it) => titleKey(it.t)));
    const fresh = [];
    for (const it of found.sort((a, b) => a.s.startsWith("gn-") - b.s.startsWith("gn-") || b.d - a.d)) {
      const lk = it.l.replace(/[?#].*$/, "").replace(/\/$/, ""), tk = titleKey(it.t);
      if (links.has(lk) || titles.has(tk) || it.d > Date.now() + 36e5 || it.d < Date.now() - 10 * 864e5) continue;
      links.add(lk); titles.add(tk); fresh.push(it);
    }
    if (fresh.length) {
      state.data.items = [...fresh, ...state.data.items].sort((a, b) => b.d - a.d);
      for (const src of state.data.sources) src.count = state.data.items.filter((it) => it.s === src.id).length;
    }
    return fresh.length;
  }

  // Also picks up a new version of the app itself, then reloads once it's ready.
  function updateApp() {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker.getRegistration().then((reg) => {
      if (!reg) return;
      navigator.serviceWorker.addEventListener("controllerchange", () => location.reload(), { once: true });
      reg.update().catch(() => {});
    }).catch(() => {});
  }

  async function refresh(manual) {
    const btn = $("refreshBtn");
    btn.classList.add("spin");
    if (!state.data.items.length) renderSkeleton();
    try {
      await Promise.all([loadMain().catch((e) => { if (!state.data.items.length) throw e; }), loadCustom(), loadOtt()]);
      if (manual) {
        updateApp();
        render();
        toast("Checking every site for new stories…");
        const n = await loadLive();
        toast(n ? `${n} new ${n === 1 ? "story" : "stories"} added` : "You're up to date");
      }
    } catch (e) {
      if (!state.data.items.length && !state.customItems.length) {
        $("list").innerHTML = "";
        showEmpty("Could not load the news", navigator.onLine === false ? "You're offline. Connect to the internet and tap refresh." : "The news file didn't load. Tap refresh to try again.");
      }
    } finally {
      btn.classList.remove("spin");
      render();
    }
  }

  // ---------- filtering ----------
  // The Tech tab ("all") shows tech sites only; each section has its own tab.
  const SECTIONS = ["malayalam", "world", "football", "ott"];
  const TABS = ["all", ...SECTIONS, "saved", "sources"];
  function inTab(it) {
    const c = it.c || [];
    if (SECTIONS.includes(state.tab)) return c.includes(state.tab) && (!state.sub || c.includes(state.sub));
    if (state.tab === "all") {
      if (c.some((x) => SECTIONS.includes(x))) return false;
      return !state.sub || c.includes(state.sub);
    }
    return true;
  }

  function items() {
    if (state.tab === "saved") return state.saved.slice().sort((a, b) => b.d - a.d);
    const seen = new Set();
    let list = [...state.data.items, ...state.customItems].filter((it) => {
      if (seen.has(it.l)) return false; seen.add(it.l); return true;
    });
    list = list.filter((it) => !state.off.has(it.s));
    list = list.filter(inTab);
    if (state.source) list = list.filter((it) => it.s === state.source);
    if (state.q) {
      const words = state.q.toLowerCase().split(/\s+/).filter(Boolean);
      list = list.filter((it) => { const hay = (it.t + " " + it.x).toLowerCase(); return words.every((w) => hay.includes(w)); });
    }
    return list.sort((a, b) => b.d - a.d);
  }

  // ---------- render ----------
  function renderSkeleton() {
    $("list").innerHTML = Array.from({ length: 6 }, () =>
      `<div class="story" aria-hidden="true"><div><div class="sk w1"></div><div class="sk w2"></div><div class="sk w3"></div></div><div class="thumb"></div></div>`).join("");
  }

  function showEmpty(title, text) {
    const e = $("empty");
    e.innerHTML = `<strong>${esc(title)}</strong>${esc(text)}`;
    e.hidden = false;
  }

  function renderStatus() {
    const s = state.data.updated ? `Updated ${ago(state.data.updated)}` : "Loading stories…";
    const n = state.data.items.length + state.customItems.length;
    $("status").textContent = n ? `${s} · ${n} stories` : s;
  }

  function renderChips() {
    const counts = {};
    const pool = [...state.data.items, ...state.customItems].filter(inTab);
    pool.forEach((it) => (counts[it.s] = (counts[it.s] || 0) + 1));
    const srcs = allSources().filter((s) => !state.off.has(s.id) && counts[s.id]);
    const chip = (id, label, n, cat) =>
      `<button type="button" class="chip" data-src="${esc(id)}" aria-pressed="${state.source === id}">${cat ? `<span class="dot ${cat}"></span>` : ""}${esc(label)}${n != null ? ` <span class="n">${n}</span>` : ""}</button>`;
    $("chips").innerHTML = chip("", "All sites", null) + srcs.map((s) => chip(s.id, s.name, counts[s.id], s.cat)).join("");
  }

  const saveIcon = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M6 3.5h12v17l-6-4-6 4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>`;

  function storyHtml(it) {
    const src = srcById(it.s);
    const saved = state.saved.some((s) => s.l === it.l);
    const thumb = it.i
      ? `<img class="thumb" src="${esc(it.i)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-ph="${esc(initials(src.name))}">`
      : `<div class="thumb ph" aria-hidden="true">${esc(initials(src.name))}</div>`;
    const ml = src.cat === "malayalam";
    return `<article class="story${ml ? " ml" : ""}${state.read.has(it.l) ? " read" : ""}"${ml ? ' lang="ml"' : ""}>
      <a class="link" href="${esc(it.l)}" target="_blank" rel="noopener" aria-label="${esc(it.t)} — ${esc(src.name)}"></a>
      <div class="body">
        <div class="meta"><span class="dot ${esc(src.cat)}"></span><span class="src">${esc(src.name)}</span><span>·</span><time datetime="${new Date(it.d).toISOString()}">${ago(it.d)}</time></div>
        <h3>${esc(it.t)}</h3>
        ${it.x ? `<p>${esc(it.x)}</p>` : ""}
      </div>
      <div class="side">${thumb}<button type="button" class="save" data-link="${esc(it.l)}" aria-pressed="${saved}" aria-label="${saved ? "Remove from saved" : "Save for later"}">${saveIcon}</button></div>
    </article>`;
  }

  function renderList() {
    const list = items();
    const e = $("empty");
    e.hidden = true;
    if (!list.length) {
      $("list").innerHTML = "";
      $("moreBtn").hidden = true;
      if (state.tab === "saved") showEmpty("No saved stories yet", "Tap the bookmark on any story to read it later.");
      else if (state.tab === "ott" && !state.q && !state.source && !$("ottBox").hidden) { /* release dates are showing */ }
      else if (state.q) showEmpty("No matches", `Nothing found for “${state.q}”. Try a shorter word.`);
      else if (state.data.items.length) showEmpty("Nothing here", "Turn some sites back on in the Sites tab.");
      return;
    }
    const slice = list.slice(0, state.shown);
    let html = "", lastDay = "";
    for (const it of slice) {
      const d = dayLabel(it.d);
      if (d !== lastDay) { html += `<div class="day">${esc(d)}</div>`; lastDay = d; }
      html += storyHtml(it);
    }
    $("list").innerHTML = html;
    $("list").querySelectorAll("img.thumb").forEach((img) => {
      img.addEventListener("error", () => {
        const ph = document.createElement("div");
        ph.className = "thumb ph"; ph.setAttribute("aria-hidden", "true"); ph.textContent = img.dataset.ph;
        img.replaceWith(ph);
      }, { once: true });
    });
    const more = $("moreBtn");
    more.hidden = list.length <= state.shown;
    more.textContent = `Show more stories (${list.length - slice.length} left)`;
  }

  // ---------- OTT release dates ----------
  const OTT_LANG = { "ott-ml": "Malayalam", "ott-ta": "Tamil", "ott-hi": "Hindi", "ott-en": "English" };
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const parseDay = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ""); return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : 0; };

  function relHtml(r, today) {
    const d = r.day ? new Date(r.day) : null;
    const date = d
      ? `<div class="rel-date${r.day === today ? " today" : ""}"><b>${d.getDate()}</b><span>${MONTHS[d.getMonth()]}</span></div>`
      : `<div class="rel-date tba"><span>Date</span><span>TBA</span></div>`;
    const plats = (r.platforms || []).join(", ") || "Platform not announced";
    const bits = [r.lang, r.type].filter(Boolean).join(" · ");
    const dubs = (r.dubs || []).length ? ` · also ${r.dubs.join(", ")}` : "";
    const body = `${date}<div class="rel-body"><h3>${esc(r.title)}</h3><p class="rel-plat">${esc(plats)}</p><p>${esc(bits + dubs)}${r.note ? `${bits || dubs ? " · " : ""}${esc(r.note)}` : ""}</p></div>`;
    return /^https?:\/\//.test(r.link || "")
      ? `<a class="rel" href="${esc(r.link)}" target="_blank" rel="noopener">${body}</a>`
      : `<div class="rel">${body}</div>`;
  }

  function renderOtt() {
    const box = $("ottBox");
    const on = state.tab === "ott" && !state.source;
    if (!on) { box.hidden = true; return; }
    const today = (() => { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime(); })();
    const week = today - 7 * 864e5;
    const lang = (OTT_LANG[state.sub] || "").toLowerCase();
    const words = state.q.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = (state.ott.releases || []).map((r) => ({ ...r, day: parseDay(r.date) })).filter((r) => {
      if (!r.title) return false;
      if (lang && ![r.lang, ...(r.dubs || [])].some((l) => String(l || "").toLowerCase() === lang)) return false;
      const hay = [r.title, r.lang, r.type, (r.platforms || []).join(" "), (r.dubs || []).join(" "), r.note].join(" ").toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    const expected = (r) => r.status === "expected";
    const groups = [
      ["out", "Now streaming", rows.filter((r) => !expected(r) && r.day && r.day <= today && r.day >= week).sort((a, b) => b.day - a.day)],
      ["soon", "Coming soon", rows.filter((r) => !expected(r) && r.day > today).sort((a, b) => a.day - b.day)],
      ["exp", "Expected, not confirmed", rows.filter((r) => expected(r) && (!r.day || r.day >= week)).sort((a, b) => (a.day || 9e15) - (b.day || 9e15))],
    ].filter((g) => g[2].length);
    if (!groups.length) { box.hidden = true; return; }
    box.hidden = false;
    box.innerHTML =
      `<div class="rel-head"><h2>Release dates</h2><span>${state.ott.updated ? "Checked " + ago(state.ott.updated) : ""}</span></div>` +
      groups.map(([key, label, list]) =>
        `<details class="rel-group" data-group="${key}"${state.ottOpen[key] || words.length ? " open" : ""}><summary>${label} <span class="n">${list.length}</span></summary>${list.map((r) => relHtml(r, today)).join("")}</details>`).join("") +
      `<p class="rel-foot">Dates are for India. What you can watch in Qatar may differ.</p>`;
  }

  function renderSources() {
    $("sourceList").innerHTML = allSources().map((s) => {
      const ok = s.status === "ok";
      const sub = ok ? `${s.count} stories · ${s.site.replace(/^https?:\/\/(www\.)?/, "")}` : s.status === "loading" ? "Loading…" : `Not responding (${s.status})`;
      return `<div class="src-row">
        <span class="dot ${esc(s.cat)}"></span>
        <div class="info"><div class="name">${esc(s.name)}${s.custom ? ' <small class="hint">· added by you</small>' : ""}</div><div class="sub${ok || s.status === "loading" ? "" : " bad"}">${esc(sub)}</div></div>
        ${s.custom ? `<button type="button" class="rm" data-rm="${esc(s.id)}">Remove</button>` : ""}
        <label class="switch" title="Show ${esc(s.name)}"><input type="checkbox" id="sw-${esc(s.id)}" data-toggle="${esc(s.id)}" ${state.off.has(s.id) ? "" : "checked"} aria-label="Show ${esc(s.name)}"><span></span></label>
      </div>`;
    }).join("");
  }

  function render() {
    renderStatus();
    const isSources = state.tab === "sources";
    $("feedView").hidden = isSources;
    $("sourcesView").hidden = !isSources;
    $("controls").hidden = isSources;
    $("subnav").hidden = state.tab !== "all";
    $("ottnav").hidden = state.tab !== "ott";
    $("search").placeholder = state.tab === "ott" ? "Search: Netflix, ZEE5, Khalifa…" : "Search: Galaxy S26, iPhone 18, Pixel…";
    document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.tab));
    document.querySelectorAll(".subnav button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.sub === state.sub)));
    if (isSources) { $("ottBox").hidden = true; renderSources(); }
    else { renderChips(); renderOtt(); renderList(); }
  }

  // ---------- events ----------
  function setTab(tab, sub = "") {
    state.tab = tab; state.sub = tab === "all" || tab === "ott" ? sub : ""; state.shown = PAGE; state.source = "";
    store.set("tab", state.sub || tab);
    try { history.replaceState(null, "", "#" + (state.sub || tab)); } catch {}
    render();
    window.scrollTo({ top: 0 });
  }

  $("subnav").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-sub]");
    if (b) setTab("all", b.dataset.sub);
  });

  $("ottnav").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-sub]");
    if (b) setTab("ott", b.dataset.sub);
  });
  // Remember which release-date groups are open (the toggle event doesn't bubble, so listen in capture).
  $("ottBox").addEventListener("toggle", (e) => {
    const g = e.target && e.target.dataset && e.target.dataset.group;
    if (g && !state.q) state.ottOpen[g] = e.target.open;
  }, true);

  document.querySelector(".tabs").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-tab]");
    if (b) setTab(b.dataset.tab);
  });

  $("chips").addEventListener("click", (e) => {
    const b = e.target.closest(".chip");
    if (!b) return;
    state.source = state.source === b.dataset.src ? "" : b.dataset.src;
    state.shown = PAGE;
    renderChips(); renderOtt(); renderList();
  });

  let qTimer;
  $("search").addEventListener("input", (e) => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => { state.q = e.target.value.trim(); state.shown = PAGE; renderOtt(); renderList(); }, 150);
  });

  $("moreBtn").addEventListener("click", () => { state.shown += PAGE; renderList(); });

  $("list").addEventListener("click", (e) => {
    const save = e.target.closest(".save");
    if (save) {
      const link = save.dataset.link;
      const idx = state.saved.findIndex((s) => s.l === link);
      if (idx >= 0) { state.saved.splice(idx, 1); toast("Removed from saved"); }
      else {
        const it = [...state.data.items, ...state.customItems].find((i) => i.l === link);
        if (it) { state.saved.unshift(it); toast("Saved for later"); }
      }
      state.saved = state.saved.slice(0, 200);
      store.set("saved", state.saved);
      if (state.tab === "saved") renderList();
      else { save.setAttribute("aria-pressed", String(idx < 0)); save.setAttribute("aria-label", idx < 0 ? "Remove from saved" : "Save for later"); }
      return;
    }
    const link = e.target.closest("a.link");
    if (link) {
      state.read.add(link.getAttribute("href"));
      store.set("read", [...state.read].slice(-600));
      link.closest(".story").classList.add("read");
    }
  });

  $("sourceList").addEventListener("change", (e) => {
    const id = e.target.dataset.toggle;
    if (!id) return;
    if (e.target.checked) state.off.delete(id); else state.off.add(id);
    store.set("off", [...state.off]);
  });
  $("sourceList").addEventListener("click", (e) => {
    const id = e.target.dataset && e.target.dataset.rm;
    if (!id) return;
    state.custom = state.custom.filter((c) => c.id !== id);
    state.customItems = state.customItems.filter((i) => i.s !== id);
    store.set("custom", state.custom);
    renderSources();
    toast("Feed removed");
  });

  $("addForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("addName").value.trim();
    const url = $("addUrl").value.trim();
    const cat = $("addCat").value;
    const msg = $("addMsg");
    const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
    const TAB_NAMES = { android: "Tech", apple: "Tech", tech: "Tech", malayalam: "മലയാളം", world: "World", football: "Football", ott: "OTT" };
    const builtIn = state.data.sources.find((s) => s.site && host(s.site) === host(url) && !/reddit\.com/.test(url));
    if (builtIn) {
      msg.textContent = `${builtIn.name} is already in the app, in the ${TAB_NAMES[builtIn.cat] || "Tech"} tab. If it's hidden, switch it on in the list above.`;
      return;
    }
    if (state.custom.some((c) => c.url === url)) { msg.textContent = "That feed is already in your list."; return; }
    const feed = { id: hash(url), name, url, cat };
    msg.textContent = "Checking the feed…";
    try {
      const got = await loadCustomFeed(feed);
      state.custom.push(feed);
      state.customStatus[feed.id] = "ok";
      state.customItems = state.customItems.filter((i) => i.s !== feed.id).concat(got);
      store.set("custom", state.custom);
      msg.textContent = `Added ${name} with ${got.length} stories.`;
      e.target.reset();
      renderSources(); renderStatus();
    } catch (err) {
      msg.textContent = `Couldn't read that site (${err.message || "error"}). Try its feed link — it usually ends in /feed/ or .xml.`;
    }
  });

  $("refreshBtn").addEventListener("click", () => refresh(true));

  // Theme: follows the phone by default; the button forces light or dark.
  const applyTheme = (t) => {
    if (t) document.documentElement.setAttribute("data-theme", t);
    else document.documentElement.removeAttribute("data-theme");
    const dark = t ? t === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", dark ? "#141B23" : "#2447E0");
  };
  applyTheme(store.get("theme", null));
  $("themeBtn").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const next = cur === "dark" ? "light" : "dark";
    store.set("theme", next); applyTheme(next);
    toast(next === "dark" ? "Dark mode" : "Light mode");
  });

  // Start (#android and #apple open the Tech tab with that filter)
  const openAt = (location.hash || "").slice(1) || store.get("tab", "all");
  if (openAt === "android" || openAt === "apple") { state.tab = "all"; state.sub = openAt; }
  else if (OTT_LANG[openAt]) { state.tab = "ott"; state.sub = openAt; }
  else state.tab = TABS.includes(openAt) ? openAt : "all";
  render();
  refresh(false);
  setInterval(renderStatus, 60000);
  // Version numbers, shown under Settings → About. Inside the Android app, the app adds its own version.
  try {
    const apk = window.MTApp && window.MTApp.version ? window.MTApp.version() : "";
    $("appVersion").textContent = (apk ? `MT RSS Feed app ${apk} · ` : "") + `Web version ${WEB_VERSION}`;
  } catch {}
  // News is updated every hour: while the app is open, pick up the new batch without a manual refresh.
  setInterval(() => {
    if (document.visibilityState === "visible" && Date.now() - state.data.updated > 62 * 60000) refresh(false);
  }, 5 * 60000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Date.now() - state.data.updated > 30 * 60000) refresh(false);
  });

  // Offline support (works on the real site; skipped where not allowed)
  if ("serviceWorker" in navigator && location.protocol === "https:") {
    try { navigator.serviceWorker.register("sw.js").catch(() => {}); } catch {}
  }
})();
