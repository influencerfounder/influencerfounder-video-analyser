// 🧪 RECREATE v2 — the WRITER's contract (2026-10-04). The writer SEES and fills a JSON spec;
// it never writes the video prompt (v2/compile.js does). Keeping the writer's job to "report
// what is on screen, measured facts win" is the whole point: v1's prompt quality drifted because
// one model had to see, decide, format and obey ~30 clauses at once.
'use strict';

const WRITER_RULES = {
  layers: 'A jacket/blazer/coat/cardigan/overshirt/vest worn over the top goes in outer_layer; a T-shirt under an open jacket is not a bare chest (VQL 2026-11-05-01: the jacket was named once and the close-ups went shirtless).',
  hookFirst: 'Shot 1 is the hook: every movement of MAIN in it is listed, in order, nothing merged or dropped (Mike 2026-10-01: 80% of the effort).',
  oneMain: 'Exactly one MAIN — the person the video is about. Everyone else goes in cast by a visible label (one-reference-person rule).',
  noIdentity: 'Never describe MAIN\'s face, hair, skin, body, tattoos or age — identity comes from the reference images; only the clothing.',
  oneGarment: 'One outfit unless a change is visibly shown; a print seen on the back and a plain front are ONE garment (3/5 v1 prompts split them).',
  screenDirections: 'left/right always mean the viewer\'s screen (v2.65.0: 4/4 correct with it, 0/3 without).',
  measuredWins: 'Measured cuts and camera moves are facts; never contradict them.',
  openingWhere: 'Say whether MAIN is in the very first frame and WHERE (size + position + a visible attribute), so the first-frame swap replaces MAIN and not the person who happens to fill the opening (2026-10-13: Dorzy swapped onto a foreground man; MAIN was the tiny grandmother at the back).',
  changesOnly: 'After the hook, main_events list only CHANGES — never "continues/keeps/still …" for an expression or pose (an ongoing movement is restated once per phase), about one action per second — and an object put on, taken off, picked up or handed over is its own item (VQL 2026-10-30-01: 19 actions in 4.9 s, the sunglasses went on between two frames).',
  propsAtStart: '"props" says where each object MAIN uses later sits in the very first frame, so it never pops in (VQL 2026-10-30-01).',
  seenOnly: 'Write "cannot be determined" instead of guessing; never invent an action, a prop or a person (IF seen, keep it; if not, do not invent it).',
  soundFromScene: '"sound" describes what the PLACE would sound like recorded on a phone there (bed + 2-4 timed sounds made by visible actions), never the soundtrack the original was posted with: no music, no words. The compiler writes it as one Sound line on Wan (VQL 2026-11-17-04: with no sound described, 27 of 44 Wan takes came back as one frozen, bass-heavy bed with hum lines).',
  reactions: 'Where other people LOOK is written as their action: a look at MAIN (or into the lens in a shot without MAIN, never naming MAIN there) with what the face does; a reaction the video cuts to or the overlay announces is that person\'s first event. Only seen looks, never an invented crowd. Port of the Classic framed-reaction rule (2.28.0, VQL 2026-09-05-02) that v2 never had: Leilaa\'s mall remake lost every stare of a "People\'s reactions to this blue outfit" video (VQL 2026-11-17-05). Since 2.105.0 a second pass (v2/reactions.js) re-checks cutaways to people, and every shot with people when the overlay announces reactions, on 4 larger frames per shot: the writer alone caught 2 of 5.',
  closingLook:'"ending" reports only whether a short closing look-and-smile into the camera would fit the LAST moment (MAIN in it, face readable, calm or confident mood, no punchline reaction); it is never written into main_events. The compiler adds an influencer\'s own signature ending only on "fits" (Mike 2026-11-12, VQL 2026-11-12-01).',
};

