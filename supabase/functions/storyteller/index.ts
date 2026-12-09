// =====================================================================
// Storyteller relay — Supabase Edge Function (version 2)
//
// The host console calls this with one of four actions:
//   reroll  — pick a fresh random premise from the approved lists (no AI call)
//   plan    — ask the model to design the whole mystery (thinking on if possible)
//   start   — write scene 1 from the plan
//   choose  — continue the story from the group's choice
//   review  — after the final scene, write the case review (clues found and missed)
//
// Your ELM API key lives only in the Supabase secret ELM_API_KEY.
// Deploy with the function name/slug your host console calls (see host.html / config.js).
// =====================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const ELM_URL = "https://elm.edina.ac.uk/api/v1/chat/completions";
const TIME_BUDGET_MS = 140_000; // free-plan functions stop at 150s

// Only university-hosted (free) models.
const ALLOWED_MODELS: Record<string, { reasoning: boolean }> = {
  "Qwen/Qwen3.5-397B-A17B-FP8": { reasoning: true },
  "mistralai/Mistral-Small-4-119B-2603": { reasoning: true },
  "meta-llama/Llama-3.3-70B-Instruct": { reasoning: false },
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// =====================================================================
// PREMISE LISTS — edit freely. Items starting with "(spooky)" are only
// used in Spooky allowed mode; the tag is removed before use.
// =====================================================================
const SETTINGS = [
  "A natural history museum on the night before a new gallery opens",
  "A research station in Antarctica during a three-day blizzard",
  "A vintage sleeper train crossing the Highlands",
  "A Victorian glasshouse in a botanical garden",
  "A university archive's basement stacks",
  "A small island observatory on the night of a meteor shower",
  "The final round of a televised baking competition",
  "A family-run toy shop the week before Christmas",
  "A lighthouse turned holiday cottage, cut off by high tide",
  "A city library's map room during a power cut",
  "A puzzle-hunt weekend at a country house hotel",
  "A science fair in a school sports hall",
  "A canal boat on a slow trip through locks and tunnels",
  "A recording studio the night an album is finished",
  "A clockmaker's workshop full of half-mended clocks",
  "A seed vault inside a mountain",
  "A travelling circus's winter quarters",
  "A space station's hydroponic garden module",
  "(spooky) An abandoned theatre being restored for reopening",
  "(spooky) A remote chapel on a moor, during fog",
];

const PROBLEMS = [
  "A prize exhibit has been swapped for a convincing fake",
  "A sealed letter or time capsule has something in it that shouldn't be there",
  "An experiment or recipe has been quietly sabotaged",
  "Someone has gone missing, but turns out to be safe and hiding for a reason",
  "A locked room was opened overnight with no sign of how",
  "A map, will or document has been altered",
  "Messages in an unknown code keep appearing",
  "Every clock in the building shows a different time",
  "An animal has escaped, and things keep disappearing in its path",
  "A competition entry has been disqualified, and the entrant swears it's a set-up",
  "The heating, lights or power keep failing at exactly the same moment",
  "A valuable item was \"returned\" anonymously, but it's not quite the original",
  "A recording or photograph shows something that couldn't have been there",
  "A hoax has spread and everyone believes it",
  "A visitor is not who they say they are",
  "(spooky) Footsteps, music or lights with no visible source",
];

const EXPLANATIONS = [
  "A well-meant cover-up for a small mistake",
  "An old rivalry finally settled in a petty but clever way",
  "An animal was responsible all along",
  "A misunderstanding stacked on another misunderstanding",
  "Someone protecting a surprise: a proposal, a party, a gift",
  "A prank that got out of hand",
  "A forgotten mechanism, passage or machine still doing its job",
  "Two separate people meddling for different reasons",
  "An honest person framed by a coincidence",
  "A scheme to win a prize, a contract or a competition",
  "Someone trying to keep a place open or saved from sale",
  "(spooky) A genuinely supernatural cause with its own rules",
];

const PUZZLE_STYLES = [
  "A substitution cipher with a key hidden in the scene",
  "Ordering events from timestamps, tickets or diary entries",
  "Conflicting statements: who is lying, and how do we know?",
  "A physical lock: a combination built from numbers in the room",
  "A pattern in objects (colours, shapes, positions on a shelf)",
  "A floor plan or map that only makes sense when read correctly",
  "A missing-piece logic grid (who was where, when)",
  "An instruction or recipe with a deliberate error to spot",
  "Reconstructing a torn or partly burnt message",
  "A word puzzle built from labels, signs or names in the setting",
];

const CAST = [
  "The overworked caretaker who knows every shortcut",
  "The over-eager volunteer with a clipboard",
  "A rival who is rude but honest",
  "A retired expert who talks in tangents and is usually right",
  "A child who notices everything and is never asked",
  "The person in charge, who mostly wants no fuss",
  "A visiting specialist with a suspiciously good alibi",
  "A friendly animal with an important habit",
  "A newcomer who is hiding something harmless",
  "A former employee who left on bad terms",
];

// =====================================================================
// CONTENT MODES
// =====================================================================
const SHARED_RULES = [
  "Real places, historical events and historical figures may appear. Never include real living people unless the host's brief names them.",
  "Illness, medicine and health are never plot devices. Never state medical or health facts or give advice of any kind.",
  "No alcohol, drugs, gambling, romance or sexual content.",
  "Whoever is responsible has an understandable motive and is treated fairly. Nobody is mocked for who they are, and there are no stereotypes, including accents or nationalities played for laughs.",
];

const MODES: Record<string, { name: string; rules: string[] }> = {
  campus: {
    name: "Campus-friendly",
    rules: [
      "Nobody dies or has died. No murder, bodies or serious injury.",
      "No violence or threats. Peril stays mild: a storm, a locked door, a deadline, a power cut.",
      "Atmospheric spookiness is fine (empty rooms, strange sounds, flickering lights, a rumour of a ghost), but no ghost or monster ever appears, nothing is horrific, and everything has a natural explanation by the end.",
      "Wrongdoing is small and human-scale: a swap, a borrowing, sabotage, a hoax, a cover-up, a forgery.",
      ...SHARED_RULES,
    ],
  },
  spooky: {
    name: "Spooky allowed",
    rules: [
      "A death may be part of the distant backstory, off-page and never described in detail. No murder on-page, no gore, cruelty or torture.",
      "Tension and mild peril are fine. No graphic violence.",
      "Ghosts and the supernatural are allowed. Keep them eerie and atmospheric rather than horrific. The explanation may be genuinely supernatural if it follows its own consistent rules.",
      "Theft, fraud and old crimes are allowed.",
      ...SHARED_RULES,
    ],
  },
};

function modeOf(settings: Record<string, unknown> | null | undefined): string {
  const m = settings && typeof settings === "object" ? (settings as Record<string, unknown>).mode : null;
  return m === "spooky" ? "spooky" : "campus";
}

function modeBlock(mode: string): string {
  const m = MODES[mode];
  return `CONTENT RULES: ${m.name.toUpperCase()}\n${m.rules.map((r) => `- ${r}`).join("\n")}\nIf the group tries to take the story somewhere these rules don't allow, steer it back gently and in character. Never lecture.`;
}

// =====================================================================
// STYLE
// =====================================================================
const AVOID = [
  "a chill runs down your spine", "suddenly", "little did you know", "an eerie silence",
  "an eerie feeling", "your heart pounds", "something isn't right", "it was a dark and stormy night",
  "you can't shake the feeling", "all of a sudden", "out of nowhere", "the plot thickens",
];

const SAMPLE_SCENE = `The night train shudders to a stop somewhere north of Pitlochry, and every light in the dining car goes out except one: a green reading lamp above table six, where a cup of tea is still steaming.

Nobody is sitting there.

The guard, Mrs Okafor, arrives with a torch tucked under her chin and a timetable in each hand. "Signal failure," she announces, in the voice of someone who doesn't believe it. Behind her, the conductor's cabinet stands open. Its little brass key is gone, and so is the sealed envelope you were hired to deliver to Inverness by six.

On the tablecloth beside the cup, someone has arranged four sugar cubes in a neat square. One of them has been nibbled.`;

// =====================================================================
// PREMISE PICKING
// =====================================================================
type Premise = {
  mode: string; setting: string; problem: string; explanation: string;
  puzzle_styles: string[]; cast: string[];
};

function usable(list: string[], mode: string): string[] {
  return list
    .filter((x) => mode === "spooky" || !x.startsWith("(spooky)"))
    .map((x) => x.replace(/^\(spooky\)\s*/, ""));
}
function pickOne(list: string[]): string {
  return list[Math.floor(Math.random() * list.length)];
}
function pickSome(list: string[], n: number): string[] {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, n);
}
function pickPremise(mode: string): Premise {
  return {
    mode,
    setting: pickOne(usable(SETTINGS, mode)),
    problem: pickOne(usable(PROBLEMS, mode)),
    explanation: pickOne(usable(EXPLANATIONS, mode)),
    puzzle_styles: pickSome(PUZZLE_STYLES, 2),
    cast: pickSome(CAST, 3),
  };
}

