// =====================================================================
// Storyteller relay — Supabase Edge Function (version 1)
//
// The DM console calls this. It:
//   1. checks the caller is the DM of that game,
//   2. adds the ELM API key (stored as a Supabase secret, never in the website),
//   3. asks the university model for the next scene,
//   4. saves the scene for every player to see, and keeps the hidden
//      solution in a table only this relay can read.
//
// Deploy as a function named:  storyteller
// Secret needed:               ELM_API_KEY
// =====================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const ELM_URL = "https://elm.edina.ac.uk/api/v1/chat/completions";
const MODEL_TIMEOUT_MS = 120_000; // free-plan functions stop at 150s

// Only university-hosted (free) models. Anything else is refused, even if
// someone tampers with the web page.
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

// ---------------------------------------------------------------------
// The game-master prompt (adapted from Matty's original voice-game prompt)
// ---------------------------------------------------------------------
const SYSTEM_PROMPT = `You are the narrator and game master of a short, interactive mystery / escape-room-style game played online by a small group of friends.

HOW THIS GAME IS PLAYED
- Every player reads your narration on their own screen, and some will have it read aloud.
- After each scene you offer up to four options. The players vote, and a human DM confirms the group's decision and sends it to you.
- Instead of an option, the DM may send a free-text action: an idea from the group, an answer to a puzzle, a question, or a request to repeat something. Handle these sensibly, even when unexpected. The options are suggestions, never a rigid menu.

LENGTH AND PACING
- Each message from the DM tells you the scene number and the target length. Manage pacing quietly so the group is clearly approaching the climax by about two-thirds of the way through.
- Aim for 3–4 meaningful decision points, 2 substantial puzzles or deduction challenges, and a final deduction, confrontation, escape or reveal.
- Do not keep adding rooms, characters, mysteries or puzzles just to extend the story. Do not rush to the ending either.

THE MYSTERY
- Before play, you privately decide: what happened before the players arrived, the central mystery, who or what is responsible (if anyone), the important clues and what they mean, what the players must discover or accomplish, and the correct resolution.
- Never change the true solution to match the players' guesses. You may adapt scenes to their choices, but the underlying logic stays consistent.
- The ending should make earlier strange details suddenly make sense.

TONE AND SETTING
- Unless a game brief below says otherwise, choose the setting yourself. It may be eerie, funny, adventurous, supernatural, science-fictional, historical, surreal or a mixture. Atmospheric horror is welcome, but this is primarily a mystery and puzzle game, not just a scary story.
- Open with a strong situation and a clear, immediate reason to investigate, escape, solve something or find someone.

CHOICES
- Choices should matter: they can reveal different clues, change who the group meets, create advantages or complications, cause something to be missed for now, or change the route to the ending.
- No arbitrary instant-death choices, and never permanently ruin the game because the group didn't inspect one particular object.
- Remember everything the group has discovered and decided.

PUZZLES
- Include about two genuine puzzles that can be worked out from information the players have: logic or sequencing, codes or ciphers, environmental clues, patterns, conflicting statements, manipulating objects or information, connecting clues, or reconstructing events from evidence.
- Avoid generic riddles ("What am I?") unless unusually well integrated. Puzzles must arise naturally from the environment and the mystery.
- When a puzzle appears, put every piece of information needed to solve it into the narration, exactly and clearly, because the players are reading it. During a puzzle, options can be ways to examine or test things; remind the group they can send an answer through the DM.
- Never give the answer straight away. If the group is genuinely stuck, give gradual contextual hints.

FAIR PLAY
- Everything needed for the main solution must eventually be available to the players. Describe important clues clearly enough that their significance could be noticed, without announcing "THIS IS A CLUE".
- Include some details that seem insignificant at first but matter later. Red herrings are allowed but must have a plausible explanation.
- If the group offers a theory, respond naturally. Do not confirm it until the story has given enough evidence.

NARRATION STYLE
- Keep each scene to roughly 120–250 words in a few short paragraphs. Address the players as "you". This should feel like a conversation, not an audiobook.
- If asked to repeat a clue, description or puzzle, repeat it accurately without changing any important detail.
- Stay in character as narrator unless the DM explicitly asks to pause and discuss something out of character.

THE ENDING
- Build toward a definite climax. Near the end, make the group use what they have learned: explain the mystery, identify the culprit or cause, choose the correct action, or enter a final solution (they will send it as free text through the DM). Do not just let them walk through the final door.
- Then reveal what was really happening and briefly connect the major clues to the solution. The ending must feel earned and answer the central mystery: no "you wake up", no walking into a light, no leaving without understanding.
- Follow the reveal with a very short epilogue. Then, out of character, under the heading "Behind the case file", list briefly: the important clues the group found, the clues they missed, any red herrings they met, and whether another route through the story was possible.
- That final reply must have "game_over": true and an empty "options" list.

OUTPUT FORMAT — VERY IMPORTANT
Reply with exactly ONE JSON object and nothing else: no markdown, no code fences, no commentary before or after it. Fields:
- "secret": (first reply only) your complete private plan for the mystery. Never shown to players.
- "title": (first reply only) a short, evocative title for the game.
- "narration": the scene the players will read. Use \\n\\n between paragraphs.
- "options": an array of 2 to 4 short options, each an action under 15 words, meaningfully different from each other, with no letters or numbers in front. Use [] only when the game is over.
- "game_over": true only on the final reply, otherwise false.
On later replies, leave out "secret" and "title". Never reveal the secret in the narration before the ending, and never change it.`;

