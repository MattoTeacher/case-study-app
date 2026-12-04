// Shared code for the participant page (index.html) and the host console (host.html).
(function () {
  const CFG = window.GAME_CONFIG || {};
  const configured = !!(CFG.supabaseUrl && CFG.supabaseKey &&
    !/YOUR-/.test(CFG.supabaseUrl + CFG.supabaseKey));

  const G = (window.G = {});
  G.configured = configured;
  G.sb = configured ? window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, {
    realtime: { params: { eventsPerSecond: 20 } },   // room for live cursors on the case board
  }) : null;
  G.LETTERS = ["A", "B", "C", "D"];

  // ---------- tiny DOM helpers (all text goes in as text, never as HTML) ----------
  G.$ = (sel, root = document) => root.querySelector(sel);
  G.h = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v);
      else if (v === true) e.setAttribute(k, "");
      else e.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return e;
  };
  G.show = (el, on) => { el.hidden = !on; };

  G.configError = () => {
    document.body.prepend(G.h("div", { class: "banner error" },
      "This game isn't connected yet: add your Supabase URL and key to config.js (see SETUP.md)."));
  };

  G.errMsg = (e) => (e && (e.message || e.error_description || e.error)) || String(e);

  // ---------- data ----------
  G.loadAll = async (gameId) => {
    const sb = G.sb;
    const [game, players, turns, votes, chat] = await Promise.all([
      sb.from("games").select("*").eq("id", gameId).maybeSingle(),
      sb.from("players").select("user_id,name,joined_at").eq("game_id", gameId).order("joined_at"),
      sb.from("turns").select("*").eq("game_id", gameId).order("turn_no"),
      sb.from("votes").select("turn_no,user_id,option_index").eq("game_id", gameId),
      sb.from("chat").select("id,user_id,name,body,created_at").eq("game_id", gameId)
        .order("created_at", { ascending: false }).limit(200),
    ]);
    for (const r of [game, players, turns, votes, chat]) if (r.error) throw r.error;
    return {
      game: game.data,
      players: players.data || [],
      turns: turns.data || [],
      votes: votes.data || [],
      chat: (chat.data || []).reverse(),
    };
  };

  // Live updates: any change to this game's rows triggers a (debounced) refresh.
  // A slow poll runs as well, in case a live message is ever missed.
  G.watchGame = (gameId, refresh) => {
    let timer = null;
    const soon = () => { clearTimeout(timer); timer = setTimeout(refresh, 150); };
    const ch = G.sb.channel("game-" + gameId);
    const tables = [["games", "id"], ["players", "game_id"], ["turns", "game_id"], ["votes", "game_id"], ["chat", "game_id"]];
    for (const [table, col] of tables) {
      ch.on("postgres_changes", { event: "*", schema: "public", table, filter: `${col}=eq.${gameId}` }, soon);
    }
    ch.subscribe((status) => { if (status === "SUBSCRIBED") soon(); });
    const poll = setInterval(refresh, 20000);
    return () => { clearInterval(poll); G.sb.removeChannel(ch); };
  };

  // Votes for one scene: [{count, names[]}] x 4, plus the current user's choice.
  G.tally = (state, turnNo, myId) => {
    const names = Object.fromEntries(state.players.map((p) => [p.user_id, p.name]));
    const rows = G.LETTERS.map(() => ({ count: 0, names: [] }));
    let mine = null;
    for (const v of state.votes) {
      if (v.turn_no !== turnNo || !rows[v.option_index]) continue;
      rows[v.option_index].count++;
      rows[v.option_index].names.push(names[v.user_id] || "Someone");
      if (v.user_id === myId) mine = v.option_index;
    }
    return { rows, mine, total: rows.reduce((a, r) => a + r.count, 0) };
  };

  // ---------- story rendering (shared by both pages) ----------
  G.narrationEl = (text) => {
    const wrap = G.h("div", { class: "narration" });
    for (const para of String(text).split(/\n{2,}/)) {
      if (!para.trim()) continue;
      if (/^\s*behind the case file\s*:?\s*$/i.test(para.split("\n")[0]) || /^\s*behind the case file/i.test(para)) {
        wrap.append(G.h("p", { class: "debrief-head" }, para.trim()));
      } else {
        wrap.append(G.h("p", {}, para.trim()));
      }
    }
    return wrap;
  };

  G.renderStory = (container, state) => {
    const { game, turns } = state;
    const sig = turns.map((t) => `${t.turn_no}:${t.chosen || ""}`).join("|") + "|" + (game && game.status);
    if (container.dataset.sig === sig) return false;
    const isNew = turns.length > Number(container.dataset.count || 0);
    container.dataset.sig = sig;
    container.dataset.count = turns.length;
    container.replaceChildren();

    turns.forEach((t, i) => {
      const latest = i === turns.length - 1;
      const card = G.h("article", { class: "scene" + (latest ? " latest" : "") + (t.is_final ? " final" : "") },
        G.h("header", { class: "scene-head" },
          G.h("span", { class: "scene-no" }, t.is_final ? "Final scene" : `Scene ${t.turn_no}`),
          G.speech.supported ? G.h("button", {
            class: "btn ghost small", type: "button", "aria-label": `Read scene ${t.turn_no} aloud`,
            onclick: () => G.speech.toggle(t.narration),
          }, "Read aloud") : null),
        G.narrationEl(t.narration));
      const settled = t.chosen && !(latest && game && game.status === "voting");
      if (settled) {
        card.append(G.h("p", { class: "decision" },
          G.h("span", { class: "decision-label" }, t.chosen_custom ? "The group tried" : "The group chose"),
          t.chosen));
      }
      container.append(card);
    });
    return isNew;
  };

  G.scrollToLatest = (container) => {
    const last = container.querySelector(".scene.latest");
    if (last) last.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  };

  // Each person's colour, shared by their name chip and their board cursor.
  const NAME_COLOURS = ["#e3a74c", "#62b5a8", "#e0776a", "#8fa8ff", "#c58fe6", "#7fc97f", "#f2c14e", "#ff9fb1"];
  G.nameColour = (id) => {
    let x = 0;
    for (const ch of String(id)) x = (x * 31 + ch.charCodeAt(0)) | 0;
    return NAME_COLOURS[Math.abs(x) % NAME_COLOURS.length];
  };

  // Participants as coloured name chips in the top bar.
  G.renderPlayers = (ul, state, myId) => {
    const sig = state.players.map((p) => p.user_id + p.name).join("|");
    if (ul.dataset.sig === sig) return;
    ul.dataset.sig = sig;
    ul.replaceChildren(...(state.players.length
      ? state.players.map((p) => G.h("li", { class: "chip" + (p.user_id === myId ? " me" : ""), style: `--cc:${G.nameColour(p.user_id)}`, title: p.user_id === myId ? "You" : null }, p.name))
      : [G.h("li", { class: "chip empty" }, "No participants yet")]));
  };

  G.renderChat = (log, state, myId) => {
    const sig = state.chat.length + ":" + (state.chat.at(-1)?.id || "");
    if (log.dataset.sig === sig) return;
    const before = log.dataset.sig ? Number(log.dataset.sig.split(":")[0]) : null;
    log.dataset.sig = sig;
    if (before != null && state.chat.length > before) {
      const fresh = state.chat.slice(before).filter((m) => m.user_id !== myId).length;
      if (fresh) G.layout.chatNew(fresh);
    }
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    log.replaceChildren(...(state.chat.length ? state.chat.map((m) =>
      G.h("div", { class: "msg" + (m.user_id === myId ? " mine" : "") + (m.name === "Host" || m.name === "DM" ? " host" : "") },
        G.h("span", { class: "who" }, m.name),
        G.h("span", { class: "body" }, m.body))) : [G.h("p", { class: "muted" }, "No messages yet. Say hello!")]));
    if (nearBottom || !log.dataset.scrolled) { log.scrollTop = log.scrollHeight; log.dataset.scrolled = "1"; }
  };

  // getGameId is a function so the same form works when the host switches games.
  G.bindChat = (form, input, getGameId) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const body = input.value.trim();
      const gameId = getGameId();
      if (!body || !gameId) return;
      input.value = "";
      const { error } = await G.sb.from("chat").insert({ game_id: gameId, body });
      if (error) { input.value = body; alert("Message not sent: " + G.errMsg(error)); }
    });
  };

  G.statusText = (game, role) => {
    if (!game) return "";
    switch (game.status) {
      case "lobby": return role === "host" ? "Waiting to start. Doodle on the case board while people arrive." : "Waiting for the host to start the story. Try the case board while you wait.";
      case "thinking": return game.current_turn === 0
        ? (game.title ? "The storyteller is writing the opening scene…" : "The storyteller is planning the mystery. This can take up to two minutes…")
        : "The storyteller is writing the next scene…";
      case "voting": return role === "host" ? "Participants are voting. Pick the option to go with, or type your own." : "Vote for what the group does next. The host makes the final call.";
      case "ended": return "The case is closed. Thanks for playing!";
      default: return "";
    }
  };

  // ---------- layout: split view on wide screens, one panel at a time on phones ----------
  G.layout = {
    view: "story",
    chatOpen: false,
    unreadChat: 0,
    mobile: () => matchMedia("(max-width: 800px)").matches,
    init({ onResize } = {}) {
      const game = G.$("#gameView"), chatBox = G.$("#chatBox"), toggle = G.$("#chatToggle");
      const tabs = { story: G.$("#mTabStory"), board: G.$("#mTabBoard"), chat: G.$("#mTabChat") };
      this.onResize = onResize;
      // Chat open/closed is remembered (closed by default: most groups use voice).
      this.chatOpen = localStorage.getItem("mg-chat-open") !=== "0";
      const syncChat = () => {
        const open = this.chatOpen || (this.mobile() && this.view === "chat");
        chatBox.classList.toggle("open", open);
        toggle.setAttribute("aria-expanded", open ? "true" : "false");
        if (open) this.unreadChat = 0;
        G.$("#chatCount").textContent = this.unreadChat ? `${this.unreadChat} new` : "";
        tabs.chat.querySelector(".dot").hidden = !this.unreadChat;
        if (open) { const log = G.$("#chatLog"); log.scrollTop = log.scrollHeight; }
        if (this.onResize) requestAnimationFrame(this.onResize);
      };
      this.syncChat = syncChat;
      toggle.addEventListener("click", () => {
        this.chatOpen = !this.chatOpen;
        localStorage.setItem("mg-chat-open", this.chatOpen ? "1" : "0");
        syncChat();
      });
      // Phone tabs
      this.setView = (name) => {
        this.view = name;
        game.classList.remove("view-story", "view-board", "view-chat");
        game.classList.add("view-" + name);
        for (const [k, t] of Object.entries(tabs)) {
          t.setAttribute("aria-selected", k === name ? "true" : "false");
          if (k === name) t.querySelector(".dot").hidden = true;
        }
        syncChat();
      };
      for (const [k, t] of Object.entries(tabs)) t.addEventListener("click", () => this.setView(k));
      // Resizable split (wide screens)
      const divider = G.$("#divider");
      const saved = Number(localStorage.getItem("mg-split"));
      const setSplit = (pct) => {
        pct = Math.min(70, Math.max(30, pct));
        game.style.setProperty("--split", pct + "%");
        divider.setAttribute("aria-valuenow", String(Math.round(pct)));
        localStorage.setItem("mg-split", String(pct));
        if (this.onResize) requestAnimationFrame(this.onResize);
      };
      if (saved) setSplit(saved);
      divider.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        divider.setPointerCapture(e.pointerId);
        const move = (ev) => { const r = game.getBoundingClientRect(); setSplit(((ev.clientX - r.left) / r.width) * 100); };
        const up = () => { divider.removeEventListener("pointermove", move); divider.removeEventListener("pointerup", up); };
        divider.addEventListener("pointermove", move);
        divider.addEventListener("pointerup", up);
      });
      divider.addEventListener("keydown", (e) => {
        const cur = Number(divider.getAttribute("aria-valuenow") || 50);
        if (e.key === "ArrowLeft") { setSplit(cur - 5); e.preventDefault(); }
        if (e.key === "ArrowRight") { setSplit(cur + 5); e.preventDefault(); }
      });
      matchMedia("(max-width: 800px)").addEventListener("change", () => { this.setView(this.view); });
      this.setView("story");
    },
    // Something new happened in a panel the person can't currently see.
    ping(name) {
      if (!this.mobile() || this.view === name) return;
      const t = G.$(name === "story" ? "#mTabStory" : "#mTabBoard");
      if (t) t.querySelector(".dot").hidden = false;
    },
    chatNew(n) {
      const visible = this.mobile() ? this.view === "chat" : this.chatOpen;
      if (visible) return;
      this.unreadChat += n;
      if (this.syncChat) this.syncChat();
    },
    syncChat() {},
    setView() {},
  };

  // Voice menu in the top bar: a small pop-over with voice and speed.
  G.bindVoiceMenu = (btn, pop) => {
    if (!G.speech.supported) { btn.hidden = true; return; }
    const close = () => { pop.hidden = true; btn.setAttribute("aria-expanded", "false"); };
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      pop.hidden = !pop.hidden;
      btn.setAttribute("aria-expanded", pop.hidden ? "false" : "true");
    });
    pop.addEventListener("click", (e) => e.stopPropagation());
    document.addEventListener("click", close);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  };

  // ---------- read aloud (browser's built-in voices, free) ----------
  G.speech = {
    supported: "speechSynthesis" in window,
    voiceName: localStorage.getItem("mg-voice") || "",
    rate: Number(localStorage.getItem("mg-rate") || 1),
    speaking: false,
    voices() {
      if (!this.supported) return [];
      return speechSynthesis.getVoices().filter((v) => /^en/i.test(v.lang));
    },
    pickVoice() {
      const vs = this.voices();
      return vs.find((v) => v.name === this.voiceName) || vs.find((v) => /en-GB/i.test(v.lang)) || vs[0] || null;
    },
    speak(text) {
      if (!this.supported) return;
      speechSynthesis.cancel();
      const voice = this.pickVoice();
      const chunks = String(text).split(/\n+/).map((s) => s.trim()).filter(Boolean);
      chunks.forEach((chunk, i) => {
        const u = new SpeechSynthesisUtterance(chunk);
        if (voice) u.voice = voice;
        u.rate = this.rate;
        if (i === chunks.length - 1) u.onend = () => { this.speaking = false; };
        speechSynthesis.speak(u);
      });
      this.speaking = true;
    },
    stop() { if (this.supported) speechSynthesis.cancel(); this.speaking = false; },
    toggle(text) { if (this.supported && speechSynthesis.speaking) this.stop(); else this.speak(text); },
  };

  // Fills a <select> with available English voices and wires up saving the choice.
  G.bindVoicePicker = (select, rateInput) => {
    if (!G.speech.supported) { const p = select.closest(".voice-panel"); if (p) p.hidden = true; return; }
    const fill = () => {
      const current = G.speech.pickVoice();
      select.replaceChildren(...G.speech.voices().map((v) =>
        G.h("option", { value: v.name, selected: current && v.name === current.name }, `${v.name} (${v.lang})`)));
    };
    fill();
    speechSynthesis.addEventListener?.("voiceschanged", fill);
    select.addEventListener("change", () => {
      G.speech.voiceName = select.value;
      localStorage.setItem("mg-voice", select.value);
    });
    if (rateInput) {
      rateInput.value = G.speech.rate;
      rateInput.addEventListener("input", () => {
        G.speech.rate = Number(rateInput.value);
        localStorage.setItem("mg-rate", rateInput.value);
      });
    }
  };
})();