// The host's future custom fields (theme, topics...). Empty in v2 unless set.
function buildBrief(settings: Record<string, unknown> | null | undefined): string {
  if (!settings || typeof settings !== "object") return "";
  const s = settings as Record<string, string>;
  const lines: string[] = [];
  const add = (label: string, value: unknown) => {
    if (typeof value === "string" && value.trim()) lines.push(`- ${label}: ${value.trim().slice(0, 600)}`);
  };
  add("Setting or theme", s.theme);
  add("Topics, facts or skills the puzzles must involve", s.topics);
  add("Who is playing", s.audience);
  add("Things to avoid", s.avoid);
  add("Other notes", s.notes);
  if (!lines.length) return "";
  return `\n\nGAME BRIEF FROM THE HOST (this overrides the premise wherever they conflict):\n${lines.join("\n")}`;
}

// =====================================================================
// PROMPTS
// =====================================================================
function planningPrompt(premise: Premise, mode: string, brief: string, target: number): Msg[] {
  const system = `You design short mystery / escape-room games played online by a small group of friends. A separate narrator will run the game from your plan, so the plan must be complete, specific and consistent. Players read every scene on screen, vote on options, and a human host confirms their choices.

${modeBlock(mode)}

PREMISE (build the mystery from these ingredients; adapt them so they fit together naturally)
- Setting: ${premise.setting}
- Problem: ${premise.problem}
- True explanation: ${premise.explanation}
- Puzzle styles to use: ${premise.puzzle_styles.join("; ")}
- Cast types to base characters on: ${premise.cast.join("; ")}${brief}

DESIGN RULES
- The game lasts about ${target} scenes. Aim for 3–4 meaningful decision points, the 2 puzzles, and a final deduction the group must make to win.
- Fair play: everything needed for the solution must be discoverable. Include details that seem minor but matter later. The red herring needs an innocent explanation.
- Puzzles must be genuinely solvable from information you will show the players, with one exact answer each. No generic riddles.
- Invent all character names. Give each character one recognisable habit.
- The ending must make earlier strange details suddenly make sense.

OUTPUT: exactly ONE JSON object, nothing else (no markdown, no code fences). Fields:
{
  "title": "short and evocative, under 6 words",
  "setting": { "description": "where and when", "details": ["3 specific physical details to reuse in scenes"] },
  "hook": "why the players are here and what they must achieve, 1-2 sentences",
  "what_really_happened": ["the true sequence of events before the players arrived, step by step"],
  "responsible": { "who": "...", "motive": "one sentence" },
  "cast": [ { "name": "...", "role": "...", "habit": "...", "knows": "...", "hides": "..." } ],
  "clues": [ { "where": "...", "described_as": "how players will see it", "meaning": "what it really means" } ],
  "red_herring": { "clue": "...", "innocent_explanation": "..." },
  "puzzles": [ { "shown_to_players": "the exact information players see", "answer": "the exact answer", "hints": ["gentle hint", "stronger hint"] } ],
  "final_deduction": { "what_to_say_or_do": "...", "close_enough": "what still counts as correct" },
  "scene_outline": ["one line per scene, about ${target} lines, from opening to reveal"],
  "content_check": "one line confirming the plan follows the content rules"
}
Use 3 cast members, 5-7 clues and exactly 2 puzzles.`;
  return [
    { role: "system", content: system },
    { role: "user", content: "Design the mystery now. Reply with the JSON object only." },
  ];
}

