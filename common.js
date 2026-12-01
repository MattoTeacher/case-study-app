// Shared code for the player page (index.html) and the DM console (dm.html).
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

  G.renderPlayers = (ul, state) => {
    ul.replaceChildren(...(state.players.length
      ? state.players.map((p) => G.h("li", {}, p.name))
      : [G.h("li", { class: "muted" }, "No one has joined yet")]));
  };

  G.renderChat = (log, state, myId) => {
    const sig = state.chat.length + ":" + (state.chat.at(-1)?.id || "");
    if (log.dataset.sig === sig) return;
    log.dataset.sig = sig;
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    log.replaceChildren(...(state.chat.length ? state.chat.map((m) =>
      G.h("div", { class: "msg" + (m.user_id === myId ? " mine" : "") + (m.name === "DM" ? " dm" : "") },
        G.h("span", { class: "who" }, m.name),
        G.h("span", { class: "body" }, m.body))) : [G.h("p", { class: "muted" }, "No messages yet. Say hello!")]));
    if (nearBottom || !log.dataset.scrolled) { log.scrollTop = log.scrollHeight; log.dataset.scrolled = "1"; }
  };

  // getGameId is a function so the same form works when the DM switches games.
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
      case "lobby": return role === "dm" ? "Waiting to start. Start the story when everyone's here." : "Waiting for the DM to start the story…";
      case "thinking": return game.current_turn === 0
        ? (game.title ? "The storyteller is writing the opening scene…" : "The storyteller is planning the mystery. This can take up to two minutes…")
        : "The storyteller is writing the next scene…";
      case "voting": return role === "dm" ? "Players are voting. Pick the option to go with, or type your own." : "Vote for what the group does next. The DM makes the final call.";
      case "ended": return "The case is closed. Thanks for playing!";
      default: return "";
    }
  };

  // ---------- Story / Case board tabs ----------
  G.tabs = {
    current: "story",
    init(onShow) {
      const tabs = { story: G.$("#tabStory"), board: G.$("#tabBoard") };
      const panels = { story: G.$("#storyView"), board: G.$("#boardView") };
      const show = (name) => {
        this.current = name;
        for (const k of Object.keys(tabs)) {
          tabs[k].setAttribute("aria-selected", k === name ? "true" : "false");
          tabs[k].tabIndex = k === name ? 0 : -1;
          panels[k].hidden = k !== name;
        }
        tabs[name].querySelector(".dot").hidden = true;
        if (onShow) onShow(name);
      };
      tabs.story.addEventListener("click", () => show("story"));
      tabs.board.addEventListener("click", () => show("board"));
      for (const t of Object.values(tabs)) t.addEventListener("keydown", (e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
          const next = this.current === "story" ? "board" : "story";
          show(next); tabs[next].focus();
        }
      });
      this.ping = (name) => { if (this.current !== name) tabs[name].querySelector(".dot").hidden = false; };
      show("story");
    },
    ping() {},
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
