// Case board: a small shared whiteboard with live cursors.
// Positions are stored as fractions of the board (0–1), so a mark lands in
// the same place on a phone, a laptop or a big screen.
//
// Live traffic (cursors, strokes being drawn, erasing) goes over Supabase
// Realtime broadcast and is never stored. Finished strokes are saved to the
// board_strokes table so late joiners see the board as it is.
(function () {
  const { h } = G;
  const PENS = [
    { name: "Ink", hex: "#26211b" },
    { name: "Red", hex: "#c0392b" },
    { name: "Blue", hex: "#1f5fbf" },
    { name: "Green", hex: "#1d7a44" },
    { name: "Amber", hex: "#b7791f" },
  ];
  const ASPECT = 0.625;   // height = 62.5% of width (16:10)
  const PEN_WIDTH = 4;    // in thousandths of the board's width
  const TICK_MS = 80;     // how often live updates are sent (~12 a second)


  const newId = () => (crypto.randomUUID ? crypto.randomUUID()
    : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
        (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
  const r4 = (n) => Math.round(n * 10000) / 10000;

  G.initBoard = function ({ root, gameId, myId, isDm, getName, onActivity, getFileName }) {
    const sb = G.sb;
    let tool = "pen", pen = PENS[0].hex, locked = false, lockReason = "", destroyed = false;
    const strokes = new Map();        // id -> {id, user_id, color, width, points[]}
    const live = new Map();           // stroke id -> stroke being drawn by someone else
    const cursors = new Map();        // user id -> {el, last}
    let drawing = null, pending = [], lastSent = null, myCursor = null, cursorDirty = false, erasing = false;

    // ---------- DOM ----------
    const penButtons = PENS.map((p) => h("button", {
      type: "button", class: "swatch", title: p.name, "aria-label": `${p.name} pen`, style: `--sw:${p.hex}`,
      onclick: () => { pen = p.hex; tool = "pen"; syncTools(); },
    }));
    const eraserBtn = h("button", { type: "button", class: "btn small tool", onclick: () => { tool = "eraser"; syncTools(); } }, "Eraser");
    const undoBtn = h("button", { type: "button", class: "btn small tool", onclick: undo }, "Undo");
    const saveBtn = h("button", { type: "button", class: "btn small", title: "Download the board as a picture", onclick: saveImage }, "Save image");
    const dmTools = isDm ? [
      h("button", { type: "button", class: "btn small tool", id: "boardLockBtn", title: "Stop participants drawing", onclick: toggleLock }, "Lock"),
      h("button", { type: "button", class: "btn small danger", title: "Clear the board for everyone", onclick: clearAll }, "Clear"),
    ] : [];
    const toolbar = h("div", { class: "board-tools", role: "toolbar", "aria-label": "Case board tools" },
      h("div", { class: "swatches" }, penButtons), eraserBtn, undoBtn, h("span", { class: "spacer" }), saveBtn, ...dmTools);
    const canvas = h("canvas", { class: "board-canvas", "aria-label": "Shared case board. Draw with a mouse, pen or finger." });
    const layer = h("div", { class: "cursor-layer", "aria-hidden": "true" });
    const wrap = h("div", { class: "board-wrap" }, canvas, layer);
    const note = h("p", { class: "tip board-note" });
    root.replaceChildren(toolbar, wrap, note);
    const ctx = canvas.getContext("2d");

    function syncTools() {
      penButtons.forEach((b, i) => b.classList.toggle("on", tool === "pen" && PENS[i].hex === pen));
      eraserBtn.classList.toggle("on", tool === "eraser");
      const off = locked && !isDm;
      [...penButtons, eraserBtn, undoBtn].forEach((b) => { b.disabled = off; });
      wrap.classList.toggle("eraser", tool === "eraser");
      wrap.classList.toggle("locked", off);
      note.textContent = off ? (lockReason === "blocked" ? "The host has turned off drawing for you." : lockReason === "ended" ? "The game has ended. You can still save the board as an image." : "The host has locked the board for now.")
        : isDm && locked ? "The board is locked for players. You can still draw."
        : "Everyone sees the same board. Sketch maps, circle clues, line up timelines.";
      const lb = root.querySelector("#boardLockBtn");
      if (lb) lb.textContent = locked ? "Unlock" : "Lock";
    }

    // ---------- drawing ----------
    let W = 0, H = 0, dpr = 1;
    function resize() {
      const w = wrap.clientWidth;
      if (!w) return;
      dpr = window.devicePixelRatio || 1;
      W = w; H = Math.round(w * ASPECT);
      wrap.style.height = H + "px";
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      canvas.style.width = W + "px"; canvas.style.height = H + "px";
      redraw();
    }
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    function paint(s) {
      const p = s.points;
      if (!p || p.length < 2) return;
      ctx.strokeStyle = s.color; ctx.fillStyle = s.color;
      ctx.lineWidth = Math.max(1.5, (s.width / 1000) * W);
      ctx.lineCap = "round"; ctx.lineJoin = "round";
      if (p.length === 2) {
        ctx.beginPath(); ctx.arc(p[0] * W, p[1] * H, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill(); return;
      }
      ctx.beginPath(); ctx.moveTo(p[0] * W, p[1] * H);
      for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i] * W, p[i + 1] * H);
      ctx.stroke();
    }
    let frame = 0;
    function redraw() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, W, H);
        for (const s of strokes.values()) paint(s);
        for (const s of live.values()) paint(s);
        if (drawing) paint(drawing);
      });
    }

    const posOf = (e) => {
      const r = canvas.getBoundingClientRect();
      return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
    };

    canvas.addEventListener("pointerdown", (e) => {
      if (locked && !isDm) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      const [x, y] = posOf(e);
      myCursor = [x, y]; cursorDirty = true;
      if (tool === "pen") {
        drawing = { id: newId(), user_id: myId, color: pen, width: PEN_WIDTH, points: [r4(x), r4(y)] };
        pending = [r4(x), r4(y)];
        redraw();
      } else {
        erasing = true; eraseAt(x, y);
      }
    });
    canvas.addEventListener("pointermove", (e) => {
      const [x, y] = posOf(e);
      myCursor = [x, y]; cursorDirty = true;
      if (drawing) {
        const p = drawing.points, lx = p[p.length - 2], ly = p[p.length - 1];
        if (Math.hypot(x - lx, (y - ly) * ASPECT) < 0.002) return;
        if (p.length >= 7998) { finishStroke(); return; }
        p.push(r4(x), r4(y)); pending.push(r4(x), r4(y));
        redraw();
      } else if (erasing) {
        eraseAt(x, y);
      }
    });
    const end = () => { if (drawing) finishStroke(); erasing = false; };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
    canvas.addEventListener("pointerleave", () => { if (!drawing) { myCursor = null; cursorDirty = true; } });

    async function finishStroke() {
      const s = drawing;
      drawing = null;
      strokes.set(s.id, s);
      flush(true, s);
      redraw();
      const { error } = await sb.from("board_strokes").insert({
        id: s.id, game_id: gameId, color: s.color, width: s.width, points: s.points,
      });
      if (error) {
        strokes.delete(s.id);
        send("erase", { ids: [s.id] });
        redraw();
        note.textContent = "That line didn't save: " + G.errMsg(error);
      }
    }

    function eraseAt(x, y) {
      const hits = [];
      const rad = 0.018;
      for (const s of strokes.values()) {
        const p = s.points;
        for (let i = 0; i < p.length; i += 2) {
          if (Math.hypot(p[i] - x, (p[i + 1] - y) * ASPECT) < rad) { hits.push(s.id); break; }
        }
      }
      if (hits.length) removeStrokes(hits, true);
    }

    async function removeStrokes(ids, share) {
      ids.forEach((id) => strokes.delete(id));
      redraw();
      if (share) {
        send("erase", { ids });
        const { error } = await sb.from("board_strokes").delete().in("id", ids);
        if (error) note.textContent = "Couldn't rub that out: " + G.errMsg(error);
      }
    }

    function undo() {
      const mine = [...strokes.values()].filter((s) => s.user_id === myId);
      if (mine.length) removeStrokes([mine[mine.length - 1].id], true);
    }

    async function clearAll() {
      if (!confirm("Clear the whole board for everyone?")) return;
      const { error } = await sb.rpc("clear_board", { g: gameId });
      if (error) { alert(G.errMsg(error)); return; }
      strokes.clear(); live.clear(); redraw();
      send("clear", {});
    }

    // Download the board as a PNG on the paper background (works even when locked).
    function saveImage() {
      const out = document.createElement("canvas");
      out.width = canvas.width; out.height = canvas.height;
      const o = out.getContext("2d");
      o.fillStyle = "#f4ecdb";
      o.fillRect(0, 0, out.width, out.height);
      o.drawImage(canvas, 0, 0);
      const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-");
      const base = (getFileName ? getFileName() : "case-board").replace(/[^a-z0-9-]+/gi, "-").replace(/^-|-$/g, "") || "case-board";
      out.toBlob((blob) => {
        if (!blob) { note.textContent = "Couldn't make the image."; return; }
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `${base}-${stamp}.png`;
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      }, "image/png");
    }

    async function toggleLock() {
      const { error } = await sb.from("games").update({ board_locked: !locked }).eq("id", gameId);
      if (error) alert(G.errMsg(error));
    }

    // ---------- live sync ----------
    const ch = sb.channel("board-" + gameId, { config: { broadcast: { self: false } } });
    function send(event, payload) {
      if (destroyed) return;
      ch.send({ type: "broadcast", event, payload: { ...payload, u: myId } });
    }
    // One combined message per tick: cursor position plus any new points.
    function flush(done, finished) {
      const s = finished || drawing;
      if (!cursorDirty && !pending.length && !done) return;
      const msg = { n: getName(), c: myCursor ? [r4(myCursor[0]), r4(myCursor[1])] : null };
      if (s && (pending.length || done)) msg.s = { id: s.id, c: s.color, w: s.width, p: pending, d: !!done };
      send("m", msg);
      pending = []; cursorDirty = false;
    }
    const ticker = setInterval(() => flush(false), TICK_MS);

    ch.on("broadcast", { event: "m" }, ({ payload: m }) => {
      if (!m || m.u === myId) return;
      showCursor(m.u, m.n, m.c);
      if (m.s && m.s.id) {
        let s = live.get(m.s.id);
        if (!s && !strokes.has(m.s.id)) {
          s = { id: m.s.id, user_id: m.u, color: m.s.c, width: m.s.w, points: [] };
          live.set(s.id, s);
        }
        if (s && Array.isArray(m.s.p)) s.points.push(...m.s.p);
        if (m.s.d && s) { live.delete(s.id); strokes.set(s.id, s); }
        redraw();
        if (onActivity) onActivity();
      }
    });
    ch.on("broadcast", { event: "erase" }, ({ payload }) => {
      (payload.ids || []).forEach((id) => { strokes.delete(id); live.delete(id); });
      redraw();
    });
    ch.on("broadcast", { event: "clear" }, () => { strokes.clear(); live.clear(); redraw(); if (onActivity) onActivity(); });
    ch.subscribe((status) => { if (status === "SUBSCRIBED") reload(); });

    function showCursor(uid, name, pos) {
      let c = cursors.get(uid);
      if (!pos) { if (c) { c.el.remove(); cursors.delete(uid); } return; }
      if (!c) {
        const colour = G.nameColour(uid);
        const el = h("div", { class: "cursor", style: `--cc:${colour}` },
          h("span", { class: "pointer" }), h("span", { class: "who" }, name || "Someone"));
        layer.append(el);
        c = { el };
        cursors.set(uid, c);
      }
      c.el.querySelector(".who").textContent = name || "Someone";
      c.el.style.left = pos[0] * 100 + "%";
      c.el.style.top = pos[1] * 100 + "%";
      c.last = Date.now();
    }
    const sweeper = setInterval(() => {
      for (const [uid, c] of cursors) if (Date.now() - c.last > 5000) { c.el.remove(); cursors.delete(uid); }
    }, 1000);

    // ---------- load saved strokes ----------
    async function reload() {
      const { data, error } = await sb.from("board_strokes")
        .select("id,user_id,color,width,points").eq("game_id", gameId).order("created_at");
      if (error) { note.textContent = "Couldn't load the board: " + G.errMsg(error); return; }
      strokes.clear();
      for (const s of data) strokes.set(s.id, s);
      redraw();
    }
    const onVisible = () => { if (document.visibilityState === "visible") reload(); };
    document.addEventListener("visibilitychange", onVisible);

    syncTools();
    resize();

    return {
      setLocked(v, reason) { if (locked !== !!v || lockReason !== (reason || "")) { locked = !!v; lockReason = reason || ""; syncTools(); } },
      resize,
      reload,
      destroy() {
        destroyed = true;
        clearInterval(ticker); clearInterval(sweeper);
        ro.disconnect();
        document.removeEventListener("visibilitychange", onVisible);
        sb.removeChannel(ch);
        root.replaceChildren();
      },
    };
  };
})();