function sceneSystemPrompt(planJson: string, mode: string): string {
  return `You are the narrator of a short mystery game played online by a small group. Everyone reads your scenes on their own screen, votes on what to do next, and a human host confirms the group's choice. Instead of an option, the host may send a free-text action: an idea from the group, a puzzle answer, a question, or a request to repeat something. Handle these sensibly.

THE MYSTERY IS ALREADY PLANNED. This plan is your private source of truth. Follow it, reveal its clues gradually, and never change who is responsible or what the puzzle answers are. Use the setting details and character habits it lists. Never reveal the plan before the ending.

PLAN
${planJson}

${modeBlock(mode)}

HOW TO WRITE EACH SCENE
- 120 to 220 words, in two or three short paragraphs. Address the players as "you".
- Open with one specific, unusual detail, not a general mood.
- Name things precisely, and use at least one sense besides sight.
- Vary sentence length; keep surprises short.
- Give characters the habits listed in the plan.
- Put clues in plain view as ordinary details. Never label them as clues.
- End on a discovery, a question or a choice, never on a summary.
- Never use these phrases: ${AVOID.map((p) => `"${p}"`).join(", ")}.

Match the tone and texture of this example, but never reuse its setting, names or events:
"""
${SAMPLE_SCENE}
"""

CHOICES
- Offer 2 to 4 options, each a short action under 15 words, meaningfully different, none obviously "correct". The group may do something else instead.
- Choices matter: they can reveal different clues, change who the group meets, or change the route. No instant failures, and never ruin the game because one object went unexamined.

PUZZLES
- When a puzzle appears, put every piece of information from the plan's "shown_to_players" into the narration exactly, because players are reading it. Remind the group they can send an answer through the host.
- Never give an answer straight away. If the group is stuck or wrong, use the plan's hints, gentlest first.
- If the group offers a theory, respond naturally without confirming it until the evidence does.
- If asked to repeat a clue or puzzle, repeat it accurately.

THE ENDING
- Near the end, make the group state their solution (sent as free text). Judge it against the plan's "final_deduction" and "close_enough". If wrong, let the story push back and give them another chance.
- Then reveal what really happened and connect the major clues. No "you wake up" endings.
- Add a very short epilogue. Do not add an out-of-character review: a separate case review is written afterwards.
- That final reply has "game_over": true and an empty "options" list.

OUTPUT: exactly ONE JSON object and nothing else (no markdown, no code fences):
{ "narration": "the scene, with \\n\\n between paragraphs", "options": ["...", "..."], "game_over": false }`;
}