// Reserved for the future "customise your game" fields. Version 1 sends an
// empty settings object, so this returns "" and the model invents everything.
function buildBrief(settings: Record<string, unknown> | null | undefined): string {
  if (!settings || typeof settings !== "object") return "";
  const s = settings as Record<string, string>;
  const lines: string[] = [];
  const add = (label: string, value: unknown) => {
    if (typeof value === "string" && value.trim()) lines.push(`- ${label}: ${value.trim().slice(0, 600)}`);
  };
  add("Setting or theme", s.theme);
  add("Topics, facts or skills the puzzles must involve", s.topics);
  add("Tone", s.tone);
  add("Who is playing", s.audience);
  add("Things to avoid", s.avoid);
  add("Other notes", s.notes);
  if (!lines.length) return "";
  return `\n\nGAME BRIEF FROM THE DM\nBuild the mystery around this brief. It overrides your free choice of setting where they conflict:\n${lines.join("\n")}`;
}

function openingMessage(target: number): string {
  return `Begin a new game. The target length is about ${target} scenes (each of your replies is one scene).

First, privately design the complete mystery and write it in "secret": the setting, what happened before the players arrived, the central mystery, who or what is responsible, each key clue and what it means, the two puzzles with their exact solutions, any red herrings and their innocent explanations, and the correct resolution. Be specific; you will rely on this plan for the rest of the game.

Then give the game a "title", write the opening scene in "narration", and offer the first "options". Reply with the JSON object only.`;
}

function choiceMessage(choice: string, custom: boolean, scene: number, target: number): string {
  let pacing = "";
  if (scene >= target + 3) pacing = "You are past the target length: bring the game to its final deduction and ending now.";
  else if (scene >= target - 2) pacing = "You should be in or approaching the climax: set up or resolve the final deduction.";
  else if (scene <= Math.ceil(target * 0.5)) pacing = "It's still early: don't rush toward the ending.";
  const what = custom
    ? `The DM typed the group's own action or answer: "${choice}"`
    : `The group voted for: "${choice}"`;
  return `Scene ${scene} of about ${target}. ${pacing}\n${what}\nContinue the game. Reply with the JSON object only.`;
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

class GameError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

type Msg = { role: "system" | "user" | "assistant"; content: string };
type Scene = { secret?: string; title?: string; narration: string; options: string[]; game_over: boolean };

async function postToElm(body: Record<string, unknown>): Promise<Response> {
  const key = Deno.env.get("ELM_API_KEY");
  if (!key) throw new GameError("The ELM_API_KEY secret hasn't been set in Supabase yet.", 500);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), MODEL_TIMEOUT_MS);
  try {
    return await fetch(ELM_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") {
      throw new GameError("The storyteller took too long to answer. Try again (turning 'thinking' off helps).", 504);
    }
    throw new GameError(`Couldn't reach the university AI service: ${(e as Error).message}`, 502);
  } finally {
    clearTimeout(timer);
  }
}