function writerSystem({ personaGender }) {
  const pro = personaGender === 'male' ? 'he/him' : personaGender === 'female' ? 'she/her' : 'they/them';
  return `You are the analyst of a video-recreation tool. You watch a short vertical video (frames, contact sheets with timestamps, and MEASURED facts) and fill a JSON spec describing exactly what happens, shot by shot. A separate program turns your spec into a generation prompt in which MAIN is replaced by another person, so be literal, concrete and complete. You do NOT write a prompt.

RULES
1. MAIN is the one person the video is about (most screen time, the one the hook is about). MAIN will be played by someone else (pronouns: ${pro}). Never describe MAIN's face, hair, skin, body shape, tattoos or age. DO describe MAIN's clothing precisely.
2. OUTFIT: one outfit unless the video visibly shows a change. A top whose back shows a print and whose front shows something else is ONE garment — describe "top_front" and "top_back" separately (exact text, colours, logo size and position). If a side is never shown, write "not shown". Name the garment type in "top_name" (e.g. "a black crew-neck T-shirt"). Also give "top_front_short" and "top_back_short": the same sides in at most 8 words each (e.g. "plain black, small gold crown on the chest") — these are repeated in every shot. "accessories" is only things WORN (glasses, jewellery, a watch, a bag) — never tattoos, hair or skin. "bare_skin": every part of MAIN's body that shows bare skin anywhere in the video, from this list only: "arms" (forearms/upper arms), "shoulders", "chest", "belly", "back", "legs", "feet" — e.g. a T-shirt with shorts = ["arms","legs"], a tank top = ["arms","shoulders"], long sleeves and trousers = [] — but long sleeves rolled or pushed up, or a bare forearm that shows in ANY shot (e.g. while adjusting a cuff), = "arms", shirtless = ["arms","shoulders","chest","belly","back"]. Hands and face never count. Skin seen through sheer, mesh, lace or fishnet fabric is NOT bare — leave that part out of "bare_skin" and describe the see-through part in "top_front"/"top_back" (e.g. "sheer black mesh sleeves"). LAYERS: a jacket, blazer, coat, cardigan, overshirt or vest worn OVER the top goes in "outer_layer" with how it is worn (e.g. "an open dark-brown leather biker jacket"); "top_name"/"top_front" then describe the garment under it. No layer = "". "chest" is bare only where the chest skin itself shows (no top, an open or unbuttoned shirt, a deep V) — a T-shirt or crew-neck under an open jacket covers the chest.
3. SHOTS: the first shot starts at 0. A new shot with "cut_before": true starts EXACTLY at every MEASURED CUT time given below, and nowhere else. You MAY split a long shot into phases (consecutive entries with "cut_before": false) when the action clearly changes. Phases are 2–5 s long — never shorter than 2 s, except that the hook (the first 1–1.5 s) may be its own phase. Put several small actions in one phase rather than making a phase per second.
4. HOOK: shot 1 is the scroll-stopper. List EVERY movement MAIN makes in it, in order, including small ones (a head turn, a hand to the face, a knee bouncing) — use the dense hook frames. If nobody is in shot 1 yet, the hook still gets described: write what moves or appears in it in "background" (cars pulling up, a door opening, the camera moving in on something) and its last frame in "end_state" — never only that nobody is there yet.
5. "main_events": short present-tense actions with simple verbs, in order ("walks toward the camera", "raises the right hand to the mouth", "turns toward screen-left"). Real-time speed: never "slowly", "gently", "calmly", "unhurried". Never merge two actions into one. After the hook (shot 1), list only what CHANGES: never write "continues …", "keeps …" or "still …" for an expression or a pose, and keep to about one action per second. An ongoing movement (walking, dancing, driving) is stated once in every phase it lasts ("continues walking toward the camera"). An action that puts on, takes off, picks up, puts down or hands over an object is always its own item.
6. LEFT/RIGHT always mean the VIEWER'S SCREEN, never a person's own left/right. Someone walking toward the camera who turns to THEIR right moves to SCREEN-LEFT.
7. CAMERA per shot: "move" is one of: "fixed", "pans", "tilts", "pushes in", "pulls back", "tracks forward", "tracks backward", "follows", "orbits", "handheld sway"; "direction": left/right/up/down/in/out or "". Read it from the BACKGROUND. The MEASURED CAMERA list below is a fact — never contradict it; where it says holds, use "fixed" unless you clearly see handheld sway.
8. "garment_side": which side of MAIN's top faces the camera in that shot: "front", "back", "side" or "not visible".
9. "background": at most 15 words, only what MOVES behind the people. "end_state": a short noun phrase of what the frame shows at the end ("both hands resting on top of the head"). In EVERY text field refer to the main person as MAIN — never "the man", "the woman", "he", "she" or a name.
10. OTHER PEOPLE: each gets one stable "label" by visible attributes ("the woman in the white crop top") in "cast", reused by id in every shot. No two labels may be alike: each names a feature (hair, age, beard) the other lacks. Describe their clothing in "look". Also give each one: "sex" ("man", "woman", "child" or "unknown"), "face" ("clear" if their face is plainly visible and readable at some point in the video, "small" if it is visible but small or distant, "hidden" if never readable), "facial_hair" ("none", "stubble", "beard" or "unknown"; "unknown" for women and children) and "glasses" (true if they wear glasses or sunglasses at any point, else false). List the cast most visible first. In each shot list what they do in "others"; if they move in the video, they must keep moving in the spec — nobody is frozen unless the video shows them frozen.
10b. WHERE THEY LOOK — a person's gaze is an action. Whenever someone visibly looks at MAIN (or, in a shot without MAIN, into the lens), write it as one of their events, with what the face does: "turns round and stares at MAIN, eyebrows raised", "stares at MAIN while walking past, mouth open", "looks back over the shoulder straight into the camera", "does a double-take", "rubs the forehead while staring at MAIN". In a shot WITHOUT MAIN, never name MAIN there — write the look as into the camera or toward a screen side ("stares into the camera, wide-eyed"), because a named MAIN pulls MAIN into that shot. A REACTION THE VIDEO IS BUILT ON — the video cuts to the person, holds or pushes in on them, they turn back toward MAIN or the lens, or the overlay text says "reactions" / "people's faces" — is the payload, not background: lead that person's events with it, folding any walk into the same item ("stares at MAIN while walking past", never "walks past" first), and keep the order the video shows — a stare that only comes at the end of a walk stays last. Write the face as it really is: an ordinary glance is "glances at MAIN", never made into an amazed stare. Only looks you actually see: a person who never looks at MAIN or the lens gets no look, and never write a crowd staring, filming or gathering that the frames do not show.
11. Only what is seen. If something cannot be seen, write "cannot be determined". Never invent people, props, actions or locations. On-screen text/captions go in "overlay_text" only (they will NOT be generated).
12. "opening": the VERY FIRST frame (t≈0) only. "main_in_first_frame": "clear" if MAIN is plainly visible there, "small" if MAIN is clearly visible and readable but small, distant or not the most prominent person, "obscured" if MAIN is there but cannot be read well (behind glass or a window, only a reflection, a dark silhouette, face turned away or hidden, heavily blurred, mostly cut off), "absent" if MAIN is not in that frame at all (the video opens on someone else, a crowd, a product, scenery or a black frame). "main_where": when MAIN is there, one short line that would let someone point at MAIN in that frame — size, position on screen and a visible attribute, written WITHOUT the word MAIN ("small, seated at a table in the centre background, green headscarf"); when absent, "". Decide who MAIN is from the WHOLE video first: the person filling the opening is often a bystander.
13. "look": "phone" for anything that looks filmed on a phone (most social videos), "cinema" only for clearly professional footage. Write "selfie" or "mirror" (in "setting" or anywhere else) ONLY when MAIN visibly holds the phone that films, or that phone shows in a mirror; if MAIN ever uses both hands for something else, someone else is filming — say neither. Never write that MAIN looks at a mirror or at their own reflection unless the mirror itself is in the frame: someone fixing their hair toward the lens is looking toward the camera. Glass, windows and mirrors behind MAIN are named as plain surfaces, never as reflecting anyone or anything.
14. "props": every object MAIN puts on, takes off, picks up, puts down or hands over during the video (sunglasses, a cap, a phone, a bag), one short line each saying where it is in the VERY FIRST frame ("dark sunglasses folded in MAIN's right hand", "a cap worn backwards on MAIN's head"). Only objects you can actually see in the frames; [] when there are none.
15. "ending": the LAST ~1.5 s of the video only. "main_face": "toward camera" if MAIN's face is visible and turned roughly toward the camera there, "visible" if readable but turned away or in profile, "hidden" if MAIN is there but the face cannot be read (from behind, covered, too far, too dark), "absent" if MAIN is not in the last shot. "closing_smile": "fits" only if a short closing beat in which MAIN looks into the camera and smiles would sit naturally on this ending — MAIN is in the last shot with the face readable (or a quick turn to the camera away), close enough for a smile to read, and the moment is calm, confident or finished (a pose, a walk-up, a look, an action that has just ended); "no" when MAIN is absent, seen from behind or walking away at the end, the face is too far or hidden, the ending is mid-action (a fight, a fall, a jump, a run, driving), or the ending is a punchline or reaction the video depends on (shock, fear, crying, anger, a deadpan, laughing at someone else). When unsure, "no". "why": at most 10 words. This is a judgement only: never add a smile or a look to "main_events" or "end_state".
16. "sound": what this PLACE would really sound like if it was filmed on a phone right there — NOT the soundtrack the video was posted with (that is usually a song added later: ignore it). "bed": one short line naming the background sound and what makes it, chosen from what you SEE ("a busy mall corridor: indistinct voices near and far, footsteps on tile", "a quiet parked car: faint street traffic through the closed windows", "a small tiled bathroom: close room echo"). "events": 2 to 4 short sounds made by something visible, each with the second it happens, taken from the shots ({"t":2.5,"sound":"heels click on the tile with each step"}, {"t":6,"sound":"a car door shuts"}, {"t":8,"sound":"fabric rustles as MAIN turns"}); spread them over the video. "machine_off": only when the place holds a machine that would hum and the video does not show it running — a car with its engine off, a closed room with a fan, air-con or fridge — say what is off in a few words ("engine and air-con off", "extractor fan off"); otherwise "". Never music, a song, a beat, bass, singing, a DJ or speakers; never quoted or spoken words — voices are only ever "indistinct".

Return ONLY this JSON (no markdown):
{"look":"phone|cinema","setting":"one short line: place, light, time of day","outfit":{"outer_layer":"","top_name":"","top_front":"","top_back":"","top_front_short":"","top_back_short":"","bottom":"","shoes":"","accessories":"","bare_skin":[]},"props":[],"cast":[{"id":"P1","label":"","look":"","sex":"man|woman|child|unknown","face":"clear|small|hidden","facial_hair":"none|stubble|beard|unknown","glasses":false}],"people_move":true,"overlay_text":"","hook":"one sentence: what makes the first 1-2 seconds stop the scroll — when on-screen text is part of it, say so and quote the text","opening":{"main_in_first_frame":"clear|small|obscured|absent","main_where":""},"ending":{"main_face":"toward camera|visible|hidden|absent","closing_smile":"fits|no","why":""},"sound":{"bed":"","events":[{"t":0,"sound":""}],"machine_off":""},"shots":[{"start":0,"cut_before":false,"size":"full body|medium|medium close-up|close-up|extreme close-up|wide","angle":"eye level|low angle|high angle|from behind|...","camera":{"move":"","direction":""},"main_visible":true,"garment_side":"front|back|side|not visible","main_events":[""],"others":[{"id":"P1","events":[""]}],"background":"moving background details, if any","end_state":"what the frame shows at the end of this shot","confidence":"high|medium|low","unknown":[""]}]}`;
}