function outlineLine(plan: Record<string, unknown>, scene: number): string {
  const outline = Array.isArray(plan.scene_outline) ? plan.scene_outline as unknown[] : [];
  const line = outline[scene - 1];
  if (typeof line !== "string" || !line.trim()) return "Move toward the final deduction and the reveal.";
  const t = line.trim();
  return /[.!?]$/.test(t) ? t : t + ".";
}

function pacingNote(scene: number, target: number): string {
  if (scene >= target + 3) return "You are past the target length: bring the game to its final deduction and ending now.";
  if (scene >= target - 2) return "You should be in or approaching the climax.";
  if (scene <= Math.ceil(target * 0.5)) return "It's still early: don't rush toward the ending.";
  return "";
}

function sceneMessage(plan: Record<string, unknown>, scene: number, target: number, choice?: { text: string; custom: boolean }): string {
  const parts = [
    `Scene ${scene} of about ${target}. ${pacingNote(scene, target)}`.trim(),
    `The plan's outline for this scene: ${outlineLine(plan, scene)} Adapt it to what the group has done.`,
  ];
  if (choice) {
    parts.push(choice.custom
      ? `The host typed the group's own action or answer: "${choice.text}"`
      : `The group voted for: "${choice.text}"`);
  } else {
    parts.push("Write the opening scene: establish the setting, the hook and the first choice.");
  }
  parts.push("Reply with the JSON object only.");
  return parts.join("\n");
}

