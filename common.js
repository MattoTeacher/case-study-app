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
  G.LETTERS = ["A", "B", "C", "D", "E", "F"];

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
  G.loadAll = async (gameId, opts = {}) => {
    const sb = G.sb;
    const [game, players, turns, votes, chat, review] = await Promise.all([
      sb.from("games").select("*").eq("id", gameId).maybeSingle(),
      sb.from("players").select("user_id,name,joined_at,muted,board_blocked").eq("game_id", gameId).order("joined_at"),
      sb.from("turns").select("*").eq("game_id", gameId).order("turn_no"),
      sb.from("votes").select("turn_no,user_id,option_index").eq("game_id", gameId),
      sb.from("chat").select("id,user_id,name,body,created_at").eq("game_id", gameId)
        .order("created_at", { ascending: false }).limit(200),
      sb.from("case_reviews").select("review").eq("game_id", gameId).maybeSingle(),
    ]);
    for (const r of [game, players, turns, votes, chat]) if (r.error) throw r.error;
    const state = {
      game: game.data,
      players: players.data || [],
      turns: turns.data || [],
      votes: votes.data || [],
      chat: (chat.data || []).reverse(),
      review: review.data ? review.data.review : null,
      tallyCounts: null,
    };
    // This scene's suggestion round (group suggestions), if any. Suggestions
    // come back filtered: the host gets all with writers, a writer only their own.
    state.round = null;
    state.suggestions = [];
    if (state.game && state.game.current_turn) {
      const [rd, sg] = await Promise.all([
        sb.from("suggestion_rounds").select("*").eq("game_id", gameId).eq("turn_no", state.game.current_turn).maybeSingle(),
        sb.from("suggestions").select("user_id,body,dropped,created_at").eq("game_id", gameId).eq("turn_no", state.game.current_turn),
      ]);
      state.round = rd.data || null;
      state.suggestions = sg.data || [];
    }
    // When voting is anonymous, participants only get counts, never names.
    if (!opts.host && state.game && state.game.votes_anonymous && state.game.current_turn) {
      const { data } = await sb.rpc("vote_tally", { g: gameId, t: state.game.current_turn });
      state.tallyCounts = data || [];
    }
    return state;
  };

  // Live updates: any change to this game's rows triggers a (debounced) refresh.
  // A slow poll runs as well, in case a live message is ever missed.
  G.watchGame = (gameId, refresh, { myId, onPresence } = {}) => {
    let timer = null;
    const soon = () => { clearTimeout(timer); timer = setTimeout(refresh, 150); };
    const ch = G.sb.channel("game-" + gameId, { config: { presence: { key: myId || "anon" } } });
    // Presence: who has the game open right now (greys out people who've gone).
    ch.on("presence", { event: "sync" }, () => {
      const ids = new Set(Object.values(ch.presenceState()).flat().map((p) => p.user_id));
      if (onPresence) onPresence(ids);
    });
    const tables = [["games", "id"], ["players", "game_id"], ["turns", "game_id"], ["votes", "game_id"], ["chat", "game_id"]];
    for (const [table, col] of tables) {
      ch.on("postgres_changes", { event: "*", schema: "public", table, filter: `${col}=eq.${gameId}` }, soon);
    }
    ch.subscribe((status) => {
      if (status === "SUBSCRIBED") { soon(); if (myId) ch.track({ user_id: myId }); }
    });
    const poll = setInterval(refresh, 20000);
    return () => { clearInterval(poll); G.sb.removeChannel(ch); };
  };

  // Votes for one scene: [{count, names[]}] x 4, plus the current user's choice.
  G.tally = (state, turnNo, myId) => {
    const names = Object.fromEntries(state.players.map((p) => [p.user_id, p.name]));
    const rows = G.LETTERS.map(() => ({ count: 0, names: [] }));
    const mine = new Set();
    const voters = new Set();
    for (const v of state.votes) {
      if (v.turn_no !== turnNo || !rows[v.option_index]) continue;
      voters.add(v.user_id);
      if (v.user_id === myId) mine.add(v.option_index);
      if (state.tallyCounts) continue;          // anonymous: counts come from the tally
      rows[v.option_index].count++;
      rows[v.option_index].names.push(names[v.user_id] || "Someone");
    }
    if (state.tallyCounts) {
      for (const c of state.tallyCounts) if (rows[c.option_index]) rows[c.option_index].count = c.votes;
    }
    return { rows, mine, voters: voters.size, total: rows.reduce((a, r) => a + r.count, 0), anonymous: !!state.tallyCounts };
  };

  // ---------- group suggestions ----------
  // null = normal voting; otherwise which stage this scene's suggestions are at.
  G.suggestPhase = (state) => {
    const g = state.game;
    if (!g || g.option_mode !== "group" || g.status !== "voting") return null;
    const r = state.round;
    if (r && r.status === "released") return null;
    if (!r) return { phase: "none", round: null };
    if (r.status === "picked") return { phase: "picked", round: r };
    const left = new Date(r.deadline).getTime() - Date.now();
    return { phase: left > 0 ? "writing" : "locked", round: r };
  };

  // Live countdowns: any element with data-deadline shows m:ss left.
  // onExpire runs once when one reaches zero (so the page can move on).
  G.countdownEl = (deadline) => {
    const el = G.h("span", { class: "countdown", "data-deadline": deadline, "aria-live": "off" });
    G.paintCountdown(el);
    return el;
  };
  G.paintCountdown = (el) => {
    const left = Math.max(0, Math.ceil((new Date(el.dataset.deadline).getTime() - Date.now()) / 1000));
    el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    el.classList.toggle("low", left <= 10);
    return left;
  };
  G.startCountdowns = (onExpire) => setInterval(() => {
    let expired = false;
    document.querySelectorAll(".countdown[data-deadline]").forEach((el) => {
      const was = el.dataset.done === "1";
      if (G.paintCountdown(el) === 0 && !was) { el.dataset.done = "1"; expired = true; }
    });
    if (expired && onExpire) onExpire();
  }, 500);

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
    const sig = turns.map((t) => `${t.turn_no}:${t.chosen || ""}:${t.hidden ? 1 : 0}`).join("|") + "|" + (game && game.status) + "|" + (state.review ? 1 : 0);
    if (container.dataset.sig === sig) return false;
    const isNew = turns.length > Number(container.dataset.count || 0);
    container.dataset.sig = sig;
    container.dataset.count = turns.length;
    container.replaceChildren();

    turns.forEach((t, i) => {
      const latest = i === turns.length - 1;
      const card = G.h("article", { class: "scene" + (latest ? " latest" : "") + (t.is_final ? " final" : "") + (t.hidden ? " hidden-scene" : "") },
        G.h("header", { class: "scene-head" },
          G.h("span", { class: "scene-no" }, t.is_final ? "Final scene" : `Scene ${t.turn_no}`,
            t.hidden ? G.h("span", { class: "badge" }, "Hidden from participants") : null),
          G.speech.controls("scene-" + t.turn_no, t.narration)),
        G.narrationEl(t.narration));
      const settled = t.chosen && !(latest && game && game.status === "voting");
      if (settled) {
        card.append(G.h("p", { class: "decision" },
          G.h("span", { class: "decision-label" }, t.chosen_custom ? "The group tried" : "The group chose"),
          t.chosen));
      }
      container.append(card);
    });
    if (state.review) container.append(G.reviewEl(state.review));
    return isNew;
  };

  // The case review card shown after the final scene.
  G.reviewEl = (r) => {
    const h = G.h;
    const list = (items, fn) => (Array.isArray(items) && items.length ? h("ul", {}, items.map((x) => h("li", {}, fn(x)))) : h("p", { class: "muted-ink" }, "None."));
    const text = (v) => (v == null ? "" : String(v));
    const parts = [
      h("header", { class: "scene-head" }, h("span", { class: "scene-no" }, "Case review"),
        G.speech.controls("review", [r.headline, r.what_happened].filter(Boolean).join("\n"))),
      h("h3", { class: "review-headline" }, text(r.headline)),
      h("p", {}, text(r.what_happened)),
      h("h4", {}, "Clues you found"),
      list(r.clues_found, (c) => [h("strong", {}, text(c.clue)), c.meaning ? " — " + text(c.meaning) : ""]),
      h("h4", {}, "Clues you missed"),
      list(r.clues_missed, (c) => [h("strong", {}, text(c.clue)), c.where ? ` (${text(c.where)})` : "", c.meaning ? " — " + text(c.meaning) : ""]),
    ];
    if (r.red_herring && r.red_herring.clue) {
      parts.push(h("h4", {}, "The red herring"),
        h("p", {}, h("strong", {}, text(r.red_herring.clue)), r.red_herring.fell_for_it ? " (it fooled you) " : " ",
          "— ", text(r.red_herring.explanation)));
    }
    if (Array.isArray(r.puzzles) && r.puzzles.length) {
      parts.push(h("h4", {}, "Puzzles"),
        list(r.puzzles, (p) => [h("strong", {}, text(p.puzzle)), p.solved ? " — solved" : " — not solved", p.note ? ". " + text(p.note) : ""]));
    }
    if (r.other_routes) parts.push(h("h4", {}, "Another way it could have gone"), h("p", {}, text(r.other_routes)));
    if (r.standout_moment) parts.push(h("h4", {}, "Best moment"), h("p", {}, text(r.standout_moment)));
    return h("article", { class: "scene review" }, parts);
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

  // Host + participants as coloured name chips in the top bar.
  // Anyone not currently connected is greyed out.
  G.renderPlayers = (ul, state, myId, online) => {
    const g = state.game || {};
    const hostName = (g.host_name || "").trim() || "Host";
    const people = [{ user_id: g.dm_id, name: hostName, host: true }, ...state.players];
    const isOn = (id) => !online || online.has(id);
    const sig = people.map((p) => p.user_id + p.name + (isOn(p.user_id) ? 1 : 0)).join("|");
    if (ul.dataset.sig === sig) return;
    ul.dataset.sig = sig;
    ul.replaceChildren(...people.map((p) => G.h("li", {
      class: "chip" + (p.user_id === myId ? " me" : "") + (p.host ? " host" : "") + (isOn(p.user_id) ? "" : " away"),
      style: `--cc:${G.nameColour(p.user_id)}`,
      title: (p.user_id === myId ? "You" : p.name) + (p.host ? " (host)" : "") + (isOn(p.user_id) ? "" : " — not connected"),
    }, p.name, p.host ? G.h("span", { class: "chip-tag" }, "host") : null)));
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

  G.statusText = (game, role, opts = {}) => {
    if (!game) return "";
    switch (game.status) {
      case "lobby": return role === "host" ? "Waiting to start. Doodle on the case board while people arrive." : "Waiting for the host to start the story. Try the case board while you wait.";
      case "thinking": return game.current_turn === 0
        ? (game.title ? "The storyteller is writing the opening scene…" : "The storyteller is planning the mystery. This can take up to two minutes…")
        : "The storyteller is writing the next scene…";
      case "voting": {
        if (opts.hidden) return role === "host" ? "Scene 1 is ready and hidden from participants. Reveal it when everyone's here." : "The host is getting ready. The story will appear here when it starts.";
        if (opts.suggest) return role === "host" ? "Collecting suggestions from the group for this round." : "This round, the options come from the group.";
        return role === "host" ? "Participants are voting. Pick the option to go with, or type your own." : "Vote for what the group does next. The host makes the final call.";
      }
      case "ended": return "The case is closed. Thanks for playing! The case review is at the end of the story.";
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
      // Chat open/closed is remembered (open by default).
      this.chatOpen = localStorage.getItem("mg-chat-open") !== "0";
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
    current: null,     // key of what is being read (e.g. "scene-3")
    paused: false,
    token: 0,
    voices() {
      if (!this.supported) return [];
      return speechSynthesis.getVoices().filter((v) => /^en/i.test(v.lang));
    },
    pickVoice() {
      const vs = this.voices();
      return vs.find((v) => v.name === this.voiceName) || vs.find((v) => /en-GB/i.test(v.lang)) || vs[0] || null;
    },
    speak(text, key) {
      if (!this.supported) return;
      speechSynthesis.cancel();
      const my = ++this.token;
      const voice = this.pickVoice();
      const chunks = String(text).split(/\n+/).map((x) => x.trim()).filter(Boolean);
      chunks.forEach((chunk, i) => {
        const u = new SpeechSynthesisUtterance(chunk);
        if (voice) u.voice = voice;
        u.rate = this.rate;
        if (i === chunks.length - 1) u.onend = () => { if (this.token === my) { this.current = null; this.paused = false; this.notify(); } };
        speechSynthesis.speak(u);
      });
      this.current = key || "any"; this.paused = false;
      this.notify();
    },
    pause() { if (this.supported) speechSynthesis.pause(); this.paused = true; this.notify(); },
    resume() { if (this.supported) speechSynthesis.resume(); this.paused = false; this.notify(); },
    stop() { this.token++; if (this.supported) speechSynthesis.cancel(); this.current = null; this.paused = false; this.notify(); },
    // A small control group per scene: Read aloud, or Pause/Resume + Stop while that scene is being read.
    controls(key, text) {
      if (!this.supported) return null;
      const el = G.h("span", { class: "read-ctl" });
      el.dataset.key = key;
      el._text = text;
      this.paint(el);
      return el;
    },
    paint(el) {
      const key = el.dataset.key, mine = this.current === key, h = G.h;
      el.replaceChildren(...(mine
        ? [h("button", { class: "btn ghost small", type: "button", onclick: () => (this.paused ? this.resume() : this.pause()) }, this.paused ? "Resume" : "Pause"),
           h("button", { class: "btn ghost small", type: "button", onclick: () => this.stop() }, "Stop")]
        : [h("button", { class: "btn ghost small", type: "button", "aria-label": "Read this aloud", onclick: () => this.speak(el._text, key) }, "Read aloud")]));
    },
    notify() { document.querySelectorAll(".read-ctl").forEach((el) => this.paint(el)); },
    toggle(text) { if (this.current) this.stop(); else this.speak(text); },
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