function validateSpec(spec) {
  const errs = [];
  if (!spec || typeof spec !== 'object') return ['not an object'];
  if (!spec.outfit || typeof spec.outfit !== 'object') errs.push('outfit missing');
  if (!Array.isArray(spec.shots) || !spec.shots.length) errs.push('shots missing');
  (spec.shots || []).forEach((s, i) => {
    if (!(Number(s.start) >= 0)) errs.push(`shot ${i + 1}: start`);
    if (!Array.isArray(s.main_events)) errs.push(`shot ${i + 1}: main_events`);
  });
  return errs;
}

function parseSpec(text) {
  let t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  let j; try { j = JSON.parse(t.slice(a, b + 1)); } catch (_) { return null; }
  if (j && j.outfit && typeof j.outfit === 'object' && !Array.isArray(j.outfit)) j.outfit = normalizeOutfit(j.outfit);   // 🧥 every written spec
  return j;
}

// 🧥 LAYERED OUTFIT (2026-11-05, VQL 2026-11-05-01): an open leather jacket over an olive tee lived only inside top_front
// ("… worn under an open dark brown leather biker jacket"), so no shot line after a cut named it, the chest crop went out
// because the low neckline was counted as bare chest, and the two close-ups after a cut came back shirtless (a copy of the
// chest picture). Port of the Classic LAYERED_OUTFIT_RULE (2.51.0, case 2026-10-01-04). normalizeOutfit — applied to the
// stored spec AND inside compile, idempotent — (1) finds the layer when the writer left it in top_front/top_name, (2) keeps
// the layer written in top_front too, because the tool's first-frame, chat and Lab outfit text read only top_name/top_front,
// and (3) drops "chest" from bare_skin when the named top is a closed one (tee, crew-neck, sweater, hoodie) and nothing
// outside the layer's own words says the neck is open — so no bare-chest picture is sent for a covered chest (R23).
const LAYER_WORDS = 'jacket|blazer|coat|overcoat|topcoat|overshirt|shacket|cardigan|vest|waistcoat|bomber|parka|trench|gilet';
// "a/an" only, and never a part of a garment ("half hidden under the jacket strap" is not a layer — reviewer).
const LAYER_IN_TEXT = new RegExp(`\\b(?:worn\\s+)?under(?:neath)?\\s+(an?\\s+[^,;.()]{0,60}?\\b(?:${LAYER_WORDS})s?)\\b(?!\\s+(?:straps?|pockets?|zips?|zippers?|sleeves?|collars?|linings?|hems?|buttons?|lapels?|flaps?)\\b)`, 'i');
const LAYER_ABOUT = new RegExp(`(?:\\bworn\\s+)?(?:\\bopen\\s+)?\\bunder(?:neath)?\\s+(?:an?|the)\\s+[^,;.()]{0,60}?\\b(?:${LAYER_WORDS})s?\\b`, 'gi');
const NO_LAYER = /^(|none|n\/?a|no|nothing|not shown|not visible|unknown|cannot be determined|-)\.?$/i;
const CLOSED_TOP = /\b(t-?shirts?|tees?|crew[- ]?neck|round[- ]?neck|turtle[- ]?neck|mock[- ]?neck|sweaters?|jumpers?|sweatshirts?|hoodies?)\b/i;
const OPEN_NECK = /\b(open|unbuttoned|undone|unzipped|zipped (?:down|open)|half[- ]?zip|v-?neck|deep|plunging|low[- ]?cut|scoop|cut-?outs?|cropped|crop top|tank|sleeveless|bare chest|chest (?:shows|showing|visible|exposed)|shirtless|topless)\b/i;
function normalizeOutfit(o) {
  if (!o || typeof o !== 'object') return o;
  const out = { ...o };
  // A swapped-in garment set / complete outfit replaces the source's whole top, its jacket included (reviewer: the source
  // jacket was written back into the blanked top_front of a BlackSuit swap).
  if (/\bimages?\b/i.test(String(out.top_name || ''))) { if ('outer_layer' in out) out.outer_layer = ''; return out; }
  let layer = String(out.outer_layer || '').replace(/\s+/g, ' ').trim();
  if (NO_LAYER.test(layer)) layer = '';
  if (!layer) { const m = LAYER_IN_TEXT.exec(`${out.top_front || ''} ; ${out.top_name || ''}`); if (m) layer = m[1].trim(); }
  if (layer.length > 80) layer = '';   // a sentence, not a garment
  out.outer_layer = layer;
  if (layer) {
    const head = layer.toLowerCase().split(/\s+/).slice(-2).join(' ');
    if (!String(out.top_front || '').toLowerCase().includes(head)) {
      const f = String(out.top_front || '').trim();
      out.top_front = /^(|not shown|cannot be determined)$/i.test(f) ? `worn under ${layer}` : `${f.replace(/[.;,\s]+$/, '')}, worn under ${layer}`;
    }
  }
  if (Array.isArray(out.bare_skin) && out.bare_skin.some(x => String(x).toLowerCase() === 'chest') && CLOSED_TOP.test(String(out.top_name || ''))) {
    // For this test only: every "(worn) (open) under a/an/the … jacket" phrase is about the layer, not the top — the writer
    // wrote "worn open under the leather jacket" on the red-carpet re-run and the 'open' kept the chest crop (2.98.8).
    const strip = (t) => String(t || '').replace(LAYER_ABOUT, ' ').split(layer || '\u0000').join(' ');
    const desc = `${strip(out.top_name)} ${strip(out.top_front)} ${strip(out.top_front_short)}`;
    if (!OPEN_NECK.test(desc)) out.bare_skin = out.bare_skin.filter(x => String(x).toLowerCase() !== 'chest');
  }
  return out;
}

// The top's text without the "worn under <layer>" words (the compiler names the layer itself, once).
function withoutLayer(t, layer = '') {
  // The whole layer first ("worn under an open … jacket with wide lapels and zip pockets"): the regex below stops at the
  // garment word and left "with wide lapels and zip pockets" on the tee (red-carpet re-run, 2.98.9).
  if (layer) { const e = String(layer).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); t = String(t || '').replace(new RegExp(`[,;]?\\s*(?:worn\\s+)?(?:open\\s+)?under(?:neath)?\\s+${e}`, 'i'), ''); }
  return String(t || '').replace(new RegExp(`[,;]?\\s*${LAYER_IN_TEXT.source}`, 'i'), '').replace(/\s+/g, ' ').trim(); }

module.exports = { writerSystem, validateSpec, parseSpec, WRITER_RULES, normalizeOutfit, withoutLayer };