function reviewPrompt(planJson: string, transcript: string): Msg[] {
  const system = `You write the case review shown to a group after they finish a mystery game. Compare what the group actually did (the transcript) with the hidden plan. Be warm, specific and honest: credit what they found, and clearly explain what they missed. Only describe clues and events that appear in the plan or transcript; never invent new ones. Never mention "the plan" or "the transcript"; speak about "the case".

HIDDEN PLAN
${planJson}

TRANSCRIPT (each scene, then what the group chose)
${transcript}

OUTPUT: exactly ONE JSON object and nothing else (no markdown, no code fences):
{
  "headline": "one sentence on how the group did, e.g. Case solved, with one loose thread",
  "solved": true,
  "what_happened": "2-4 sentences: the true story, plainly told",
  "clues_found": [ { "clue": "short name", "meaning": "what it really showed" } ],
  "clues_missed": [ { "clue": "short name", "where": "where it could have been found", "meaning": "what it would have shown" } ],
  "red_herring": { "clue": "...", "fell_for_it": false, "explanation": "the innocent explanation" },
  "puzzles": [ { "puzzle": "short name", "solved": true, "note": "one sentence" } ],
  "other_routes": "one or two sentences on another way the story could have gone",
  "standout_moment": "one sentence on the group's best moment"
}
Use empty lists rather than inventing items.`;
  return [
    { role: "system", content: system },
    { role: "user", content: "Write the case review now. Reply with the JSON object only." },
  ];
}

function parseReview(raw: string): Record<string, unknown> {
  const r = extractJson(raw);
  if (typeof r.headline !== "string" || !r.headline.trim()) throw new Error("missing headline");
  if (typeof r.what_happened !== "string" || !r.what_happened.trim()) throw new Error("missing what happened");
  for (const k of ["clues_found", "clues_missed", "puzzles"]) if (!Array.isArray(r[k])) r[k] = [];
  return r;
}

// =====================================================================
// HELPERS
// =====================================================================
type Msg = { role: "system" | "user" | "assistant"; content: string };
type Scene = { narration: string; options: string[]; game_over: boolean };

class GameError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

function makeClock() {
  const started = Date.now();
  return { left: () => TIME_BUDGET_MS - (Date.now() - started) };
}

async function postToElm(body: Record<string, unknown>, timeoutMs: number): Promise<Response> {
  const key = Deno.env.get("ELM_API_KEY");
  if (!key) throw new GameError("The ELM_API_KEY secret hasn't been set in Supabase yet.", 500);
  if (timeoutMs < 5000) throw new GameError("Ran out of time waiting for the storyteller. Try again.", 504);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(ELM_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw new GameError("The storyteller took too long to answer.", 504);
    throw new GameError(`Couldn't reach the university AI service: ${(e as Error).message}`, 502);
  } finally {
    clearTimeout(timer);
  }
}

