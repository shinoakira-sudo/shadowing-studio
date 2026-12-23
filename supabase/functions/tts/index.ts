import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Shadowing Studio — model audio with Google Cloud Text-to-Speech (Neural2), mixed native accents.
// POST { ids?: string[], offset?: number, limit?: number, force?: boolean }  |  POST { user: true } (one user script per call)
// Reads the script list from the public app, synthesizes SSML with sentence marks, stores MP3 in Storage
// (bucket shadowing-audio, path v2/<id>.mp3) and the timeline in public.shadowing_audio.
// Secrets: GOOGLE_TTS_API_KEY (required), SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (provided).

const CONTENT_URL = "https://shinoakira-sudo.github.io/shadowing-studio/content/all.json";
// Roster of native voices: accent × gender. Scripts cycle through the roster of their gender.
const VOICES: Record<string, { name: string; lang: string; accent: string }[]> = {
  m: [
    { name: "en-US-Neural2-D", lang: "en-US", accent: "US" },
    { name: "en-GB-Neural2-B", lang: "en-GB", accent: "UK" },
    { name: "en-AU-Neural2-B", lang: "en-AU", accent: "AU" },
    { name: "en-US-Neural2-J", lang: "en-US", accent: "US" },
    { name: "en-GB-Neural2-D", lang: "en-GB", accent: "UK" },
    { name: "en-AU-Neural2-D", lang: "en-AU", accent: "AU" },
  ],
  f: [
    { name: "en-US-Neural2-F", lang: "en-US", accent: "US" },
    { name: "en-GB-Neural2-A", lang: "en-GB", accent: "UK" },
    { name: "en-AU-Neural2-A", lang: "en-AU", accent: "AU" },
    { name: "en-US-Neural2-C", lang: "en-US", accent: "US" },
    { name: "en-GB-Neural2-C", lang: "en-GB", accent: "UK" },
    { name: "en-AU-Neural2-C", lang: "en-AU", accent: "AU" },
  ],
};
const GAP_MS = 350;
const escRaw = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// Initialisms (US, G20, CEO, KPI, Q3 …) are spelled letter by letter; digits inside them are read as numbers (G20 → "G twenty").
// Common acronyms that are pronounced as words stay as they are.
const WORD_ACRONYMS = new Set(["NASA","NATO","UNESCO","OPEC","FIFA","ASAP","SIM","PIN","RAM","ROM","LED","GIF","JPEG","PDF","NAFTA","OK","TOEIC","IKEA","SWOT","SaaS","PaaS","LASER","SCUBA","RADAR"]);
// Initialisms made only of vowel letters (AI, IA, EA, IO …) have no consonant between the letter names, and the Neural2 voices
// squeeze them towards one syllable mid-sentence even with say-as "characters" — which changes nothing for these voices; the audio is
// byte-identical to plain "AI". Measured 2026-12-24 over the 12 voices: "…and that AI could…" 186–270 ms and "Ten years ago, AI wasn't…"
// 160–271 ms, against 130–220 ms for the word "eye". They are therefore given as explicit phonemes, slightly slowed
// (UK/AU voices speak faster than the US ones); the same contexts then measure about 300–460 ms.
const VOWEL_NAMES: Record<string, Record<string, string>> = {
  US: { A: "eɪ", E: "iː", I: "aɪ", O: "oʊ" },
  UK: { A: "eɪ", E: "iː", I: "aɪ", O: "əʊ" },
  AU: { A: "eɪ", E: "iː", I: "aɪ", O: "əʊ" },
};
const VOWEL_RATE: Record<string, string> = { US: "90%", UK: "80%", AU: "80%" };
const vowelInitialism = (g: string, accent: string) => {
  const names = VOWEL_NAMES[accent] ?? VOWEL_NAMES.US;
  const ph = [...g].map((c, i) => (i === g.length - 1 ? "ˈ" : "ˌ") + names[c]).join("");
  return `<prosody rate="${VOWEL_RATE[accent] ?? "85%"}"><phoneme alphabet="ipa" ph="${ph}">${g}</phoneme></prosody>`;
};
const spellInitialisms = (s: string, accent: string) => s.replace(/\b([A-Z][A-Z0-9]{1,3})(?=['’]?s?\b)/g, (m, g) => {
  if (WORD_ACRONYMS.has(g) || !/[A-Z]/.test(g) || /^[0-9]+$/.test(g) || g === "I") return m;
  if (/^[AEIO]+$/.test(g)) return vowelInitialism(g, accent);
  return (g.match(/[A-Z]+|[0-9]+/g) as string[]).map(t => /^[0-9]+$/.test(t) ? `<say-as interpret-as="cardinal">${t}</say-as>` : `<say-as interpret-as="characters">${t}</say-as>`).join(" ");
});
const esc = (s: string, accent: string) => spellInitialisms(escRaw(s), accent);
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const key = Deno.env.get("GOOGLE_TTS_API_KEY");
  if (!key) return json({ error: "GOOGLE_TTS_API_KEY is not set" }, 500);
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  let body: { ids?: string[]; offset?: number; limit?: number; force?: boolean } = {};
  try { body = await req.json(); } catch { /* defaults */ }

  // { user: true } — background mode for user-registered scripts mirrored in public.shadowing_user_scripts:
  // synthesize one script that has no audio yet, store it under user/<id>.mp3 and register it in shadowing_audio
  // (the app loads that table at startup, so the script then plays with the file engine instead of device TTS).
  if ((body as any).user) {
    const { data: rows } = await sb.from("shadowing_user_scripts").select("id,sentences,updated_at").order("updated_at", { ascending: true });
    const { data: have } = await sb.from("shadowing_audio").select("id").like("id", "u%");
    const done = new Set((have ?? []).map((x: { id: string }) => x.id));
    const row = (rows ?? []).find((r: any) => !done.has(r.id) && Array.isArray(r.sentences) && r.sentences.length);
    if (!row) return json({ idle: true });
    const sentences: string[] = row.sentences.map(String);
    const h = [...row.id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0);
    const gender = h % 2 ? "m" : "f", roster = VOICES[gender], v = roster[Math.floor(h / 2) % roster.length];
    const ssml = "<speak>" + sentences.map((t, i) => `<mark name="s${i}"/>${esc(t, v.accent)}<mark name="e${i}"/>` + (i < sentences.length - 1 ? `<break time="${GAP_MS}ms"/>` : "")).join("") + "</speak>";
    const r = await fetch("https://texttospeech.googleapis.com/v1beta1/text:synthesize", {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ input: { ssml }, voice: { languageCode: v.lang, name: v.name }, audioConfig: { audioEncoding: "MP3", speakingRate: 1.0, sampleRateHertz: 24000 }, enableTimePointing: ["SSML_MARK"] }),
    });
    if (!r.ok) { const detail = (await r.text()).slice(0, 300); await sb.from("shadowing_user_scripts").update({ updated_at: new Date().toISOString() }).eq("id", row.id); return json({ id: row.id, error: `TTS ${r.status}: ${detail}` }, 502); }
    const g = await r.json();
    const tp: Record<string, number> = {}; for (const t of g.timepoints ?? []) tp[t.markName] = t.timeSeconds;
    const segs = sentences.map((_, i) => ({ start: +(tp[`s${i}`] ?? 0).toFixed(3), end: +(tp[`e${i}`] ?? 0).toFixed(3) }));
    const dur = segs.length ? segs[segs.length - 1].end : 0;
    const bytes = Uint8Array.from(atob(g.audioContent), c => c.charCodeAt(0));
    const path = `user/${row.id}.mp3`;
    const up = await sb.storage.from("shadowing-audio").upload(path, bytes, { contentType: "audio/mpeg", upsert: true, cacheControl: "31536000" });
    if (up.error) return json({ id: row.id, error: "upload: " + up.error.message }, 502);
    const url = sb.storage.from("shadowing-audio").getPublicUrl(path).data.publicUrl + "?v=" + Date.now(); // cache-buster: regenerated audio must not be served from the browser cache
    const { error } = await sb.from("shadowing_audio").upsert({ id: row.id, voice: v.name, accent: v.accent, gender, url, timeline: { segs, dur }, chars: sentences.join("").length, updated_at: new Date().toISOString() });
    return json({ id: row.id, voice: v.name, dur, error: error?.message });
  }

  const all: { id: string; voice: string; s: [string, string][] }[] = await (await fetch(CONTENT_URL)).json();
  let targets = body.ids ? all.filter(sc => body.ids!.includes(sc.id)) : all.slice(body.offset ?? 0, (body.offset ?? 0) + (body.limit ?? 10));
  if (!body.force) {
    const { data: done } = await sb.from("shadowing_audio").select("id").in("id", targets.map(t => t.id));
    const doneIds = new Set((done ?? []).map((d: { id: string }) => d.id));
    targets = targets.filter(t => !doneIds.has(t.id));
  }
  const results: Record<string, string> = {};
  for (const sc of targets) {
    const idx = all.findIndex(x => x.id === sc.id);
    const roster = VOICES[sc.voice === "m" ? "m" : "f"];
    const v = roster[idx % roster.length];
    const ssml = "<speak>" + sc.s.map((p, i) => `<mark name="s${i}"/>${esc(p[0], v.accent)}<mark name="e${i}"/>` + (i < sc.s.length - 1 ? `<break time="${GAP_MS}ms"/>` : "")).join("") + "</speak>";
    const r = await fetch("https://texttospeech.googleapis.com/v1beta1/text:synthesize", {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ input: { ssml }, voice: { languageCode: v.lang, name: v.name }, audioConfig: { audioEncoding: "MP3", speakingRate: 1.0, sampleRateHertz: 24000 }, enableTimePointing: ["SSML_MARK"] }),
    });
    if (!r.ok) { results[sc.id] = `TTS ${r.status}: ${(await r.text()).slice(0, 300)}`; continue; }
    const g = await r.json();
    const tp: Record<string, number> = {}; for (const t of g.timepoints ?? []) tp[t.markName] = t.timeSeconds;
    const segs = sc.s.map((_, i) => ({ start: +(tp[`s${i}`] ?? 0).toFixed(3), end: +(tp[`e${i}`] ?? 0).toFixed(3) }));
    const dur = segs.length ? segs[segs.length - 1].end : 0;
    const bytes = Uint8Array.from(atob(g.audioContent), c => c.charCodeAt(0));
    const path = `v2/${sc.id}.mp3`;
    const up = await sb.storage.from("shadowing-audio").upload(path, bytes, { contentType: "audio/mpeg", upsert: true, cacheControl: "31536000" });
    if (up.error) { results[sc.id] = "upload: " + up.error.message; continue; }
    const url = sb.storage.from("shadowing-audio").getPublicUrl(path).data.publicUrl + "?v=" + Date.now(); // cache-buster: regenerated audio must not be served from the browser cache
    const chars = sc.s.reduce((n, p) => n + p[0].length, 0);
    const { error } = await sb.from("shadowing_audio").upsert({ id: sc.id, voice: v.name, accent: v.accent, gender: sc.voice === "m" ? "m" : "f", url, timeline: { segs, dur }, chars, updated_at: new Date().toISOString() });
    results[sc.id] = error ? "db: " + error.message : `ok ${v.name} ${dur.toFixed(1)}s`;
  }
  return json({ processed: targets.length, results });
});