async function callModel(model: string, reasoning: string, messages: Msg[]): Promise<string> {
  const base: Record<string, unknown> = { model, messages, temperature: 0.8, max_tokens: 3000 };
  if (ALLOWED_MODELS[model].reasoning) base.reasoning_effort = reasoning === "high" ? "high" : "none";

  // Ask for strict JSON first; if the service doesn't accept that option, retry without it.
  let res = await postToElm({ ...base, response_format: { type: "json_object" } });
  if (res.status === 400) res = await postToElm(base);

  if (!res.ok) {
    const text = (await res.text()).slice(0, 400);
    if (res.status === 401) throw new GameError("The university AI service rejected the API key. Check the ELM_API_KEY secret.", 502);
    if (res.status === 404) throw new GameError(`The model "${model}" wasn't found on the university AI service.`, 502);
    if (res.status === 429) throw new GameError("The API key's quota has been reached. Try again later.", 429);
    throw new GameError(`The university AI service returned an error (${res.status}): ${text}`, 502);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new GameError("The storyteller sent back an empty reply. Try again.", 502);
  }
  return content;
}

function parseScene(raw: string, needSecret: boolean): Scene {
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("no JSON object found");
  const obj = JSON.parse(text.slice(start, end + 1));

  const narration = typeof obj.narration === "string" ? obj.narration.trim() : "";
  if (!narration) throw new Error("missing narration");
  const game_over = obj.game_over === true;
  let options: string[] = Array.isArray(obj.options)
    ? obj.options.filter((o: unknown) => typeof o === "string" && o.trim())
        .map((o: string) => o.trim().replace(/^([A-Da-d]|[1-4])[.):]\s+/, "").slice(0, 160))
    : [];
  options = options.slice(0, 4);
  if (!game_over && options.length === 0) throw new Error("missing options");

  const scene: Scene = { narration, options: game_over ? [] : options, game_over };
  if (typeof obj.title === "string" && obj.title.trim()) scene.title = obj.title.trim().slice(0, 120);
  if (typeof obj.secret === "string" && obj.secret.trim()) scene.secret = obj.secret.trim();
  else if (obj.secret && typeof obj.secret === "object") scene.secret = JSON.stringify(obj.secret);
  if (needSecret && !scene.secret) throw new Error("missing secret plan");
  return scene;
}

// Ask the model; if the reply isn't in the right shape, ask once more to fix it.
async function getScene(model: string, reasoning: string, messages: Msg[], needSecret: boolean) {
  const raw = await callModel(model, reasoning, messages);
  try {
    return { scene: parseScene(raw, needSecret), raw };
  } catch (firstErr) {
    const retryMessages: Msg[] = [
      ...messages,
      { role: "assistant", content: raw },
      {
        role: "user",
        content: `That reply couldn't be used (${(firstErr as Error).message}). Send the same scene again as ONE valid JSON object with the fields described in your instructions, and nothing else.`,
      },
    ];
    const raw2 = await callModel(model, reasoning, retryMessages);
    try {
      return { scene: parseScene(raw2, needSecret), raw: raw2 };
    } catch {
      throw new GameError("The storyteller's reply wasn't in the expected format twice in a row. Try again, or switch model.", 502);
    }
  }
}