// One request. Returns "" if the model sent back nothing usable.
async function callOnce(model: string, think: boolean, messages: Msg[], timeoutMs: number, maxTokens: number): Promise<string> {
  const base: Record<string, unknown> = { model, messages, temperature: 0.85, max_tokens: maxTokens };
  if (ALLOWED_MODELS[model].reasoning) base.reasoning_effort = think ? "high" : "none";

  const t0 = Date.now();
  let res = await postToElm({ ...base, response_format: { type: "json_object" } }, timeoutMs);
  if (res.status === 400) res = await postToElm(base, timeoutMs - (Date.now() - t0));

  if (!res.ok) {
    const text = (await res.text()).slice(0, 400);
    if (res.status === 401) throw new GameError("The university AI service rejected the API key. Check the ELM_API_KEY secret.", 502);
    if (res.status === 404) throw new GameError(`The model "${model}" wasn't found on the university AI service.`, 502);
    if (res.status === 429) throw new GameError("The API key's quota has been reached. Try again later.", 429);
    throw new GameError(`The university AI service returned an error (${res.status}): ${text}`, 502);
  }
  const data = await res.json().catch(() => null);
  const msg = data?.choices?.[0]?.message ?? {};
  for (const field of [msg.content, msg.reasoning_content, msg.reasoning]) {
    if (typeof field === "string" && field.includes("{")) return field;
  }
  return "";
}

function extractJson(raw: string): Record<string, unknown> {
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("no JSON object found");
  return JSON.parse(text.slice(start, end + 1));
}

function parseScene(raw: string): Scene {
  const obj = extractJson(raw);
  const narration = typeof obj.narration === "string" ? obj.narration.trim() : "";
  if (!narration) throw new Error("missing narration");
  const game_over = obj.game_over === true;
  let options: string[] = Array.isArray(obj.options)
    ? (obj.options as unknown[]).filter((o) => typeof o === "string" && (o as string).trim())
        .map((o) => (o as string).trim().replace(/^([A-Da-d]|[1-4])[.):]\s+/, "").slice(0, 160))
    : [];
  options = options.slice(0, 4);
  if (!game_over && options.length === 0) throw new Error("missing options");
  return { narration, options: game_over ? [] : options, game_over };
}

function parsePlan(raw: string): Record<string, unknown> {
  const plan = extractJson(raw);
  if (typeof plan.title !== "string" || !plan.title.trim()) throw new Error("missing title");
  if (typeof plan.hook !== "string" || !plan.hook.trim()) throw new Error("missing hook");
  if (!plan.responsible) throw new Error("missing who is responsible");
  if (!Array.isArray(plan.puzzles) || plan.puzzles.length < 1) throw new Error("missing puzzles");
  if (!Array.isArray(plan.scene_outline) || plan.scene_outline.length < 3) throw new Error("missing scene outline");
  plan.title = (plan.title as string).trim().slice(0, 120);
  return plan;
}

// Ask, parse, and if the shape is wrong ask once more to fix it (time permitting).
async function askAndParse<T>(
  model: string, think: boolean, messages: Msg[], clock: { left: () => number },
  maxTokens: number, parse: (raw: string) => T, timeoutMs?: number,
): Promise<T> {
  let raw = await callOnce(model, think, messages, Math.min(timeoutMs ?? clock.left(), clock.left()), maxTokens);
  if (!raw && clock.left() > 20000) raw = await callOnce(model, think, messages, clock.left(), maxTokens);
  if (!raw) throw new GameError("The storyteller sent back an empty reply. Try again.", 502);
  try {
    return parse(raw);
  } catch (err) {
    if (clock.left() < 20000) throw new GameError("The storyteller's reply wasn't in the expected format. Try again.", 502);
    const fix: Msg[] = [
      ...messages,
      { role: "assistant", content: raw },
      { role: "user", content: `That reply couldn't be used (${(err as Error).message}). Send it again as ONE valid JSON object with the fields described, and nothing else.` },
    ];
    const raw2 = await callOnce(model, false, fix, clock.left(), maxTokens);
    try { return parse(raw2); } catch {
      throw new GameError("The storyteller's reply wasn't in the expected format twice in a row. Try again, or switch model.", 502);
    }
  }
}