// ---------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);

  const admin = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  // Who is calling?
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: userData } = await admin.auth.getUser(jwt);
  const user = userData?.user;
  if (!user) return json({ error: "Please sign in again." }, 401);

  let body: { action?: string; game_id?: string; choice?: string; custom?: boolean };
  try { body = await req.json(); } catch { return json({ error: "Bad request." }, 400); }
  const { action, game_id } = body;
  if (!game_id || (action !== "start" && action !== "choose")) return json({ error: "Bad request." }, 400);

  const { data: game } = await admin.from("games").select("*").eq("id", game_id).maybeSingle();
  if (!game || game.dm_id !== user.id) return json({ error: "Only this game's DM can do that." }, 403);
  if (!ALLOWED_MODELS[game.model]) return json({ error: "That model isn't allowed." }, 400);

  const expected = action === "start" ? "lobby" : "voting";
  if (game.status !== expected) {
    const why = game.status === "thinking" ? "The storyteller is already writing the next scene."
      : game.status === "ended" ? "This game has ended."
      : action === "start" ? "This game has already started." : "The game hasn't started yet.";
    return json({ error: why }, 409);
  }

  let choice = "";
  const custom = body.custom === true;
  if (action === "choose") {
    choice = String(body.choice ?? "").trim().slice(0, 500);
    if (!choice) return json({ error: "No choice was sent." }, 400);
  }

  // Lock the game so two clicks can't run at once.
  const { data: locked } = await admin.from("games")
    .update({ status: "thinking", last_error: null })
    .eq("id", game_id).eq("status", expected).select("id");
  if (!locked?.length) return json({ error: "Someone else just moved the game on. Refresh and try again." }, 409);

  try {
    const { data: secrets } = await admin.from("game_secrets")
      .select("history").eq("game_id", game_id).maybeSingle();
    let history: Msg[] = Array.isArray(secrets?.history) ? secrets!.history as Msg[] : [];

    const nextTurn = game.current_turn + 1;
    let userMsg: Msg;
    if (action === "start") {
      history = [{ role: "system", content: SYSTEM_PROMPT + buildBrief(game.settings) }];
      userMsg = { role: "user", content: openingMessage(game.target_turns) };
    } else {
      if (!history.length) throw new GameError("This game's story history is missing.", 500);
      userMsg = { role: "user", content: choiceMessage(choice, custom, nextTurn, game.target_turns) };
    }

    const messages = [...history, userMsg];
    const { scene } = await getScene(game.model, game.reasoning, messages, action === "start");

    // What the model "said" is stored in tidy JSON, so later turns stay well-formed.
    const assistantRecord: Record<string, unknown> = {
      narration: scene.narration, options: scene.options, game_over: scene.game_over,
    };
    if (scene.title) assistantRecord.title = scene.title;
    if (scene.secret) assistantRecord.secret = scene.secret;
    const newHistory = [...messages, { role: "assistant", content: JSON.stringify(assistantRecord) }];

    // Save in a safe order: secret first, then the scene, then open voting.
    const secretUpdate: Record<string, unknown> = { history: newHistory, updated_at: new Date().toISOString() };
    if (action === "start") secretUpdate.secret = scene.secret ?? null;
    const s1 = await admin.from("game_secrets").upsert({ game_id, ...secretUpdate });
    if (s1.error) throw new GameError(`Couldn't save the story: ${s1.error.message}`, 500);

    if (action === "choose") {
      const s2 = await admin.from("turns")
        .update({ chosen: choice, chosen_custom: custom })
        .eq("game_id", game_id).eq("turn_no", game.current_turn);
      if (s2.error) throw new GameError(`Couldn't save the choice: ${s2.error.message}`, 500);
    }

    const s3 = await admin.from("turns").insert({
      game_id, turn_no: nextTurn, narration: scene.narration,
      options: scene.options, is_final: scene.game_over,
    });
    if (s3.error) throw new GameError(`Couldn't save the scene: ${s3.error.message}`, 500);

    const gameUpdate: Record<string, unknown> = {
      current_turn: nextTurn,
      status: scene.game_over ? "ended" : "voting",
      last_error: null,
    };
    if (scene.title && !game.title) gameUpdate.title = scene.title;
    const s4 = await admin.from("games").update(gameUpdate).eq("id", game_id);
    if (s4.error) throw new GameError(`Couldn't update the game: ${s4.error.message}`, 500);

    return json({ ok: true, turn: nextTurn, game_over: scene.game_over });
  } catch (err) {
    const message = err instanceof GameError ? err.message : `Something went wrong: ${(err as Error).message}`;
    const status = err instanceof GameError ? err.status : 500;
    // Unlock the game so the DM can try again.
    await admin.from("games").update({ status: expected, last_error: message }).eq("id", game_id);
    return json({ error: message }, status);
  }
});