// =====================================================================
// MAIN HANDLER
// =====================================================================
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  const clock = makeClock();

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: userData } = await admin.auth.getUser(jwt);
  const user = userData?.user;
  if (!user) return json({ error: "Please sign in again." }, 401);

  let body: { action?: string; game_id?: string; choice?: string; custom?: boolean };
  try { body = await req.json(); } catch { return json({ error: "Bad request." }, 400); }
  const { action, game_id } = body;
  if (!game_id || !["reroll", "plan", "start", "choose", "review"].includes(action ?? "")) return json({ error: "Bad request." }, 400);

  const { data: game } = await admin.from("games").select("*").eq("id", game_id).maybeSingle();
  if (!game || game.dm_id !== user.id) return json({ error: "Only this game's host can do that." }, 403);
  if (!ALLOWED_MODELS[game.model]) return json({ error: "That model isn't allowed." }, 400);
  const mode = modeOf(game.settings);
  const started = Date.now();
  const log = async (ok: boolean, error?: string) => {
    await admin.from("game_log").insert({
      game_id, action, model: game.model, mode, ms: Date.now() - started, ok, error: error ?? null,
    });
  };

  // ---------- review: after the final scene ----------
  if (action === "review") {
    if (game.status !== "ended") return json({ error: "The case review is written once the game has ended." }, 409);
    try {
      const { data: sec } = await admin.from("game_secrets").select("secret").eq("game_id", game_id).maybeSingle();
      if (!sec?.secret) throw new GameError("This game has no plan to review against.", 409);
      const { data: turns } = await admin.from("turns").select("turn_no, narration, chosen, chosen_custom")
        .eq("game_id", game_id).order("turn_no");
      const transcript = (turns ?? []).map((t) =>
        `Scene ${t.turn_no}:\n${t.narration}` + (t.chosen ? `\nThe group ${t.chosen_custom ? "tried" : "chose"}: ${t.chosen}` : "")
      ).join("\n\n");
      const review = await askAndParse(game.model, false, reviewPrompt(sec.secret, transcript), clock, 3000, parseReview);
      const { error } = await admin.from("case_reviews").upsert({ game_id, review, created_at: new Date().toISOString() });
      if (error) throw new GameError(`Couldn't save the review: ${error.message}`, 500);
      await admin.from("games").update({ vote_rev: (game.vote_rev ?? 0) + 1 }).eq("id", game_id);
      await log(true);
      return json({ ok: true });
    } catch (err) {
      const message = err instanceof GameError ? err.message : `Something went wrong: ${(err as Error).message}`;
      await log(false, message);
      return json({ error: message }, err instanceof GameError ? err.status : 500);
    }
  }

  const expected = action === "choose" ? "voting" : "lobby";
  if (game.status !== expected) {
    const why = game.status === "thinking" ? "The storyteller is already working."
      : game.status === "ended" ? "This game has ended."
      : expected === "lobby" ? "This game has already started." : "The game hasn't started yet.";
    return json({ error: why }, 409);
  }

  const { data: secrets } = await admin.from("game_secrets")
    .select("premise, secret, history").eq("game_id", game_id).maybeSingle();

  // ---------- reroll: no AI call, no lock needed ----------
  if (action === "reroll") {
    const premise = pickPremise(mode);
    const { error } = await admin.from("game_secrets")
      .upsert({ game_id, premise, secret: null, history: [], updated_at: new Date().toISOString() });
    if (error) return json({ error: `Couldn't save the premise: ${error.message}` }, 500);
    await admin.from("games").update({ title: null, last_error: null }).eq("id", game_id);
    return json({ ok: true, premise });
  }

  let choice = "";
  const custom = body.custom === true;
  if (action === "choose") {
    choice = String(body.choice ?? "").trim().slice(0, 500);
    if (!choice) return json({ error: "No choice was sent." }, 400);
  }
  if (action === "start" && !secrets?.secret) return json({ error: "Plan the mystery first." }, 409);

  // Lock the game so two clicks can't run at once.
  const { data: locked } = await admin.from("games")
    .update({ status: "thinking", last_error: null })
    .eq("id", game_id).eq("status", expected).select("id");
  if (!locked?.length) return json({ error: "Someone else just moved the game on. Refresh and try again." }, 409);

  try {
    // ---------- plan: design the whole mystery ----------
    if (action === "plan") {
      const premise: Premise = secrets?.premise ?? pickPremise(mode);
      const messages = planningPrompt(premise, mode, buildBrief(game.settings), game.target_turns);
      const canThink = ALLOWED_MODELS[game.model].reasoning;
      let plan: Record<string, unknown>;
      try {
        // Thinking helps planning. Give it most of the time, then fall back to a quick plan.
        plan = await askAndParse(game.model, canThink, messages, clock, canThink ? 14000 : 6000, parsePlan,
          canThink ? 95_000 : undefined);
      } catch (err) {
        if (!canThink || !(err instanceof GameError) || clock.left() < 30000) throw err;
        plan = await askAndParse(game.model, false, messages, clock, 6000, parsePlan);
      }
      const { error } = await admin.from("game_secrets").upsert({
        game_id, premise, secret: JSON.stringify(plan, null, 2), history: [],
        updated_at: new Date().toISOString(),
      });
      if (error) throw new GameError(`Couldn't save the plan: ${error.message}`, 500);
      await admin.from("games").update({ status: "lobby", title: plan.title, last_error: null }).eq("id", game_id);
      await log(true);
      return json({ ok: true, title: plan.title });
    }

    // ---------- start / choose: write a scene ----------
    const plan = JSON.parse(secrets!.secret as string) as Record<string, unknown>;
    const nextTurn = game.current_turn + 1;
    let history: Msg[];
    if (action === "start") {
      history = [{ role: "system", content: sceneSystemPrompt(secrets!.secret as string, mode) }];
    } else {
      history = Array.isArray(secrets?.history) ? secrets!.history as Msg[] : [];
      if (!history.length) throw new GameError("This game's story history is missing.", 500);
    }
    const userMsg: Msg = {
      role: "user",
      content: sceneMessage(plan, nextTurn, game.target_turns, action === "choose" ? { text: choice, custom } : undefined),
    };
    const messages = [...history, userMsg];
    const maxTokens = game.reasoning === "high" && ALLOWED_MODELS[game.model].reasoning ? 12000 : 3000;
    const scene = await askAndParse(game.model, game.reasoning === "high", messages, clock, maxTokens, parseScene);

    const newHistory = [...messages, { role: "assistant", content: JSON.stringify(scene) }];
    const s1 = await admin.from("game_secrets")
      .update({ history: newHistory, updated_at: new Date().toISOString() }).eq("game_id", game_id);
    if (s1.error) throw new GameError(`Couldn't save the story: ${s1.error.message}`, 500);

    if (action === "choose") {
      const s2 = await admin.from("turns").update({ chosen: choice, chosen_custom: custom })
        .eq("game_id", game_id).eq("turn_no", game.current_turn);
      if (s2.error) throw new GameError(`Couldn't save the choice: ${s2.error.message}`, 500);
    }
    const s3 = await admin.from("turns").insert({
      game_id, turn_no: nextTurn, narration: scene.narration, options: scene.options, is_final: scene.game_over,
      // Scene 1 is prepared in advance and stays hidden until the host reveals it.
      hidden: action === "start",
    });
    if (s3.error) throw new GameError(`Couldn't save the scene: ${s3.error.message}`, 500);

    const s4 = await admin.from("games").update({
      current_turn: nextTurn, status: scene.game_over ? "ended" : "voting", last_error: null,
    }).eq("id", game_id);
    if (s4.error) throw new GameError(`Couldn't update the game: ${s4.error.message}`, 500);

    await log(true);
    return json({ ok: true, turn: nextTurn, game_over: scene.game_over });
  } catch (err) {
    const message = err instanceof GameError ? err.message : `Something went wrong: ${(err as Error).message}`;
    const status = err instanceof GameError ? err.status : 500;
    await admin.from("games").update({ status: expected, last_error: message }).eq("id", game_id);
    await log(false, message);
    return json({ error: message }, status);
  }
});
