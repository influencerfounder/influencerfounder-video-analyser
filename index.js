const express = require('express');
// IPv4 FOR EVERY OUTGOING CONNECTION (2.96.1, 2026-10-20). Railway has no public IPv6, and Node 22's dual-stack
// connect (autoSelectFamily) gives each address family only 250 ms — so a far CDN edge (Instagram hands out
// Recife etc.) fails in ~0.3 s with an AggregateError whose message is EMPTY. fetchVideoBuf fixed one download on
// 10-14; the Trial Reel Lab spoof (/api/variants) and ~10 other raw axios.get downloads still failed this way
// ("Request failed with status code 500", log line `error:` with nothing after it). Set once, here, for all of them.
require('net').setDefaultAutoSelectFamily(false);
require('dns').setDefaultResultOrder('ipv4first');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const os = require('os');
const ffmpeg = require('fluent-ffmpeg');
const FormData = require('form-data');
const ffmpegStatic = require('ffmpeg-static');
const ffprobeStatic = require('ffprobe-static');
// One version constant, read by /health AND returned with every recreate prompt, so the
// tool can record on each video which analyser build wrote its prompt (2026-09-30 —
// the attribution work: "which prompt change moved virality" needs the version per video).
const ANALYSER_VERSION = '2.106.4';
const unfocusLib = require('./unfocus');
const focusBlur = require('./focusblur');
const dehum = require('./dehum');
const bgCutout = require('./bgcutout');
const hookGuardLib = require('./hookGuard');
// Room the hook revision needs: one Claude call on 5 hook frames (~15-30 s) plus the response.
const HOOK_REVISE_MIN_MS = 45000;

ffmpeg.setFfmpegPath(ffmpegStatic);
// drawtext (used by caption burn-in) needs libfreetype, which the ffmpeg-static
// build does not ship. The container apt-installs a full ffmpeg, so resolve it once
// here and use it for that one command only.
const SYSTEM_FFMPEG = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find(p => { try { return fs.existsSync(p); } catch (_) { return false; } }) || null;
ffmpeg.setFfprobePath(ffprobeStatic.path);

// ─────────────────────────────────────────
// Instagram video fetch — via Apify's instagram-reel-scraper actor.
// yt-dlp increasingly returns "empty media response" for unauthenticated
// Instagram scrapes even on public posts, and Instagram cookie auth means
// exposing a real logged-in account to bot-detection/ban risk. Apify's actor
// runs from its own managed scraping infrastructure (no Instagram login on
// our side at all) and re-hosts the video file (includeDownloadedVideo) so
// we're not hitting Instagram's CDN directly either.
// ─────────────────────────────────────────
// True when the file carries at least one audio stream. Measurement, not assumption:
// an Instagram DASH rendition can be video-only, and every downstream symptom of that
// (ffmpeg code 234, an empty transcript, "nobody is talking in it") points somewhere else.
function hasAudioStream(filePath) {
  return new Promise((resolve) => {
    try {
      ffmpeg.ffprobe(filePath, (err, data) => {
        if (err || !data) return resolve(false);
        resolve((data.streams || []).some(st => st.codec_type === 'audio'));
      });
    } catch (_) { resolve(false); }
  });
}

// ⚡ FAST FIRST, RE-HOST ONLY WHEN NEEDED (Mike, 2026-10-14: "fix the slow Instagram downloads"). MEASURED that day
// in the actor's own run logs: the scrape that returns Instagram's `videoUrl` is done in ~5 s, then
// includeDownloadedVideo starts a SEPARATE re-host run that took 2–5 min (17:05:55 → 17:09:25 on Dbj44gso-VT; runs
// of 43–610 s that afternoon) — for the lower-quality copy we only use as a fallback. Without the flag the whole
// thing took 9–16 s + a 3–4 s CDN fetch (same 720x1280 h264 + AAC file). Railway logs over 15 deployments: of ~388
// Instagram downloads, the direct fetch fell back 38 times (~10%) and 23 picked files had no audio (~6%) — so the
// slow re-host scrape now runs ONLY for those, and the rest saves 2–5 minutes.
async function apifyReelItem(videoUrl, apifyKey, withDownload) {
  let items;
  try {
    const resp = await axios.post(
      `https://api.apify.com/v2/actors/apify~instagram-reel-scraper/run-sync-get-dataset-items?token=${apifyKey}`,
      { username: [videoUrl], resultsLimit: 1, ...(withDownload ? { includeDownloadedVideo: true } : {}) },
      { timeout: withDownload ? 280000 : 150000 }
    );
    items = resp.data;
  } catch (e) {
    throw new Error('Apify Instagram scrape failed: ' + (e.response?.data?.error?.message || e.message));
  }
  return Array.isArray(items) ? items[0] : null;
}
// IPv4 FIRST (2026-10-14). On Railway the direct fetch failed with `ETIMEDOUT AggregateError` — Node's connect
// error when every address of a host is abandoned, not an Instagram refusal. The URL sat on a far CDN edge
// (instagram.frec35-1 = Recife, Brazil: Apify scrapes through a proxy there, so Instagram hands out that edge), and
// Node 22 tries IPv6 and IPv4 with only 250 ms each (autoSelectFamily) — Railway has no public IPv6 and a
// transatlantic connect can take longer, so neither attempt finished. With one IPv4 address there is no 250 ms
// cap: the connect simply takes as long as it takes. If IPv4 fails, the old dual-stack fetch is tried once more.
async function fetchVideoBuf(u) {
  const opts = { responseType: 'arraybuffer', timeout: 60000, maxContentLength: 200 * 1024 * 1024 };
  try {
    return Buffer.from((await axios.get(u, { ...opts, family: 4 })).data);
  } catch (e) {
    if (e?.response) throw e;   // the server answered (403, 404…): another route will not change that
    return Buffer.from((await axios.get(u, opts)).data);
  }
}
// 🔞 18+ BACKUP SCRAPE (2.99.0, Mike 2026-11-07: "the restricted downloads are really annoying … especially
// Leilaa videos with much skin"). apify/instagram-reel-scraper browses LOGGED OUT, and Instagram shows its
// sensitive-content gate to logged-out viewers only SOMETIMES: Leilaa's DfC-THDMkhZ and Kryfex's Dc-_OQ5NDO4 were
// both refused ("private or restricted", ~5 s) on the morning of 11-07 and both fetched fine on 5 of 5 runs an hour
// later. Leilaa's posts get hit twice: logged out, Instagram hands over a VIDEO-ONLY VP9 rendition, so the slow
// re-host scrape runs for the sound and gives the gate a second chance to refuse.
// intropix/instagram-posts-reels-scraper reads through LOGGED-IN sessions the vendor runs (we send only the post
// link — no cookie, no account of ours). MEASURED 2026-11-07 on the same two posts:
//   DfC-THDMkhZ  ours: vp9 720x1280 @ 1397 kb/s, NO audio · intropix: h264 720x1280 @ 1664 kb/s + AAC
//   Dc-_OQ5NDO4  ours: h264 720x1280 @ 977 kb/s + AAC    · intropix: byte-identical file
// So its file is never worse than ours, and it is used ONLY when ours is refused, empty, unfetchable or silent.
// ~$0.007 a call (run start + one post), a failed lookup is not charged. Vendor-run sessions can stop working
// without notice — then this returns null and the old path runs exactly as before. Kill switch without a deploy:
// IG_AGEGATE_ACTOR=off (or another actor id with the same input/output shape).
const IG_SHORTCODE_RE = /instagram\.com\/(?:[^/?#]+\/)?(?:p|reels?|tv)\/([A-Za-z0-9_-]+)/i;
// 2.106.2 — Instagram also shares links as instagram.com/<user>/reel/<code>/. The three download paths
// only recognised instagram.com/(p|reel|reels)/, so that form fell through to the direct-URL fetch and the
// student saw "URL returned an HTML page instead of a video file" (incidents 2026-10-11, 3× on one link).
// One canonical form for every Instagram link the shortcode pattern accepts; null = not an Instagram post.
function igCanonicalUrl(u) {
  const s = String(u || '');
  const m = s.match(IG_SHORTCODE_RE);
  if (!m) return null;
  const k = ((s.match(/instagram\.com\/(?:[^/?#]+\/)?(p|reels?|tv)\//i) || [])[1] || '').toLowerCase();
  return `https://www.instagram.com/${k === 'p' ? 'p' : k === 'tv' ? 'tv' : 'reel'}/${m[1]}/`;
}
async function ageGateItemUrl(videoUrl, apifyKey) {
  const actor = String(process.env.IG_AGEGATE_ACTOR || 'intropix~instagram-posts-reels-scraper').trim();
  if (!actor || actor === 'off') return null;
  const resp = await axios.post(
    `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?token=${apifyKey}`,
    { postUrls: [videoUrl], maxPosts: 1 },
    // 60 s, not 120 (reviewer): measured 18 s end to end; a hanging vendor must not eat the tool's 170 s
    // temp-video budget before the old path even starts.
    { timeout: 60000 }
  );
  const it = Array.isArray(resp.data) ? resp.data[0] : null;
  if (!it) return null;
  // Never analyse a DIFFERENT post than the one asked for: when both sides name a shortcode they must match.
  const want = (String(videoUrl).match(IG_SHORTCODE_RE) || [])[1];
  if (want && it.shortcode && it.shortcode !== want) return null;
  const vid = (Array.isArray(it.media) ? it.media : []).find(m => m && m.media_type === 'video' && m.media_url);
  return vid ? vid.media_url : null;
}
// Which CDN edge served it (e.g. instagram.frec35-1 = Recife): the far-edge failures are judged from this.
const cdnHost = (u) => { try { return new URL(u).hostname; } catch (_) { return '?'; } };
const cdnErr = (e) => `${e?.response?.status || e?.code || ''} ${String(e?.message || e).slice(0, 120)}`.trim();

async function downloadInstagramViaApify(videoUrl, outputPath) {
  const apifyKey = process.env.APIFY_API_KEY;
  if (!apifyKey) throw new Error('APIFY_API_KEY not configured');
  const t0 = Date.now();

  // 1. FAST: metadata + Instagram's own file. Kept only when it downloads AND carries audio.
  // A failed fast scrape (timeout, Apify 5xx) is not the end: the slow scrape below is the old path (reviewer).
  // 🔇 The fast file when it had picture but NO sound — kept as the LAST resort (Mike, 2026-11-07: "If sound is an
  // issue we can leave the sound, it is not needed for trial reels"). Before 2.99.0 a refused re-host scrape threw
  // the whole job away although the picture was already on disk. Silent sources already flow through the old path
  // ("this post really is silent to us"), so every caller copes; the analysis then simply hears no speech.
  let silentFast = null;
  const fast = await apifyReelItem(videoUrl, apifyKey, false).catch((e) => { console.warn(`[ig-download] fast scrape failed (${String(e.message).slice(0, 140)}) — trying the re-host scrape`); return null; });
  if (fast?.videoUrl) {
    try {
      const buf = await fetchVideoBuf(fast.videoUrl);
      fs.writeFileSync(outputPath, buf);
      if (await hasAudioStream(outputPath)) {
        console.log(`[ig-download] fast path ${Math.round((Date.now() - t0) / 100) / 10}s (${Math.round(buf.length / 1024)}KB, ${cdnHost(fast.videoUrl)})`);
        const mi = fast.musicInfo || null;
        return { audioPath: null, sourceAudio: mi ? { title: String(mi.song_name || ''), artist: String(mi.artist_name || ''), original: !!mi.uses_original_audio } : null };
      }
      silentFast = buf;
      console.warn('[ig-download] fast file has NO audio stream — running the re-host scrape for an audio source');
    } catch (e) {
      console.warn(`[ig-download] direct CDN fetch failed (${cdnErr(e)}, ${cdnHost(fast.videoUrl)}) — running the re-host scrape`);
    }
    try { fs.unlinkSync(outputPath); } catch (_) {}
  }

  // 1b. 🔞 18+ BACKUP — reached only when the fast path did not return (refused, empty, unfetchable, or silent).
  // A file with sound wins outright; anything less falls through to the old slow path below, unchanged.
  try {
    const bu = await ageGateItemUrl(videoUrl, apifyKey);
    if (bu) {
      const buf = await fetchVideoBuf(bu);
      fs.writeFileSync(outputPath, buf);
      if (await hasAudioStream(outputPath)) {
        console.log(`[ig-download] 18+ backup path ${Math.round((Date.now() - t0) / 100) / 10}s (${Math.round(buf.length / 1024)}KB, ${cdnHost(bu)}; fast: ${fast ? (fast.videoUrl ? 'file not usable' : 'refused/empty') : 'scrape failed'})`);
        const mi = fast?.musicInfo || null;
        return { audioPath: null, sourceAudio: mi ? { title: String(mi.song_name || ''), artist: String(mi.artist_name || ''), original: !!mi.uses_original_audio } : null };
      }
      console.warn('[ig-download] 18+ backup file has no audio either — running the re-host scrape');
      try { fs.unlinkSync(outputPath); } catch (_) {}
    } else {
      console.warn('[ig-download] 18+ backup returned no video — old path');
    }
  } catch (e) {
    console.warn(`[ig-download] 18+ backup failed (${cdnErr(e)}) — old path`);
    try { fs.unlinkSync(outputPath); } catch (_) {}
  }

  // 2. SLOW (the old single path, unchanged from here on): videoUrl first, Apify's re-hosted copy as the fallback.
  // A deleted / private post (an error item, no videoUrl) is reported from the fast item — no slow run for it.
  const fastMi = fast?.musicInfo || null;
  const useSilentFast = (why) => {
    fs.writeFileSync(outputPath, silentFast);
    console.warn(`[ig-download] ${why} — using the fast file WITHOUT sound rather than failing`);
    return { audioPath: null, silent: true, sourceAudio: fastMi ? { title: String(fastMi.song_name || ''), artist: String(fastMi.artist_name || ''), original: !!fastMi.uses_original_audio } : null };
  };
  let item;
  try {
    item = (fast && !fast.videoUrl && (fast.error || fast.errorDescription)) ? fast : await apifyReelItem(videoUrl, apifyKey, true);
  } catch (e) {
    if (silentFast) return useSilentFast(`re-host scrape failed (${String(e.message).slice(0, 120)})`);
    throw e;
  }
  console.log(`[ig-download] re-host scrape done ${Math.round((Date.now() - t0) / 100) / 10}s after the start`);
  // ORDER MATTERS — MEASURED 2026-09-03 on the @charliewelham_ reel (DWQbxq4CV6_):
  //   videoUrl        = Instagram's own progressive file  → 720x1280 h264 @ 1033 kb/s
  //   downloadedVideo = Apify's re-hosted copy             → 540x960  VP9  @  226 kb/s
  // The old `downloadedVideo || videoUrl` preference fed the analyser the DEGRADED
  // copy on every Instagram analysis: 4.6x lower bitrate and 1.8x fewer pixels,
  // which is where fine one-second actions (a perfume spray, a hand through hair)
  // smear into nothing before Claude ever sees them. The direct CDN URL fetches
  // fine from a server with no headers (200, measured). downloadedVideo stays as
  // the FALLBACK only — its one job is to still return a file if the CDN URL is
  // missing or refuses. 1080p is NOT obtainable this way: Instagram serves the
  // 1080 rendition only via the logged-in DASH manifest, which Apify does not
  // expose (originalWidth/Height report 1080x1920 but no 1080 URL is returned).
  const candidates = [item?.videoUrl, item?.downloadedVideo].filter(Boolean);
  const remoteVideoUrl = candidates[0];
  if (!remoteVideoUrl && silentFast) return useSilentFast(`re-host scrape refused (${String(item?.error || item?.errorDescription || 'no file').slice(0, 80)})`);
  if (!remoteVideoUrl) {
    // Apify distinguishes a DELETED post from one that merely is not publicly
    // readable, and that difference is invisible everywhere else: Instagram's
    // oEmbed answers the identical 404 "No Media Match" for both (measured
    // 2026-08-07). This is the only authoritative signal in the whole pipeline,
    // so it is passed upstream rather than collapsed into one message.
    // NOT ASSUMED for this actor: apify/instagram-scraper emits not_found /
    // restricted_page; whether instagram-reel-scraper uses the same vocabulary is
    // unverified, so anything unrecognised stays 'unknown' and marks nothing.
    const raw = String(item?.error || item?.errorDescription || '').toLowerCase();
    // Vocabulary is VERIFIED for apify/instagram-scraper (not_found /
    // restricted_page) and MEASURED for instagram-reel-scraper, which returned
    // restricted_page for a post the other actor called not_found — the two
    // disagree, so neither string set can be treated as canonical. Widened to
    // cover the wordings any of these actors plausibly emit, and anything
    // unrecognised stays 'unknown' and marks nothing rather than guessing.
    //
    // Order matters: check GONE first. A body can contain both ("post not found
    // or private"), and calling a deleted post merely private is the wrong error
    // to leave a student staring at — it sends them looking for a login fix that
    // does not exist.
    const reason =
      /not_?found|no results|does not exist|deleted|removed|no longer available|404/.test(raw) ? 'not_found'
      : /restrict|private|login|unavailable|age|gated|geoblock|forbidden|403|sign in/.test(raw) ? 'restricted_page'
      : 'unknown';
    const err = new Error(
      reason === 'not_found'
        ? 'This Instagram post no longer exists — it was deleted or the link is wrong.'
        : reason === 'restricted_page'
          ? 'This account is private or restricted, so the post cannot be fetched.'
          : 'Could not find this Instagram post — it may be private, deleted, or the link is invalid.'
    );
    err.reason = reason;
    err.apifyError = raw || null;
    throw err;
  }

  let videoBuf = null, lastErr = null, usedUrl = null;
  for (const u of candidates) {
    try {
      videoBuf = await fetchVideoBuf(u);
      usedUrl = u;
      if (u !== candidates[0]) console.warn(`[clone] direct CDN videoUrl failed (${cdnErr(lastErr)}), fell back to Apify downloadedVideo (lower quality)`);
      break;
    } catch (e) { lastErr = e; }
  }
  if (!videoBuf && silentFast) return useSilentFast(`every re-host candidate failed to fetch (${cdnErr(lastErr)})`);
  if (!videoBuf) throw new Error('Instagram video download failed: ' + (lastErr?.message || 'no candidate URL fetched'));
  fs.writeFileSync(outputPath, videoBuf);

  // ── DOES THE FILE WE PICKED ACTUALLY HAVE AUDIO? MEASURE IT. ──────────────────
  // MEASURED 2026-09-13 on reel DXjvjW4jFjs (licensed track, uses_original_audio=false):
  // the preferred `videoUrl` returned a 45.2s VP9 1080x1920 file with ONE stream — video.
  // Instagram serves those renditions as DASH, where audio is a separate adaptation set,
  // so "prefer videoUrl for quality" (2026-09-03) silently costs the ENTIRE audio track
  // on such posts. ffmpeg then fails with code 234 on the mp3 extract and the student was
  // told "nobody is talking in it". The quality preference is right and stays — but it is
  // a preference about PIXELS, and it must not decide the audio. So: if the picked file
  // has no audio stream, fetch the other candidate purely as an audio source and keep both.
  let audioPath = null;
  try {
    if (!(await hasAudioStream(outputPath))) {
      const alt = candidates.find(u => u !== usedUrl);
      console.warn(`[clone] picked rendition has NO audio stream${alt ? ' — fetching the other candidate as an audio source' : ' and there is no other candidate'}`);
      if (alt) {
        try {
          const altPath = outputPath + '.audiosrc';
          fs.writeFileSync(altPath, await fetchVideoBuf(alt));
          if (await hasAudioStream(altPath)) {
            audioPath = altPath;
            console.log('[clone] audio recovered from the fallback rendition — frames still come from the high-quality one');
          } else {
            try { fs.unlinkSync(altPath); } catch (_) {}
            console.warn('[clone] the fallback rendition has no audio either — this post really is silent to us');
          }
        } catch (e) { console.warn('[clone] audio-source fetch failed: ' + e.message); }
      }
    }
  } catch (e) { console.warn('[clone] audio-stream probe failed: ' + e.message); }

  // Music metadata — field names PROBED against the live actor 2026-09-01 (the
  // 2026-08-31 lesson: write-ups lie about this actor family's schemas). Items
  // carry musicInfo { artist_name, song_name, uses_original_audio, ... }.
  // Surfaced so the tool can name the sound the source video used — Mike adds
  // the real track when posting, and knowing WHICH track the viral source used
  // is half of modelling it.
  const mi = item?.musicInfo || null;
  return {
    // Set only when the picked rendition had no audio and another candidate did.
    audioPath,
    sourceAudio: mi ? {
      title: String(mi.song_name || ''),
      artist: String(mi.artist_name || ''),
      original: !!mi.uses_original_audio,
    } : null,
  };
}

// ─────────────────────────────────────────
// TikTok video fetch — yt-dlp first (free), Apify as an automatic fallback.
// yt-dlp's TikTok extractor breaks whenever TikTok changes their page shape. On
// 2026-08-31 it returned "Unexpected response from webpage request" for every
// public video, which surfaced in the Studio as a bare "retry". Instagram hit
// the same wall in July and was moved to Apify wholesale; TikTok keeps yt-dlp as
// the free first attempt (it works most of the time and costs nothing) and falls
// back automatically, so a breakage is a ~$0.002 charge instead of a dead feature.
// It also self-heals: once yt-dlp is fixed upstream the free path resumes on its own.
//
// downloadAddr is a SIGNED TikTok CDN url — fetched immediately in the same
// request, never stored. shouldDownloadVideos is deliberately NOT used: it is a
// charged add-on that writes into a key-value store instead of returning a url.
// ─────────────────────────────────────────
async function downloadTikTokViaApify(videoUrl, outputPath) {
  const apifyKey = process.env.APIFY_API_KEY;
  if (!apifyKey) throw new Error('APIFY_API_KEY not configured');

  let items;
  try {
    const resp = await axios.post(
      `https://api.apify.com/v2/actors/clockworks~tiktok-scraper/run-sync-get-dataset-items?token=${apifyKey}`,
      { postURLs: [videoUrl], resultsPerPage: 1, shouldDownloadVideos: true, shouldDownloadCovers: false },
      { timeout: 280000 }
    );
    items = resp.data;
  } catch (e) {
    throw new Error('Apify TikTok scrape failed: ' + (e.response?.data?.error?.message || e.message));
  }

  const item = Array.isArray(items) ? items[0] : null;
  // PROBED against the live actor 2026-08-31, because the field names in the
  // write-ups are wrong for this actor version: videoMeta carries NO downloadAddr
  // and NO playAddr (its keys are height/width/duration/coverUrl/definition/format/
  // subtitleLinks/transcriptionLink/...). The ONLY downloadable url is mediaUrls[0],
  // and it is populated ONLY when shouldDownloadVideos is true — which is why that
  // flag is on despite being a charged add-on. mediaUrls is an empty array without it.
  const candidates = (Array.isArray(item?.mediaUrls) ? item.mediaUrls : []).filter(Boolean);

  if (!candidates.length) {
    const raw = String(item?.error || item?.errorDescription || '').toLowerCase();
    const err = new Error(
      /not_?found|does not exist|deleted|removed|404/.test(raw)
        ? 'This TikTok video no longer exists — it was deleted or the link is wrong.'
        : /private|restrict|login|age|unavailable|region/.test(raw)
          ? 'This TikTok account is private or the video is restricted, so it cannot be fetched.'
          : 'Could not fetch this TikTok video — it may be private, deleted, or region-locked.'
    );
    err.apifyError = raw || null;
    throw err;
  }

  // musicMeta { musicName, musicAuthor, musicOriginal } — PROBED live 2026-09-01.
  const mm = item?.musicMeta || null;
  const sourceAudio = mm ? {
    title: String(mm.musicName || ''),
    artist: String(mm.musicAuthor || ''),
    original: !!mm.musicOriginal,
  } : null;

  let lastErr = null;
  for (const remote of candidates) {
    try {
      // mediaUrls points into Apify's own key-value store, which is PRIVATE — an
      // unauthenticated GET returns 403. Measured: with the token appended it
      // returns a real 1,065,656-byte mp4 (ftypisom).
      const authed = remote.includes('api.apify.com')
        ? remote + (remote.includes('?') ? '&' : '?') + 'token=' + apifyKey
        : remote;
      const videoRes = await axios.get(authed, {
        responseType: 'arraybuffer',
        timeout: 60000,
        maxContentLength: 200 * 1024 * 1024,
        headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.tiktok.com/' },
      });
      fs.writeFileSync(outputPath, Buffer.from(videoRes.data));
      if (fs.existsSync(outputPath) && fs.statSync(outputPath).size >= 1000) return { sourceAudio };
    } catch (e) { lastErr = e; }
  }
  throw new Error('TikTok video url could not be downloaded' + (lastErr ? ': ' + lastErr.message : ''));
}

// Each call site keeps its own yt-dlp flags and timeout; this only owns the
// try-then-fall-back decision, so all three TikTok paths share one behaviour.
async function downloadTikTok(videoUrl, outputPath, ytDlpAttempt) {
  try {
    await ytDlpAttempt();
    // yt-dlp gives no music metadata (a second -j fetch could, but the extractor
    // is currently broken anyway so everything real goes via Apify) — the audio
    // name is simply unknown on this path and the UI omits the row.
    if (fs.existsSync(outputPath) && fs.statSync(outputPath).size >= 1000) return { via: 'yt-dlp', sourceAudio: null };
    throw new Error('yt-dlp produced no usable file');
  } catch (e) {
    console.log(`[tiktok] yt-dlp failed (${String(e.message).slice(0, 140)}) — falling back to Apify`);
    try { if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch (_) {}
    const r = await downloadTikTokViaApify(videoUrl, outputPath);
    return { via: 'apify', sourceAudio: (r && r.sourceAudio) || null };
  }
}

const app = express();

// ── Recreate duration/model recommendation — the SINGLE source of truth ──
// Both the phone-app/queue worker AND the desktop Recreate tab read these two
// fields off the /api/clone response, so their choice can never drift apart
// (Mike, 2026-09-02: "always consistent for desktop and phone app"). RULE:
// round the source length UP to the smallest clip that fully covers it — a
// shorter clip cuts off content, so a length between two options always takes
// the LONGER (a 7.5s source -> 10s, never 5s). Seedance 2.0 offers 5/10/15s; a
// source longer than 15s auto-switches to Seedance 2.5 (up to 30s) at the same
// aspect ratio and resolution tier.
// Recreate duration = the source's own length, rounded to the NEAREST second.
// (Mike, 2026-09-04. Was: bucketed UP to 5/10/15.)
//
// WHY EXACT-LENGTH BEATS BUCKETING — it kills BOTH failure modes at once:
//   • Padding -> SLOW MOTION. Bucketing up handed the model more time than the action
//     needed (a ~7s source became a 10s clip), and Seedance fills spare time by slowing
//     the motion down. That is what made recreates crawl. Prompt text alone does NOT
//     stop it: a clip whose prompt literally said "real-time, no slow motion" still
//     played slow at 10s, because duration is the dominant lever, not wording.
//   • Truncation -> CUT CONTENT. Bucketing DOWN (the pre-2026-09-02 bug) chopped a
//     7.5s source to 5s and lost a third of the video.
// Matching the source exactly is short enough not to pad and long enough not to cut,
// so it retires the whole round-up-vs-round-down tradeoff.
//
// [MEASURED 2026-09-04] Seedance honours ANY integer duration — it is a RANGE, not a
// 5/10/15 enum. A real duration:7 generation returned a 7.04s clip. Do not re-bucket.
// Floor 4 = Seedance's own minimum; ceiling 15 = Seedance 2.0's cap.
// A source > 15s still switches to 2.5 at 30s (2.0 cannot go past 15).
function recommendRecreateSpec(sourceSecs) {
  const sec = Number(sourceSecs) || 0;
  // `|| 5` catches an unknown/zero source length (nothing to match, so use the default).
  // Seedance's own floor is 4s.
  const exact = Math.max(4, Math.round(sec) || 5);
  // Past 15s only Seedance 2.5 can carry it (2.0 caps at 15). Run the SOURCE's length
  // there too, not a flat 30 — a 16s source stretched into a 30s clip is the same
  // padding-becomes-slow-motion bug at a different boundary. 30 is 2.5's hard ceiling,
  // so a genuinely longer source is the one case where content still gets cut.
  if (exact > 15) return { recommendedDuration: Math.min(30, exact), recommendedSpeedMode: 'v25' };
  return { recommendedDuration: exact, recommendedSpeedMode: 'v20' };
}
const PORT = process.env.PORT || 3000;

// 🔐 Every route needs the tool's shared key, except the open file/health links (analyserAuth.js).
// Before express.json, so an unauthorised caller never gets a 50 MB body parsed.
app.use(require('./analyserAuth').middleware());
app.use(express.json({ limit: '50mb' }));

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ─────────────────────────────────────────
// HEALTH CHECK
// ─────────────────────────────────────────

// Log yt-dlp availability on startup
const { execSync } = require('child_process');
try {
  const ytDlpPath = execSync('which yt-dlp 2>/dev/null || echo "NOT FOUND"', { encoding: 'utf8' }).trim();
  const ytDlpVer  = execSync('yt-dlp --version 2>/dev/null || echo "N/A"', { encoding: 'utf8' }).trim();
  console.log(`[startup] yt-dlp: ${ytDlpPath} (${ytDlpVer})`);
} catch(e) { console.log('[startup] yt-dlp check failed:', e.message); }

// uptimeSec / rssMb (2026-09-09): the tool probes this after every failed analysis and
// writes the answer into the owner incident — an uptime of seconds at incident time means
// THIS container just (re)started (a crash or a redeploy), hours means Railway's edge
// blinked. It is also Railway's healthcheck path (railway.json) so a redeploy only takes
// traffic once the new container answers.
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'InfluencerFounder Video Analyser', version: ANALYSER_VERSION, uptimeSec: Math.round(process.uptime()), rssMb: Math.round(process.memoryUsage().rss / 1048576), timestamp: new Date().toISOString() });
});

// ─────────────────────────────────────────
// VIRAL LAB — ANALYSE VIDEO
// Full deconstruction: virality scorecard, hook, blueprint, Seedance prompt
// ─────────────────────────────────────────

// (Legacy handleViralAnalyse removed 2026-07-10 — it passed only the video URL as TEXT
// to Claude, which cannot fetch URLs, so every 'analysis' it returned was hallucinated.
// The real frame-based analysis lives in the Vercel service: POST /api/viral/analyse.)


// ─────────────────────────────────────────
// CLONE — Copy Viral Video tab
// Downloads video → extracts frames → transcribes audio → Claude vision
// ─────────────────────────────────────────

// ─────────────────────────────────────────
// VIRAL DRIVER TAXONOMY (2026-09-02, Mike: "why did this video go viral?")
//
// A closed list on purpose. Free-text "why" invites vague answers ("great
// editing") that cannot be counted, and the whole point is that the Viral Brain
// GROUPS BY this value to learn which mechanisms actually perform for THIS
// account. An open string splits into a hundred one-row groups and says nothing.
//
// ⚠️ MIRRORED in the service's BRAIN_ENUMS.driver — the service validates and
// DROPS anything not on its own list, so that copy is authoritative. Keep them
// in sync; a value added here and not there is silently discarded (which is the
// safe direction, but it means the Brain never learns it).
const VIRAL_DRIVERS = [
  'pattern_interrupt','withheld_reveal','aspirational_fantasy','transformation',
  'relatable_tension','curiosity_gap','social_proof_reaction','comedic_subversion',
  'loop_bait','info_density','other',
];

// ⏱ CLAUDE-CALL BUDGET for the student (Kie) path of /api/clone (2026-09-08).
// The Kie call used to carry a flat 80s timeout, justified by a "120s clone-proxy
// client timeout" that stopped existing when the proxy moved to 270s. Mike hit the
// leftover live: a valid Instagram reel, 20 frames, and Kie's gateway answered slower
// than 80s — the raw axios text "timeout of 80000ms exceeded" reached the Studio with
// no hint of what to do. The call now gets whatever is left of the proxy's window,
// minus a margin so OUR verdict (a clear, retryable message) lands before the proxy's
// own timeout fires and mislabels it as a slow Instagram link. The floor keeps a slow
// download from handing Claude a budget too small to answer at all.
// ⏱ 270s → 420s (2026-09-13). The 270 was chosen when Vercel's function cap was 300s;
// vercel.json has said maxDuration 800 for a long time, so the proxy was abandoning runs for
// a limit that no longer existed. Measured on the incident that forced this: a student's
// analysis of a 16s reel was killed at 270s and FINISHED about twenty seconds later — their
// own second click returned it, 200. The same reel re-ran in 113s, so that morning was a
// transient slow patch, not a bad video: the window has to absorb a slow patch, not just a
// good day. Still far under maxDuration, so our verdict has room to travel.
// ⚠️ The tool's PROXY_WINDOW_MS must equal this — no longer a promise in a comment; check.sh
// reads both files and fails if they drift.
const CLONE_PROXY_WINDOW_MS = 420000;   // = /api/clone-proxy's axios timeout in the tool
const CLONE_BUDGET_MS = CLONE_PROXY_WINDOW_MS - 20000;
const KIE_CLAUDE_TIMEOUT_FLOOR_MS = 60000;
// A bigger window must NOT become a bigger stall. The whole 2026-09-09 saga was Kie's Claude
// gateway hanging, and "whatever is left of the budget" would now hand ONE call up to 400s.
// A single Claude call gets at most this; the rest of the budget stays for the retry and the
// owner-key rescue that follow it.
const KIE_CLAUDE_MAX_MS = 180000;
// The owner-key rescue needs real time for a 20-frame Sonnet call; below this it is
// not attempted and the student gets the retryable sentence instead.
const OWNER_FALLBACK_MIN_MS = 45000;
const kieClaudeTimeoutMs = (elapsedMs) => Math.min(KIE_CLAUDE_MAX_MS, Math.max(KIE_CLAUDE_TIMEOUT_FLOOR_MS, CLONE_BUDGET_MS - elapsedMs));

// ─────────────────────────────────────────
// JOIN DUPLICATE ANALYSES + 3-MIN RESULT CACHE (2026-09-09, v2.33.0)
//
// MEASURED on a student's Recreate (Railway HTTP logs, 08:10–08:22 UTC): Railway's
// edge duplicated each in-flight POST /api/clone mid-request (a second identical
// request arrived 141s and 57s in, from the same Vercel function), then answered the
// caller 502 at 178s / 117s while the container was still working — and one of the
// runs finished 200 with the full 1 MB answer 2s AFTER the caller had been told 502.
// Two clicks became FOUR full analyses (Apify, 80 frames, Groq, Kie ×2, the owner's
// Anthropic key ×4) and the student got nothing. Railway documents no such limit
// (5 min without data / 15 min with), so the edge cannot be trusted to hold one long
// request; the work has to survive the connection.
//
// So: an identical request (same account, url, mode, style, model, brief, hook
// report, priors) JOINS the run already in progress instead of starting another, and
// a finished 200 is kept for 3 minutes so a late retry from the tool — after the edge
// dropped the first connection — gets the answer for free. Errors are never cached
// (a retry after a Kie stall must run again). Memory: a few 1 MB bodies, pruned on
// write. Nothing about the handler itself changes: it runs against a recorder that
// captures the one res.status().json() it makes.
// ─────────────────────────────────────────
const CLONE_INFLIGHT = new Map();
const CLONE_RECENT = new Map();
const CLONE_RECENT_TTL_MS = 180000;
function cloneJoinKey(b) {
  return JSON.stringify([
    String(b.locationId || ''), String(b.videoUrl || ''), b.mode || '', b.promptStyle || '', b.targetModel || '',
    String(b.improveBrief || ''), b.shotCuts === true, b.personaGender || '', b.bgBrief || '',
    b.hookReport || null, b.driverPriors || null,
    // 🔍 Real Unfocus Look changes the returned prompt, so on and off must never share a cached answer (reviewer).
    b.unfocus === true,
    // elementTypes changes the SYSTEM prompt, so a cached answer built without it is the wrong
    // answer — the 3-minute join/cache would otherwise serve a prompt that still names the breed.
    Array.isArray(b.elementTypes) ? b.elementTypes.slice().sort().join(',') : '',
    // The wardrobe override changes the SYSTEM prompt too (2026-10-01).
    String(b.wardrobe || ''),
    // …and so does a new-setting override (2026-10-01).
    String(b.sceneOverride || ''),
    // 🧪 frameMode changes what the writer SEES (2026-10-04 test).
    b.frameMode === 'frames' ? 'frames' : 'grid',
    b.shotLog === 'gemini' ? 'gemini' : '',
    b.dirMode === 'off' ? 'off' : 'screen',
    b.measureOnly === true ? 'measure' : '',   // measure-only = no prompt in the body
  ]);
}
function runRecorded(handler, req) {
  return new Promise((resolve) => {
    const rec = {
      _s: 200,
      status(c) { rec._s = c; return rec; },
      json(b) { resolve({ status: rec._s, body: b }); return rec; },
      send(b) { resolve({ status: rec._s, body: b }); return rec; },
    };
    Promise.resolve().then(() => handler(req, rec)).catch((e) => resolve({ status: 500, body: { success: false, error: (e && e.message) || 'analysis failed' } }));
  });
}
app.post('/api/clone', async (req, res) => {
  const key = cloneJoinKey(req.body || {});
  const now = Date.now();
  for (const [k, v] of CLONE_RECENT) if (now - v.at > CLONE_RECENT_TTL_MS) CLONE_RECENT.delete(k);
  const recent = CLONE_RECENT.get(key);
  if (recent) {
    console.log(`[clone] identical request within ${Math.round((now - recent.at) / 1000)}s — served from the result cache (no new analysis)`);
    return res.status(200).json(recent.body);
  }
  let run = CLONE_INFLIGHT.get(key);
  if (run) {
    console.log('[clone] identical request while one is still running — joined it (no new analysis)');
  } else {
    run = runRecorded(cloneHandler, req).finally(() => CLONE_INFLIGHT.delete(key));
    CLONE_INFLIGHT.set(key, run);
  }
  const { status, body } = await run;
  if (status === 200 && body && body.success !== false) CLONE_RECENT.set(key, { at: Date.now(), body });
  res.status(status).json(body);
});

const cloneHandler = async (req, res) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-'));
  const startedAt = Date.now();

  try {
    // mode 'bgswap' reuses this endpoint's ENTIRE download + frame-extraction path
    // (Apify for Instagram, yt-dlp for TikTok, axios for a direct URL, then ffmpeg)
    // and only swaps the system prompt and response shape. A separate endpoint would
    // have duplicated all of that — the duplication class this codebase keeps paying
    // for. Default '' keeps every existing caller byte-identical.
    const { videoUrl, locationId, kieApiKey, mode, bgBrief, hookReport, driverPriors } = req.body;
    const measureOnly = req.body.measureOnly === true;
    // 👕 WARDROBE OVERRIDE (2026-10-01): a garment the influencer wears INSTEAD of the source's top
    // (Mike's own brand pieces). Plain text from the tool's garment set; capped, never required.
    const wardrobe = String(req.body.wardrobe || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    // 🏟 New setting (owner test, 2026-10-01): the recreate moves the source's shot to another place.
    const sceneOverride = String(req.body.sceneOverride || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    // Recreate prompt style (Mike's A/B, 2026-09-02). 'original' = the exact
    // May 2026 director method (recreate the video 1:1, swap the person; NO realism
    // layer) — the DEFAULT, exactly the May 1:1 method that predates the reach decline. 'realism' =
    // the SAME May 1:1 prompt with the lane realism layer appended (authentic/high-end auto-classified).
    // The July scaffolded/condensing builder is fully removed — it was the suspected viral-cliff cause.
    // 'improve' = the DELIBERATE re-engineering mode (a SEPARATE feature from recreation): it resurrects the
    // scaffolded builder (systemPrompt) — hook-mechanism-first, timestamped shots, full sequence, realism layer —
    // NOT to copy the source but to make a stronger version of it, optionally steered by improveBrief.
    // Realism is the default everywhere since 2026-09-09 (Mike) — a caller that sends nothing gets it.
    const promptStyle = ['original','realism','improve','hookfirst'].includes(req.body.promptStyle) ? req.body.promptStyle : 'realism';
    // 🔍 Real Unfocus Look (2026-10-13) — the tool sends it only for the owner tier; see unfocus.js.
    const unfocus = req.body.unfocus === true;
    // 🧪 FRAME MODE (owner test, 2026-10-04 — Mike: "is reading frames still the best option?").
    // 'grid' = the same 80 analysis frames as 11 contact sheets of up to 8, each preceded by the exact
    // second of every frame in it. Fits Kie's 20-image ceiling next to the 9 hook frames, and gives
    // the writer real timestamps — measured cause of the G63 take: 11 UNLABELLED frames, one per
    // 2.3 s, so every phase time after the hook was a guess that Wan then followed. Default unchanged.
    // ✅ DEFAULT since v2.64.0 (Mike, 2026-10-04: "yes do all", after grid beat plain frames on 3/3
    // sources and fixed the G63 timing in a real take). 'frames' is the opt-out, kept for A/B tests.
    const frameMode = req.body.frameMode === 'frames' ? '' : 'grid';
    // 🧪 SHOT LOG (owner test "B", 2026-10-04). Gemini watches the whole source file (8 fps, its own
    // clock, with sound) and returns a timed log of action + camera; the Claude writer gets it as
    // MEASURED data, like the cut times. Gemini never writes the prompt. Fail-open: no key, a big
    // file or an error → no log, the analysis runs as before, and the reason is returned.
    const shotLogMode = req.body.shotLog === 'gemini' ? 'gemini' : '';
    // 🧪 DIRECTION TEST (owner, 2026-10-04). Every grid G63 prompt sent the camera RIGHT where the source
    // pans LEFT (Wan then invented the unseen side of the set). Tests whether "his right" vs screen
    // right is the confusion: 'screen' tells the writer left/right always mean the viewer's screen.
    // ✅ DEFAULT since v2.65.0 (Mike, 2026-10-04): with it, 4/4 G63 analyses panned the camera LEFT like
    // the source; without it 0/3 grid prompts did. Writer-only text — the video prompt pays nothing.
    // 'off' is the opt-out for A/B runs.
    const dirMode = req.body.dirMode === 'off' ? '' : 'screen';
    const improveBrief = String(req.body.improveBrief || '').slice(0, 600).trim();
    // ✂️ Shot Cuts (opt-in, 2026-09-03) — see SHOT_CUTS_RULE below for why this exists.
    const shotCuts = req.body.shotCuts === true;
    // The analyser has never known WHO the recreate is for, so every prompt said they/them —
    // and the pronoun correction only arrived as a clause appended at generation time, past
    // Seedance's ~150-word attention window. Whitelisted, and absent/unknown stays they/them
    // (the standing rule: never guess a gender, never fall back to a default one).
    const personaGender = ['male', 'female'].includes(req.body.personaGender) ? req.body.personaGender : null;
    // 🐕 WHICH KINDS OF SUBJECT THE USER HAS THEIR OWN REFERENCE FOR (2026-09-16). The caller
    // sends the element TYPES its influencer has saved — no names, no images. Scoped to 'pet' and
    // 'vehicle' on purpose: 'outfit' is already covered by the wardrobe clause, and 'person'
    // collides with the multi-person rule, which has its own measured shape.
    const OWN_SUBJECT_KINDS = { pet: { label: 'animal', noun: 'the dog / the cat', eg: 'a wet, sandy golden retriever' },
                                vehicle: { label: 'vehicle', noun: 'the car / the bike', eg: 'a matte black Porsche 911' } };
    const elementTypes = Array.isArray(req.body.elementTypes)
      ? [...new Set(req.body.elementTypes.filter(t => Object.prototype.hasOwnProperty.call(OWN_SUBJECT_KINDS, t)))]
      : [];
    // 🎬 TARGET VIDEO MODEL (2026-09-07). Wan 3.0 reads long structured prompts (20,000-char cap;
    // vendor guides: "past a few hundred well-chosen words attention narrows and softer clauses
    // drop out") and cuts ONLY where a transition is named, otherwise it keeps one shot going.
    // Seedance reads ~150 words with full attention. So the builder's word budget and the shot-cut
    // format are model-aware. Default 'seedance' keeps every existing caller byte-identical —
    // the Studio's Recreate tab and the worker pass 'wan' only when the Wan chip/model is chosen.
    // Full research: docs/rapports/WAN-3-PROMPTING-RAPPORT.md (InfluencerFounder docs folder).
    const targetModel = req.body.targetModel === 'wan' ? 'wan' : 'seedance';
    const isWan = targetModel === 'wan';
    const isBgSwap = mode === 'bgswap';
    if (!videoUrl) return res.status(400).json({ success: false, error: 'Missing videoUrl' });
    // ⚠️ LOG WHICH VIDEO. Nothing on this path ever recorded the incoming URL, so when a
    // student hit three different failures on three different videos (2026-09-13) the logs
    // held "[transcribe] request from locationId=…" three times and the only way to tell the
    // clips apart afterwards was matching the remuxed BYTE SIZE against a file downloaded by
    // hand. Two of the three URLs were unrecoverable. A public post link is not a secret.
    console.log(`[clone] ${mode || 'clone'} promptStyle=${promptStyle} lid=${locationId || 'unknown'} url=${String(videoUrl).slice(0, 200)}`);

    // Cost split (2026-07-17): kieApiKey present = student account, routed to
    // Kie.ai's Claude Sonnet 5 endpoint on their own credits (Vercel's
    // clone-proxy decides owner-vs-student and only forwards a key for
    // students). No kieApiKey = Mike's own account, unchanged direct-Anthropic
    // path on Sonnet 4.6.
    const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
    if (!kieApiKey && !ANTHROPIC_API_KEY) return res.status(500).json({ success: false, error: 'ANTHROPIC_API_KEY not configured' });

    // 1. Download video
    const videoPath = path.join(tmpDir, 'video.mp4');
    // Separate audio source, set only when the video file we chose turned out to carry no
    // audio stream at all (Instagram DASH rendition — measured 2026-09-13). Null otherwise.
    let audioSourcePath = null;

    const igCanon = igCanonicalUrl(videoUrl);
    const isInstagram = !!igCanon;
    const isTikTok = /tiktok\.com\/@[^/]+\/video\/|tiktok\.com\/t\//.test(videoUrl);

    let sourceAudio = null; // { title, artist, original } from the source post, when known
    let silentSource = false; // 🔇 2.99.0 — the Instagram download kept a picture-only file (see downloadInstagramViaApify)
    if (isInstagram) {
      try {
        const igDl = await downloadInstagramViaApify(igCanon, videoPath);
        sourceAudio = (igDl && igDl.sourceAudio) || null;
        // 🔇 2.99.0: only the picture could be fetched — the analysis hears no speech. Logged AND returned (silentSource).
        if (igDl && igDl.silent) { silentSource = true; console.warn('[clone] source fetched WITHOUT sound (silent last resort) — speech/script cannot be read'); }
        // The picked rendition had no audio track; this is the other candidate, kept
        // ONLY so Whisper has something to hear. Frames still come from videoPath.
        if (igDl && igDl.audioPath) audioSourcePath = igDl.audioPath;
      } catch (e) {
        return res.status(400).json({ success: false, error: e.message, reason: e.reason || null, apifyError: e.apifyError || null });
      }
      if (!fs.existsSync(videoPath) || fs.statSync(videoPath).size < 1000) {
        return res.status(400).json({ success: false, error: 'Could not download video from this URL. The post may be private or the link may have expired.' });
      }
    } else if (isTikTok) {
      // Use yt-dlp — try common install paths
      const { execFile, execSync } = require('child_process');
      let ytDlpBin = 'yt-dlp';
      try {
        ytDlpBin = execSync('which yt-dlp || echo /usr/local/bin/yt-dlp', { encoding: 'utf8' }).trim().split('\n')[0];
      } catch(_) {}

      try {
        const via = await downloadTikTok(videoUrl, videoPath, () => new Promise((resolve, reject) => {
          execFile(ytDlpBin, [
            '-o', videoPath,
            '-f', 'mp4/bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
            '--no-playlist',
            '--quiet',
            '--no-warnings',
            videoUrl,
          ], { timeout: 90000 }, (err, stdout, stderr) => {
            if (err) return reject(new Error('yt-dlp failed: ' + (stderr || err.message)));
            resolve();
          });
        }));
        console.log(`[clone] tiktok downloaded via ${via.via}`);
        sourceAudio = via.sourceAudio || null;
      } catch (e) {
        return res.status(400).json({ success: false, error: e.message, apifyError: e.apifyError || null });
      }
      if (!fs.existsSync(videoPath) || fs.statSync(videoPath).size < 1000) {
        return res.status(400).json({ success: false, error: 'Could not download video from this URL. The post may be private or the link may have expired.' });
      }
    } else {
      const videoRes = await axios.get(videoUrl, {
        responseType: 'arraybuffer',
        timeout: 60000,
        maxContentLength: 200 * 1024 * 1024,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; bot)' }
      });
      // Check the response is actually a video, not an HTML error page
      const contentType = videoRes.headers['content-type'] || '';
      const firstBytes = Buffer.from(videoRes.data).slice(0, 20).toString('latin1');
      const isHtml = contentType.includes('text/html') || firstBytes.startsWith('<!') || firstBytes.startsWith('<h');
      if (isHtml) {
        return res.status(400).json({ success: false, error: 'URL returned an HTML page instead of a video file. Please download the video and upload it directly.' });
      }
      fs.writeFileSync(videoPath, Buffer.from(videoRes.data));
    }

    // 2. Probe duration
    const duration = await new Promise((resolve) => {
      ffmpeg.ffprobe(videoPath, (err, meta) => resolve(err ? 15 : (meta?.format?.duration || 15)));
    });

    // 🪝 MEASURED CUTS (hook-first style, 2026-10-01). The cut points are read off the FILE with
    // ffmpeg scene detection, never estimated by the writer: measured on the lobby source, threshold
    // 0.2 found all 5 real cuts (1.21/2.92/5.08/7.04/7.67 s), and Wan 3.0 then landed every one of
    // them within a frame when the prompt carried them as decimal timestamps — where the prose prompt
    // had stretched a 1.2 s hook to ~4 s. Cuts closer than 0.3 s are merged (a flash is one event).
    // Only computed for 'hookfirst'; every other style is byte-identical to before.
    let measuredCuts = null;
    if (promptStyle === 'hookfirst' && mode !== 'bgswap') {
      try {
        const bin = SYSTEM_FFMPEG || process.env.FFMPEG_BIN || ffmpegStatic;
        const out = await new Promise((resolve) => {
          const { spawn } = require('child_process');
          const pr = spawn(bin, ['-hide_banner', '-i', videoPath, '-an', '-vf', "select='gt(scene,0.2)',showinfo", '-f', 'null', '-']);
          let err = '';
          pr.stderr.on('data', (d) => { err += d.toString(); if (err.length > 2e6) err = err.slice(-1e6); });
          pr.on('close', () => resolve(err));
          pr.on('error', () => resolve(''));
        });
        const raw = [...out.matchAll(/pts_time:([0-9.]+)/g)].map(m => Number(m[1])).filter(t => t > 0.15 && t < duration - 0.15);
        measuredCuts = [];
        for (const t of raw) if (!measuredCuts.length || t - measuredCuts[measuredCuts.length - 1] >= 0.3) measuredCuts.push(Math.round(t * 100) / 100);
        console.log(`[clone] hookfirst measured cuts: ${measuredCuts.length ? measuredCuts.join(', ') : 'none'}`);
      } catch (e) {
        console.warn('[clone] cut detection failed — hookfirst falls back to the writer\'s own reading:', e.message);
        measuredCuts = null;
      }
    }
    // 📏 MEASURED HOOK MOTION (v2.59.0) — see hookGuard.motionNote / hookmotion.py. Fails open.
    let hookMotion = null;
    if (promptStyle === 'hookfirst' && mode !== 'bgswap') {
      try {
        const secs = Math.min(1.5, (measuredCuts && measuredCuts.length) ? measuredCuts[0] : 1.5);
        const out = await new Promise((resolve) => {
          require('child_process').execFile(PYTHON, [path.join(__dirname, 'hookmotion.py'), videoPath, String(secs)], { timeout: 45000 },
            (err, stdout) => resolve(err ? '' : String(stdout || '')));
        });
        hookMotion = out ? JSON.parse(out.trim().split('\n').pop()) : null;
        console.log(`[clone] hookfirst measured motion: ${JSON.stringify(hookMotion)}`);
      } catch (e) {
        console.warn('[clone] hook motion measure failed:', e.message);
        hookMotion = null;
      }
    }

    // 🔍 (2026-10-14) The source's focus dips are no longer measured (focusshift.py): the autofocus moment left
    // the prompt and is added to the finished video by /api/focus-blur, which measures the GENERATED video.
    // Kept as empty values so the response shape (`unfocus.events/cuts`) does not change for the Studio.
    const focusEvents = [];
    const focusCuts = measuredCuts;

    // 2b. Keep a short-lived PLAYABLE copy of the source video, so the Studio can
    // show the original next to the finished recreate ("what went well / what to
    // improve"). The file is already downloaded and probed here — copying it out of
    // tmpDir (which the finally block deletes) into the existing tempVideos map
    // costs one local file copy and NO extra download / Apify call. 30-min TTL,
    // pruned by the existing interval; the Studio re-hosts it durably (Blob/GHL)
    // while the recreate generates, so the comparison outlives this copy.
    // Scheme is forced to https: express has no `trust proxy` here, so req.protocol
    // reads `http` behind Railway's proxy and an http src would be blocked as mixed
    // content on the https Studio page.
    let sourceVideoUrl = '', sourceVideoToken = '';
    try {
      cleanOldTempVideos();
      sourceVideoToken = `src${Date.now()}_${(Math.random().toString(36) + '000000').slice(2, 8)}`;
      const srcCopyPath = path.join(os.tmpdir(), `tempvid_${sourceVideoToken}.mp4`);
      fs.copyFileSync(videoPath, srcCopyPath);
      tempVideos.set(sourceVideoToken, { filePath: srcCopyPath, createdAt: Date.now() });
      sourceVideoUrl = `https://${req.get('host')}/api/temp-video/${sourceVideoToken}`;
    } catch (e) {
      // FAILS OPEN — losing the comparison copy must never fail an analysis.
      console.warn('[clone] could not keep a source copy for comparison:', e.message);
      sourceVideoUrl = ''; sourceVideoToken = '';
    }

    // 3. Extract frames for Claude's analysis — SAME duration-based budget as the /watch
    // skill's auto_fps (short clips sampled densely, long clips capped at 80, single-pass
    // fps extraction):
    //   <=30s -> max(12, round(duration))   (e.g. 7s -> 12, 25s -> 25)
    //   <=60s -> 40   |   <=180s -> 60   |   <=600s -> 80   |   >600s -> 80
    const framesDir = path.join(tmpDir, 'frames');
    fs.mkdirSync(framesDir);
    // Always spend the FULL frame budget regardless of clip length — a shorter
    // clip gets denser sampling (more detail), never fewer frames. Previously
    // tiered (12–80 by duration) with a 2fps ceiling, which let sub-half-second
    // beats (fast cuts, quick gestures) fall between frames on exactly the
    // quick-cut clips students clone most (Mike, 2026-07-17).
    // fps ceiling 8 = catches beats down to ~0.125s; beyond that adjacent
    // frames are near-duplicates and only add Claude vision cost.
    const ANALYSIS_FRAME_COUNT = 80;
    const fps = Math.min(8.0, ANALYSIS_FRAME_COUNT / Math.max(duration, 0.1));

    // ANALYSIS FRAME QUALITY (raised 2026-09-03): 640px/q5 → native width capped at
    // 800px (never upscaled — a 720p source stays 720) at q:v 2. Anthropic downsamples
    // anything past ~1.15MP (≈800x1422 at 9:16), so 800 is the ceiling that still
    // reaches the model unchanged; q:v 5 was visibly blurring exactly the fine detail
    // (spray mist, a small bottle in a hand) that a 1-second action lives in. PNG was
    // considered and rejected: it earns zero extra tokens/detail past this point and
    // is 3–5x the bytes, which at 80 frames would breach the 32MB request cap.
    // Cost: ~1230 tokens/frame at 720x1280 vs ~970 at 640 → roughly +$0.07–0.14 per
    // owner analysis on Sonnet; Kie student path unchanged at 20 frames.
    const ANALYSIS_SCALE = "scale='min(800,iw)':-2";
    const ANALYSIS_QV = 2;
    // opts.width/opts.qv: analysis frames use ANALYSIS_SCALE/ANALYSIS_QV (see above)
    // — but frames RETURNED to the client double as
    // GENERATION inputs (the filmstrip anchor, the recreate worker's scene frame, the
    // custom-first-frame scene reference), and a 640px q5 JPEG as the source of truth
    // for an anchored generation was a real quality ceiling (found 2026-08-25).
    const extractFrame = (ts, outPath, opts = {}) => new Promise((resolve, reject) => {
      ffmpeg(videoPath)
        .seekInput(ts)
        .outputOptions([
          '-vframes 1',
          `-q:v ${opts.qv || ANALYSIS_QV}`,
          `-vf ${opts.width ? `scale=${opts.width}:-1` : ANALYSIS_SCALE}`,
          '-threads 1'        // single-threaded = predictable low RAM per ffmpeg call
        ])
        .output(outPath)
        .on('end', resolve)
        .on('error', reject)
        .run();
    });

    await new Promise((resolve, reject) => {
      ffmpeg(videoPath)
        .outputOptions([
          `-vf fps=${fps},${ANALYSIS_SCALE}`,
          '-frames:v', String(ANALYSIS_FRAME_COUNT),
          `-q:v ${ANALYSIS_QV}`,
          '-threads 1'
        ])
        .output(path.join(framesDir, 'frame-%03d.jpg'))
        .on('end', resolve)
        .on('error', reject)
        .run();
    });

    const frameFiles = fs.readdirSync(framesDir).sort();

    // Claude vision gets ALL extracted analysis frames (up to 80) for a thorough read.
    const frameBase64s = frameFiles.map(f => fs.readFileSync(path.join(framesDir, f)).toString('base64'));

    // The frame PICKER (clickable thumbnails in the Recreate tab) is capped at 12 —
    // showing all 80 thumbnails for a long video would be unusable. Evenly sample
    // up to 12 frames across the full analysis set so the picker still spans the
    // whole clip.
    const PICKER_MAX = 12;
    let pickerFiles = frameFiles;
    if (frameFiles.length > PICKER_MAX) {
      const picked = new Set();
      for (let i = 0; i < PICKER_MAX; i++) {
        picked.add(frameFiles[Math.round(i * (frameFiles.length - 1) / (PICKER_MAX - 1))]);
      }
      pickerFiles = frameFiles.filter(f => picked.has(f));
    }
    // Timestamps for the picker frames (fps-based extraction: frame n ≈ n/fps seconds)
    const frameTimestamps = pickerFiles.map(pf => Math.round((frameFiles.indexOf(pf) / fps) * 10) / 10);

    // Re-extract the PICKER frames at 1024px/q4 — these are the frames the client can
    // turn into a first-frame anchor or a scene reference, so they deserve real pixels
    // (the 80 analysis frames stay 640/q5, Claude-vision-appropriate). SIZE GUARD: the
    // whole response must clear Vercel's ~4.5MB serverless response cap through
    // /api/clone-proxy, so if the hi-res set runs heavy (grain-dense sources) we fall
    // back to the 640px analysis files rather than break the response.
    let pickerB64s = [];
    try {
      let total = 0;
      const hi = [];
      for (let i = 0; i < pickerFiles.length; i++) {
        const hp = path.join(framesDir, `picker-hi-${String(i).padStart(2, '0')}.jpg`);
        await extractFrame(Math.max(frameTimestamps[i] || 0, 0.05), hp, { width: 1024, qv: 4 });
        const buf = fs.readFileSync(hp);
        total += buf.length;
        hi.push(buf.toString('base64'));
      }
      if (total <= 2_600_000) pickerB64s = hi;
      else console.warn(`[clone] hi-res picker set ${Math.round(total / 1024)}KB — falling back to 640px frames to stay under the proxy response cap`);
    } catch (e) {
      console.warn('[clone] hi-res picker extraction failed, using 640px frames:', e.message);
    }
    const frameDataUrls = pickerB64s.length === pickerFiles.length
      ? pickerB64s.map(b64 => `data:image/jpeg;base64,${b64}`)
      : pickerFiles.map(f => `data:image/jpeg;base64,${fs.readFileSync(path.join(framesDir, f)).toString('base64')}`);

    // ── Scorecard v2 (2026-07-10) ──
    // Densely sample the HOOK WINDOW (first 3s): the virality scorecard weights the
    // hook heaviest, but evenly-sampled frames on a longer clip may contain only a
    // single frame from 0-3s — the model literally couldn't see the window it was
    // scoring. Extracted sequentially with the same low-memory options.
    const hookFrames = [];
    // 🪝 Hook-first: the hook gets the effort (CLAUDE.md, 2026-10-01) — five frames spread across
    // the FIRST SHOT itself (0 → first measured cut, max 3 s), so a 1.2 s hook is seen five times
    // instead of once. Every other style keeps the fixed 0.3/1/2/3 s window.
    const hookEnd = Math.min(3, duration, (measuredCuts && measuredCuts.length) ? measuredCuts[0] : 3);
    // 🦵 DENSE FIRST SECOND (v2.58.0, 2026-10-01). The 5 frames used to be spread over the hook
    // (0.15/0.75/1.5/2.25/2.85 s on a 3 s hook), so a movement that lives in the first ~0.6 s — the
    // FIFA source's knees shifting before the push-in crops them — fell in ONE frame, and a movement
    // cannot be seen in one frame (Mike: "I didn't see the leg wiggle"). Now 0.15 s apart through the
    // first second, then the spread frames for the rest of the hook.
    const hookTs = promptStyle === 'hookfirst'
      ? [
          ...[0.05, 0.2, 0.35, 0.5, 0.7, 0.9].filter(t => t < hookEnd - 0.02),
          ...(hookEnd > 1.2 ? [0.5, 0.75, 0.95].map(f => Math.round((f * hookEnd - (f === 0.95 ? 0.02 : 0)) * 100) / 100).filter(t => t > 1.0) : []),
        ]
      : [0.3, 1.0, 2.0, 3.0];
    for (const ts of hookTs) {
      if (ts >= duration) break;
      try {
        const hp = path.join(framesDir, `hook-${String(ts).replace('.', '_')}.jpg`);
        await extractFrame(ts, hp);
        hookFrames.push({ ts, dataUrl: `data:image/jpeg;base64,${fs.readFileSync(hp).toString('base64')}` });
      } catch (_) {}
    }

    // 3b. Extract the TRUE opening frame (t≈0) separately — sequential, same low-mem options
    let firstFrameUrl = '';
    try {
      const firstFramePath = path.join(framesDir, 'frame-opening.jpg');
      await extractFrame(0.1, firstFramePath, { width: 1024, qv: 4 });
      const openingB64 = fs.readFileSync(firstFramePath).toString('base64');
      firstFrameUrl = `data:image/jpeg;base64,${openingB64}`;
    } catch (_) { /* fall back to frames[0] on the client if this fails */ }

    // 4. Transcribe audio with Groq's Whisper endpoint (skip gracefully if no key)
    // Transcription failure must never block the clone/prompt flow — but a
    // silent catch(_) meant every failure mode (missing key, ffmpeg failure,
    // Whisper 4xx/5xx, quota) looked identical to "this video has no audio"
    // from the client's perspective, with no way to tell them apart. Now
    // captured into transcriptError and returned alongside transcript/
    // hasAudio so a real failure is visible instead of silently indistinguishable
    // from a genuinely silent video.
    // Switched from OpenAI Whisper to Groq's OpenAI-compatible Whisper endpoint
    // 2026-07-01 — Groq's free tier (2,000 requests/day, no credit card required)
    // is generous enough to open this to every student rather than gating it to
    // the owner account like the OpenAI version was. locationId is only logged
    // (not used to gate access) so usage against the shared free-tier cap is
    // traceable to an account if it's ever needed.
    let transcript = '';
    let transcriptError = '';
    // Set when Whisper DID return text but every segment failed the confidence filter
    // below. Kept separate from `transcript` so no existing caller changes behaviour,
    // and so "this video is silent" can finally be told apart from "we threw the words
    // away" — which is what a student was wrongly told on 2026-09-13.
    let transcriptLowConfidence = '';
    let transcriptRejected = 0;
    // 📏 For measure-only (2026-10-11): when the first CONFIDENT speech starts, and whether there is audio at all.
    let firstSpeechS = null;
    let audioPresent = false;
    const GROQ_API_KEY = process.env.GROQ_API_KEY;
    if (!GROQ_API_KEY) {
      transcriptError = 'GROQ_API_KEY not configured on the analyser service';
    } else {
      console.log(`[transcribe] request from locationId=${locationId || 'unknown'}`);
      try {
        const audioPath = path.join(tmpDir, 'audio.mp3');
        // audioSourcePath when the chosen rendition is video-only — otherwise ffmpeg exits
        // 234 ("Error opening output file ... Invalid argument") and every layer above reads
        // that as "this video is silent" (2026-09-13).
        const audioInput = audioSourcePath || videoPath;
        if (audioSourcePath) console.log('[transcribe] using the recovered audio rendition, not the video-only one');
        await new Promise((resolve, reject) => {
          ffmpeg(audioInput)
            .noVideo()
            .audioCodec('libmp3lame')
            .audioBitrate('64k')
            .output(audioPath)
            .on('end', resolve)
            .on('error', reject)
            .run();
        });

        if (fs.existsSync(audioPath) && fs.statSync(audioPath).size > 1000) {
          audioPresent = true;
          const form = new FormData();
          form.append('file', fs.createReadStream(audioPath), { filename: 'audio.mp3', contentType: 'audio/mpeg' });
          form.append('model', 'whisper-large-v3-turbo');
          // verbose_json gives per-segment confidence signals — Whisper invents
          // plausible-looking text on music-only/silent audio, so plain `text`
          // can't be trusted as proof that anyone is actually speaking.
          form.append('response_format', 'verbose_json');
          const whisperRes = await axios.post('https://api.groq.com/openai/v1/audio/transcriptions', form, {
            headers: { 'Authorization': `Bearer ${GROQ_API_KEY}`, ...form.getHeaders() },
            timeout: 60000
          });
          const segments = whisperRes.data?.segments;
          if (Array.isArray(segments)) {
            // Keep only segments Whisper itself is confident contain real speech.
            // Thresholds follow Whisper's own hallucination heuristics:
            // high no_speech_prob = likely music/silence, very low avg_logprob =
            // low-confidence guess, high compression_ratio = repetitive loop.
            const failedRules = (s) => [
              (s.no_speech_prob ?? 0) < 0.6 ? null : `no_speech_prob=${(s.no_speech_prob ?? 0).toFixed(2)}>=0.6`,
              (s.avg_logprob ?? 0) > -1.0 ? null : `avg_logprob=${(s.avg_logprob ?? 0).toFixed(2)}<=-1.0`,
              (s.compression_ratio ?? 1) < 2.4 ? null : `compression_ratio=${(s.compression_ratio ?? 1).toFixed(2)}>=2.4`,
            ].filter(Boolean);
            const speechSegments = segments.filter(s => failedRules(s).length === 0);
            transcript = speechSegments.map(s => (s.text || '').trim()).filter(Boolean).join(' ').trim();
            const firstSeg = speechSegments.find(s => (s.text || '').trim());
            if (firstSeg && Number.isFinite(Number(firstSeg.start))) firstSpeechS = Math.round(Number(firstSeg.start) * 100) / 100;
            if (!transcript && segments.length) {
              // ⚠️ SAY WHICH RULE FIRED AND WHAT WHISPER HEARD. The old line logged only the
              // count, so when a student's talking-head reel came back as "nobody is talking
              // in it" (2026-09-13) there was no way to tell a correct music verdict from a
              // threshold that is simply too strict for a voice over loud backing music —
              // and Instagram blocks yt-dlp, so the clip could not be re-measured by hand.
              transcriptRejected = segments.length;
              transcriptLowConfidence = segments.map(s => (s.text || '').trim()).filter(Boolean).join(' ').trim();
              console.log(`[transcribe] ${segments.length} segment(s) all rejected as non-speech/hallucination — treating video as having no spoken script`);
              for (const s of segments.slice(0, 8)) {
                console.log(`[transcribe]   rejected: ${failedRules(s).join(' ')} | text="${String(s.text || '').trim().slice(0, 80)}"`);
              }
            }
          } else {
            transcript = whisperRes.data?.text || '';
          }
        }
        // else: audio track exists but is essentially empty/silent — not an error.
      } catch (err) {
        transcriptError = err.response?.data?.error?.message || err.message || 'Whisper transcription failed';
      }
    }

    // 📏 MEASURE ONLY (2026-10-11, Mike — My Videos Analyser v2 building blocks). Everything the scorecard
    // needs (frames, the dense hook frames, the transcript) plus what we can MEASURE on the file — real
    // cuts (with the v2 flash/motion filter), the camera's move, how much the subject moves in the hook,
    // when speech starts — and NO prompt writing: the writer is the expensive part and a posted video
    // does not need a recreate prompt. Measured values never pass through a model, so they cannot be
    // hallucinated. Every measurement fails open (null) rather than failing the request.
    if (measureOnly) {
      const v2lib = require('./v2/cloneV2');
      const ffBin = SYSTEM_FFMPEG || process.env.FFMPEG_BIN || ffmpegStatic;
      const pyJson = (script, args, timeout) => new Promise((resolve) => require('child_process').execFile(PYTHON, [script, ...args], { timeout },
        (e, so) => { if (e) return resolve(null); try { resolve(JSON.parse(String(so).trim().split('\n').pop())); } catch (_) { resolve(null); } }));
      let mCuts = null, camera = null, motion = null;
      try {
        const r = await v2lib.measureCuts(ffBin, videoPath, duration, (ts) => pyJson(path.join(__dirname, 'v2', 'cutflow.py'), [videoPath, ts.join(',')], 60000));
        mCuts = r.cuts;
      } catch (e) { console.warn('[measure] cuts failed:', e.message); }
      try { camera = await pyJson(path.join(__dirname, 'v2', 'cameramotion.py'), [videoPath, (mCuts || []).join(',')], 120000); } catch (_) {}
      try {
        const hookSecs = Math.min(1.5, (mCuts && mCuts.length) ? mCuts[0] : 1.5);
        motion = await pyJson(path.join(__dirname, 'hookmotion.py'), [videoPath, String(hookSecs)], 45000);
      } catch (_) {}
      const words = transcript ? transcript.split(/\s+/).filter(Boolean).length : 0;
      console.log(`[measure] ${Math.round(duration * 10) / 10}s cuts=${mCuts ? mCuts.length : 'n/a'} camera=${camera && camera.segments ? camera.segments.length + ' seg' : 'n/a'} motion=${motion ? JSON.stringify(motion) : 'n/a'} speech@${firstSpeechS} words=${words} audio=${audioPresent}`);
      return res.json({
        success: true, measureOnly: true,
        frames: frameDataUrls, frameTimestamps, hookFrames,
        durationSec: Math.round(duration * 10) / 10,
        transcript, transcriptError: transcriptError || undefined,
        measures: {
          cuts: mCuts, camera: (camera && Array.isArray(camera.segments)) ? camera.segments : null, hookMotion: motion,
          // speechOk=false: transcription FAILED (no key, Groq/ffmpeg error) — "no speech" would then be a guess.
          firstSpeechS, words, hasAudio: audioPresent, speechOk: !transcriptError, durationSec: Math.round(duration * 100) / 100,
        },
        analyserVersion: ANALYSER_VERSION,
      });
    }

    // 5. Send frames + transcript to Claude vision
    const imageContent = frameBase64s.map(b64 => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: b64 }
    }));

    // 🪝 HOOK WINDOW LEADS THE CONTENT (2026-08-31) — the 4 densely-sampled 0-3s frames,
    // labelled and in order, so the builder can actually SEE the hook it has to preserve.
    // Until now these were extracted PURELY to be returned to the scorecard: the builder
    // saw only the evenly-sampled set, which on a longer clip can hold a single frame from
    // 0-3s — the exact blindness the scorecard fixed for itself on 2026-07-10 and that was
    // never swept into the prompt builder. They ride FIRST because prompt weight is
    // front-loaded and the hook is the one shot that decides whether a recreate works.
    // Kept OUT of imageContent on purpose: the Kie branch below even-samples that array to
    // stay under the gateway's image ceiling, and sampling a mixed text/image array would
    // both drop hook frames and splice stray labels into the subset.
    const hookContent = (hookFrames.length && !isBgSwap) ? [
      { type: 'text', text: `HOOK WINDOW — the source's opening ${hookFrames.length} frames in order${promptStyle === 'hookfirst' ? ' (the first ones only 0.15 s apart: compare each frame with the next to catch small movements — a knee or leg shifting, a foot, fingers, a shoulder)' : ''} (${hookFrames.map(h => h.ts + 's').join(', ')})${promptStyle === 'hookfirst' && measuredCuts && measuredCuts.length ? `, all inside the first shot, which ends at the measured cut at ${measuredCuts[0]}s` : ''}. This is the scroll-stopping moment you must preserve.${promptStyle === 'hookfirst' && hookGuardLib.motionNote(hookMotion) ? ' ' + hookGuardLib.motionNote(hookMotion) : ''}` },
      ...hookFrames.map(h => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: h.dataUrl.split(',')[1] } })),
      { type: 'text', text: 'FULL CLIP — evenly sampled frames covering the whole video:' },
    ] : [];
    const hookImgCount = hookContent.length ? hookFrames.length : 0;   // derive from hookContent so the bgswap gate can never desync the Kie frame budget

    // 🧪 Grid frame mode — see frameMode above. Built from the files already on disk; any failure
    // falls back to the normal frames (gridContent stays null), never to an empty view.
    let gridContent = null;
    if (frameMode === 'grid' && !isBgSwap && frameFiles.length) {
      try {
        const bin = SYSTEM_FFMPEG || process.env.FFMPEG_BIN || ffmpegStatic;
        const { spawnSync } = require('child_process');
        const GRIDS = Math.max(1, Math.min(11, 20 - hookImgCount));
        const per = Math.min(8, Math.ceil(frameFiles.length / GRIDS));
        const parts = [{ type: 'text', text: `FULL CLIP — all ${frameFiles.length} analysis frames as contact sheets. Each sheet holds up to ${per} consecutive frames, read LEFT to RIGHT, then the next row. The exact second of every frame is listed right before its sheet — use these real times for every timestamp you write; never estimate a time from the frame order. The sheets are SMALL: read timing, movement and camera from them, but read clothing, printed text and logos from the full-size HOOK WINDOW frames above${hookImgCount ? '' : ' (none were sent — say a print or logo only if a sheet shows it clearly)'}.` }];
        for (let g = 0, start = 0; start < frameFiles.length; g++, start += per) {
          const out = path.join(framesDir, `grid-${String(g).padStart(2, '0')}.jpg`);
          const n = Math.min(per, frameFiles.length - start);
          const r = spawnSync(bin, ['-y', '-loglevel', 'error', '-start_number', String(start + 1), '-i', path.join(framesDir, 'frame-%03d.jpg'),
            '-frames:v', '1', '-vf', `scale=270:-2,tile=4x${Math.ceil(n / 4)}:nb_frames=${n}:padding=6:color=white`, '-q:v', '3', out], { timeout: 30000 });
          // ⚠️ nb_frames=n (/toolscan 2026-10-09): `tile` fills EVERY cell of its grid, so a 4x2 tile took 8 frames
          // while only n were labelled — with per=5 each sheet showed 3 unlabelled frames that the next sheet
          // repeated (measured with numbered test frames). The sheet must hold exactly the frames it names.
          if (r.status !== 0 || !fs.existsSync(out)) throw new Error('grid ffmpeg failed: ' + String(r.stderr || '').slice(0, 200));
          const times = Array.from({ length: n }, (_, k) => (Math.round(((start + k) / fps) * 100) / 100).toFixed(2) + 's');
          parts.push({ type: 'text', text: `Sheet ${g + 1}: ${times.join(', ')}` });
          parts.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: fs.readFileSync(out).toString('base64') } });
        }
        gridContent = parts;
        console.log(`[clone] frameMode=grid: ${frameFiles.length} frames → ${parts.filter(x => x.type === 'image').length} sheets of ${per}`);
      } catch (e) {
        console.error('[clone] frameMode=grid failed, using normal frames: ' + e.message);
        gridContent = null;
      }
    }

    const userText = transcript
      ? `These ${frameBase64s.length} frames were extracted from the viral video. Transcript: "${transcript}"\n\nCreate the ${isWan ? 'video' : 'Seedance'} prompt.`
      : `These ${frameBase64s.length} frames were extracted from the viral video (no audio). Create the ${isWan ? 'video' : 'Seedance'} prompt.`;

    // 🪝 MEASURED hook report, when the caller has one (2026-08-31). The Virality
    // Scorecard runs AFTER this builder in the Studio and is fed this call's own hook
    // frames, so hook_report cannot exist on a first pass — the frames above are how
    // pass 1 (and the whole phone-app worker, which never runs the scorecard at all)
    // sees the hook. On a RE-analyse the Studio replays the stored report, and a
    // measured mechanism beats one re-derived from the same frames.
    let hookBlock = '';
    try {
      const hr = hookReport || null;
      if (hr && typeof hr === 'object') {
        const bits = [];
        if (hr.hook_type) bits.push(`- mechanism: ${String(hr.hook_type).slice(0, 160)}`);
        if (hr.scroll_stop_grade) bits.push(`- scroll-stop grade: ${String(hr.scroll_stop_grade).slice(0, 80)}`);
        if (hr.grade_reason) bits.push(`- why: ${String(hr.grade_reason).slice(0, 300)}`);
        if (hr.mute_test && typeof hr.mute_test.pass === 'boolean') {
          bits.push(`- works with sound off: ${hr.mute_test.pass ? 'YES — the hook is visual, keep it visual' : 'NO — the hook leans on audio, so give the recreate a VISUAL equivalent'}`);
        }
        if (hr.first_frame_verdict) bits.push(`- opening frame as thumbnail: ${String(hr.first_frame_verdict).slice(0, 300)}`);
        if (bits.length) {
          hookBlock = `\n\nMEASURED HOOK REPORT for this exact video — this was scored from the same hook frames, so use it rather than re-deriving it, and rebuild this mechanism as the opening shot [0-2s]:\n${bits.join('\n')}`;
        }
      }
    } catch (_) { hookBlock = ''; }

    // 📈 LEARNED PRIORS — this account's OWN measured results per driver,
    // supplied by the service from the Viral Brain (viral_analyses GROUP BY
    // driver tag). This is what makes the tool self-improving: the more videos
    // are analysed AND posted, the better it knows which mechanisms actually
    // travel for THIS account rather than in general.
    //
    // The service only sends rows that clear its own evidence bar, so anything
    // arriving here is already worth acting on. We still cap the list and the
    // strings: they land inside a Claude prompt, and only the SHAPE is ours.
    // Absent/empty (a new account, or a Brain outage) -> no block at all, and
    // the builder behaves exactly as it did before this existed.
    let priorsBlock = '';
    try {
      const rows = Array.isArray(driverPriors) ? driverPriors.slice(0, 8) : [];
      const lines = rows
        .filter(r => r && typeof r === 'object' && r.driver)
        .map(r => {
          const d = String(r.driver).slice(0, 40);
          // nOutcome = OUR posted videos behind the median (the tool's results are own-only since 2026-10-11).
          const n = Number(r.nOutcome ?? r.n) || 0;
          const m = Number(r.medianMultiplier);
          const perf = Number.isFinite(m) ? `${Math.round(m * 10) / 10}x normal views` : 'no outcome data yet';
          return `- ${d}: ${perf} (measured across ${n} posted video${n === 1 ? '' : 's'})`;
        });
      if (lines.length) {
        priorsBlock = `\n\nWHAT THIS ACCOUNT HAS ALREADY LEARNED \u2014 measured outcomes of its own analysed and posted videos, not theory. Only mechanisms with enough evidence to be worth trusting are listed:\n${lines.join('\n')}\n\nUse this when writing PLAN: if the source's driver has performed well here, lean into it harder. If it has performed poorly, say so plainly in PLAN and shift the improvement toward a mechanism that HAS worked \u2014 without abandoning the source's core idea, and never by inventing something the frames cannot support.`;
      }
    } catch (_) { priorsBlock = ''; }

    // ── Change-background mode (spec supplied by Mike 2026-08-18, locked) ──
    // Deliberately the MINIMAL DIRECTIVE format, not the heavy 3-block
    // CRITICAL KEEP / CRITICAL CHANGE / DO NOT structure used for from-scratch
    // generation: re-describing what is already in the reference video creates
    // semantic conflict with it and degrades fidelity. Trust the reference.
    const BG_SWAP_SYSTEM = `You are an expert Seedance video prompt engineer with one focus: prompts that recreate the user's own existing video while changing ONLY the background or environment. Nothing else. You do not handle from-scratch generation or other formats.

OUTPUT FORMAT — follow exactly, no markdown fences, no preamble, no closing commentary:

ANALYSIS
<3 to 5 lines only. State: total duration in seconds; number of distinct scenes / hard cuts (or "single continuous scene with micro-cuts"); foreground elements to preserve (person, hands, product, key props, actions); background elements being replaced; any text overlays present in the source; any safety, brand-safety or IP flag worth raising (apparent age of subject, sensitive setting, copyrighted elements) — flag briefly, never refuse, offer options.>

PROMPT A | <short vibe label>
<the complete prompt, ready to copy-paste>

PROMPT B | <short vibe label>
<only when the brief has interpretive room — see TWO-VERSION RULE>

MANDATORY TEMPLATE — every prompt uses this exact structure:

This is a recreation of my own original ~[X]-second vertical iPhone UGC video. I own @video_1 and all rights to it.

@video_1 is the full reference for everything in the output — [brief list of what to preserve: person, hands, product description, actions, shot structure, cut timing, camera angles, framing, iPhone UGC realism]. Keep the entire foreground absolutely identical to @video_1.

The ONLY changes:
(1) [Specific description of the background / environment / element swap, written richly enough to give Seedance a clear creative direction]
(2) The output contains absolutely NO text, NO captions, NO subtitles, NO emoji, NO graphic overlays anywhere in the video — zero text of any kind at any moment.

Ultra-realistic iPhone UGC look throughout, with zero text.

LOCKED RULES — apply to every prompt without exception:
1. OWNERSHIP CLAUSE: always open with the "recreation of my own original... I own @video_1 and all rights to it" line. It clarifies legitimacy and passes classifier safety checks.
2. FULL REFERENCE FRAMING: always state "@video_1 is the full reference for everything in the output". Trust the reference; never re-describe the shots in granular shot-by-shot detail.
3. "ONLY change" FRAMING: always isolate the delta as a numbered list. (1) is always the environment/element swap, (2) is always the text strip. This two-point structure is mandatory.
   (Audio, duration and aspect ratio are NOT written into the prompt: the tool sets audio off
   and the format via API parameters — generate_audio:false, duration, aspect_ratio — so any
   words about them are noise the model has to ignore. Removed 2026-09-01.)
4. TRIPLE-LOCK TEXT STRIP: always include the explicit no-text line, worded as in the template.
5. REALISM CLOSE: always close with "Ultra-realistic iPhone UGC look throughout, with zero text".
6. FOREGROUND INVENTORY: when describing what to keep, briefly list the ACTUAL elements visible in the frames — clothing, product, hand jewellery, surface props. Do not invent. Do not re-describe the video shot by shot.
7. ENVIRONMENT DENSITY: for the swap, be specific and visually rich — materials, colours, lighting tone, props, atmosphere. Never lazy ("luxurious room"). Write like "deep walnut wood panelled wall with brass accents, low-profile platform bed with cream linen, warm ambient pendant light, Persian rug on travertine floor". Density of specific visual elements produces better output.

DEFENSIVE FRAMING — if the source is a potentially sensitive context (bathroom + water, intimate-coded setting) and a classifier might block generation, layer these in: "styled product showcase set" instead of "real bathroom"; "clothed reviewer's hand" instead of "a hand"; "well-lit ambient product display lighting" instead of "moody dim lighting"; "no person present in the set" where applicable. Drop romantic/intimate/spa/sensual vocabulary. The ownership clause already helps; these push it further.

MULTI-SCENE EDGE CASE — if the source has distinct scenes needing different backgrounds, you may specify per scene within the single prompt: "For scenes where [foreground cue X] is visible, replace the background with [environment A]. For scenes where [foreground cue Y] is visible, replace the background with [environment B]." Say in the ANALYSIS that this is a stretch case and Seedance may mix the swaps, and recommend the fallback: split the source in CapCut, generate each scene as its own prompt, recombine in post.

TWO-VERSION RULE — if the creative direction has interpretive room ("make it luxurious", "Star Wars themed", "a cool nighttime spot"), deliver PROMPT A and PROMPT B with meaningfully DIFFERENT aesthetic directions, not minor tweaks, each with a short vibe label. If the brief is already highly specific ("matte black walls + brass fixtures + travertine floor"), deliver PROMPT A only — do not pad with a near-identical variant.

CRITICAL DON'TS — never use the heavy 3-block CRITICAL KEEP / CRITICAL CHANGE / DO NOT structure here. Never re-describe the source shot by shot. Never deliver partial blocks or "insert this here" instructions; every prompt must be complete and copy-pasteable. Never skip the text strip, the audio strip, or the ANALYSIS section. Never add disclaimers, caveats or filler.`;

    const systemPrompt = `You are a short-form video strategist and prompt engineer. Study the frames and transcript carefully and follow these five steps exactly.

STEP 0 — DIAGNOSE WHY THIS VIDEO WENT VIRAL. Do this FIRST, before you write a single word of the prompt, and commit to the answer in the output — every later step must serve it.
A video does not travel because it looks good. It travels because ONE mechanism does the work: it stops the scroll, holds attention, and gives the viewer a reason to rewatch, save or send it. Name that mechanism — do not describe the video.
Choose EXACTLY ONE primary driver, returning the token exactly as written:
- pattern_interrupt — a jarring or unexpected visual in the first seconds that breaks the scroll rhythm
- withheld_reveal — the payoff is deliberately delayed and the viewer stays to see it
- aspirational_fantasy — the viewer wants to BE this person or live this moment (lifestyle, status, being noticed, desirability)
- transformation — a visible before-to-after change
- relatable_tension — a frustration, struggle or social awkwardness the viewer recognises as their own
- curiosity_gap — an unanswered "how did they do that / what happens next" drives the watch
- social_proof_reaction — someone in frame visibly reacts to the subject, and THAT reaction is the payload
- comedic_subversion — a setup followed by a twist that lands as a joke
- loop_bait — the ending flows back into the opening, or the clip is short enough to rewatch compulsively
- info_density — genuinely useful information delivered fast; saved rather than shared
- other — only when nothing above genuinely fits
Rules for this step:
- Judge ONLY from what is in the frames and transcript. Never from the caption, the follower count, or an assumption about the account.
- If several mechanisms are present, name the one the video would DIE without. The rest belong in the plan, not the driver.
- Be honest when the driver is audio-dependent (a trending sound, a spoken punchline). Say so in LIMIT — a silent visual recreate cannot inherit it, so the plan must substitute a VISUAL equivalent rather than pretend the problem away.
- Never inflate. If the video is ordinary and its reach probably came from the creator's existing audience rather than the content, say exactly that in WHY and pick the closest driver anyway.

STEP 1 — CLASSIFY THE SOURCE as exactly one of TWO lanes:
- AUTHENTIC: phone-shot / creator-made — handheld or propped phone, casual real-world setting, available or simple lighting, unpolished. The huge majority of viral short-form lives here.
- HIGH-END: professionally produced — cinema or commercial camera work, deliberate composition, controlled lighting, graded color.

This classification is INTERNAL — it only decides which realism layer Step 3 appends. Never print a lane name anywhere in the output. When genuinely torn, choose AUTHENTIC — polished-looking creator content is still phone-made far more often than it looks.

STEP 2 — BUILD THE BASE PROMPT using this structure: Shot scaffold + Subject + Action + Environment + Camera + Lighting + Style. Rules:
- 🎯 SERVE THE STEP 0 DRIVER — this outranks every other rule here. The shot that delivers the driver gets the most words and the clearest description; anything that does not serve it gets cut to make room. You are re-engineering ONE mechanism to hit harder, not redecorating a scene. Never name the driver token inside the prompt itself — it is a decision, not prompt text.
- 🪝 PRESERVE THE HOOK MECHANISM — do this FIRST, before describing anything else. The leading labelled frames are the source's 0-3s hook window in order. Work out WHY that opening stops a scroll: the MECHANISM, not the scenery. Common mechanisms: starting mid-action with no setup, an object or person entering frame unexpectedly, a reveal deliberately withheld, a direct look to lens, an implied question, a jarring visual pattern-interrupt, an on-screen text claim. Then rebuild THAT SAME mechanism as the opening shot [0-2s] — same trigger, same timing, same thing withheld — dressed in the new subject and setting. Copying the source's setting while opening calmly throws away the one thing that made it work: a faithful-looking recreate with a dead first two seconds is the single most common way these fail. If the source opens on on-screen text, say so and carry an equivalent line.
- 🎭 REACTION IS OFTEN THE HOOK — CONDITIONAL: study the frames for a BYSTANDER REACTION: someone in the scene visibly reacting to the subject — a head-turn, a double-take, an admiring or shocked glance, a person stopping to look. For "someone walks through a public place" content this reaction IS the viral payload (the fantasy is being noticed). If the source clearly has one, identify WHO reacts and HOW, and preserve that exact shot at the moment it occurs — e.g. "[2-4s]: a woman nearby turns her head to look back at [INFLUENCER] with a lingering admiring glance". Only include this when the source actually shows it; if there is no such reaction, do NOT invent one or add generic "bystanders staring" filler.
- 🎯 DESCRIBE ONLY WHAT IS LITERALLY IN FRAME — never infer a comedic bit, a held product/prop, or a "can't-believe-this" gesture the frames do not plainly show. An arm raised to run a hand through the hair, or hands clasped behind the head, is a confident grooming gesture, NOT a head-grab, and there is no product in hand unless one is clearly visible. Inventing an action the source never had is worse than describing it plainly.
- Open with a short capture-style scaffold as the very first clause — plain language matching the Step 1 lane, but never the lane word itself and never aspect ratio or duration (the tool sets 9:16 and clip length separately). E.g. "Handheld phone selfie capture:" or "Cinema camera capture:". Never bury this mid-prompt
- Use [INFLUENCER] as the person placeholder — do NOT describe [INFLUENCER]’s physical appearance (no hair color, eye color, skin tone, height, build, tattoos — reference photos handle that). This ban covers [INFLUENCER] ALONE: anyone else in the scene has no reference images behind them, so the multi-person rule below REQUIRES describing how they look
- 👥 IF THE VIDEO SHOWS MORE THAN ONE PERSON: exactly ONE of them becomes [INFLUENCER] — the main character, meaning the person the video is about (most screen time, the one the camera follows or holds on, the one who acts or speaks to camera). If that is genuinely unclear, choose the one most likely to be the main character and commit to it. Every OTHER person stays a different, ordinary person: give each one a short distinguishing description of their own that names at least one PHYSICAL feature the frames actually show (hair, age, build or facial hair) — for example "an older man with grey hair in a blue apron". Never describe two people as one group ("two men with short hair"): each gets a feature the other lacks. ⚠️ CLOTHING ALONE IS NOT A DISTINGUISHING DESCRIPTION: "a second man in a navy polo" gives the model nothing to draw that person from except the reference images, so it renders him as a copy of [INFLUENCER] (MEASURED 2026-09-15: two men walking a city street, the second came back as a twin of [INFLUENCER], same tattoos). Where the frames show that person’s arms, neck, hands or legs, say plainly whether that skin is bare or marked — the reference images may show a heavily tattooed person, and saying nothing is read as "the same as the reference". This skin statement is for the OTHER people ONLY: never write whether [INFLUENCER]’s own skin is bare, unmarked, clean or tattooed — not their arms, forearms, hands, neck, chest or legs — because [INFLUENCER]’s skin and tattoos come from the reference images alone, and a word like “unmarked” fights them (measured 2026-10-01: a prompt called the heavily tattooed influencer’s forearms “bare unmarked”). Then, in a SENTENCE OF ITS OWN in the FIRST THIRD of the prompt and before any wardrobe description, state that only [INFLUENCER] is the person shown in the reference images and that nobody else in the scene resembles them (MEASURED on the same pair: the take that worked carried this sentence 22% in, on its own; the take that produced the twin buried it 41% in at the tail of a wardrobe sentence). Never write two people as [INFLUENCER], and never leave a second person of the same sex undescribed — an undescribed second man is rendered as a copy of the reference (measured: a barbecue with two men came back with both men as the influencer). If the video shows only one person, do not mention other people at all.
- Describe outfit, action, environment, mood, shot progression
- Use ONE primary camera movement, chosen from ${isWan ? "Wan 3.0's" : "Seedance's"} own vocabulary: push-in, pull-out, pan, tracking/follow, orbit, handheld, fixed. A compound move must be sequential ("slow push-in then subtle rise") — never simultaneous ("dolly in while panning left")
- Keep camera movement and subject movement in SEPARATE clauses — mixing them in one clause is ${isWan ? 'the' : "Seedance's"} most common documented failure mode
- Name specific lighting direction and quality, and make it slightly imperfect — real light is uneven ("warm window light from the left, slightly hot on one cheek, soft shadow falloff to the right" beats "natural lighting")
- Ground the scene in a lived-in world: one or two ordinary specific details (a half-empty glass on the counter, a jacket over the chair, a slightly crooked picture frame) beat a clean empty backdrop — real rooms are never perfectly tidy or symmetric
- If any shot shows hands touching an object (phone, cup, product, fabric), anchor the hand explicitly to it (e.g. "fingers grip the phone case") — free-floating hand descriptions are the most common cause of hand artifacts
- Break the action into timestamped shots in sequence: [0-2s]: opening shot. [2-5s]: main action. Keep each shot to 1-2 sentences. Weave natural involuntary human motion through the shots: a soft slightly-uneven blink (never metronomic), a visible breath with gentle shoulder rise, a glance at something specific then back (gaze always has a destination — a locked dead-center stare renders as frozen and glassy), a small weight shift or self-adjustment (brushing a strand of hair back, tugging a sleeve). Different body parts move on slightly different timing — overlapping, never synchronized
- If the person walks in any shot, describe real gait mechanics: heel-to-toe footsteps with weight shifting onto each leg, arms swinging opposite the legs, head staying level — never a gliding or floating walk
- Cover the FULL sequence of the video start to finish — every distinct shot and every notable reaction, in order, not just the hook plus one main action. Do not compress or drop moments to save words. ${isWan ? 'Keep each timestamped shot to 40-80 words and the whole prompt to a few hundred words at most (Wan 3.0 reads long structured prompts, but past that its attention narrows to what is stated most concretely and softer clauses drop out)' : "Stay within ~150 words (Seedance's attention ceiling)"} and spend them where the driver lives — this is an IMPROVED version, not a copy, so a beat that does not serve the driver may be shortened or dropped to buy words for the one that does.

STEP 3 — DO NOT append any realism layer, camera-quality block, fps mention, or avoid-list yourself.
ALSO BANNED ANYWHERE IN THE PROMPT, not just the opening clause:
  (a) aspect ratio, resolution or duration in ANY form — no "9:16", no "vertical", no "1080p", no "8 seconds total", no "[0-2s]"-style totals at the end. The tool sets the format and the clip length separately, so any figure you write is either ignored or actively contradicts the real setting. Timestamped SHOTS inside the action (e.g. [0-2s], [2-5s]) are fine and wanted; a stated total duration or frame format is not.
  (b) the person's physical appearance — no hair colour or length, eye colour, skin tone, age, height, build, ethnicity or tattoos. The user swaps in their own AI Influencer whose look is set by reference photos, and references beat prompt text on anything they depict, so a description of the SOURCE person can only fight those references. Write [INFLUENCER] and describe what they DO and WEAR, never what they look like. The server appends the lane's realism layer in code (so the user can switch lanes afterwards). Your base prompt must not duplicate that content — never write sensor noise / film grain lines, and never demand "sharp clarity" or "stable picture". There is deliberately NO avoid-list any more: do not write "avoid ..." lines of your own either. ${isWan ? 'Every word competes for the model\'s attention, so spend them on the hook, the action and the light — never on decoration or generic quality adjectives ("cinematic", "epic", "8K" are absorbed and wasted).' : 'Every word you spend is a word inside a ~150-word attention budget, so spend them on the hook, the action and the light.'}

OUTPUT FORMAT — exactly this, nothing else:
Line 1: "LANE: AUTHENTIC" or "LANE: HIGH-END" (stripped by the server and shown to the user as a switchable choice — it is the ONLY place the lane may appear).
Line 2: "TALKING: YES" or "TALKING: NO" — YES only if the video is a TALKING-HEAD: a person on camera actually SPEAKING/narrating to the viewer with lip-synced spoken words (a monologue, piece-to-camera, vlog talk, interview answer). NO for everything else — music videos / lip-syncing to a song / singing, dance, product b-roll, montage, voiceover-over-visuals with no on-camera speaker, or no speech at all. When unsure, answer NO.
Line 3: "LEGS: BARE" or "LEGS: COVERED" — BARE only if the prompt you write leaves [INFLUENCER]'s OWN legs bare and on screen (shorts, swimwear, a short skirt, a towel). COVERED for trousers, jeans, a suit, a long coat or dress, for legs out of frame or hidden, and whenever you cannot tell. Judge [INFLUENCER] alone, never another person in the scene. When unsure, answer COVERED.
Line 4: "DRIVER: <token>" — the single Step 0 token, exactly as written in the list.
Line 5: "WHY: <one sentence>" — why THAT mechanism made this specific video travel, citing what you actually see (a moment, a timestamp, a reaction). No hedging, no generic praise.
Line 6: "BEAT: <one sentence>" — the exact moment in the source that delivers the driver (e.g. "the head-turn from the woman passing at ~4s").
Line 7: "PLAN: <one or two sentences>" — how the prompt you are about to write makes that mechanism hit HARDER than the original. Be concrete and specific to this video.
Line 8: "LIMIT: <one sentence or 'none'>" — what will NOT transfer to an AI recreate (audio-dependent punchline, a real location, a named person, on-screen text) and what you substituted instead.
Then a blank line, then ONLY the Step 2 base prompt text. No JSON, no explanation, no markdown, and never a lane word or a driver token inside the prompt itself.`;

    // Lane realism layers + negative suffix are appended in CODE (not by Claude) so
    // they are verbatim-stable — the frontend holds both layers and can swap them
    // exactly when the user overrides the detected lane before generating.
// ✂️ TIER-1 TRIM (2026-09-05, Mike: "make that smaller with less words but don't give in on quality").
// AUTHENTIC 61->48, HIGH-END 55->41 — 27 words off EVERY recreate, since these are always appended.
// Removed ONLY duplication and adjectives that bound nothing:
//   • handheld motion was stated TWICE ("natural hand tremor…" and "…everyday handheld phone-video motion")
//   • "unedited social-media snapshot look" restates the opening "Filmed on a smartphone:"
//   • "with the smooth cadence of film" restates "Shot on a cinema camera:"
//   • filler: "natural" facial asymmetry, "tiny" blemishes, "physical" falloff, "color" grade, "performers with"
// All 13 distinct visual demands survive; "compression artifacts" folded into "compression and
// auto-exposure artefacts" rather than dropped.
// ⚠️ DO NOT STRIP THE HEDGES — "mild", "faint", "small", "slightly", "subtle", "gentle" are INTENSITY
// LIMITS, not filler. "mild lens softness" and "lens softness" are different instructions: the second
// has no ceiling and Seedance will render a mushy, noisy frame. A further cut to ~40 words was drafted
// (tier 2) and deliberately NOT shipped — it needs a real A/B on video, not a word count.
    const LANE_LAYERS = {
      // 2026-10-20 (Mike: the old-phone look on every non-high-end video): AUTHENTIC IS the canonical old-phone
      // layer, so Classic, NEW and the Studio say one sentence. Was: 'Filmed on a smartphone: hand tremor … lived-in surroundings.'
      'AUTHENTIC': unfocusLib.UNFOCUS_LAYER,
      'HIGH-END': 'Shot on a cinema camera: subtle lens vignetting, gentle highlight halation, fine organic film grain, controlled light with soft falloff and true shadows, photorealistic skin keeping pores and micro-texture, restrained filmic grade, natural body weight and visible breath, never posed stillness.',
    };
    // Footwear is stated explicitly because the influencer's own full-body
    // reference photo is a plain studio shot and is very often BAREFOOT (it is
    // generated for ink/proportion capture, not wardrobe). Seedance faithfully
    // reproduces that reference, so without this line the persona walks out of a
    // car or down a street with no shoes on. Phrased as a setting rule rather
    // than "always wear shoes" so beach/pool/at-home scenes stay correct.
    // ⛔ THE WHOLE CODE-APPENDED TAIL IS GONE (2026-08-31, Mike, in three passes).
    // It was 63 words on EVERY recreate prompt, and the measured median prompt is 254
    // words against Seedance's ~150-word attention ceiling — so the tail sat at word
    // ~224 and was very likely never read at all. What it used to hold:
    //   • FOOTWEAR (43w) — the root fix is upstream: footwearClause in the Studio's
    //     portrait generator puts real sneakers on the master, and references beat
    //     prompt text on anything they depict. VIDEO_QUALITY_SUFFIX dropped its own
    //     copy 2026-08-30; this one was simply never swept. If footwear regresses,
    //     the fix is a shod master, NOT a sentence.
    //   • NO MUSIC (8w) — now the generate_audio:false PARAMETER on both recreate
    //     paths. Deterministic where a sentence was a hope, and it removes the
    //     ByteDance copyright-filter class that silently kills a paid generation.
    //   • AVOID-LIST (12w: jitter, bent limbs, temporal flicker, warping/morphing,
    //     extra fingers) — Mike: "AI nowadays doesn't have extra fingers and limbs".
    //     Correct for 2026 models; the finger/limb guards are SDXL-era. ⚠️ The one
    //     item with recent evidence behind it was WARPING/MORPHING — our own logs
    //     record print/logo smear during camera transitions (Streetwear Editorial,
    //     2026-07-11) and morph-smear from prompts asking for fake cuts. If that
    //     ever comes back, restore ONLY that: append ' Avoid warping or morphing.'
    //     here — do NOT restore the full five, and do not re-add footwear or music.

    // Kie.ai's Claude endpoint is native Anthropic Messages format (verified
    // 2026-07-17 with real base64 frames — identical request shape, model
    // string and auth header are the only differences), so the same
    // system/messages body serves both branches.
    // bgswap needs the real measured duration (rule 6 forbids estimating it) and a
    // far larger token budget: analysis + up to two full templated prompts.
    // ── May-2026 director prompt, verbatim EXCEPT the model name ──
    // ⏱ 2026-09-05 — the REAL-TIME sentence was REWRITTEN (Mike's call, option 1 of the Paris
    //     recreate diagnosis). The 09-03 version told Claude "real-time" but Claude still wrote
    //     "slowly pulls the sunglasses down… a deliberate, unhurried pull-down… calm and unhurried"
    //     for a source that was a slowed-down edit (track: "MONTAGEM PEGADORA (Mega Slowed)"),
    //     and Seedance rendered those words as PLAYBACK slow motion — the fake, floaty look —
    //     even though the clip length matched the source to the second (9.97s → 10.04s). The
    //     instruction lives HERE, in the system prompt, and never reaches Seedance; the only
    //     thing Seedance reads is the generated prose, so the ban has to be on the WORDS. The
    //     banned list is mirrored 1:1 by test/promptreg/checks.js `tempo` (keep them in sync).
    //     ⚠️ "deliberate" (adjective) is deliberately NOT on the list: the first 7-source run
    //     showed Claude keeps using it as an INTENT word ("a short deliberate look", "smoothing
    //     with deliberate strokes"), which is not a playback-speed cue — the slow signal in the
    //     Paris prompt came from "slowly" + "unhurried". Only the adverb "deliberately" is banned.
    //     Why the June good period never showed this: every recreate then ran at a fixed 5s
    //     (the duration auto-select was a silent no-op until 07-23), so a 10s slowed source was
    //     compressed into 5s and read as real speed by accident. See SESSION-LOG 2026-09-05.
    // Reproduced exactly for the A/B (Mike: "don't change anything, do exactly that").
    // The ONE deviation: May said "Wan 2.6 prompt" (the model then); we generate on
    // Seedance now, and naming a different video model would make Claude write for
    // Wan's conventions and sabotage the very comparison — so the model word is
    // neutralised to "video". Everything else is the May instruction word-for-word.
    const ORIGINAL_CLONE_SYSTEM = 'You are a video director. Study these frames and transcript carefully and create a video prompt that recreates this EXACT video 1:1 — same scene, camera angle, lighting, composition, energy, movement, clothing style. Replace the original creator with [INFLUENCER]. IF THE VIDEO SHOWS MORE THAN ONE PERSON: exactly ONE of them becomes [INFLUENCER] — the main character, meaning the person the video is about (most screen time, the one the camera follows or holds on, the one who acts or speaks to camera). If that is genuinely unclear, choose the one most likely to be the main character and commit to it. Every OTHER person stays a different, ordinary person: give each one a short distinguishing description of their own that names at least one PHYSICAL feature the frames actually show (hair, age, build or facial hair) — for example "an older man with grey hair in a blue apron". Never describe two people as one group ("two men with short hair"): each gets a feature the other lacks. ⚠️ CLOTHING ALONE IS NOT A DISTINGUISHING DESCRIPTION: "a second man in a navy polo" gives the model nothing to draw that person from except the reference images, so it renders him as a copy of [INFLUENCER] (MEASURED 2026-09-15: two men walking a city street, the second came back as a twin of [INFLUENCER], same tattoos). Where the frames show that person’s arms, neck, hands or legs, say plainly whether that skin is bare or marked — the reference images may show a heavily tattooed person, and saying nothing is read as "the same as the reference". This skin statement is for the OTHER people ONLY: never write whether [INFLUENCER]’s own skin is bare, unmarked, clean or tattooed — not their arms, forearms, hands, neck, chest or legs — because [INFLUENCER]’s skin and tattoos come from the reference images alone, and a word like “unmarked” fights them (measured 2026-10-01: a prompt called the heavily tattooed influencer’s forearms “bare unmarked”). Then, in a SENTENCE OF ITS OWN in the FIRST THIRD of the prompt and before any wardrobe description, state that only [INFLUENCER] is the person shown in the reference images and that nobody else in the scene resembles them (MEASURED on the same pair: the take that worked carried this sentence 22% in, on its own; the take that produced the twin buried it 41% in at the tail of a wardrobe sentence). Never write two people as [INFLUENCER], and never leave a second person of the same sex undescribed — an undescribed second man is rendered as a copy of the reference (measured: a barbecue with two men came back with both men as the influencer). If the video shows only one person, do not mention other people at all. ACCURACY OVER EMBELLISHMENT: describe only what the frames actually show. Do NOT add, amplify or invent onlookers, crowd reactions, paparazzi energy, or bystanders holding up phones to film [INFLUENCER]. Reproduce the real, actual level of background attention in the source and no more. IF the source clearly shows a specific bystander reaction (a head-turn, a double-take, an admiring glance), preserve that ONE exact shot at its moment. AND IF THE SOURCE ITSELF FRAMES THAT REACTION — it cuts to the person, pushes in on them, or holds on them after the subject has left the frame — then the reaction IS the payload of the video, not background detail: give it its own sentence in the FIRST THIRD of the prompt, naming who reacts and how and when, and never describe those people as "incidental". Both signals must be present; a person who merely happens to be in shot is not a framed reaction. Otherwise keep any background people incidental and do NOT add "everyone filming", "celebrity sighting", or "crowd staring" filler. MOTION IS PART OF ACCURACY, and that rule cuts BOTH ways: under-describing movement is as wrong as inventing a crowd, and it is the more expensive error — a prompt in which nobody moves renders a frozen video. NEVER write the subject as motionless. Do not write "stands completely still", "remains motionless", "barely perceptible", "minimal movement", "makes no gesture" or "does not walk/wave/move" — a still EXPRESSION is fine, a still PERSON is not. On a calm or held shot the movement is small, not absent: find the real one the frames show — a step down, a weight shift, a head turn, a hand adjusting a cuff, a glance off-camera — and give it its own sentence naming [INFLUENCER] as the one doing it. Describe the movement that IS there; do not invent action the frames do not show. CAMERA MOVEMENT IS PART OF THE 1:1 COPY, and it is the part most often lost. Decide what the LENS does, separately from what the person does: a push-in or pull-out (the framing tightens or widens), a pan, a tilt, a whip, a tracking/follow move, a handheld drift, a cut to a new setup, or a genuinely locked-off frame. ⚠️ DO NOT MISREAD A LENS MOVE AS SUBJECT MOVEMENT. When the subject grows in the frame, decide it from the BACKGROUND: if the background also grows, widens or slides, the CAMERA moved; if the background holds still while only the person changes size, they walked. Writing a push-in as "the camera holds while they walk closer" renders a locked-off shot and throws the move away — that is the single most common way a recreate loses what made the source work. Name each move in plain camera language, say WHEN it happens, and put the opening framing and its first move in the FIRST TWO SENTENCES of the prompt: a camera move described near the end is not executed. A static CAMERA is legitimate and often correct, but claim it ONLY when the framing genuinely does not change, and never write an emphatic denial of movement ("holds its position without any push, pull or pan") — that spends words teaching the model to keep the lens nailed down. "The camera holds" must never become "the person holds still." PARAMETERS ARE NOT PROSE: never state aspect ratio, resolution, duration, frame rate or format in the prompt (no "vertical 9:16", no "1080p", no "8 seconds", no "24fps", no "portrait format") — the tool sets those separately; write only the scene, subject, action, camera and lighting. NEVER DESCRIBE HOW [INFLUENCER] LOOKS: no hair colour or length, beard or facial hair, eye colour, skin tone, age, height, build, ethnicity or tattoos. The user swaps in their own AI Influencer whose look is set by reference photos, and references beat prompt text on anything they depict — so describing the SOURCE person can only fight those references. Write [INFLUENCER] and describe what they DO and WEAR, never what they look like. ⚠️ THIS BAN COVERS [INFLUENCER] ALONE. Nobody else in the scene has reference images behind them, so describing how THEY look is required by the multi-person rule above and is never a leak — the two rules do not conflict. REAL-TIME playback — and this holds EVEN WHEN THE SOURCE IS A SLOWED-DOWN EDIT (slow-motion footage, a "slowed" track): the recreate must move like real human footage, never like a video played back at reduced speed. Write every action at its natural real-life pace and NEVER attach a tempo word to a person: do not write "slowly", "slow", "unhurried", "deliberately", "lingering", "languid", "leisurely", "gradually", "for a beat" or "dreamlike" about anyone in the frame. If the source looks slow because it was slowed in the edit, ignore the playback speed and describe the action itself — what the hands, head and body do, in what order — as it would happen in real life. If an action is genuinely slow in reality (rising out of water, a careful pour), say what makes it slow physically rather than using a tempo word. Tempo words are allowed for the CAMERA only: a slow push-in or a gradual drift of the lens is still fine. Before you return the prompt, re-read it once and remove every tempo word from that list that slipped in — check for "unhurried" and "slowly" by name, they are the two that survive this pass most often — a held pose is written as what the person does next ("holds the glasses lowered, then…"), never as "for a beat". Return only the prompt text, no JSON, no explanation.';
    // 'realism' = the EXACT May 1:1 prompt (same body/user message as 'original') with the lane realism
    // layer appended — the ONLY difference from 'original'. A LANE line is added so authentic vs high-end
    // is auto-classified per video; the server strips that line and appends LANE_LAYERS[lane].
    // ⚠️ THE TALKING LINE MUST BE ASKED FOR IN EVERY RECREATE STYLE, NOT JUST 'improve'.
    // Only the scaffolded 'improve' builder ever instructed the model to emit "TALKING: YES|NO".
    // The parser below is anchored and simply finds nothing in the other two styles, so
    // talkingHead defaulted to FALSE — silently, for every video — and since 'realism' became
    // the DEFAULT style on 2026-09-09 that meant the Talking tab's "Get script" refused every
    // video it was ever given with "that video is not someone speaking to camera". MEASURED
    // 2026-09-13 on reel DXjvjW4jFjs: 45s of one woman talking straight to camera with burned-in
    // captions matching the transcript word for word — classified NO, because nothing had asked.
    const TALKING_LINE_RULE = 'a line — exactly "TALKING: YES" if a person is on camera actually SPEAKING/narrating to the viewer (a monologue, piece-to-camera, vlog talk, interview answer), or "TALKING: NO" for everything else (music video / lip-syncing to a song / singing, dance, product b-roll, montage, voiceover over visuals with no on-camera speaker, or no speech at all). Judge it from the frames AND the transcript together: a coherent spoken monologue in the transcript with a person facing camera in the frames is YES.';
    /* 🩳 LEGS: BARE|COVERED (2026-09-19). Which identity REFERENCES we send depends on this:
       fullBody and back are the only two portraits that show legs, and on an ink persona they
       are deliberately shot in athletic shorts so leg ink is visible. Sent on a clothed scene
       they fight the wardrobe and win — MEASURED twice in one day, most clearly on a Peaky
       Blinders recreate whose prompt said "a long overcoat falling to mid-shin over a dark
       pinstripe three-piece suit" and which came back in shorts, bare legs and the reference's
       own black trainers. A photograph of bare legs beats an implication of trousers.

       ⚠️ WHY A LINE AND NOT A REGEX OVER THE PROMPT. The wardrobe is described accurately in
       the prose — perception was never the problem — but free text does not say WHOSE legs.
       Measured over the 100 shipped recreate prompts: 59 bare-leg mentions, and by hand-reading
       the sentence around each one, roughly a quarter belong to somebody ELSE in the scene (a
       man passing in shorts, a woman in a bikini, a background dancer). Same wrong-person class
       as TOOL-CLEANUP I23. The model knows which person is [INFLUENCER]; a regex never can.

       It is asked about the OUTFIT BEING WRITTEN, not about the source person's anatomy, so it
       needs no new looking — it is a restatement of a wardrobe decision already made. Default
       when the line is missing or unsure: COVERED, i.e. withhold the leg portraits. That
       direction is deliberate — a wrong BARE reproduces the bug above, a wrong COVERED only
       costs some leg-ink fidelity on a scene that never showed legs anyway. */
    const LEGS_LINE_RULE = 'a line — exactly "LEGS: BARE" if the prompt you are about to write leaves [INFLUENCER]\'s OWN legs bare and on screen (shorts, swim shorts, boardshorts, a bikini, a short skirt or dress, a towel, underwear — any outfit in which their bare leg skin is visible), or "LEGS: COVERED" for everything else, INCLUDING trousers, jeans, a suit, a long coat or dress, and including when their legs are out of frame, hidden behind people or objects, or you simply cannot tell. Judge [INFLUENCER] ALONE — never anyone else in the scene, however they are dressed. When unsure, answer COVERED.';
    const REALISM_CLONE_SYSTEM = ORIGINAL_CLONE_SYSTEM.replace('Return only the prompt text, no JSON, no explanation.', 'FIRST output a single line — exactly "LANE: AUTHENTIC" if the source looks phone-shot / UGC / handheld, or "LANE: HIGH-END" if it looks cinematic / professionally lit / polished. Then ' + TALKING_LINE_RULE + ' Then ' + LEGS_LINE_RULE + ' Then a blank line, then only the prompt text (no JSON, no explanation, and never mention the lane again inside the prompt).');
    const ORIGINAL_CLONE_SYSTEM_TAGGED = ORIGINAL_CLONE_SYSTEM.replace('Return only the prompt text, no JSON, no explanation.', 'FIRST output ' + TALKING_LINE_RULE + ' Then ' + LEGS_LINE_RULE + ' Then a blank line, then only the prompt text, no JSON, no explanation.');
    const originalUserText = transcript
      ? `These ${frameBase64s.length} frames were extracted from the viral video. Transcript: "${transcript}"\n\nCreate the video prompt.`
      : `These ${frameBase64s.length} frames were extracted from the viral video (no audio). Create the video prompt.`;
    // Both recreate arms use the verbatim May 1:1 director body. 'realism' only adds the LANE line
    // (so the server can append the realism layer). The July scaffolded/timestamped builder is gone
    // from the recreate path entirely — its condensing/re-engineering was the suspected viral-cliff cause.
    const sysFinal = isBgSwap ? BG_SWAP_SYSTEM
      : promptStyle === 'improve' ? systemPrompt          // the scaffolded/hook-optimised builder, used to IMPROVE (not copy)
      : (promptStyle === 'realism' || promptStyle === 'hookfirst') ? REALISM_CLONE_SYSTEM
      : ORIGINAL_CLONE_SYSTEM_TAGGED;
    // ✂️ SHOT CUTS — a flat-prose 1:1 prompt renders as ONE continuous camera move even when the
    // source cuts between setups: measured 2026-09-03, a source with 4 real cuts produced an output
    // with 0, because the cut structure sat in prose at ~word 370 of a 412-word prompt and Seedance
    // reads roughly the first 150 words with full attention. Timestamped shots put the structure where
    // it IS read. Lives in the SYSTEM prompt on purpose: it costs the GENERATED prompt zero words.
    // Improve mode already emits timestamped shots, so this only applies to the 1:1 arms.
    // Deliberately self-limiting: it tells the model to invent NO cuts when the source is one take,
    // so a wrongly-ticked box degrades to the current behaviour rather than fabricating a cut.
    // The shot list must fit the clip we will ACTUALLY generate, not the source's runtime:
    // measured 2026-09-03, a 42s source produced shots out to [32-42s], which no clip we can
    // make would ever reach — an instruction that cannot execute is the same dead weight this
    // feature exists to remove. recommendRecreateSpec is the single source of truth for that
    // length (the worker and the desktop tab both consume it), so the bound cannot drift.
    const shotTarget = recommendRecreateSpec(duration).recommendedDuration;
    const SHOT_CUTS_RULE = `SHOT CUTS ARE ON. Mirror the cut structure of the source video, compressed to fit a ${shotTarget}-second clip. Study the frames for changes of camera setup, framing or angle, and write the action as timestamped shots — [0-2s]: opening shot. [2-4s]: next shot. — one entry per distinct shot you can actually see, in the order they appear. The LAST timestamp must not exceed ${shotTarget}s: if the source runs longer than that, keep the shots that carry the story and drop the rest rather than stretching past the limit. Put that shot list at the TOP of the prompt, before the scene, lighting and realism description, and keep each shot to one or two sentences. Write ONLY the cuts the source genuinely has: if the frames show a single continuous take, describe it as one continuous shot and do NOT invent cuts. Never write a total duration as prose (no "42 seconds") — the shot timestamps are the only timing you state.${isWan ? ' This will render on Wan 3.0, which cuts ONLY where a transition is named and otherwise keeps one shot going: write every shot after the first as "[a-bs]: Hard cut transition, …" — the transition words first, then the shot content — and never write a transition on the opening shot.' : ''}`;
    // ⚧ PRONOUNS — grammar only. Stated explicitly as grammar because naming a gender is exactly
    // what invites "a bearded man with dark hair" back into the prompt, which references already
    // decide and which we banned on 2026-09-03.
    const PRONOUN_RULE = personaGender === 'male'
      ? 'PRONOUNS: refer to [INFLUENCER] with he/him/his throughout — never they/them. This is a GRAMMAR instruction only and does NOT license describing how he looks: the ban on hair, beard or facial hair, build, skin tone, age, ethnicity and tattoos still applies in full.'
      : personaGender === 'female'
      ? 'PRONOUNS: refer to [INFLUENCER] with she/her/hers throughout — never they/them. This is a GRAMMAR instruction only and does NOT license describing how she looks: the ban on hair, build, skin tone, age, ethnicity and tattoos still applies in full.'
      : '';
    // 🐕 THE APPEARANCE BAN, ONE LEVEL OUT (2026-09-16). Rule (b) already forbids describing the
    // SOURCE person because the user swaps in their own, whose look is set by reference photos —
    // "references beat prompt text on anything they depict, so a description of the SOURCE person
    // can only fight those references". That is word-for-word true of the user's own dog or car
    // the moment they have a saved reference for it: MEASURED 2026-09-15, a recreate prompt said
    // "a golden retriever" twice while a Cane Corso reference was attached, and the breed had to
    // be deleted by hand before the tag would win. The user's saved element TYPES are the trigger,
    // so nothing changes for anyone who has no such reference — they still get the full, faithful
    // description. This makes the OUTPUT prompt shorter, never longer.
    const OWN_SUBJECT_RULE = elementTypes.length ? (
      'THE USER HAS THEIR OWN REFERENCE PHOTO FOR: ' + elementTypes.map(t => OWN_SUBJECT_KINDS[t].label).join(' and ') + '. '
      + 'Rule (b) applies to ' + (elementTypes.length > 1 ? 'these' : 'this') + ' exactly as it applies to [INFLUENCER]: they swap in their own, its look is set by a reference photo, and references beat prompt text on anything they depict — so describing the SOURCE\'s '
      + elementTypes.map(t => OWN_SUBJECT_KINDS[t].label).join(' or ') + ' can only fight that reference. '
      + 'Name it with a PLAIN NOUN only (' + elementTypes.map(t => OWN_SUBJECT_KINDS[t].noun).join(', ') + ') and never its breed, model, colour, markings or size — '
      + 'write "the dog", not "' + OWN_SUBJECT_KINDS[elementTypes[0]].eg + '". '
      + 'Describe what it DOES and where it is, exactly as you do for [INFLUENCER]. '
      + 'This frees words rather than spending them. It covers ONLY the kinds listed here — every other subject in the scene is described in full as usual.'
    ) : '';
    /* 🫦 SPEECH IS NOT CHOREOGRAPHY (2026-09-19). A recreate is generated with audio:false and
       two suppression clauses, so NOTHING the subject says can ever be heard — but the builder
       had no rule about it, so when the frames showed someone talking it wrote the talking as
       physical action. MEASURED on a red-carpet reel (@chaadhewitt, Wan 3.0, 12s): the prompt
       said "mouth moving and expression animated", "mouth dropping fully open in a theatrical
       gasp" and "mouth wide open in shock", and Kryfex came back opening and closing his mouth
       on silence — which reads as a broken generation, not as talking.

       ⚠️ THE TRIGGER HAS TO BE THE VISION MODEL, NOT A CODE TEST. The obvious code-side gate is
       the transcript — and it is exactly backwards: on the video that produced this bug Whisper
       returned nothing usable (red-carpet crowd noise), so an audio gate would have suppressed
       the rule precisely when it was needed. The only thing that knows a mouth is moving is the
       model looking at the frames, so this is written as an IF-rule, the sanctioned analyser-side
       triggered form (CLAUDE.md: "IF the video shows X ... if not, do NOT invent it").
       It lives in the SYSTEM prompt, so it costs the GENERATED prompt zero words and usually
       REMOVES some — a suppression trigger, whose false positive loses one clause rather than
       evicting a real rule from the 150-word attention window (PROMPT-HANDBOOK §7.6).

       CALIBRATED on the 100 shipped recreate prompts, reading the sentence around every match
       rather than counting hits: 9 carry the real defect (mouth/lips moving, mid-word,
       mid-sentence, delivers a line, speaks into the lens, quoted dialogue) and 12 carry a HELD
       expression — a gasp, a grin, a pout, lips parting into a smile — which is NOT speech,
       renders correctly in silence, and must stay legal. Banning the mouth outright would have
       cost those 12 their content, which is why the rule names the distinction instead.

       Naming the banned phrases is safe HERE and only here: this text is read by the prompt
       WRITER and never reaches the video model, so the 2026-09-13 naming-a-feature-draws-it
       lesson does not apply to it. */
    const SPEECH_MOTION_RULE = "🫦 TALKING IS NOT AN ACTION YOU CAN WRITE. IF the frames show anyone speaking — to camera, to an interviewer, or to someone off-frame — do NOT write that speech as movement. Never write \"mouth moving\", \"lips moving\", \"mouth open mid-word\", \"mid-sentence\", \"delivers a line\" or \"speaks directly into the camera\", and never put a spoken line in quotation marks. The clip is generated with no dialogue and no voice, so a mouth written as talking comes back opening and closing on silence, which reads as a broken generation rather than as speech. A single HELD expression is NOT speech and is still required: a grin, a laugh, an open-mouthed gasp, a pout, lips parting into a smile — describe those exactly as you always would. It is the continuous talking motion, and only that, which must never be written. Carry the same moment with everything else the frames show — the eye line, the head turns and tilts, the brow, the chin, the shoulders and the hands — and let the expression do the work. This rule costs nothing on a video where nobody is speaking.";

    /* ✂️ EVERY CUT IS A HARD CUT (Mike, 2026-09-29: "When a recreate video uses cuts it creates a
       fade instead of a hard cut. I prefer a hard cut"). MEASURED on the last 22 Wan recreates
       (a blend-detector over every frame + frame strips): one ~0.5s cross-dissolve, in a clip
       whose prompt said "The sequence cuts to black, then opens on a second location" — while
       a clip whose prompt said "A hard cut brings a third setup … All cuts are clean" rendered
       three clean single-frame cuts. With Shot Cuts OFF this writer was free to phrase a change
       of setup any way it liked ("cuts to black", "fades", "gives way to", "then opens on"), and
       the vague ones read as a soft transition. Content-triggered: a single-take source writes
       no cut at all, so this costs the video prompt 0 words there. The literal words "hard cut"
       are also what the tool keys on to NOT append Wan's single-shot clause (which says "no hard
       cut") — so this keeps the two layers from contradicting each other. Read by the prompt
       WRITER only; the banned phrases never reach the video model. */
    // 1:1 WITH THE SOURCE (Mike, 2026-09-29: "if there is a cut we need to model that cut 1 on 1 with
    // the video we model … and don't make cuts yourself"). The dissolve's source (@exog_edit) turned out
    // to cut HARD into a split-second BLACK frame between setups — so "cuts to black" was accurate and
    // must stay writable; what failed was the render. A black flash is written as two hard cuts.
    const HARD_CUT_RULE = "✂️ CUTS ARE HARD CUTS, MIRRORED 1:1 FROM THE SOURCE. IF the source changes camera setup, framing or location, write each change as a hard cut at that moment — "
      + (isWan ? "start that shot with the words \"Hard cut transition,\" and then its content" : "start that shot with \"Hard cut to\" and then its content")
      + ". IF the source flashes to a black frame between two shots, write that as hard cuts too: "
      + (isWan ? "\"Hard cut transition, a black frame for a split second. Hard cut transition, …\"" : "\"Hard cut to a black frame for a split second. Hard cut to …\"")
      + ". Never describe a change of shot as a fade, a dissolve, a cross-fade, \"fades to black\", \"transitions to\", \"gives way to\" or \"then opens on\". Never invent a cut the source does not have: IF the source is one continuous take, write no cut at all.";

    /* 👟 GETTING OUT OF A CAR INTO SHOES (Mike, 2026-09-30: "stepping out of a car putting on shoes …
       I use this a lot"). MEASURED on one source (@vladbykovbrand, green Urus: he pulls his mules off,
       tosses them onto the tile, then hops out and lands straight in them). Three analyses of that SAME
       clip wrote three DIFFERENT wrong sequences — shoes set down + "planted back on mid-exit"; hotel
       slippers off + a SECOND pair of loafers on; out barefoot + slipped on standing, one foot at a time
       — and Wan drew each one faithfully. Not a frame shortage (the owner path samples ~4 fps): the
       writer fell back on how people USUALLY put shoes on. The tool's car_shoes scene clause fired on
       take 3 and lost, because the detailed wrong description outweighs a one-line outcome; only the
       writer can see which it is, so the fix lives here (trigger-must-be-the-observer). IF-rule, so any
       video without this moment pays nothing. Writer-only text: the video model never reads it. */
    const CAR_SHOES_RULE = "👟 IF the frames show someone getting out of a vehicle while their shoes come off or go on, watch that moment frame by frame before writing it: where the shoes are (on the feet, in a hand, tossed or placed onto the ground — and where they land), and whether the feet go straight into them on the way out. Write that moment in ONE sentence, in the order the source shows it, naming where the shoes end up and how the feet meet them. Never add a step the frames do not clearly show — no extra barefoot pause or walk, no putting shoes on while standing, and no second pair of shoes.";

    // 🪝 HOOK-FIRST STRUCTURE (owner-only test style, 2026-10-01). Mike's standing rule: the hook
    // gets 80% of the EFFORT, not 80% of the words — the hook comes first and is described most
    // precisely; every later shot still gets its own short line (timestamp, action, camera state,
    // end state). Research (reports/Hook first timestamped recreate prompts.md): all three measured
    // failures — a stretched hook, a drifting camera, invented filler — came from under-specified
    // timing and later shots; Wan's official multi-shot shape is overall line + Shot N [t0-t1 s].
    // Replaces SHOT_CUTS_RULE for this style (the writer's own cut reading is what it supersedes).
    const cutList = (measuredCuts && measuredCuts.length) ? measuredCuts : null;
    const HOOK_FIRST_RULE = promptStyle !== 'hookfirst' || isBgSwap ? '' : [
      `🪝 HOOK-FIRST STRUCTURE — this replaces any other instruction about the ORDER or LENGTH of the prompt. The clip will be ${shotTarget} seconds long.`,
      cutList
        ? `The source's cut points were MEASURED from the video file: ${cutList.filter(t => t < shotTarget).map(t => t + 's').join(', ')}. Use these EXACT decimal times as the shot boundaries — never estimate your own, never round them, never add or drop a cut. Shots after ${shotTarget}s do not exist in this clip.`
        : (measuredCuts ? 'Scene detection found NO cut: the source is ONE continuous take.' : 'Read the cuts from the frames yourself; the measurement was unavailable.'),
      'Write the prompt in this order:',
      '(1) ONE overall sentence: the setting, the light, and what [INFLUENCER] wears (exact garments, colours and any visible print or logo text, quoted). Follow it with the sentence "[INFLUENCER] wears this same outfit, fully dressed, in every shot." IF other people are visible behind or around [INFLUENCER] at any point, follow that with the sentence "Throughout the whole clip, the people around [INFLUENCER] keep moving naturally — talking, glancing around, shifting in their seats; nobody is frozen."',
      `(2) THE HOOK — the first shot (0s to the first cut${cutList ? '' : ', or the first 1-3 s'}) — is the MOST PRECISE part of the prompt, 40-90 words. It decides whether anyone watches the rest, so study every HOOK WINDOW frame and state: the camera distance (full body / medium / close-up), its height and angle, which way [INFLUENCER] faces relative to the lens and where they are in the frame, what is in the foreground and the background, the camera's state (fixed, or the exact move), and the action already in progress in the very first frame. Write the hook as a MOMENT, never a pose: name what [INFLUENCER]'s head, eyes and hands are already doing in the source's first second (a head turn, a glance around, the hands moving the phone) at real-life speed — and EVERY other movement [INFLUENCER] makes in the hook, in order, for every part of the body the frame shows: arms, shoulders, torso, legs, knees and feet (a knee bouncing, a leg shifting, a foot tapping, a shift in the seat). A body part that is in frame and moves is always named; never invent a movement the frames do not show (measured 2026-10-01: the FIFA source's legs shift in the first second and no prompt mentioned them) — measured 2026-10-01: a hook written as "centred, facing the lens, a flat intense expression, the phone resting in the lap" rendered a frozen portrait while the source subject moved 2-4x more. IF other people are visible behind or around [INFLUENCER], give EACH one an ongoing action of their own that keeps going through the hook, taken from the source (talking to a neighbour, glancing around, shifting in the seat, clapping) — never a one-off glance, and never only a pose like "arms crossed"; a row of motionless faces is the first thing that reads as fake (measured 2026-10-02: a crowd described once, half of it as a pose, rendered at half the source's movement).`,
      cutList
        ? `(3) EVERY later shot as ONE line of 15-35 words: "Shot N [a-bs] Hard cut transition, <framing>, <camera state>: <one action>. Ends with <end state>." Write Shot 1 as "Shot 1 [0-${cutList[0]}s]" with no transition words. Write "camera fixed" whenever the framing does not change. Whenever [INFLUENCER] is in a later shot, name the outfit again inside that line in 2-4 words (for example "in the same black tee") — measured 2026-10-01: lines that never restated it lost the outfit in 3 of 10 takes.`
        : '(3) The rest of the take as timed PHASES, split at the moments the movement or the camera state changes (a turn, sitting down, a door opening), read from the evenly spaced frames: "[a-bs] <one action>, <camera state>." One line each, 15-35 words, naming the outfit again in 2-4 words whenever [INFLUENCER] is in it. Do NOT write "Shot" labels and do NOT write any transition word — it is one continuous take. End the prompt with the sentence "Generate single shot."',
      '(4) The LAST shot or phase ends with what [INFLUENCER] is doing when the clip ends, followed by "no new action".',
      'The full-clip frames are evenly spaced across the source in time order. Keep the whole prompt between 200 and 350 words. This structure overrides the instruction to put the opening framing in the first two sentences: the overall sentence comes first, the hook second.',
    ].filter(Boolean).join(' ');
    /* 🧥 LAYERED OUTFIT (2026-10-01, Mike: "if influencer is wearing multiple layers of clothing").
       Measured on the Rolls-Royce recreate: the prompt named "a white scoop-neck tank underneath" an
       open black jacket ONCE, and the take showed the open jacket over the bare tattooed chest — the
       identity references show the chest ink, and one mention of the inner layer lost to them. An
       IF-rule in the writer (only it sees the clothing, trigger-must-be-the-observer), worded
       POSITIVELY — never naming bare skin, because naming what must not appear draws it. Writer-only
       text: costs the video prompt nothing on any video without layers. */
    const LAYERED_OUTFIT_RULE = "🧥 IF [INFLUENCER] wears more than one layer on the upper body — an open jacket, blazer, shirt or overshirt worn over a tee, tank, top or shirt — write the inner layer as what covers the chest and stomach (for example \"a white tank under the open black jacket, covering the chest and stomach\"), and name that inner layer again in every shot or line where the outer layer hangs open. If [INFLUENCER] wears a single layer, add nothing about this.";

    /* 💪 CHEST: OPEN|COVERED + FOREARMS: BARE|COVERED (2.97.0, 2026-10-26, Video Quality Lab case
       2026-10-26-01). Same job as the LEGS line, for the upper body: which identity REFERENCES travel.
       On a clothed scene the tool sends the front master cut at the neck and no full body, so a shirt
       worn open at the chest made the chest ink up, and short sleeves made the FOREARM sleeves up —
       two café takes of Kryfex came back with rose sleeves instead of his mandala sleeves, a different
       design each take. Only the writer knows the outfit it is writing and which person is
       [INFLUENCER] (trigger-must-be-the-observer). Read by name; stripped before the prompt is used.
       Unsure → COVERED, which is exactly the behaviour before this line existed. */
    const SKIN_LINES_RULE = 'Also output, on two lines of their own directly after the LEGS line (before the blank line that starts the prompt): exactly "CHEST: OPEN" if the prompt you are about to write leaves [INFLUENCER]\'s OWN chest skin visible below the collarbones in any shot (no top, a shirt unbuttoned or worn open at the chest, a deep V, an open jacket over nothing), otherwise "CHEST: COVERED"; then exactly "FOREARMS: BARE" if [INFLUENCER]\'s OWN forearms are bare and on screen in any shot (short sleeves, rolled-up sleeves, sleeveless, no top), otherwise "FOREARMS: COVERED" (long sleeves, a jacket, out of frame, or you cannot tell). Judge [INFLUENCER] ALONE — never anyone else in the scene. When unsure, answer COVERED.';

    /* 😏 ENDING: FITS|NO (2.100.0, 2026-11-12, Video Quality Lab case 2026-11-12-01). Some influencers have a signature
       ending set on their library record (Kryfex: a confident smile into the camera, Mike: "analyse first if it fits the
       video … about 80%"). Only this writer watches the source, so it judges whether a closing look-and-smile would sit
       naturally on the ending (trigger-must-be-the-observer); the TOOL adds the influencer's own sentence, and only when
       that influencer has one. Writer-only: the prompt itself is unchanged. Read by name; stripped. Unsure → NO. */
    const ENDING_LINE_RULE = 'Also output, on its own line directly after the FOREARMS line (before the blank line that starts the prompt), exactly "ENDING: FITS" if a short closing beat in which [INFLUENCER] looks into the camera and smiles would sit naturally on the LAST ~1.5 s of the source — [INFLUENCER] is in the last shot with the face readable (or one quick turn to the camera away), close enough for a smile to read, and the moment is calm, confident or finished (a pose, a walk-up, a look, an action that has just ended) — otherwise "ENDING: NO": [INFLUENCER] absent, seen from behind or walking away at the end, the face too far or hidden, the ending mid-action (a fight, a fall, a jump, a run, driving), or the ending a punchline or reaction the video depends on (shock, fear, crying, anger, a deadpan, laughing at someone else). When unsure, answer NO. This line is a judgement only: never write a closing smile into the prompt yourself.';

    const sysSend = [
      sysFinal,
      (shotCuts && !isBgSwap && promptStyle !== 'improve' && promptStyle !== 'hookfirst') ? SHOT_CUTS_RULE : '',
      HOOK_FIRST_RULE,
      !isBgSwap ? SKIN_LINES_RULE : '',
      !isBgSwap ? ENDING_LINE_RULE : '',
      // 🧭 OPENING: SHOWN|ABSENT (hookfirst only, 2026-10-01). The tool anchors the video on the
      // influencer swapped into the source's FIRST frame; when the source opens on someone else
      // (measured: a Rolls-Royce clip opens on the BODYGUARD while the main character is still in
      // the car) that swap turns the bystander into the influencer. Only this writer watches the
      // whole video, so it decides (trigger-must-be-the-observer). Read by name like LEGS.
      (promptStyle === 'hookfirst' && !isBgSwap) ? 'Also output, on its own line directly after the LEGS line, exactly "OPENING: SHOWN" if [INFLUENCER] — the main character you are writing as [INFLUENCER] — is clearly visible in the very FIRST frame of the source, or "OPENING: ABSENT" if the video opens on anyone or anything else (a bodyguard, driver, waiter, bystander, a product, scenery, a black frame).' : '',
      // 👕 TOP (v2.56.0): the garment covering [INFLUENCER]'s chest, named once so the code can put it
      // back into any timed chest/neck close-up that forgot it (hookGuard.ensureGarmentOnChest).
      (promptStyle === 'hookfirst' && !isBgSwap) ? 'Also output, on its own line directly after the OPENING line, exactly "TOP: " followed by the ONE garment that covers [INFLUENCER]\'s chest in this recreate in 2-6 words, using the exact words of your overall sentence (for example "TOP: white Real Madrid jersey"). If a WARDROBE or SETTING OVERRIDE names the top, it is that top — never the source person\'s. Write "TOP: NONE" if [INFLUENCER] is bare-chested.' : '',
      (wardrobe && !isBgSwap) ? `👕 WARDROBE OVERRIDE — [INFLUENCER] does NOT wear the source person's top. [INFLUENCER] wears: ${wardrobe}. Write [INFLUENCER]'s top exactly like that everywhere clothing is mentioned (the garment's own reference images travel with the generation, so name it and its visible print or logo plainly, never a different top). Keep the rest of the source outfit — trousers, shoes, jacket, accessories — unless the line above names it. Other people's clothing is unchanged.` : '',
      // 🏟 NEW SETTING (2026-10-01, Mike: the FIFA winner with Kryfex "in 3 other types of audiences").
      // The tool builds the opening frame from the source's real first frame moved to this setting; this
      // tells the writer the same thing so the prompt and the frame agree. Camera, timing and actions stay.
      (sceneOverride && !isBgSwap) ? `🏟 SETTING OVERRIDE — this recreate does NOT take place in the source's location. It takes place here: ${sceneOverride}. Write the location, the light and the background for that place, and give the people around [INFLUENCER] the same number, positions and live actions as in the source, dressed for that place. If the line above names a garment [INFLUENCER] wears, it replaces ONLY that garment (a named top replaces the source's top); every garment it does not name — trousers, shoes, jacket — stays exactly as the source shows it and is written out, never dropped (measured 2026-10-01: an override naming only a t-shirt lost the source's long trousers and the frame came back in shorts with bare knees). Keep everything else exactly as the source: the camera, framing and distance, the timing, every shot or phase, and every action [INFLUENCER] makes. Keep the source's GEOMETRY OF ATTENTION: whatever [INFLUENCER] and the people around are watching sits where it sits in the source — when they face the camera while watching an event, the new setting's event (the runway, the court, the stage, the ring) is BEHIND THE CAMERA, out of frame, and behind [INFLUENCER] are only more of the audience; never put the event behind [INFLUENCER]'s back (Mike, 2026-10-02: a runway behind a guest who looks at the camera is not natural).` : '',
      (PRONOUN_RULE && !isBgSwap) ? PRONOUN_RULE : '',
      (OWN_SUBJECT_RULE && !isBgSwap) ? OWN_SUBJECT_RULE : '',
      !isBgSwap ? SPEECH_MOTION_RULE : '',
      !isBgSwap ? HARD_CUT_RULE : '',
      !isBgSwap ? CAR_SHOES_RULE : '',
      !isBgSwap ? LAYERED_OUTFIT_RULE : '',
    ].filter(Boolean).join('\n\n');
    const userFinal = isBgSwap
      ? `These ${frameBase64s.length} frames were extracted from my own source video. `
        + `Its exact duration is ${Math.round(duration * 10) / 10} seconds — use this figure, do not estimate.\n\n`
        + `The background change I want: ${String(bgBrief || '').trim() || '(none specified — ask one clarifying question in the ANALYSIS instead of guessing)'}`
      : promptStyle === 'improve'
        ? `IMPROVE MODE — this is NOT a faithful 1:1 copy. Complete STEP 0 first and commit to a driver, then write a prompt for a STRONGER version of the same core concept: sharpen the hook, tighten the pacing and heighten the payoff to maximise scroll-stopping power and watch-through. Keep [INFLUENCER] as the subject and keep the winning idea, but you MAY change setting, props, shot order or ending if it makes the video more likely to go viral.${improveBrief ? ` The user's specific direction: "${improveBrief}" — prioritise this.` : ''}\n\n` + userText + hookBlock + priorsBlock
        : originalUserText;   // 'original' and 'realism' use the verbatim May user message — the only
                              // difference between them is the realism layer, appended below for 'realism'/'improve'
    let shotLogContent = dirMode === 'screen' && !isBgSwap ? [{ type: 'text', text: 'LEFT AND RIGHT: every "left" and "right" you write means the VIEWER\'S screen left/right — never a person\'s own left/right (someone walking toward the lens turning to THEIR right moves to SCREEN LEFT). For every camera move and every turn, say which way it goes on screen. Read a camera turn from the BACKGROUND: if the background slides right across the frame, the camera is turning left.' }] : [];
    let shotLogInfo = null;
    if (shotLogMode && !isBgSwap) {
      shotLogInfo = await geminiShotLog(videoPath).catch(e => ({ ok: false, error: String(e.message || e).slice(0, 200) }));
      if (shotLogInfo && shotLogInfo.ok) {
        shotLogContent = [...shotLogContent, { type: 'text', text: 'MEASURED TIMELINE — a second model watched the WHOLE source file at 8 frames per second with its own clock and logged what happens. MAIN is the person you write as [INFLUENCER]; P1, P2… are other people. Use these times for every timestamp you write and follow its camera notes; where it disagrees with your own reading of the frames, the timeline wins on TIMING and the frames win on what things look like. Never describe MAIN\'s face, hair or skin from it.\n' + JSON.stringify(shotLogInfo.log) }];
      }
      console.log('[clone] shotLog=gemini: ' + (shotLogInfo && shotLogInfo.ok ? `${(shotLogInfo.log.timeline || []).length} rows, ${shotLogInfo.secs}s` : 'skipped — ' + (shotLogInfo && shotLogInfo.error)));
    }

    // 2026-10-04: the recreate writer was capped at 1000 tokens since bgswap shipped. Hook-first
    // prompts (2026-10-01) write one timed line per measured cut, so a 45s source with 13 shots
    // ran out mid-sentence at shot 8 of 13 — Wan got no instruction for the last 16s and the
    // influencer drifted out of frame. Same headroom as bgswap; billed only for what is written.
    const maxTok = 2600;

    let claudeResponse;
    // Set when Kie could not answer and the owner's Anthropic key wrote the prompt instead
    // (2026-09-09). Travels in the response so the tool can raise an owner incident.
    let fallbackInfo = null;
    if (kieApiKey) {
      // Kie.ai's backend has a real ceiling well under 80 images — verified
      // live: identical requests succeed FAST at 10-20 images but HANG for
      // ~90-100s before failing anywhere near 40+ (not a quick rejection —
      // Kie's own gateway grinds on the request then times out server-side).
      // A retry ladder starting at 80 would burn 100s+ per failed tier,
      // blowing past clone-proxy's window (270s today, 120s when this was
      // measured) before ever reaching a tier that works. So: go straight to the proven-fast/working tier
      // (KIE_SAFE_FRAME_COUNT) — no wasted attempts at sizes we already know
      // hang. Anthropic direct (the owner path below) has no such limit and
      // keeps the full 80-frame budget unchanged.
      // The hook frames are images too, so they come OUT of the same ceiling — 16 evenly
      // sampled + 4 hook = 20, not 24. Budgeting them keeps the proven-safe total intact.
      const KIE_SAFE_FRAME_COUNT = 20;
      const n = Math.min(KIE_SAFE_FRAME_COUNT - hookImgCount, imageContent.length);
      const subset = gridContent ? gridContent
        : n === imageContent.length
        ? imageContent
        : Array.from({ length: n }, (_, i) => imageContent[Math.round(i * (imageContent.length - 1) / (n - 1))]);
      const note = (!gridContent && n < imageContent.length) ? ` (${n} representative frames shown, evenly sampled from the full clip.)` : '';
      // Budgeted, not flat — see kieClaudeTimeoutMs above. A timeout is turned into
      // a message that says what happened and what to do: nothing is wrong with the
      // video, the analysis is idempotent, click again. The raw axios text must never
      // travel to a student again.
      // 🧠 Sonnet 5 THINKS unless told not to, and this prompt's budget was written for a model
      // that does not (maxTok is 1000, or 2600 on a bgswap). The tool proved the harm on
      // 2026-09-13: /api/generate-hooks asked for JSON inside max_tokens 500, the thinking ate
      // the whole allowance and the reply carried no text block — so it fixed it in
      // modules/claude.js and nothing carried the fix across to this repo, which is the other
      // place that names claude-sonnet-5. Two ways it bites here: the budget is consumed before
      // the prompt is written, and `content[0]` becomes a thinking block while line ~1323 reads
      // `content[0].text` — either way basePrompt is empty and the student gets a 500 reading
      // "Empty response from Claude". Both are closed below: thinking off, and thinking blocks
      // filtered before the read. `{type:'disabled'}` is the same value the tool sends.
      const kieBody = {
        model: 'claude-sonnet-5', max_tokens: maxTok, system: sysSend,
        thinking: { type: 'disabled' },
        messages: [{ role: 'user', content: [...hookContent, ...subset, ...shotLogContent, { type: 'text', text: userFinal + note }] }]
      };
      const kieHeaders = { 'Authorization': `Bearer ${kieApiKey}`, 'Content-Type': 'application/json' };
      const kieCall = (timeoutMs) => axios.post('https://api.kie.ai/claude/v1/messages', kieBody, { headers: kieHeaders, timeout: timeoutMs });
      // 🔁 ONE retry of ONLY the Claude call on a transient gateway answer. A 429 hit a
      // student live on 2026-09-08 (six minutes before the timeout did): Kie documents
      // 429 as rate limiting, and its 5xx are the gateway itself — neither is a verdict
      // on the video. Everything expensive (download, 80 frames, transcript) is already
      // done at this point, so a second Claude call after a short pause costs seconds,
      // not the whole analysis — but only when the proxy window still has room for it.
      // A TIMEOUT is deliberately not retried: it has already spent the budget.
      const KIE_RETRY_STATUSES = [429, 500, 502, 503, 504];
      const KIE_RETRY_PAUSE_MS = 8000;
      let kieTimeoutMs = kieClaudeTimeoutMs(Date.now() - startedAt);
      // The friendly error Kie's failure became; null when Kie answered. Declared here so
      // the rescue below can read it after the classifying catch has run.
      let kieFailure = null;
      try {
      try {
        try {
          claudeResponse = await kieCall(kieTimeoutMs);
        } catch (e1) {
          const st = e1.response?.status;
          const leftAfterPause = CLONE_BUDGET_MS - (Date.now() - startedAt) - KIE_RETRY_PAUSE_MS;
          if (!KIE_RETRY_STATUSES.includes(st) || leftAfterPause < KIE_CLAUDE_TIMEOUT_FLOOR_MS) throw e1;
          console.warn(`[clone] Kie Claude gateway answered ${st} (${n} frames, ${Math.round((Date.now() - startedAt) / 1000)}s in) — retrying the Claude call once after ${KIE_RETRY_PAUSE_MS / 1000}s`);
          await new Promise(r => setTimeout(r, KIE_RETRY_PAUSE_MS));
          kieTimeoutMs = kieClaudeTimeoutMs(Date.now() - startedAt);
          claudeResponse = await kieCall(kieTimeoutMs);
        }
      } catch (e) {
        // Budgeted, not flat — see kieClaudeTimeoutMs above. A timeout is turned into
        // a message that says what happened and what to do: nothing is wrong with the
        // video, the analysis is idempotent, click again. The raw axios text must never
        // travel to a student again.
        if (e.code === 'ECONNABORTED') {
          console.warn(`[clone] Kie Claude gateway timed out after ${Math.round(kieTimeoutMs / 1000)}s (${n} frames, ${Math.round((Date.now() - startedAt) / 1000)}s into the request)`);
          const err = new Error(`Kie.ai's Claude gateway did not answer within ${Math.round(kieTimeoutMs / 1000)}s — nothing is wrong with your video. Click Analyse & Clone again; if it keeps happening, Kie.ai is slow right now and it usually clears within a few minutes.`);
          err.code = 'KIE_CLAUDE_TIMEOUT';
          err.reason = 'kie_timeout';
          throw err;
        }
        // A 429 that survived the retry: say what it is in words. Kie's own sentence is
        // quoted (it is the only place a "no credits" wording could come from), but the
        // student is told the two things that matter — not their video, and what to do.
        if (e.response?.status === 429) {
          const d = e.response.data || {};
          const kieMsg = String(d.error?.message || d.msg || d.message || '').trim().slice(0, 200);
          console.warn(`[clone] Kie Claude gateway 429 twice (${n} frames): ${kieMsg || '(no body)'}`);
          const err = new Error(`Kie.ai rate-limited the AI call that writes your prompt${kieMsg ? ` (Kie.ai says: "${kieMsg}")` : ''} — nothing is wrong with your video. Wait a minute and click Analyse & Clone again; if it keeps happening, check your Kie.ai credit balance.`);
          err.code = 'KIE_CLAUDE_RATE_LIMITED';
          err.reason = 'kie_rate_limited';
          err.kieStatus = 429;
          err.kieMessage = kieMsg;
          throw err;
        }
        // Everything else Kie can say, classified so the rescue below and the tool's
        // incident alert can tell "their gateway broke" from "their key is bad".
        const st = e.response?.status;
        const d = (e.response && e.response.data) || {};
        const kieMsg = String(d.error?.message || d.msg || d.message || '').trim().slice(0, 200);
        if ([500, 502, 503, 504].includes(st)) {
          const err = new Error(`Kie.ai's Claude gateway returned a server error (${st}${kieMsg ? `: "${kieMsg}"` : ''}) — nothing is wrong with your video. Click Analyse & Clone again; if it keeps happening, Kie.ai is having trouble right now.`);
          err.code = 'KIE_CLAUDE_GATEWAY'; err.reason = 'kie_gateway'; err.kieStatus = st; err.kieMessage = kieMsg;
          throw err;
        }
        if ([401, 402, 403].includes(st)) {
          const err = new Error(`Kie.ai rejected your API key (${st}${kieMsg ? `: "${kieMsg}"` : ''}). Open Settings, check the key and your Kie.ai credit balance, then try again.`);
          err.code = 'KIE_CLAUDE_KEY'; err.reason = 'kie_key'; err.kieStatus = st; err.kieMessage = kieMsg;
          throw err;
        }
        if (!e.response) {
          const err = new Error(`Could not reach Kie.ai's Claude gateway (${e.code || e.message}) — nothing is wrong with your video. Click Analyse & Clone again.`);
          err.code = 'KIE_CLAUDE_NETWORK'; err.reason = 'kie_network'; err.kieMessage = String(e.message || '').slice(0, 200);
          throw err;
        }
        throw e;
      }
      } catch (kf) { kieFailure = kf; }

      // 🛟 OWNER-KEY RESCUE (Mike, 2026-09-09: "Yes do this but I need to get notified").
      // When Kie's gateway — not the student's key, not the video — is what failed, the
      // owner's Anthropic key writes the prompt instead, on the SAME 20-frame subset the
      // student would have got (identical output, ≈$0.10, and it fits the window). The
      // response carries `fallback` so the tool raises an owner incident (push + Telegram
      // + the Studio's ⚠️ Incidents panel). Not attempted for a rejected key/balance
      // (that is the student's to fix) or when the proxy window has no room left; in
      // both cases the friendly sentence above is what the student sees, and the
      // failure still carries `fallback` so the incident says WHY there was no rescue.
      if (kieFailure) {
        const TRANSIENT = new Set(['kie_timeout', 'kie_rate_limited', 'kie_gateway', 'kie_network']);
        const transient = TRANSIENT.has(kieFailure.reason);
        const leftMs = CLONE_BUDGET_MS - (Date.now() - startedAt);
        const kieFacts = {
          kieReason: kieFailure.reason || null,
          kieStatus: kieFailure.kieStatus || kieFailure.response?.status || null,
          kieMessage: kieFailure.kieMessage || String(kieFailure.message || '').slice(0, 200),
          frames: n,
          kieElapsedSec: Math.round((Date.now() - startedAt) / 10) / 100,
        };
        if (transient && ANTHROPIC_API_KEY && leftMs >= OWNER_FALLBACK_MIN_MS) {
          try {
            console.warn(`[clone] Kie failed (${kieFailure.reason}) — rescuing on the owner's Anthropic key with ${n} frames, ${Math.round(leftMs / 1000)}s left`);
            claudeResponse = await axios.post('https://api.anthropic.com/v1/messages', {
              model: 'claude-sonnet-4-6', max_tokens: maxTok, system: sysSend,
              messages: [{ role: 'user', content: [...hookContent, ...subset, ...shotLogContent, { type: 'text', text: userFinal + note }] }]
            }, { headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }, timeout: leftMs });
            fallbackInfo = { provider: 'anthropic', model: 'claude-sonnet-4-6', ...kieFacts, usage: claudeResponse.data?.usage || null };
          } catch (fbErr) {
            kieFailure.fallback = { attempted: true, provider: 'anthropic', error: String(fbErr.response?.data?.error?.message || fbErr.message || '').slice(0, 200), ...kieFacts };
            throw kieFailure;
          }
        } else {
          kieFailure.fallback = { attempted: false, why: !transient ? 'not_transient' : (!ANTHROPIC_API_KEY ? 'no_owner_key' : 'no_budget'), leftSec: Math.round(leftMs / 1000), ...kieFacts };
          throw kieFailure;
        }
      }
    } else {
      // ⏱ BUDGETED like the Kie path (2026-09-13). This call had NO timeout at all, so on the
      // direct-Anthropic path — which every owner-key request takes, including the student
      // rescues — the analyser could not guarantee answering before the proxy's window closed.
      // That is how a healthy run reached a student as "took too long": nothing here could cut
      // it short, so the proxy's timeout spoke first and mislabelled it as a slow Instagram link.
      claudeResponse = await axios.post('https://api.anthropic.com/v1/messages', {
        model: 'claude-sonnet-4-6', max_tokens: maxTok, system: sysSend,
        messages: [{ role: 'user', content: [...hookContent, ...(gridContent || imageContent), ...shotLogContent, { type: 'text', text: userFinal }] }]
      }, { headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }, timeout: kieClaudeTimeoutMs(Date.now() - startedAt) });
    }

    // A thinking block can occupy content[0] and has no `.text`, which reads as an empty answer
    // from a perfectly good response. Dropped here rather than at each read (same fix as the
    // tool's modules/claude.js, 2026-09-13). A no-op when the model returns no thinking.
    if (claudeResponse && claudeResponse.data && Array.isArray(claudeResponse.data.content)) {
      const _txt = claudeResponse.data.content.filter(b => b && b.type !== 'thinking' && b.type !== 'redacted_thinking');
      if (_txt.length !== claudeResponse.data.content.length) claudeResponse.data.content = _txt;
    }
    let basePrompt = claudeResponse.data?.content?.[0]?.text?.trim() || '';
    if (!basePrompt) return res.status(500).json({ success: false, error: 'Empty response from Claude' });
    // A cut-off prompt is worse than none: it generates a paid video whose second half has no
    // instruction. Fail loudly so the job errors before any video is made.
    if (claudeResponse.data?.stop_reason === 'max_tokens') {
      console.error(`[clone] prompt truncated at max_tokens=${maxTok} (${basePrompt.length} chars) — refusing`);
      return res.status(500).json({ success: false, error: 'prompt_truncated', detail: `The prompt writer ran out of room at ${basePrompt.length} characters; nothing was generated.` });
    }

    // bgswap returns before ALL of the lane/realism-layer post-processing below —
    // none of it applies to a recreate+swap prompt, and appending a realism layer
    // would contradict rule 8's fixed close.
    if (isBgSwap) {
      const secA = basePrompt.split(/^ANALYSIS\s*$/mi)[1] || basePrompt;
      const parts = secA.split(/^PROMPT\s+([A-Z])\s*(?:\|\s*(.*))?$/mi);
      const analysis = (parts[0] || '').trim();
      const prompts = [];
      for (let i = 1; i < parts.length; i += 3) {
        const body = (parts[i + 2] || '').trim();
        if (body) prompts.push({ id: parts[i], label: (parts[i + 1] || '').trim(), text: body });
      }
      return res.json({
        success: true,
        mode: 'bgswap',
        analysis,
        prompts,
        // Raw text always returned: if the model ever drifts from the section
        // format the frontend can still show something useful rather than nothing.
        raw: basePrompt,
        durationSec: Math.round(duration * 10) / 10,
        firstFrameUrl: firstFrameUrl || frameDataUrls[0] || '',
        sourceVideoUrl,
        sourceVideoToken,
        metadata: { duration: Math.round(duration) + 's', frameCount: frameBase64s.length },
        ...(fallbackInfo ? { fallback: fallbackInfo } : {}),
      });
    }

    // The builder outputs the lane classification on line 1 ("LANE: AUTHENTIC" /
    // "LANE: HIGH-END") — strip it (the prompt itself must never carry a lane
    // label), then compose base + lane layer + negative suffix in code so the
    // frontend can swap layers exactly when the user overrides the lane.
    let lane = 'AUTHENTIC';
    const laneMatch = basePrompt.match(/^LANE:\s*(AUTHENTIC|HIGH-END)\s*\n+/i);
    if (laneMatch) {
      lane = laneMatch[1].toUpperCase();
      basePrompt = basePrompt.slice(laneMatch[0].length).trim();
    }
    // TALKING: YES|NO on the next line — whether this is a genuine talking-head
    // (spoken narration to camera). Used to gate the "exact script" feature so a
    // music/lip-sync/no-speech video never surfaces a made-up "script".
    let talkingHead = false;
    const talkMatch = basePrompt.match(/^TALKING:\s*(YES|NO)\s*\n+/i);
    if (talkMatch) {
      talkingHead = talkMatch[1].toUpperCase() === 'YES';
      basePrompt = basePrompt.slice(talkMatch[0].length).trim();
    } else if (!isBgSwap) {
      // Never let "the model did not answer" look like "the answer is no". That silence is
      // what made Get script refuse every video from 2026-09-09 to 2026-09-13, invisibly.
      console.warn(`[clone] no TALKING: line in the model output (promptStyle=${promptStyle}) — talkingHead defaults to false, which GATES the Get-script feature`);
    }
    // 🩳 LEGS: BARE|COVERED — read BY NAME rather than by position, because LANE and TALKING
    // are the only two lines whose position is load-bearing (their regexes are anchored at the
    // start of the remaining string) and this must not become a third thing that can break them.
    // Absent => COVERED. See LEGS_LINE_RULE above for why that is the safe direction.
    let legsBare = false;
    {
      const m = basePrompt.match(/^LEGS:\s*(BARE|COVERED)\s*$/im);
      if (m) {
        legsBare = m[1].toUpperCase() === 'BARE';
        basePrompt = (basePrompt.slice(0, m.index) + basePrompt.slice(m.index + m[0].length)).replace(/^\n+/, '').trim();
      } else if (!isBgSwap) {
        console.warn(`[clone] no LEGS: line in the model output (promptStyle=${promptStyle}) — legsBare defaults to false, so the leg portraits are withheld`);
      }
    }
    // 💪 CHEST / FOREARMS — by name, like LEGS. Absent => null (unknown): the tool then behaves as before.
    let chestOpen = null, forearmsBare = null;
    {
      const c = basePrompt.match(/^[*_\s]*CHEST[*_\s]*:[*_\s]*(OPEN|COVERED)\b.*$/im);   // tolerant: a decorated line must never reach the prompt
      if (c) {
        chestOpen = c[1].toUpperCase() === 'OPEN';
        basePrompt = (basePrompt.slice(0, c.index) + basePrompt.slice(c.index + c[0].length)).replace(/^\n+/, '').trim();
      }
      const f = basePrompt.match(/^[*_\s]*FOREARMS[*_\s]*:[*_\s]*(BARE|COVERED)\b.*$/im);
      if (f) {
        forearmsBare = f[1].toUpperCase() === 'BARE';
        basePrompt = (basePrompt.slice(0, f.index) + basePrompt.slice(f.index + f[0].length)).replace(/^\n+/, '').trim();
      }
      if (!isBgSwap && (!c || !f)) console.warn(`[clone] no ${!c ? 'CHEST' : ''}${!c && !f ? '/' : ''}${!f ? 'FOREARMS' : ''} line in the model output (promptStyle=${promptStyle}) — the tool keeps the covered-skin references`);
    }
    // 😏 ENDING: FITS|NO — by name, like CHEST. Absent => null: the tool adds no signature ending (the safe direction).
    let closingSmileFits = null;
    {
      const m = basePrompt.match(/^[*_\s]*ENDING[*_\s]*:[*_\s]*(FITS|NO)\b.*$/im);
      if (m) {
        closingSmileFits = m[1].toUpperCase() === 'FITS';
        basePrompt = (basePrompt.slice(0, m.index) + basePrompt.slice(m.index + m[0].length)).replace(/^\n+/, '').trim();
      }
    }
    // 🧭 OPENING: SHOWN|ABSENT — by name, like LEGS. Absent line => null (unknown), never "shown".
    let influencerInOpening = null;
    {
      const m = basePrompt.match(/^OPENING:\s*(SHOWN|ABSENT)\s*$/im);
      if (m) {
        influencerInOpening = m[1].toUpperCase() === 'SHOWN';
        basePrompt = (basePrompt.slice(0, m.index) + basePrompt.slice(m.index + m[0].length)).replace(/^\n+/, '').trim();
      }
    }
    let topGarment = '';
    {
      const m = basePrompt.match(/^TOP:\s*(.{1,80}?)\s*$/im);
      if (m) {
        topGarment = m[1].replace(/^["']|["']$/g, '').trim();
        basePrompt = (basePrompt.slice(0, m.index) + basePrompt.slice(m.index + m[0].length)).replace(/^\n+/, '').trim();
      }
    }
    // 🧠 WHY-IT-WENT-VIRAL REPORT (improve mode only). Parsed AFTER the LANE and
    // TALKING strips so those two anchored regexes keep matching line 1 / line 2
    // exactly as before — the report lines are appended below them, never above.
    //
    // Every field is optional by design: if the model drops a line we keep the
    // rest and the prompt still ships. A missing report degrades the UI to what
    // it showed yesterday; it must never fail an analysis the user paid for.
    let viralReport = null;
    {
      const pull = (label) => {
        const m = basePrompt.match(new RegExp('^' + label + ':\\s*(.+?)\\s*$', 'im'));
        return m ? m[1].trim() : '';
      };
      const rawDriver = pull('DRIVER').toLowerCase().replace(/[^a-z_]/g, '');
      const driver = VIRAL_DRIVERS.includes(rawDriver) ? rawDriver : '';
      const why   = pull('WHY').slice(0, 400);
      const beat  = pull('BEAT').slice(0, 300);
      const plan  = pull('PLAN').slice(0, 500);
      let   limit = pull('LIMIT').slice(0, 300);
      if (/^none\.?$/i.test(limit)) limit = '';
      if (driver || why || plan) viralReport = { driver, why, beat, plan, limit };
      // Strip every report line out of the prompt body. Anchored per line so a
      // sentence inside the prompt that merely CONTAINS one of these words is
      // untouched \u2014 only a real line-leading "LABEL:" is removed.
      basePrompt = basePrompt
        .replace(/^(DRIVER|WHY|BEAT|PLAN|LIMIT):.*$/gim, '')
        .replace(/^\s*\n+/, '')
        .trim();
    }

    // 🪝 HOOK GUARD (hookfirst only, v2.54.0, 2026-10-01) — checks on the prompt the writer
    // RETURNED, because the instruction did not reach it: the FIFA retest still came back with a
    // posed hook ("faces the lens … phone resting in both hands", Kryfex motion 5.7 vs the source's
    // 16.2) and with "eyes shift slowly right", a tempo word the system prompt already bans.
    //   • a hook naming fewer than 2 head/eye/hand movements (and no walking/dancing) is a POSE:
    //     ONE revision call rewrites only the hook from the hook frames — trigger-based, so it costs
    //     nothing when the hook already moves. Only when the writer said the influencer IS in the
    //     opening (OPENING: SHOWN); a video that opens on a bodyguard has no influencer movement to
    //     find. The revision is kept only if the tail is untouched and the hook names more moves.
    //   • tempo words on a person are deleted from the whole prompt (lens tempo stays).
    // Detail: hookGuard.js; calibrated on the 31 stored hook-first prompts (8 flagged: the 5 seated
    // stadium/arena hooks + 3 bodyguard openings, the latter skipped by the OPENING gate).
    let hookGuard = null;
    if (promptStyle === 'hookfirst' && !isBgSwap) {
      hookGuard = { posed: false, revised: false, tempoRemoved: [] };
      // ⏱ One timed-line format before ANY matcher reads the prompt (v2.64.0) — see normalizeTimedLines.
      { const n = hookGuardLib.normalizeTimedLines(basePrompt); basePrompt = n.text; hookGuard.timedLinesFixed = n.changed; }
      if (influencerInOpening === true && hookContent.length && (hookGuardLib.isPosed(hookGuardLib.hookSegment(basePrompt)) || hookGuardLib.missesMeasured(hookGuardLib.hookSegment(basePrompt), hookMotion))) {
        hookGuard.missedMeasured = hookGuardLib.missesMeasured(hookGuardLib.hookSegment(basePrompt), hookMotion);
        hookGuard.posed = true;
        const leftMs = CLONE_BUDGET_MS - (Date.now() - startedAt);
        if (leftMs < HOOK_REVISE_MIN_MS) hookGuard.skipped = 'no_budget';
        else {
          try {
            // The hook frames exactly as the writer saw them, minus the trailing "FULL CLIP" label.
            const content = [...hookContent.slice(0, -1), { type: 'text', text: hookGuardLib.reviseHookInstruction(basePrompt, hookGuardLib.motionNote(hookMotion)) }];
            const timeout = Math.min(leftMs - 10000, 90000);
            const body = { max_tokens: 2600, system: 'You edit video-generation prompts. Return only the edited prompt text.', messages: [{ role: 'user', content }] };
            const r = kieApiKey
              ? await axios.post('https://api.kie.ai/claude/v1/messages', { model: 'claude-sonnet-5', thinking: { type: 'disabled' }, ...body },
                  { headers: { 'Authorization': `Bearer ${kieApiKey}`, 'Content-Type': 'application/json' }, timeout })
              : await axios.post('https://api.anthropic.com/v1/messages', { model: 'claude-sonnet-4-6', ...body },
                  { headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }, timeout });
            // Kie can answer 200 with the error in the body — an empty text is simply not accepted.
            const revised = (r.data?.content || []).filter(b => b && b.type === 'text').map(b => b.text).join('').trim();
            // A revision that ran out of room is a truncated prompt — keep the original.
            if (r.data?.stop_reason === 'max_tokens') hookGuard.rejected = 'truncated';
            else if (hookGuardLib.acceptRevision(basePrompt, revised, undefined, hookMotion)) { basePrompt = hookGuardLib.normalizeTimedLines(revised).text; hookGuard.revised = true; }
            else hookGuard.rejected = true;
          } catch (e) {
            hookGuard.error = String(e.response?.status || e.code || e.message || 'error').slice(0, 120);
          }
        }
      }
      const scrub = hookGuardLib.scrubPersonTempo(basePrompt);
      basePrompt = scrub.text;
      hookGuard.tempoRemoved = scrub.removed;
      const still = hookGuardLib.scrubHookStillness(basePrompt);
      basePrompt = still.text;
      hookGuard.stillRemoved = still.removed;
      const dressed = hookGuardLib.ensureGarmentOnChest(basePrompt, topGarment);
      basePrompt = dressed.text;
      hookGuard.top = topGarment || null;
      hookGuard.garmentAdded = dressed.added;
      const crowd = hookGuardLib.ensureCrowdMoves(basePrompt);
      basePrompt = crowd.text;
      hookGuard.crowdAdded = crowd.added;
      console.log(`[clone] hookfirst guard: posed=${hookGuard.posed} revised=${hookGuard.revised}${hookGuard.rejected ? ' (revision rejected)' : ''}${hookGuard.error ? ' error=' + hookGuard.error : ''}${hookGuard.skipped ? ' skipped=' + hookGuard.skipped : ''} tempoRemoved=${JSON.stringify(scrub.removed)} top=${JSON.stringify(topGarment)} garmentAdded=${dressed.added}`);
    }

    const clonePrompt = (promptStyle === 'realism' || promptStyle === 'improve' || promptStyle === 'hookfirst') ? `${basePrompt} ${LANE_LAYERS[lane]}` : basePrompt;
    // 🔍 Real Unfocus Look replaces the lane layer (the HIGH-END cinema layer included) with the old-phone layer
    // — in every style, since the switch is an explicit per-remake choice. The autofocus moment is no longer
    // prompted (Wan ignored it, measured 2026-10-14): the tool adds it to the finished video via /api/focus-blur.
    const unfocusText = unfocus && mode !== 'bgswap'
      ? unfocusLib.UNFOCUS_LAYER   // the autofocus moment itself is added after generation (focusblur.js)
      : '';
    const sentPrompt = unfocusText ? `${basePrompt} ${unfocusText}` : clonePrompt;

    res.json({
      success: true,
      frames: frameDataUrls,
      frameTimestamps,
      hookFrames,
      durationSec: Math.round(duration * 10) / 10,
      firstFrameUrl: firstFrameUrl || frameDataUrls[0] || '',
      sourceVideoUrl,
      sourceVideoToken,
      transcript,
      transcriptError: transcriptError || undefined,
      // Empty transcript + transcriptRejected > 0 means WE discarded the words, not that
      // the video is silent. The tool raises an owner incident on that and offers the text
      // to the student as low-confidence rather than claiming nobody is talking.
      transcriptRejected: transcriptRejected || undefined,
      transcriptLowConfidence: transcriptLowConfidence || undefined,
      talkingHead,
      legsBare,
      chestOpen,
      forearmsBare,
      closingSmileFits,
      influencerInOpening,
      hookGuard: hookGuard || undefined,
      hookMotion: hookMotion || undefined,
      unfocus: unfocusText ? { events: focusEvents, cuts: focusCuts || [], layer: unfocusLib.UNFOCUS_LAYER } : undefined,
      lane,
      laneLayers: LANE_LAYERS,
      analyserVersion: ANALYSER_VERSION,
      ...(shotLogInfo ? { shotLog: shotLogInfo } : {}),
      measuredCuts: measuredCuts || undefined,
      ...recommendRecreateSpec(duration),
      metadata: { duration: Math.round(duration) + 's', frameCount: frameBase64s.length, hasAudio: !!transcript },
      sourceAudio,
      silentSource: silentSource || undefined,
      promptStyle,
      targetModel,
      shotCuts: !!(shotCuts && !isBgSwap && promptStyle !== 'improve'),
      personaGender: (PRONOUN_RULE && !isBgSwap) ? personaGender : null,
      elementTypes: (OWN_SUBJECT_RULE && !isBgSwap) ? elementTypes : [],
      viralReport,
      viralDrivers: VIRAL_DRIVERS,
      clonePrompt: sentPrompt,   // 🔍 the Real Unfocus Look version when the switch is on
      ...(fallbackInfo ? { fallback: fallbackInfo } : {}),
    });

  } catch (err) {
    const upstream = err.response?.status;
    // Never echo an UPSTREAM gateway status as our own (2026-09-09): the tool reads a
    // 502/503/504 from this service as "the analyser container is not responding" —
    // Railway's edge says exactly that with the same numbers. A 502 from Groq, Kie or a
    // CDN is a different fact; it travels as upstreamStatus under a plain 500.
    const status = [502, 503, 504].includes(upstream) ? 500 : (upstream || 500);
    const message = err.response?.data?.error?.message || err.response?.data?.message || err.response?.data?.msg || err.message;
    // reason is the machine-readable twin of the message (the Apify branches already
    // set not_found / restricted_page the same way) — kie_timeout tells the Vercel
    // proxy and the worker "retryable, not the video's fault" without parsing prose.
    res.status(status).json({ success: false, error: message, ...(err.reason ? { reason: err.reason } : {}), ...(upstream && upstream !== status ? { upstreamStatus: upstream } : {}), ...(err.fallback ? { fallback: err.fallback } : {}) });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
};

// ─────────────────────────────────────────
// FACE SWAP — frame-by-frame identity lock
// ─────────────────────────────────────────

const { execFile } = require('child_process');
const PYTHON = '/opt/venv/bin/python3';
const FACESWAP_SCRIPT = path.join(__dirname, 'faceswap.py');

// In-memory job store (Railway is long-running, not serverless)
const faceswapJobs = new Map(); // jobId -> { status, videoPath, error, createdAt }

function cleanOldJobs() {
  const cutoff = Date.now() - 60 * 60 * 1000; // 1 hour
  for (const [id, job] of faceswapJobs) {
    if (job.createdAt < cutoff) {
      if (job.tmpDir) try { fs.rmSync(job.tmpDir, { recursive: true, force: true }); } catch (_) {}
      faceswapJobs.delete(id);
    }
  }
}

async function runFaceswap(jobId, videoUrl, faceUrl) {
  const job = faceswapJobs.get(jobId);
  const tmpDir = path.join(os.tmpdir(), `faceswap_${jobId}`);
  job.tmpDir = tmpDir;

  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    const videoPath  = path.join(tmpDir, 'input.mp4');
    const facePath   = path.join(tmpDir, 'face.jpg');
    const framesDir  = path.join(tmpDir, 'frames');
    const swappedDir = path.join(tmpDir, 'swapped');
    const outputPath = path.join(tmpDir, 'output.mp4');
    fs.mkdirSync(framesDir, { recursive: true });
    fs.mkdirSync(swappedDir, { recursive: true });

    // 1. Download video + face image
    job.step = 'downloading';
    console.log(`[faceswap:${jobId}] downloading video...`);
    const [vidResp, faceResp] = await Promise.all([
      axios.get(videoUrl, { responseType: 'arraybuffer', timeout: 60000 }),
      axios.get(faceUrl,  { responseType: 'arraybuffer', timeout: 30000 }),
    ]);
    fs.writeFileSync(videoPath, vidResp.data);
    fs.writeFileSync(facePath,  faceResp.data);
    console.log(`[faceswap:${jobId}] downloaded. video=${(vidResp.data.byteLength/1024).toFixed(0)}KB`);

    // 2. Extract frames at 24fps
    job.step = 'extracting_frames';
    console.log(`[faceswap:${jobId}] extracting frames...`);
    await new Promise((resolve, reject) => {
      ffmpeg(videoPath)
        .outputOptions(['-vf', 'fps=24,scale=iw:ih', '-q:v', '2'])
        .output(path.join(framesDir, 'frame_%04d.jpg'))
        .on('end', resolve)
        .on('error', reject)
        .run();
    });
    const frameCount = fs.readdirSync(framesDir).length;
    console.log(`[faceswap:${jobId}] extracted ${frameCount} frames`);

    // 3. Python face swap
    job.step = 'swapping_faces';
    job.frameCount = frameCount;
    console.log(`[faceswap:${jobId}] running InsightFace on ${frameCount} frames...`);
    await new Promise((resolve, reject) => {
      const py = execFile(PYTHON, [FACESWAP_SCRIPT, facePath, framesDir, swappedDir], { timeout: 10 * 60 * 1000 });
      py.stderr.on('data', d => process.stdout.write(d));
      py.stdout.on('data', d => process.stdout.write(d));
      py.on('close', code => code === 0 ? resolve() : reject(new Error(`faceswap.py exited ${code}`)));
    });
    console.log(`[faceswap:${jobId}] face swap complete`);

    // 4. Reassemble video with original audio
    job.step = 'reassembling';
    console.log(`[faceswap:${jobId}] reassembling video...`);
    await new Promise((resolve, reject) => {
      ffmpeg()
        .input(path.join(swappedDir, 'frame_%04d.jpg')).inputFPS(24)
        .input(videoPath)
        .outputOptions(['-map', '0:v:0', '-map', '1:a:0?', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart'])
        .output(outputPath)
        .on('end', resolve)
        .on('error', (err) => {
          // Try without audio if audio stream missing
          ffmpeg()
            .input(path.join(swappedDir, 'frame_%04d.jpg')).inputFPS(24)
            .outputOptions(['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'])
            .output(outputPath)
            .on('end', resolve)
            .on('error', reject)
            .run();
        })
        .run();
    });
    console.log(`[faceswap:${jobId}] reassembly done`);

    job.status = 'done';
    job.videoPath = outputPath;
    console.log(`[faceswap:${jobId}] ✅ complete`);

  } catch (err) {
    console.error(`[faceswap:${jobId}] ❌ error:`, err.message);
    job.status = 'error';
    job.error = err.message;
  }
}

// POST /api/faceswap — start async face swap job
app.post('/api/faceswap', async (req, res) => {
  cleanOldJobs();
  const { videoUrl, faceUrl } = req.body;
  if (!videoUrl || !faceUrl) return res.status(400).json({ success: false, error: 'Missing videoUrl or faceUrl' });

  const jobId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  faceswapJobs.set(jobId, { status: 'processing', step: 'queued', createdAt: Date.now() });

  // Run async — don't await
  runFaceswap(jobId, videoUrl, faceUrl).catch(() => {});

  res.json({ success: true, jobId });
});

// ✂️ POST /api/bg-cutout — background-only swap that keeps the people's ORIGINAL pixels (bgcutout.js).
// Body { videoUrl, brief, falKey }. The tool passes the owner's fal key per request (like kieApiKey); no key,
// no job. Runs async (~5–10 min); poll GET /api/bg-cutout/:jobId → resultUrl on the temp-video store.
const bgCutoutJobs = new Map();
app.post('/api/bg-cutout', (req, res) => {
  const { videoUrl, brief, falKey, resolution } = req.body || {};
  if (!/^https:\/\//.test(String(videoUrl || ''))) return res.status(400).json({ success: false, error: 'videoUrl must be https' });
  if (!falKey) return res.status(400).json({ success: false, error: 'falKey required' });
  if (!String(brief || '').trim()) return res.status(400).json({ success: false, error: 'brief required' });
  for (const [id, j] of bgCutoutJobs) if (Date.now() - j.createdAt > 2 * 3600 * 1000) bgCutoutJobs.delete(id);
  const jobId = `bgc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const job = { status: 'processing', step: 'queued', createdAt: Date.now() };
  bgCutoutJobs.set(jobId, job);
  const base = `https://${req.get('host')}`;
  const publish = (file, contentType) => {
    const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    tempVideos.set(token, { filePath: file, createdAt: Date.now(), contentType });
    return `${base}/api/temp-video/${token}`;
  };
  bgCutout.runBgCutout({
    videoUrl, brief: String(brief).slice(0, 400), falKey, anthropicKey: process.env.ANTHROPIC_API_KEY, resolution: resolution === '480p' ? '480p' : '720p',
    publish, update: (f) => Object.assign(job, f),
  }).then((r) => {
    Object.assign(job, { status: 'done', step: 'done', resultUrl: publish(r.resultFile, 'video/mp4'), shots: r.shots, costUsd: r.costUsd, size: r.size, fps: r.fps });
    console.log(`[bg-cutout:${jobId}] done ${r.shots.length} shots, ~$${r.costUsd}`);
    setTimeout(() => { try { fs.rmSync(r.tmpDir, { recursive: true, force: true }); } catch (_) {} }, 45 * 60 * 1000);
  }).catch((e) => {
    Object.assign(job, { status: 'error', error: e.message });
    console.error(`[bg-cutout:${jobId}] failed:`, e.message);
  });
  res.json({ success: true, jobId });
});
app.get('/api/bg-cutout/:jobId', (req, res) => {
  const j = bgCutoutJobs.get(req.params.jobId);
  if (!j) return res.status(404).json({ success: false, error: 'Job not found (the analyser may have restarted)' });
  res.json({ success: true, status: j.status, step: j.step, shots: j.shots, shotsDone: j.shotsDone, shotsComposited: j.shotsComposited,
    prompt: j.prompt || null, resultUrl: j.resultUrl || null, costUsd: j.costUsd || null, size: j.size || null, fps: j.fps || null, error: j.error || null });
});

// GET /api/faceswap/status/:jobId
app.get('/api/faceswap/status/:jobId', (req, res) => {
  const job = faceswapJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ success: false, error: 'Job not found' });
  res.json({
    success: true,
    status: job.status,   // 'processing' | 'done' | 'error'
    step: job.step,
    frameCount: job.frameCount,
    error: job.error || null,
  });
});

// GET /api/faceswap/download/:jobId — serve the processed video
app.get('/api/faceswap/download/:jobId', (req, res) => {
  const job = faceswapJobs.get(req.params.jobId);
  if (!job || job.status !== 'done' || !job.videoPath) {
    return res.status(404).json({ success: false, error: 'Video not ready' });
  }
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', 'attachment; filename="faceswap_output.mp4"');
  res.setHeader('Access-Control-Allow-Origin', '*');
  fs.createReadStream(job.videoPath).pipe(res);
});

// ─────────────────────────────────────────
// TEMP VIDEO HOST — download & serve for fal.ai video_urls
// ─────────────────────────────────────────

const tempVideos = new Map(); // token -> { filePath, createdAt }

// ─────────────────────────────────────────
// PROCESS GUARDS
//
// On Node 22 an unhandled promise rejection TERMINATES the process — which on
// this single-container service means every in-flight request dies with a 502,
// not just the one that threw. Flagged 2026-08-06 as "the first thing to
// instrument if the 502 recurs" (it then recurred on 2026-08-28 for captions)
// and never added. Logging and staying up is strictly better here: the request
// that caused it still fails on its own, but it no longer takes its neighbours
// down with it.
// ─────────────────────────────────────────
process.on('unhandledRejection', (reason) => {
  console.error('[FATAL-GUARD] unhandledRejection:', reason && reason.stack || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[FATAL-GUARD] uncaughtException:', err && err.stack || err);
});

function cleanOldTempVideos() {
  const cutoff = Date.now() - 30 * 60 * 1000; // 30 min TTL
  for (const [token, v] of tempVideos) {
    if (v.createdAt < cutoff) {
      try { fs.unlinkSync(v.filePath); } catch (_) {}
      tempVideos.delete(token);
    }
  }
}

// cleanOldTempVideos was only called by /api/temp-video and /api/faststart — but
// SEVEN routes write into this map (room-sound, burn-captions, stitch,
// assemble-reel and variants were the five that never pruned). Their output
// files are large (a 26MB recreate, a 45MB variant set) and are dead ~30 min
// after the caller re-hosts to Blob, so they accumulated on the container disk
// until one of the two pruning routes happened to be hit. A timer also covers
// the idle case, where no request comes in to trigger a prune at all.
setInterval(cleanOldTempVideos, 5 * 60 * 1000).unref();

// POST /api/temp-video — download video via yt-dlp, return a public URL fal.ai can fetch
app.post('/api/temp-video', async (req, res) => {
  cleanOldTempVideos();
  const { videoUrl } = req.body;
  if (!videoUrl) return res.status(400).json({ success: false, error: 'Missing videoUrl' });

  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const outputPath = path.join(os.tmpdir(), `tempvid_${token}.mp4`);
  let tvSilent = false; // 🔇 2.99.0 — set when the Instagram download kept a picture-only file

  try {
    const igCanon = igCanonicalUrl(videoUrl);
    const isInstagram = !!igCanon;

    if (isInstagram) {
      console.log(`[tempvid:${token}] downloading via Apify: ${videoUrl.slice(0, 60)}`);
      const igDl = await downloadInstagramViaApify(igCanon, outputPath);
      if (igDl && igDl.silent) { tvSilent = true; console.warn(`[tempvid:${token}] kept a picture-only file (silent last resort) — no sound in this copy`); }
      // A licensed-music reel: the high-quality rendition has NO audio stream (measured 2026-09-13,
      // see downloadInstagramViaApify) and the sound sits in the other rendition. /api/clone already
      // uses that file as its audio source; this route used to ignore it, so a saved reel's kept copy
      // (savedLinkMedia.js, 2026-10-11) played silent and its script came back empty. Mux it in with
      // `-c copy` — both streams untouched, nothing re-encoded.
      if (igDl && igDl.audioPath) {
        const muxed = outputPath + '.mux.mp4';
        try {
          await new Promise((resolve, reject) => {
            ffmpeg(outputPath).input(igDl.audioPath)
              .outputOptions(['-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-shortest', '-movflags', '+faststart'])
              .output(muxed).on('end', resolve).on('error', reject).run();
          });
          if (fs.existsSync(muxed) && fs.statSync(muxed).size > 1000) { fs.renameSync(muxed, outputPath); console.log(`[tempvid:${token}] audio muxed in from the other rendition`); }
        } catch (e) { console.warn(`[tempvid:${token}] audio mux failed, keeping the silent file: ${e.message}`); }
        finally { try { fs.unlinkSync(igDl.audioPath); } catch (_) {} try { fs.unlinkSync(muxed); } catch (_) {} }
      }
    } else {
      const { execFile } = require('child_process');
      const { promisify } = require('util');
      const execFileAsync = promisify(execFile);

      // Find yt-dlp binary
      let ytDlpPath;
      try { ytDlpPath = (await execFileAsync('which', ['yt-dlp'])).stdout.trim(); } catch (_) { ytDlpPath = '/usr/local/bin/yt-dlp'; }

      console.log(`[tempvid:${token}] downloading: ${videoUrl.slice(0, 60)}`);
      const runYtDlp = () => execFileAsync(ytDlpPath, [
        '--no-playlist', '-f', 'mp4/best[height<=720]', '--merge-output-format', 'mp4',
        '-o', outputPath, videoUrl,
      ], { timeout: 120000 });
      // Only TikTok gets the Apify fallback — a plain direct url has nothing to fall
      // back to, and paying for a scrape of a non-TikTok host would be wrong.
      if (/tiktok\.com\/@[^/]+\/video\/|tiktok\.com\/t\//.test(videoUrl)) {
        const via = (await downloadTikTok(videoUrl, outputPath, runYtDlp)).via;
        console.log(`[tempvid:${token}] tiktok via ${via}`);
      } else {
        await runYtDlp();
      }
    }

    if (!fs.existsSync(outputPath)) throw new Error('Download produced no output file');
    const stat = fs.statSync(outputPath);
    console.log(`[tempvid:${token}] downloaded: ${Math.round(stat.size / 1024)}KB`);

    tempVideos.set(token, { filePath: outputPath, createdAt: Date.now() });
    const publicUrl = `${req.protocol}://${req.get('host')}/api/temp-video/${token}`;

    // The source's REAL length. Added 2026-09-06 for the Studio/app side-by-side
    // comparison, which labels each pane with its duration — the whole point of
    // looking at them together is whether the recreate matches the source's timing,
    // and that is the number the nearest-second duration rule is derived from.
    // Probed from the downloaded bytes, never from a field name (the 2026-09-03
    // measure-at-the-model's-input rule). Fails soft to null: a missing label must
    // never fail a fetch that actually succeeded.
    let durationSec = null;
    try {
      durationSec = await new Promise((resolve) => {
        ffmpeg.ffprobe(outputPath, (err, meta) => resolve(err ? null : (meta?.format?.duration || null)));
      });
    } catch (_) { durationSec = null; }

    // NOTE: this response used to also spread `captionsBurned, captionError,
    // captionCues` — variables that only exist inside the assemble-reel route's
    // scope. That was a copy-paste slip which made EVERY temp-video call throw
    // ReferenceError → 500 (found 2026-08-25). Plain response only.
    res.json({ success: true, videoUrl: publicUrl, token, durationSec, ...(tvSilent ? { silent: true } : {}) });
  } catch (err) {
    try { fs.unlinkSync(outputPath); } catch (_) {}
    console.error(`[tempvid:${token}] error:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/temp-video/:token — serve the downloaded video
// Range support added 2026-09-02: the recreate side-by-side comparison plays this
// URL directly in a browser <video>, and without 206 responses a viewer cannot
// SCRUB (Safari/iOS often refuses to play at all). Server-side consumers send no
// Range header and take the unchanged full-file 200 path, so nothing regresses.
app.get('/api/temp-video/:token', (req, res) => {
  const v = tempVideos.get(req.params.token);
  if (!v || !fs.existsSync(v.filePath)) return res.status(404).json({ error: 'Video not found or expired' });
  const size = fs.statSync(v.filePath).size;
  // Audio chunks from /api/audio-split ride this same store (contentType set on the entry);
  // everything older is a video and keeps the default.
  res.setHeader('Content-Type', v.contentType || 'video/mp4');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Accept-Ranges', 'bytes');
  const range = req.headers.range;
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
  if (m) {
    let start = m[1] === '' ? null : parseInt(m[1], 10);
    let end = m[2] === '' ? null : parseInt(m[2], 10);
    if (start === null) { // suffix range: bytes=-N (last N bytes)
      const n = Math.min(end || 0, size);
      start = size - n; end = size - 1;
    } else if (end === null || end >= size) {
      end = size - 1;
    }
    if (!(start >= 0) || start > end || start >= size) {
      res.setHeader('Content-Range', `bytes */${size}`);
      return res.status(416).end();
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    res.setHeader('Content-Length', String(end - start + 1));
    return fs.createReadStream(v.filePath, { start, end }).pipe(res);
  }
  res.setHeader('Content-Length', String(size));
  fs.createReadStream(v.filePath).pipe(res);
});

// POST /api/faststart — LOSSLESS remux of an mp4 so the moov index sits at the
// FRONT of the file. Kie/Seedance output puts moov at the very END (measured
// 2026-08-25: byte 26,439,127 of a 26.4MB file), so a phone <video> must
// range-fetch the head, then the tail, then seek back — which is why app
// videos load slowly. `-c copy` copies the streams byte-for-byte: zero
// re-encode, zero quality change (proven: identical stream MD5s), so the
// never-degrade-a-deliverable rule holds. Side effect worth knowing: the
// remux drops ByteDance's C2PA `uuid` atom, so the output is also free of
// the AI-generated metadata declaration. Result is registered in the
// tempVideos map (30-min TTL) for the caller to fetch and re-host permanently.
app.post('/api/faststart', async (req, res) => {
  cleanOldTempVideos();
  const { videoUrl } = req.body || {};
  if (!videoUrl || !/^https?:\/\//i.test(String(videoUrl))) {
    return res.status(400).json({ success: false, error: 'Missing videoUrl' });
  }
  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const inputPath = path.join(os.tmpdir(), `fastin_${token}.mp4`);
  const outputPath = path.join(os.tmpdir(), `tempvid_${token}.mp4`);
  try {
    const dl = await axios.get(videoUrl, {
      responseType: 'arraybuffer', timeout: 180000,
      maxContentLength: 300 * 1024 * 1024,
    });
    fs.writeFileSync(inputPath, Buffer.from(dl.data));
    if (!fs.existsSync(inputPath) || fs.statSync(inputPath).size < 1000) {
      return res.status(400).json({ success: false, error: 'Could not download that video — the link may have expired.' });
    }
    await new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .outputOptions(['-c', 'copy', '-movflags', '+faststart'])
        .output(outputPath)
        .on('end', resolve)
        .on('error', reject)
        .run();
    });
    if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 1000) {
      return res.status(500).json({ success: false, error: 'Remux produced no output' });
    }
    const bytes = fs.statSync(outputPath).size;
    tempVideos.set(token, { filePath: outputPath, createdAt: Date.now() });
    console.log(`[faststart:${token}] remuxed ${Math.round(bytes / 1024)}KB`);
    res.json({ success: true, videoUrl: `${req.protocol}://${req.get('host')}/api/temp-video/${token}`, token, bytes });
  } catch (err) {
    console.error(`[faststart:${token}] error:`, err.message);
    try { fs.unlinkSync(outputPath); } catch (_) {}
    res.status(500).json({ success: false, error: String(err.message || err).slice(0, 200) });
  } finally {
    try { fs.unlinkSync(inputPath); } catch (_) {}
  }
});

// POST /api/preview — a SMALL playback copy of an mp4. The master is untouched.
//
// WHY. MEASURED 2026-09-22, on Mike's report that phone-app videos "load really
// slow again, need to wait a minute or so": the old causes were all still fixed
// (moov at byte 32, both hosts range-serve, posters present since 09-16). What
// had changed was the BYTES. Kie/Wan emits enormous bitrates — a 24s 720x1280
// recreate measured 30.2 MB at 10.06 Mbps, and an 18s one 31.3 MB at 14.4 Mbps.
// Instagram's own 720x1280 h264 is 1,033 kb/s [measured, see CLAUDE.md], so we
// were shipping ~10x the bitrate Instagram itself uses at the same resolution.
//
// When the encoded bitrate exceeds the connection, a phone cannot stream at all —
// it buffers most of the file before it will start. On a 3 Mbps link that master
// needs 81s. That IS the "minute or so".
//
// ⚠️ THIS NEVER TOUCHES A MASTER. The never-degrade rule (CLAUDE.md, absolute,
// widened 2026-09-20 to generated masters) is why this is a SECOND file and not a
// re-encode in place: the master stays byte-identical and remains what Save, Post,
// Drive and every download hand over. This output exists only to be the `src` of a
// <video> on a phone — it is a viewing copy, never a deliverable.
//
// Same resolution on purpose. The size comes from the bitrate, not the pixels, so
// downscaling would cost visible detail for a saving CRF already gives for free:
// measured on that 30.2 MB master, CRF 23 at the SAME 720x1280 gave 5.0 MB at
// 1.53 Mbps — 6.1x smaller, still 60% above Instagram's own bitrate, and 13s
// rather than 81s to buffer on a 3 Mbps link.
//
// -movflags +faststart because a viewing copy that needs a tail-seek would undo
// half the point. Audio is copied, not re-encoded: it is a rounding error in the
// size and re-encoding it is pure loss.
const PREVIEW_CRF = 23;
// 🔒 ONLY OUR OWN MASTERS (2026-09-25, /toolscan F1, Mike: "Go with A now"). This route has no
// credential — like every analyser route (TOOL-CLEANUP I19) — and it downloads up to 300 MB
// and runs a full libx264 encode, so it would transcode ANY link for ANYONE who found the URL.
// Its only caller is the tool's previewRenditions.previewFor(), and a master only ever lives
// in two places: our Vercel Blob store (students, and every preview) and GHL's media CDN
// (the owner's archive). So this is a host allowlist, not auth: https only, and the hostname
// compared EXACTLY after URL parsing — a suffix/regex test lets `…vercel-storage.com.evil.io`
// or another customer's Blob store through (the portrait-top lesson, I24). The Blob hostname
// IS the store id and never changes (CLAUDE.md: transfer, never re-create). The real fix for
// the analyser as a whole is still a shared secret on every route — I19, its own planned job.
const PREVIEW_HOSTS = new Set([
  'awn0zbclt6wlzynd.public.blob.vercel-storage.com',
  'assets.cdn.filesafe.space',
]);
function previewSourceAllowed(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch (_) { return false; }
  return u.protocol === 'https:' && !u.username && !u.password && !u.port && PREVIEW_HOSTS.has(u.hostname);
}
app.post('/api/preview', async (req, res) => {
  cleanOldTempVideos();
  const { videoUrl } = req.body || {};
  if (!videoUrl) {
    return res.status(400).json({ success: false, error: 'Missing videoUrl' });
  }
  if (!previewSourceAllowed(videoUrl)) {
    return res.status(403).json({ success: false, error: 'Previews are made only from the tool\'s own stored videos.' });
  }
  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const inputPath = path.join(os.tmpdir(), `previn_${token}.mp4`);
  const outputPath = path.join(os.tmpdir(), `tempvid_${token}.mp4`);
  try {
    const dl = await axios.get(videoUrl, {
      responseType: 'arraybuffer', timeout: 180000,
      maxContentLength: 300 * 1024 * 1024,
      maxRedirects: 0,   // the allowlist judges THIS host; a redirect would fetch another
    });
    fs.writeFileSync(inputPath, Buffer.from(dl.data));
    const srcBytes = fs.existsSync(inputPath) ? fs.statSync(inputPath).size : 0;
    if (srcBytes < 1000) {
      return res.status(400).json({ success: false, error: 'Could not download that video — the link may have expired.' });
    }
    await new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .outputOptions([
          '-c:v', 'libx264', '-crf', String(PREVIEW_CRF), '-preset', 'veryfast',
          '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart',
        ])
        .output(outputPath)
        .on('end', resolve)
        .on('error', reject)
        .run();
    });
    if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 1000) {
      return res.status(500).json({ success: false, error: 'Preview transcode produced no output' });
    }
    const bytes = fs.statSync(outputPath).size;
    // A preview that is not meaningfully smaller is not worth serving: it would
    // cost a second file and a second fetch to save nothing. Say so honestly and
    // let the caller keep pointing at the master.
    if (bytes >= srcBytes * 0.8) {
      try { fs.unlinkSync(outputPath); } catch (_) {}
      console.log(`[preview:${token}] not worth it — ${Math.round(bytes / 1024)}KB vs ${Math.round(srcBytes / 1024)}KB source`);
      return res.json({ success: true, worthwhile: false, bytes, srcBytes });
    }
    tempVideos.set(token, { filePath: outputPath, createdAt: Date.now() });
    console.log(`[preview:${token}] ${Math.round(srcBytes / 1024)}KB -> ${Math.round(bytes / 1024)}KB (${(srcBytes / bytes).toFixed(1)}x)`);
    res.json({
      success: true, worthwhile: true,
      videoUrl: `${req.protocol}://${req.get('host')}/api/temp-video/${token}`,
      token, bytes, srcBytes,
    });
  } catch (err) {
    console.error(`[preview:${token}] error:`, err.message);
    try { fs.unlinkSync(outputPath); } catch (_) {}
    res.status(500).json({ success: false, error: String(err.message || err).slice(0, 200) });
  } finally {
    try { fs.unlinkSync(inputPath); } catch (_) {}
  }
});

// POST /api/fingerprint — a tiny picture fingerprint of a video or an image (2026-09-30).
//
// WHY. The tool links an Instagram post to the video it came from by matching the post's
// COVER against every frame of every video we generated (Mike picks his own cover, never
// the first frame). The ✓ Posted time-window matcher it replaces linked 5 of 9 Kryfex
// posts to the wrong video; picture matching got 17/17 right in the 2026-09-30 test
// (personas/kryfex/KRYFEX-VIRAL-DECLINE-RAPPORT.md §8.5).
//
// WHAT. ffmpeg, the SAME filter chain for both sides so the two are comparable: every
// frame at 2 fps (a video) or the single frame (an image) → area-downscaled to 9×16 →
// 8-bit grey. 144 bytes a frame — measured to give the same 17 answers as a 45×80 colour
// fingerprint. Returned as base64 of the raw bytes; the tool normalises and scores.
//
// 🔒 Same host allowlist as /api/preview (TOOL-CLEANUP I19 still owed for the whole
// service): only our own Blob store and GHL's media CDN, https, no redirects.
const FP_W = 9, FP_H = 16, FP_FPS = 2, FP_MAX_FRAMES = 360;   // 360 frames = 3 minutes
app.post('/api/fingerprint', async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ success: false, error: 'Missing url' });
  if (!previewSourceAllowed(url)) {
    return res.status(403).json({ success: false, error: 'Fingerprints are made only from the tool\'s own stored media.' });
  }
  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const inputPath = path.join(os.tmpdir(), `fpin_${token}`);
  try {
    const dl = await axios.get(url, {
      responseType: 'arraybuffer', timeout: 180000,
      maxContentLength: 300 * 1024 * 1024, maxRedirects: 0,
    });
    const ctype = String(dl.headers['content-type'] || '').toLowerCase();
    fs.writeFileSync(inputPath, Buffer.from(dl.data));
    if (fs.statSync(inputPath).size < 200) {
      return res.status(400).json({ success: false, error: 'Could not download that file — the link may have expired.' });
    }
    const isImage = ctype.startsWith('image/') || /\.(jpe?g|png|webp)(\?|$)/i.test(url);
    const bin = SYSTEM_FFMPEG || process.env.FFMPEG_BIN || ffmpegStatic;   // FFMPEG_BIN: local runs only
    const vf = `${isImage ? '' : `fps=${FP_FPS},`}scale=${FP_W}:${FP_H}:flags=area,format=gray`;
    const args = ['-v', 'error', '-i', inputPath, '-vf', vf, '-frames:v', String(isImage ? 1 : FP_MAX_FRAMES), '-f', 'rawvideo', 'pipe:1'];
    const raw = await new Promise((resolve, reject) => {
      const { spawn } = require('child_process');
      const p = spawn(bin, args);
      const chunks = []; let err = '';
      p.stdout.on('data', (d) => chunks.push(d));
      p.stderr.on('data', (d) => { err += d.toString(); });
      p.on('error', reject);
      p.on('close', (code) => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`ffmpeg exited ${code}: ${err.slice(0, 160)}`)));
    });
    const frame = FP_W * FP_H;
    const n = Math.floor(raw.length / frame);
    if (!n) return res.status(422).json({ success: false, error: 'No frames could be read from that file.' });
    res.json({
      success: true, kind: isImage ? 'image' : 'video', w: FP_W, h: FP_H, fps: isImage ? null : FP_FPS,
      frames: n, data: raw.subarray(0, n * frame).toString('base64'), version: ANALYSER_VERSION,
    });
  } catch (err) {
    console.error(`[fingerprint:${token}] error:`, err.message);
    res.status(500).json({ success: false, error: String(err.message || err).slice(0, 200) });
  } finally {
    try { fs.unlinkSync(inputPath); } catch (_) {}
  }
});

// ─────────────────────────────────────────
// AUTO CAPTIONS — burns Instagram-style word-timed subtitles onto a
// talking-head video. Mike-only feature (gated on the Vercel side) — the
// Whisper transcription call has a real per-use cost, so this endpoint
// itself stays ungated (simple, stateless) and the caller is responsible
// for deciding who gets to use it.
// ─────────────────────────────────────────

const CAPTION_FONT_PATH = path.join(__dirname, 'assets', 'fonts', 'Caption-Bold.ttf');

// ⚠️ Instagram's own typeface (Instagram Sans) is proprietary and cannot be bundled or shipped in
// a rendered video, so these are the closest open equivalents to the styles their editor offers.
// Liberation faces are metric-compatible with Arial/Courier, which is what the "clean" and
// "typewriter" styles read as on a phone.
const CAPTION_FONTS = {
  strong:     CAPTION_FONT_PATH,                                              // Archivo Black — the classic burned-in Reels caption
  clean:      '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf', // Arial-metric, Instagram's "Modern"
  typewriter: '/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf', // Courier-metric
  serif:      '/usr/share/fonts/truetype/liberation/LiberationSerif-Bold.ttf',
};
// Height ratios measured against a 1920-tall frame: 0.0175 -> ~34px, which is the size Mike
// settled on after "way too big" (the first burn used 0.07 -> 134px and ran off both edges).
// xxlarge (2026-09-16) exists ONLY for the Trial Reel Lab's text-hook overlay — a title hook is
// meant to be read at arm's length in the first second, where a 3-word caption is not. The First
// Week chips do not offer it, so no existing reel can pick it up.
const CAPTION_SIZES = { small: 0.014, medium: 0.0175, large: 0.022, xlarge: 0.028, xxlarge: 0.038 };

function captionFontPath(name) {
  const f = CAPTION_FONTS[String(name || '').toLowerCase()];
  if (f && fs.existsSync(f)) return f;
  return CAPTION_FONT_PATH;   // always exists — bundled in the repo
}

// ffmpeg drawtext text= values need specific characters escaped or the
// filter string parser breaks (colons separate filter options, backslashes
// and quotes have their own meaning). Order matters — escape backslashes first.
function escapeDrawtext(text) {
  return String(text)
    .replace(/\\/g, '\\\\\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%');
}

async function getVideoDimensions(videoPath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(videoPath, (err, meta) => {
      if (err) return reject(err);
      const stream = meta.streams.find(s => s.codec_type === 'video');
      if (!stream) return reject(new Error('No video stream found'));
      resolve({ width: stream.width, height: stream.height });
    });
  });
}

// Groups Whisper's word-level timestamps into 2-3 word caption chunks.
function groupWordsIntoChunks(words, groupSize = 3) {
  const chunks = [];
  for (let i = 0; i < words.length; i += groupSize) {
    const group = words.slice(i, i + groupSize);
    if (!group.length) continue;
    chunks.push({
      text: group.map(w => w.word.trim()).join(' '),
      start: group[0].start,
      end: group[group.length - 1].end
    });
  }
  return chunks;
}

// ── Room sound: make a studio-clean TTS voice fit its scene ──────────────────
// The voice we generate is podcast-clean, which reads as WRONG in a car or on a
// street. Two separate things are modelled: the MIC (a phone is band-limited and
// compressed, not merely "worse") and the ROOM (a low ambience bed).
//
// Runs AFTER lip-sync on purpose. The lip-sync engines do phoneme detection on the
// audio track, so mixing noise in BEFORE would degrade sync — the opposite of the
// 44.1kHz/256kbps TTS upgrade. Video is remuxed with -c:v copy, so this costs a few
// seconds and zero visual quality.
//
// Beds are SYNTHESISED with ffmpeg rather than fetched from a vendor: no key, no
// per-student cost, nothing to expire. At ~20dB under the voice a bed's job is to
// remove the "recorded in a vacuum" quality, not to be individually identifiable.
const ROOM_PROFILES = {
  studio: { bed: null,                                          bedDb: null, phone: false },
  room:   { bed: 'anoisesrc=color=brown:amplitude=0.9,lowpass=f=250', bedDb: -34, phone: true },
  car:    { bed: 'anoisesrc=color=brown:amplitude=0.9,lowpass=f=320', bedDb: -26, phone: true },
  street: { bed: 'anoisesrc=color=pink:amplitude=0.9,lowpass=f=1500,highpass=f=120', bedDb: -25, phone: true },
  cafe:   { bed: 'anoisesrc=color=pink:amplitude=0.9,highpass=f=300,lowpass=f=2500', bedDb: -28, phone: true },
  gym:    { bed: 'anoisesrc=color=brown:amplitude=0.9,lowpass=f=500', bedDb: -27, phone: true },
  office: { bed: 'anoisesrc=color=brown:amplitude=0.9,lowpass=f=400', bedDb: -32, phone: true },
};

app.post('/api/room-sound', async (req, res) => {
  const { videoUrl, profile, bedDb } = req.body || {};
  if (!videoUrl) return res.status(400).json({ success: false, error: 'Missing videoUrl' });
  const prof = ROOM_PROFILES[profile] || ROOM_PROFILES.room;
  const token = `room_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-'));
  const inPath = path.join(tmpDir, 'in.mp4');
  const outPath = path.join(os.tmpdir(), `tempvid_${token}.mp4`);
  try {
    const r = await axios.get(videoUrl, { responseType: 'arraybuffer', timeout: 90000 });
    fs.writeFileSync(inPath, Buffer.from(r.data));

    // A phone recording is fairly full-range — most of the effect comes from the
    // room and the compression, not from making the voice thin. Overdoing the EQ
    // makes it sound like a phone CALL instead of a phone RECORDING.
    const voice = prof.phone
      ? '[0:a]highpass=f=150,lowpass=f=6800,acompressor=threshold=-18dB:ratio=3:attack=5:release=120,volume=3dB[v]'
      : '[0:a]anull[v]';

    let filter, amap;
    if (prof.bed) {
      const db = Number.isFinite(Number(bedDb)) ? Number(bedDb) : prof.bedDb;
      // normalize=0 is NOT optional: amix divides each input by the number of
      // inputs by default, which measured as a 19dB drop on the finished mix.
      filter = `${voice};${prof.bed},volume=${db}dB[bed];[v][bed]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[a]`;
      amap = '[a]';
    } else {
      filter = `${voice}`;
      amap = '[v]';
    }

    await new Promise((resolve, reject) => {
      const cmd = ffmpeg(inPath)
        .outputOptions(['-filter_complex', filter, '-map', '0:v', '-map', amap,
                        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k'])
        .output(outPath)
        .on('end', resolve)
        .on('error', (e) => {
          console.error('[room-sound] ffmpeg failed. profile=%s filter=%s', profile, filter.slice(0, 400));
          reject(e);
        });
      if (SYSTEM_FFMPEG) cmd.setFfmpegPath(SYSTEM_FFMPEG);
      cmd.run();
    });
    if (!fs.existsSync(outPath)) throw new Error('Room sound produced no output file');

    tempVideos.set(token, { filePath: outPath, createdAt: Date.now() });
    res.json({ success: true, videoUrl: `${req.protocol}://${req.get('host')}/api/temp-video/${token}`, token, profile: ROOM_PROFILES[profile] ? profile : 'room' });
  } catch (err) {
    const message = err.response?.data?.error?.message || err.message;
    console.error('[room-sound] error:', message);
    res.status(500).json({ success: false, error: message });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

// POST /api/audio-timings { audioUrl } -> { durationSec, words:[{word,start,end}] }
//
// The first-reel format is built on noun-sync: every concrete noun must be on screen at the
// second it is SPOKEN. Until now the shot timeline was derived from `words / 3.6` — an estimate.
// A real TTS render is never exactly that, and the error compounds down the script, so the last
// nouns drifted furthest. This measures the actual audio instead: Groq Whisper with word-level
// timestamps, the same machinery the caption burner already uses, pointed at an audio file.
app.post('/api/audio-timings', async (req, res) => {
  const { audioUrl } = req.body || {};
  if (!audioUrl) return res.status(400).json({ success: false, error: 'Missing audioUrl' });
  const sttKey = process.env.GROQ_API_KEY || process.env.OPENAI_API_KEY;
  if (!sttKey) return res.status(500).json({ success: false, error: 'No transcription key configured' });
  const sttUrl = process.env.GROQ_API_KEY
    ? 'https://api.groq.com/openai/v1/audio/transcriptions'
    : 'https://api.openai.com/v1/audio/transcriptions';
  const sttModel = process.env.GROQ_API_KEY ? 'whisper-large-v3' : 'whisper-1';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'votimings-'));
  const audioPath = path.join(tmpDir, 'vo.mp3');
  try {
    const dl = await axios.get(audioUrl, { responseType: 'arraybuffer', timeout: 120000, maxContentLength: 60 * 1024 * 1024 });
    fs.writeFileSync(audioPath, Buffer.from(dl.data));

    // ffprobe is the authority on duration — Whisper's last word end is where SPEECH stops, which
    // is earlier than where the FILE stops whenever the render carries trailing silence. Cutting
    // picture to the speech end would leave the tail of the audio hanging past the video.
    const durationSec = await new Promise((resolve) => {
      ffmpeg.ffprobe(audioPath, (err, meta) => resolve(err ? 0 : Number(meta?.format?.duration) || 0));
    });

    const form = new FormData();
    form.append('file', fs.createReadStream(audioPath));
    form.append('model', sttModel);
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'word');
    const r = await axios.post(sttUrl, form, {
      headers: { ...form.getHeaders(), Authorization: `Bearer ${sttKey}` },
      timeout: 180000, maxBodyLength: Infinity,
    });
    const words = (r.data?.words || []).map(w => ({
      word: String(w.word || '').trim(),
      start: Number(w.start) || 0,
      end: Number(w.end) || 0,
    })).filter(w => w.word);

    res.json({ success: true, durationSec: Math.round(durationSec * 100) / 100, words, text: r.data?.text || '' });
  } catch (e) {
    res.status(500).json({ success: false, error: e.response?.data?.error?.message || e.message });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

app.post('/api/burn-captions', async (req, res) => {
  const { videoUrl, scriptText } = req.body;
  if (!videoUrl) return res.status(400).json({ success: false, error: 'Missing videoUrl' });

  // Groq first: it is already configured on this service (it powers /api/clone's
  // transcription since 2026-07-01) and is OpenAI-compatible, so captions need no
  // extra key. OPENAI_API_KEY was never set here, which is why this endpoint has
  // returned "not configured" for its whole life while the Studio silently swallowed
  // the failure — the auto-captions checkbox has therefore never once worked.
  const GROQ_API_KEY = process.env.GROQ_API_KEY;
  const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
  const sttKey = GROQ_API_KEY || OPENAI_API_KEY;
  if (!sttKey) return res.status(500).json({ success: false, error: 'No transcription key configured (set GROQ_API_KEY on the analyser service)' });
  const sttUrl = GROQ_API_KEY
    ? 'https://api.groq.com/openai/v1/audio/transcriptions'
    : 'https://api.openai.com/v1/audio/transcriptions';
  const sttModel = GROQ_API_KEY ? 'whisper-large-v3' : 'whisper-1';

  const token = `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'captions-'));
  const videoPath = path.join(tmpDir, 'input.mp4');
  const audioPath = path.join(tmpDir, 'audio.mp3');
  const outputPath = path.join(os.tmpdir(), `tempvid_${token}.mp4`);

  try {
    // 1. Download the source video
    const videoRes = await axios.get(videoUrl, { responseType: 'arraybuffer', timeout: 60000 });
    fs.writeFileSync(videoPath, Buffer.from(videoRes.data));

    const { width, height } = await getVideoDimensions(videoPath);

    // 2. Extract audio for transcription
    await new Promise((resolve, reject) => {
      ffmpeg(videoPath)
        .noVideo()
        .audioCodec('libmp3lame')
        .audioBitrate('64k')
        .output(audioPath)
        .on('end', resolve)
        .on('error', reject)
        .run();
    });

    // 3. Whisper with word-level timestamps — works regardless of which TTS
    // engine produced the voice, so it's one uniform path for all 3 talking-
    // head engines (InfiniteTalk / Kling Avatar / OmniHuman).
    const form = new FormData();
    form.append('file', fs.createReadStream(audioPath), { filename: 'audio.mp3', contentType: 'audio/mpeg' });
    form.append('model', sttModel);
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'word');
    if (scriptText) form.append('prompt', String(scriptText).slice(0, 500));

    const whisperRes = await axios.post(sttUrl, form, {
      headers: { 'Authorization': `Bearer ${sttKey}`, ...form.getHeaders() },
      timeout: 60000
    });

    const words = whisperRes.data?.words || [];
    if (!words.length) throw new Error('Whisper returned no word-level timestamps — cannot build captions');

    const chunks = groupWordsIntoChunks(words, 3);

    // 4. Build one drawtext filter per chunk, each only visible during its
    // own time window — centered, bold white, dark outline (Instagram's
    // basic auto-caption look). Static per-chunk display, no karaoke animation.
    // Height alone is not enough: at height*0.07 (134px on a 1088x1920 clip) a
    // 3-word chunk in Archivo Black measures ~1200px on a 1088px-wide frame, so the
    // text ran off BOTH edges — measured 2026-08-14 on a real burn. drawtext cannot
    // auto-fit, so cap the size by the widest chunk. ~0.62em average advance for this
    // face; 92% of the frame leaves a safe margin. One size for the whole video so it
    // does not jitter between chunks.
    const longestChunk = Math.max(...chunks.map(c => (c.text || '').length), 1);
    const safeW = Number.isFinite(width) && width > 0 ? Math.round(width) : 1080;
    const safeH = Number.isFinite(height) && height > 0 ? Math.round(height) : 1920;
    // Caption size. The height ratio is the PRIMARY control — the width cap below only
    // shrinks it further when a chunk is unusually long. Was 0.07 (134px on a 1920-tall
    // clip), which read as enormous on short chunks; Mike asked for ~4x smaller, so
    // 0.0175 -> ~34px at 1920. Tune CAPTION_HEIGHT_RATIO alone to resize everything.
    const CAPTION_HEIGHT_RATIO = 0.0175;
    const widthLimited = Math.floor((safeW * 0.92) / (longestChunk * 0.62));
    let fontSize = Math.max(16, Math.min(Math.round(safeH * CAPTION_HEIGHT_RATIO), widthLimited));
    if (!Number.isFinite(fontSize) || fontSize < 12) fontSize = Math.round(safeH * CAPTION_HEIGHT_RATIO) || 34;

    // Only chunks with real text AND real timings. A word missing start/end would
    // render enable='between(t,undefined,undefined)', which ffmpeg rejects as an
    // "Invalid argument" — and that surfaces as the confusing "Error reinitializing
    // filters / Failed to inject frame into filter network" rather than as a clear
    // parse error, so it is worth excluding rather than trusting Whisper's output.
    const usable = chunks.filter(c =>
      (c.text || '').trim().length > 0 && Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start
    );
    if (!usable.length) throw new Error('No usable caption chunks (missing text or word timings)');

    // text is passed via textfile= rather than inline text=, which removes filter-string
    // escaping as a failure mode entirely — apostrophes, colons, percent signs and
    // backslashes in a transcript can no longer break the graph.
    const drawFilters = usable.map((c, i) => {
      const f = path.join(tmpDir, `cap_${i}.txt`);
      fs.writeFileSync(f, c.text, 'utf8');
      return `drawtext=fontfile='${CAPTION_FONT_PATH}':textfile='${f}':expansion=none:fontsize=${fontSize}:fontcolor=white${captionEdgeArgs(fontSize, req.body && req.body.edge)}:x=(w-text_w)/2:y=(h-text_h)/2:enable='between(t,${c.start.toFixed(3)},${c.end.toFixed(3)})'`;
    });

    // Pin frame size and pixel format BEFORE the drawtext chain. "Error reinitializing
    // filters!" is ffmpeg rebuilding the graph because incoming frame properties changed
    // mid-stream; pinning them means it never has to.
    const filters = [`scale=${safeW}:${safeH}`, 'format=yuv420p', ...drawFilters];

    if (!drawFilters.length) throw new Error('No caption chunks generated');

    // 5. Burn the captions onto the video
    await new Promise((resolve, reject) => {
      const cmd = ffmpeg(videoPath)
        .outputOptions(['-vf', filters.join(','), '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-c:a', 'copy'])
        .output(outputPath)
        .on('end', resolve)
        .on('error', (e) => {
          console.error('[burn-captions] ffmpeg failed. chunks=%d fontSize=%d dims=%dx%d', usable.length, fontSize, safeW, safeH);
          console.error('[burn-captions] filter chain:', filters.join(',').slice(0, 1500));
          reject(e);
        });
      if (SYSTEM_FFMPEG) cmd.setFfmpegPath(SYSTEM_FFMPEG);
      cmd.run();
    });

    if (!fs.existsSync(outputPath)) throw new Error('Caption burn-in produced no output file');

    // Reuse the existing temp-video serving infrastructure (same Map/route
    // already used to hand fal.ai a fetchable URL) instead of building a
    // second mechanism.
    tempVideos.set(token, { filePath: outputPath, createdAt: Date.now() });
    const publicUrl = `${req.protocol}://${req.get('host')}/api/temp-video/${token}`;
    res.json({ success: true, videoUrl: publicUrl, token, chunkCount: chunks.length });
  } catch (err) {
    const message = err.response?.data?.error?.message || err.message;
    console.error('[burn-captions] error:', message);
    res.status(500).json({ success: false, error: message });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

// ─────────────────────────────────────────
// CLIP SEQUENCING — stitch multiple generated clips into one longer video.
// Downloads each clip, normalizes it (1080x1920 / 24fps / h264, audio stripped —
// no-music rule + avoids audio-concat mismatch), then concats via the demuxer.
// Re-encode-then-copy is the reliable path: the concat demuxer breaks on clips
// with differing codec/fps/SAR, which generated clips often have. (2026-07-11)
// ─────────────────────────────────────────
// ─────────────────────────────────────────
// AUDIO SPLIT — one continuous voice track → ≤ maxChunks pieces cut on silences.
// Built 2026-09-15 for the long-form talking head (docs/prds/2026-09-15-long-form-talking-head.md).
// WHY IT EXISTS: every lip-sync model drifts past ~8-11s and Wan 3.0 caps reference audio at
// 15s per request, so a 60s script is spoken in ≤10s shots. The voice is generated ONCE as a
// single natural take and split here — never TTS'd per chunk — so the original file can be laid
// back over the stitched video and the soundtrack has no seam.
// Cuts land in detected silences nearest to k×targetSec. A chunk is never longer than maxSec
// (Wan's wall is 15s; 14 leaves headroom) and a tail is never shorter than minSec, so no shot
// asks Wan for a 1-second clip. When no silence sits in the window the cut is forced and the
// chunk is flagged `forced:true` — the caller can warn that a word may be clipped there.
//
// pickAudioCuts is a PURE function of the silence list so test/audio-cuts.selftest.js can pin it.
function pickAudioCuts(silences, totalSec, opts = {}) {
  const target = Number(opts.targetSec) || 10;
  const minSec = Number(opts.minSec) || 3;
  const maxSec = Number(opts.maxSec) || 14;
  const maxChunks = Number(opts.maxChunks) || 6;
  const total = Number(totalSec) || 0;
  if (!(total > 0)) return { error: 'audio has no duration', chunks: [] };
  const sil = (Array.isArray(silences) ? silences : [])
    .filter(x => Number.isFinite(x.start) && Number.isFinite(x.end) && x.end > x.start)
    .map(x => ({ start: x.start, end: x.end, mid: (x.start + x.end) / 2 }))
    .sort((a, b) => a.mid - b.mid);
  const chunks = [];
  let start = 0;
  // Keep cutting while what is left cannot be one shot.
  while (total - start > maxSec) {
    const lo = start + minSec, hi = start + maxSec, ideal = start + target;
    let best = null, bestScore = Infinity;
    for (const x of sil) {
      if (x.mid < lo || x.mid > hi) continue;
      const tail = total - x.mid;
      // A cut that leaves a tail shorter than minSec (but not zero) would make the LAST shot
      // too short for the model — skip it; a later candidate or the forced rule handles it.
      if (tail > 0 && tail < minSec) continue;
      // Distance to the ideal, discounted by gap LENGTH: a 400ms sentence pause a second away
      // must beat a 100ms inter-word dip sitting exactly on the mark, because a cut inside a
      // word dip clips the word (MiniMax takes have both — measured 2026-09-15: sentence gaps
      // 250-750ms, word gaps 100-150ms). λ=5 → a 300ms pause wins up to 1.0s away, 400ms up to
      // 1.5s away; the selftest pins the 400ms-vs-100ms case.
      const score = Math.abs(x.mid - ideal) - 5 * (x.end - x.start);
      if (score < bestScore) { bestScore = score; best = x; }
    }
    let cut, forced = false;
    if (best) cut = best.mid;
    else {
      forced = true;
      cut = hi;
      if (total - cut < minSec) cut = total - minSec;   // never strand a sub-minSec tail
    }
    // Guard against a non-advancing cut (degenerate inputs) — force progress.
    if (!(cut > start + 0.5)) { cut = Math.min(hi, total); forced = true; }
    chunks.push({ start: r3(start), end: r3(cut), sec: r3(cut - start), forced });
    start = cut;
  }
  chunks.push({ start: r3(start), end: r3(total), sec: r3(total - start), forced: false });
  if (chunks.length > maxChunks) {
    return { error: `this script needs ${chunks.length} shots and the limit is ${maxChunks} (about ${Math.round(maxChunks * target)}s of speech) — shorten it`, chunks };
  }
  return { chunks };
}
function r3(n) { return Math.round(n * 1000) / 1000; }

// Silence detection, ADAPTIVE to the file. ffmpeg's silencedetect with a fixed floor found ZERO
// gaps in real MiniMax takes (measured 2026-09-15: the mp3 noise floor sits at ~-34dB, sentence
// gaps at -30…-38dB, the very quietest 25ms at ~-41dB — a fixed -40dB never fires and -30dB
// fires on every inter-word dip). So: decode to mono PCM, take the RMS per 25ms window, set the
// threshold a few dB above THIS file's 5th percentile (its own floor), and call a run of ≥minGap
// below it a silence. Pure function of the samples → pinned by test/audio-cuts.selftest.js.
function envelopeSilences(samples, sampleRate, opts = {}) {
  const winMs = Number(opts.winMs) || 25;
  const minGap = Number(opts.minGapSec) || 0.12;
  const marginDb = Number.isFinite(Number(opts.marginDb)) ? Number(opts.marginDb) : 5;
  const win = Math.max(1, Math.round(sampleRate * winMs / 1000));
  const k = Math.floor(samples.length / win);
  if (k < 4) return { silences: [], thresholdDb: null, floorDb: null };
  const db = new Float64Array(k);
  for (let i = 0; i < k; i++) {
    let acc = 0;
    for (let j = i * win; j < (i + 1) * win; j++) acc += samples[j] * samples[j];
    db[i] = 20 * Math.log10(Math.sqrt(acc / win) + 1e-9);
  }
  const sorted = Float64Array.from(db).sort();
  const floorDb = sorted[Math.floor(sorted.length * 0.05)];
  // Above the floor by the margin, but never so high that speech itself counts as silence
  // (a quiet consonant sits around -25dB), and never below -55dB (digital silence + dither).
  const thresholdDb = Math.min(-25, Math.max(-55, floorDb + marginDb));
  const step = win / sampleRate;
  const silences = [];
  let i = 0;
  while (i < k) {
    if (db[i] < thresholdDb) {
      let j = i; while (j < k && db[j] < thresholdDb) j++;
      const start = i * step, end = j * step;
      if (end - start >= minGap) silences.push({ start: r3(start), end: r3(end) });
      i = j;
    } else i++;
  }
  return { silences, thresholdDb: r3(thresholdDb), floorDb: r3(floorDb) };
}

app.post('/api/audio-split', async (req, res) => {
  const { audioUrl } = req.body || {};
  if (typeof audioUrl !== 'string' || !/^https?:\/\//.test(audioUrl)) {
    return res.status(400).json({ success: false, error: 'audioUrl (https) is required' });
  }
  const targetSec = Math.min(14, Math.max(4, Number(req.body.targetSec) || 10));
  const maxSec    = Math.min(15, Math.max(targetSec, Number(req.body.maxSec) || 14));
  const minSec    = Math.min(targetSec, Math.max(2, Number(req.body.minSec) || 3));
  const maxChunks = Math.min(12, Math.max(1, Number(req.body.maxChunks) || 6));
  // Gap detection is adaptive to the file's own floor (see envelopeSilences); these two only
  // shape it. 120ms is below the shortest real sentence pause measured (225ms) and above the
  // inter-word dips it must not split on.
  const marginDb = Number.isFinite(Number(req.body.marginDb)) ? Number(req.body.marginDb) : 5;
  const minGap   = Number.isFinite(Number(req.body.minGapSec)) ? Number(req.body.minGapSec) : 0.12;

  const id = `aud_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asplit-'));
  const src = path.join(tmpDir, 'voice.bin');
  try {
    const dl = await axios.get(audioUrl, { responseType: 'arraybuffer', timeout: 60000, maxContentLength: 60 * 1024 * 1024 });
    fs.writeFileSync(src, Buffer.from(dl.data));
    const totalSec = await new Promise((resolve, reject) =>
      ffmpeg.ffprobe(src, (err, meta) => err ? reject(err) : resolve(Number(meta?.format?.duration) || 0)));
    if (!(totalSec > 0)) throw new Error('could not read the audio duration');

    // Decode to 8kHz mono s16le on stdout — 60s ≈ 960KB — and detect gaps in Node.
    const { execFile } = require('child_process');
    const PCM_RATE = 8000;
    const pcm = await new Promise((resolve, reject) => {
      execFile(ffmpegStatic, ['-hide_banner', '-nostats', '-loglevel', 'error', '-i', src, '-vn', '-ac', '1', '-ar', String(PCM_RATE), '-f', 's16le', 'pipe:1'],
        { timeout: 60000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' }, (err, out) => err ? reject(err) : resolve(out));
    });
    const samples = new Float64Array(pcm.length >> 1);
    for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
    const det = envelopeSilences(samples, PCM_RATE, { minGapSec: minGap, marginDb });
    const silences = det.silences;
    const plan = pickAudioCuts(silences, totalSec, { targetSec, minSec, maxSec, maxChunks });
    if (plan.error) return res.status(422).json({ success: false, error: plan.error, totalSec: r3(totalSec), chunkCount: plan.chunks.length });

    // Cut each chunk as WAV: sample-exact boundaries, no codec risk, ~2.5MB per 14s — under
    // Wan's 15MB cap. (mp3 -c copy cuts on frame boundaries and drifts by up to 26ms per cut.)
    const chunks = [];
    for (let i = 0; i < plan.chunks.length; i++) {
      const c = plan.chunks[i];
      const token = `${id}_${i + 1}`;
      const outPath = path.join(os.tmpdir(), `tempvid_${token}.wav`);
      await new Promise((resolve, reject) => {
        ffmpeg(src).setStartTime(c.start).duration(c.sec)
          .outputOptions(['-vn', '-ac 2', '-ar 44100', '-c:a pcm_s16le', '-threads 1'])
          .output(outPath).on('end', resolve).on('error', reject).run();
      });
      tempVideos.set(token, { filePath: outPath, createdAt: Date.now(), contentType: 'audio/wav' });
      chunks.push({ ...c, index: i + 1, token, url: `${req.protocol}://${req.get('host')}/api/temp-video/${token}` });
    }
    console.log(`[audio-split:${id}] ${r3(totalSec)}s -> ${chunks.length} chunks (${chunks.filter(c => c.forced).length} forced), ${silences.length} gaps below ${det.thresholdDb}dB (floor ${det.floorDb}dB)`);
    res.json({ success: true, totalSec: r3(totalSec), silences: silences.length, thresholdDb: det.thresholdDb, floorDb: det.floorDb, chunks });
  } catch (err) {
    console.error(`[audio-split:${id}] error:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

// 🔍 POST /api/focus-blur — 0–2 autofocus moments added to a FINISHED video (see focusblur.js for why and where;
// randomized per video since 2026-10-15). Body: { videoUrl, avoid?: [[from,to]], recent?: [{count, events}] }
// — `recent` is the influencer's last plans, kept by the tool, so videos posted in a row do not repeat. Measures motion + cuts on the video itself, picks the window, blurs
// it, keeps the audio as is. Returns { skipped:true } when nothing fits — the caller keeps the original.
app.post('/api/focus-blur', async (req, res) => {
  const b = req.body || {};
  if (typeof b.videoUrl !== 'string' || !/^https:\/\//.test(b.videoUrl)) return res.status(400).json({ success: false, error: 'videoUrl (https) required' });
  const FF = SYSTEM_FFMPEG || process.env.FFMPEG_BIN;
  if (!FF) return res.status(500).json({ success: false, error: 'needs the system ffmpeg' });
  const token = `fb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fblur-'));
  const outputPath = path.join(os.tmpdir(), `tempvid_${token}.mp4`);
  const { execFile } = require('child_process');
  const run = (args, ms) => new Promise((resolve, reject) => execFile(FF, args, { timeout: ms, maxBuffer: 32 * 1024 * 1024 }, (err, so, se) => err ? reject(new Error(String(se || err.message).slice(-600))) : resolve(String(se || ''))));
  try {
    const r = await axios.get(b.videoUrl, { responseType: 'arraybuffer', timeout: 90000, maxContentLength: 400 * 1024 * 1024 });
    const vid = path.join(tmp, 'in.mp4'); fs.writeFileSync(vid, Buffer.from(r.data));
    const duration = await probeDuration(vid);
    // Motion of the PEOPLE, camera move removed (subjectmotion.py), 10 samples a second over the first 8 s —
    // plain frame difference read a handheld sway as action and an outburst small in frame as calm.
    // Measured over the first two thirds (+0.5 s), up to 12 s: the moment may now land anywhere in that stretch.
    const sm = await new Promise((resolve) => require('child_process').execFile(PYTHON, [path.join(__dirname, 'subjectmotion.py'), vid, String(Math.min(12, duration * 2 / 3 + 0.5))], { timeout: 120000 },
      (err, so) => { try { resolve(err ? null : JSON.parse(String(so))); } catch (_) { resolve(null); } }));
    const motion = (sm && Array.isArray(sm.motion) ? sm.motion : []).map((v) => (v === null ? NaN : Number(v)));
    const cs = await run(['-hide_banner', '-i', vid, '-vf', 'scale=240:-2,scdet=threshold=10,metadata=print:key=lavfi.scd.time', '-f', 'null', '-'], 120000);
    const cuts = [...cs.matchAll(/lavfi\.scd\.time=([0-9.]+)/g)].map((m) => Number(m[1]));
    const avoid = (Array.isArray(b.avoid) ? b.avoid : []).slice(0, 40).map((x) => [Number(x[0]), Number(x[1])]).filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y) && y > x);
    const recent = (Array.isArray(b.recent) ? b.recent : []).slice(0, 5).map((r) => ({
      count: Number(r && r.count) || 0,
      events: (r && Array.isArray(r.events) ? r.events : []).slice(0, 2).map((e) => ({ from: Number(e && e.from), depth: e && e.depth === 'deep' ? 'deep' : 'mild' })),
    }));
    const plan = focusBlur.planFocusBlur({ duration, motion, step: 0.1, cuts, avoid, recent });
    if (!plan.events.length) {
      console.log(`[focus-blur:${token}] skipped — ${plan.reason} (dur=${duration.toFixed(1)} cuts=${cuts.length} avoid=${avoid.length} recent=${recent.length})`);
      return res.json({ success: true, skipped: true, reason: plan.reason, plan, cuts, duration });
    }
    const win = { from: plan.events[0].from, to: plan.events[plan.events.length - 1].to, reason: plan.reason };
    // Same quality class as the generated video: CRF 14 is visually lossless here; the audio is copied untouched.
    await run(['-hide_banner', '-loglevel', 'error', '-y', '-i', vid, '-vf', focusBlur.planFilter(plan.events), '-map', '0:v:0', '-map', '0:a?', '-c:v', 'libx264', '-crf', '14', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', '-threads', '2', outputPath], 240000);
    tempVideos.set(token, { filePath: outputPath, createdAt: Date.now() });
    console.log(`[focus-blur:${token}] ${plan.reason} [${plan.events.map((e) => e.reason + ' σ' + e.peak).join('; ')}] motion=${motion.length} dur=${duration.toFixed(1)} cuts=${cuts.length} avoid=${avoid.length}`);
    // https always: behind Railway's proxy req.protocol reads 'http', and the tool fetches/stores this link.
    res.json({ success: true, videoUrl: `https://${req.get('host')}/api/temp-video/${token}`, token, window: win, plan, cuts, duration });
  } catch (err) {
    console.error(`[focus-blur:${token}] error:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
});

// 🔇 POST /api/dehum — remove Wan's steady hum from a FINISHED video (dehum.py finds the tones, dehum.js decides
// and builds the filter; VQL 2026-11-17-04). Body: { videoUrl, voice? } (voice = the take carries speech: only tones <= 100 Hz). Picture copied untouched (-c:v copy); only the
// audio is filtered. Returns { skipped:true, reason } when there is no steady hum — the caller keeps the original.
app.post('/api/dehum', async (req, res) => {
  const b = req.body || {};
  if (typeof b.videoUrl !== 'string' || !/^https:\/\//.test(b.videoUrl)) return res.status(400).json({ success: false, error: 'videoUrl (https) required' });
  const FF = SYSTEM_FFMPEG || process.env.FFMPEG_BIN || ffmpegStatic;
  if (!FF) return res.status(500).json({ success: false, error: 'no ffmpeg' });
  const token = `dh_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dehum-'));
  const outputPath = path.join(os.tmpdir(), `tempvid_${token}.mp4`);
  const { execFile } = require('child_process');
  const run = (cmd, args, ms) => new Promise((resolve, reject) => execFile(cmd, args, { timeout: ms, maxBuffer: 32 * 1024 * 1024 }, (err, so, se) => err ? reject(new Error(String(se || err.message).slice(-600))) : resolve(String(so || ''))));
  try {
    const r = await axios.get(b.videoUrl, { responseType: 'arraybuffer', timeout: 90000, maxContentLength: 400 * 1024 * 1024 });
    const vid = path.join(tmp, 'in.mp4'); fs.writeFileSync(vid, Buffer.from(r.data));
    const det = JSON.parse(await run(PYTHON, [path.join(__dirname, 'dehum.py'), vid, FF], 150000));
    const d = dehum.decide(det, { voice: b.voice === true });
    if (!d.clean) {
      console.log(`[dehum:${token}] skipped — ${d.reason}`);
      return res.json({ success: true, skipped: true, reason: d.reason, detected: det });
    }
    const render = (tones) => run(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-i', vid, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-af', dehum.filterFor(tones), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outputPath], 120000);
    await render(d.tones);
    // A weaker tone hidden next to a strong one surfaces once the strong one is gone (car take: 54 Hz, then 75 Hz).
    // One more look; if something new shows, render again FROM THE ORIGINAL with both, so the audio is encoded once.
    // The second look is a bonus: if it fails, the first clean (already on disk) stands (reviewer 2026-11-17).
    try {
      const d2 = dehum.decide(JSON.parse(await run(PYTHON, [path.join(__dirname, 'dehum.py'), outputPath, FF], 60000)), { voice: b.voice === true });
      if (d2.clean) {
        const tones = [...new Set([...d.tones, ...d2.tones])].sort((x, y) => x - y).slice(0, dehum.MAX_NOTCHES + 2);
        await render(tones); d.tones = tones; d.reason = `hum at ${tones.join(', ')} Hz`;
      }
    } catch (e2) {
      console.warn(`[dehum:${token}] second pass failed, keeping the first clean: ${e2.message}`);
      await render(d.tones);   // a failed second render may have left a partial file — write the first clean again
    }
    tempVideos.set(token, { filePath: outputPath, createdAt: Date.now() });
    console.log(`[dehum:${token}] ${d.reason}${b.voice === true ? ' (voice take: tones <= 100 Hz only)' : ''}`);
    res.json({ success: true, videoUrl: `https://${req.get('host')}/api/temp-video/${token}`, token, tones: d.tones, reason: d.reason, detected: det });
  } catch (err) {
    console.error(`[dehum:${token}] error:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
});

// ─────────────────────────────────────────
// AD ASSEMBLE (2026-10-12, Ad Spy → Video Ads, Phase 1) — the brand layer on a joined, silent ad:
// timed captions (our own text per shot, never the reference's), the brand logo in a corner, an
// optional end card (logo + headline + CTA on a brand colour) and an optional music track (looped,
// faded out). One ffmpeg pass; drawtext needs the system ffmpeg (libfreetype). Captions go through
// textfile= (no escaping failure mode) and wrapHookText (drawtext cannot wrap).
// Body: { videoUrl, captions:[{start,end,text,position}], logoUrl?, logoPos?('tl'|'tr'|'bl'|'br'),
//         endCard?:{seconds, headline, cta, color}, musicUrl?, musicVolume? }
// ─────────────────────────────────────────
function adAssembleFilter({ W, H, dur, caps, capFiles, fontPath, hasLogo, logoPos, end, endFiles }) {
  const fs_ = Math.round(H * 0.034);
  const parts = [`[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,format=yuv420p[v0]`];
  let cur = 'v0';
  if (caps.length) {
    const dt = caps.map((c, i) => drawtextCue({ file: capFiles[i], fontPath, fontSize: fs_, color: 'white', edge: 'outline', y: captionYExpr(c.position || 'upper'), start: c.start, end: c.end }));
    parts.push(`[${cur}]${dt.join(',')}[vc]`); cur = 'vc';
  }
  const lw = Math.round(W * 0.2), pad = Math.round(W * 0.05);
  if (hasLogo) {
    // Two copies only when the end card uses the second — an unconnected split output fails the whole graph (reviewer 2026-10-12).
    parts.push(end ? `[1:v]scale=${lw}:-1,format=rgba,split=2[lg1][lg2]` : `[1:v]scale=${lw}:-1,format=rgba[lg1]`);
    const x = /l$/.test(logoPos) ? `${pad}` : `W-w-${pad}`, y = /^b/.test(logoPos) ? `H-h-${pad}` : `${pad}`;
    parts.push(`[${cur}][lg1]overlay=x=${x}:y=${y}[vl]`); cur = 'vl';
  }
  if (end) {
    const ei = hasLogo ? 2 : 1;
    let ec = `[${ei}:v]format=yuv420p[ec0]`; let e = 'ec0';
    parts.push(ec);
    if (hasLogo) {
      parts.push(`[lg2]scale=${Math.round(W * 0.45)}:-1[lgb]`);
      parts.push(`[${e}][lgb]overlay=x=(W-w)/2:y=H*0.30-h/2[ec1]`); e = 'ec1';
    }
    const dt = [];
    if (endFiles.headline) dt.push(drawtextCue({ file: endFiles.headline, fontPath, fontSize: Math.round(H * 0.04), color: 'white', edge: 'none', y: 'h*0.50', start: 0, end: end.seconds + 1 }));
    if (endFiles.cta) dt.push(drawtextCue({ file: endFiles.cta, fontPath, fontSize: Math.round(H * 0.03), color: '0xECC932', edge: 'none', y: 'h*0.64', start: 0, end: end.seconds + 1 }));
    if (dt.length) { parts.push(`[${e}]${dt.join(',')}[ec2]`); e = 'ec2'; }
    parts.push(`[${cur}][${e}]concat=n=2:v=1:a=0[vout]`); cur = 'vout';
  }
  return { filter: parts.join(';'), out: cur };
}
app.post('/api/ad-assemble', async (req, res) => {
  const b = req.body || {};
  if (typeof b.videoUrl !== 'string' || !/^https:\/\//.test(b.videoUrl)) return res.status(400).json({ success: false, error: 'videoUrl (https) required' });
  const FF = SYSTEM_FFMPEG || process.env.FFMPEG_BIN;   // FFMPEG_BIN: local runs only
  if (!FF) return res.status(500).json({ success: false, error: 'drawtext needs the system ffmpeg' });
  const token = `ad_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adasm-'));
  const outputPath = path.join(os.tmpdir(), `tempvid_${token}.mp4`);
  try {
    const dl = async (url, name, max) => { const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 90000, maxContentLength: max }); const f = path.join(tmp, name); fs.writeFileSync(f, Buffer.from(r.data)); return f; };
    const vid = await dl(b.videoUrl, 'in.mp4', 400 * 1024 * 1024);
    const { width, height } = await getVideoDimensions(vid);
    const W = Math.round(width / 2) * 2, H = Math.round(height / 2) * 2;
    const dur = await probeDuration(vid);
    const fontPath = captionFontPath('strong');
    const maxChars = Math.max(10, Math.floor((W * 0.86) / (H * 0.034 * 0.62)));
    const caps = (Array.isArray(b.captions) ? b.captions : []).slice(0, 40)
      .map((c) => ({ text: String(c.text || '').trim().slice(0, 160), start: Number(c.start), end: Number(c.end), position: ['upper', 'middle', 'lower', 'bottom'].includes(c.position) ? c.position : 'upper' }))
      .filter((c) => c.text && Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start);
    const capFiles = caps.map((c, i) => { const f = path.join(tmp, `c${i}.txt`); fs.writeFileSync(f, wrapHookText(c.text, maxChars), 'utf8'); return f; });
    const logo = typeof b.logoUrl === 'string' && /^https:\/\//.test(b.logoUrl) ? await dl(b.logoUrl, 'logo.img', 20 * 1024 * 1024) : null;
    const ec = b.endCard && Number(b.endCard.seconds) > 0 ? { seconds: Math.min(5, Math.max(1, Number(b.endCard.seconds))), headline: String(b.endCard.headline || '').slice(0, 80), cta: String(b.endCard.cta || '').slice(0, 40), color: /^#?[0-9a-f]{6}$/i.test(b.endCard.color || '') ? String(b.endCard.color).replace('#', '') : '000000' } : null;
    const endFiles = {};
    if (ec && ec.headline) { endFiles.headline = path.join(tmp, 'eh.txt'); fs.writeFileSync(endFiles.headline, wrapHookText(ec.headline, maxChars), 'utf8'); }
    if (ec && ec.cta) { endFiles.cta = path.join(tmp, 'ecta.txt'); fs.writeFileSync(endFiles.cta, ec.cta, 'utf8'); }
    const music = typeof b.musicUrl === 'string' && /^https:\/\//.test(b.musicUrl) ? await dl(b.musicUrl, 'music.bin', 60 * 1024 * 1024) : null;
    const total = dur + (ec ? ec.seconds : 0);
    const { filter, out } = adAssembleFilter({ W, H, dur, caps, capFiles, fontPath, hasLogo: !!logo, logoPos: ['tl', 'tr', 'bl', 'br'].includes(b.logoPos) ? b.logoPos : 'tr', end: ec, endFiles });
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', vid];
    if (logo) args.push('-i', logo);
    if (ec) args.push('-f', 'lavfi', '-i', `color=c=0x${ec.color}:s=${W}x${H}:r=24:d=${ec.seconds}`);
    const vol = Math.max(0, Math.min(1, Number(b.musicVolume) || 0.8));
    let fc = filter;
    if (music) {
      const mi = 1 + (logo ? 1 : 0) + (ec ? 1 : 0);
      args.push('-stream_loop', '-1', '-i', music);
      const fadeAt = Math.max(0, total - 1.5);
      fc += `;[${mi}:a]atrim=0:${total.toFixed(3)},asetpts=PTS-STARTPTS,volume=${vol},afade=t=in:st=0:d=0.3,afade=t=out:st=${fadeAt.toFixed(3)}:d=1.5[aout]`;
    }
    args.push('-filter_complex', fc, '-map', `[${out}]`);
    if (music) args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k');
    args.push('-t', total.toFixed(3), '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-threads', '2', outputPath);
    const { execFile } = require('child_process');
    await new Promise((resolve, reject) => execFile(FF, args, { timeout: 280000, maxBuffer: 8 * 1024 * 1024 }, (err, so, se) => err ? reject(new Error(String(se || err.message).slice(-600))) : resolve()));
    tempVideos.set(token, { filePath: outputPath, createdAt: Date.now() });
    console.log(`[ad-assemble:${token}] ${W}x${H} ${total.toFixed(1)}s caps=${caps.length} logo=${!!logo} end=${!!ec} music=${!!music}`);
    res.json({ success: true, videoUrl: `${req.protocol}://${req.get('host')}/api/temp-video/${token}`, token, width: W, height: H, seconds: Number(total.toFixed(2)), captions: caps.length });
  } catch (err) {
    console.error(`[ad-assemble:${token}] error:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
});

app.post('/api/stitch', async (req, res) => {
  const { videoUrls, width, height } = req.body;
  // 2026-09-15 (long-form talking head): `trimTo[i]` cuts clip i to that many seconds before
  // concat, and `audioUrl` replaces the clips' own sound with ONE continuous track afterwards.
  // Together they make the cut invisible: each shot was lip-synced to its own chunk of the voice
  // from t=0, Wan pads the video to a whole second, so trimming each clip to its chunk length
  // keeps Σvideo = Σaudio and the original voice lines up shot after shot. The soundtrack is the
  // untouched original file — no per-shot re-encode, no level jump, no seam.
  const trimTo = Array.isArray(req.body.trimTo) ? req.body.trimTo.map(Number) : null;
  const audioUrl = (typeof req.body.audioUrl === 'string' && /^https?:\/\//.test(req.body.audioUrl)) ? req.body.audioUrl : null;
  if (!Array.isArray(videoUrls) || videoUrls.length < 2) {
    return res.status(400).json({ success: false, error: 'Need at least 2 video URLs to stitch' });
  }
  // Cap 6 (~90s) by default; the Ad Spy Video Ads remake (2026-10-12) sends one clip per shot of the
  // reference ad and asks for up to 16 with `maxClips` — clips are processed one at a time, so RAM stays flat.
  const clipCap = Math.min(16, Math.max(6, Number(req.body.maxClips) || 6));
  const urls = videoUrls.filter(u => typeof u === 'string' && u.trim()).slice(0, clipCap);
  if (urls.length < 2) return res.status(400).json({ success: false, error: 'Need at least 2 valid video URLs' });

  // Output canvas. Defaults to 1080x1920 — Sequence Clips' original hardcoded
  // behaviour, kept so that flow does not regress.
  // Hook swap passes the SOURCE clip's real dimensions instead: normalising a
  // 480p body up to 1080p would undo the deliberately low-fi look the AUTHENTIC
  // lane depends on, and re-encoding an upscale adds nothing but file size.
  // h264 requires even dimensions, hence the rounding.
  const even = n => Math.max(2, Math.round(n / 2) * 2);
  let outW = 1080, outH = 1920;
  const rw = Number(width), rh = Number(height);
  if (Number.isFinite(rw) && Number.isFinite(rh) && rw > 0 && rh > 0) {
    const w = even(rw), h = even(rh);
    // Bounds keep a bad request from asking ffmpeg for an absurd canvas.
    if (w >= 128 && w <= 2160 && h >= 128 && h <= 3840) { outW = w; outH = h; }
  }

  const token = `seq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-'));
  const outputPath = path.join(os.tmpdir(), `tempvid_${token}.mp4`);
  try {
    // 1. Download + normalize each clip sequentially (low RAM on Hobby plan)
    const normPaths = [];
    for (let i = 0; i < urls.length; i++) {
      const raw = path.join(tmpDir, `raw_${i}.mp4`);
      const norm = path.join(tmpDir, `norm_${i}.mp4`);
      const dl = await axios.get(urls[i], { responseType: 'arraybuffer', timeout: 60000 });
      fs.writeFileSync(raw, Buffer.from(dl.data));
      const t = trimTo && Number.isFinite(trimTo[i]) && trimTo[i] > 0.5 ? trimTo[i] : null;
      await new Promise((resolve, reject) => {
        const cmd = ffmpeg(raw)
          .videoFilters(`scale=${outW}:${outH}:force_original_aspect_ratio=decrease,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2,setsar=1`)
          .outputOptions(['-r 24', '-c:v libx264', '-crf', '18', '-preset veryfast', '-pix_fmt yuv420p', '-an', '-threads 1']);
        if (t) cmd.outputOptions(['-t', String(t)]);
        cmd.output(norm).on('end', resolve).on('error', reject).run();
      });
      normPaths.push(norm);
    }
    // 2. Concat the normalized clips (all identical specs now → safe -c copy)
    const listPath = path.join(tmpDir, 'list.txt');
    fs.writeFileSync(listPath, normPaths.map(p => `file '${p}'`).join('\n'));
    const concatPath = audioUrl ? path.join(tmpDir, 'concat.mp4') : outputPath;
    await new Promise((resolve, reject) => {
      ffmpeg().input(listPath).inputOptions(['-f concat', '-safe 0'])
        .outputOptions(['-c copy', '-threads 1'])
        .output(concatPath).on('end', resolve).on('error', reject).run();
    });
    let audioLaid = false;
    if (audioUrl) {
      // 3. Lay the one continuous voice track over the silent concat. -shortest so a video that
      // outruns the voice by a frame ends with the voice rather than trailing silence.
      const voice = path.join(tmpDir, 'voice.bin');
      const adl = await axios.get(audioUrl, { responseType: 'arraybuffer', timeout: 60000, maxContentLength: 60 * 1024 * 1024 });
      fs.writeFileSync(voice, Buffer.from(adl.data));
      await new Promise((resolve, reject) => {
        ffmpeg().input(concatPath).input(voice)
          .outputOptions(['-map 0:v:0', '-map 1:a:0', '-c:v copy', '-c:a aac', '-b:a 192k', '-shortest', '-movflags +faststart', '-threads 1'])
          .output(outputPath).on('end', resolve).on('error', reject).run();
      });
      audioLaid = true;
    }
    tempVideos.set(token, { filePath: outputPath, createdAt: Date.now() });
    const publicUrl = `${req.protocol}://${req.get('host')}/api/temp-video/${token}`;
    console.log(`[stitch:${token}] stitched ${normPaths.length} clips at ${outW}x${outH}${trimTo ? ' (trimmed)' : ''}${audioLaid ? ' + voice track laid over' : ''}`);
    res.json({ success: true, videoUrl: publicUrl, token, clipCount: normPaths.length, width: outW, height: outH, trimmed: !!trimTo, audioLaid });
  } catch (err) {
    console.error(`[stitch:${token}] error:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

// ─────────────────────────────────────────
// DEVICE STAMP — REMOVED 2026-08-25 (Mike's call, see personas/kryfex/KRYFEX-VIRAL-DECLINE-
// RAPPORT.md §3 in the InfluencerFounder docs folder). Fabricated iPhone capture metadata was
// pure added risk: platforms read pixels and know the real posting device, so
// every fabricated field is a checkable contradiction. /api/stamp-video,
// STAMP_KEYS, sanitiseMetaValue and the variants route's metadata injection
// are all gone. Do NOT reintroduce.
// ─────────────────────────────────────────

// ─────────────────────────────────────────
// TRIAL LAB — MODE A: re-serve variants of your OWN winning video.
//
// PURPOSE (different from the creative mode): take a video that already
// performed, and produce N mechanically-distinct copies so it can be re-served
// to fresh non-follower audiences via Trial Reels. The viewer has never seen it,
// so it is new content to them; the tweaks exist to stop it being matched
// against the account's own earlier post.
//
// HONEST CAVEAT, kept here so it isn't lost: Meta's near-duplicate models
// (SimSearchNet et al.) are trained with AugLy, whose augmentation list IS
// crop/brightness/contrast/noise/rotation. These transforms are therefore
// exactly what those models are built to see through, and a perceptual match
// against the original is likely regardless. The strategy may still work —
// detection is not the same as suppression, and re-serving to non-followers is
// legitimate for your own content — but do not assume the tweaks are what makes
// it work. See docs/rapports/METADATA-DUPLICATE-DETECTION-RAPPORT.md in the InfluencerFounder docs folder.
//
// Unlike the device stamp this MUST re-encode (the point is to change pixels),
// so it is not lossless. CRF 18 keeps that visually negligible.
// ─────────────────────────────────────────

const VARIANT_MAX = 10;

// Deterministic per-variant RNG so a given seed reproduces the same set —
// needed to say what a posted file actually was.
function variantRng(seed, index) {
  let s = 0;
  const str = `${seed}::${index}`;
  for (let i = 0; i < str.length; i++) s = (s * 31 + str.charCodeAt(i)) >>> 0;
  // Avalanche the seed, then warm up. Without this a plain LCG returns nearly
  // identical FIRST outputs for near-identical seeds ("run::0", "run::1", ...),
  // and the first draw is the rotation — measured live as -0.15/-0.14/-0.14
  // across three variants, i.e. effectively constant where it should vary.
  s ^= s >>> 16; s = Math.imul(s, 2246822507) >>> 0;
  s ^= s >>> 13; s = Math.imul(s, 3266489909) >>> 0;
  s ^= s >>> 16;
  const next = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  for (let i = 0; i < 12; i++) next();
  return next;
}

/**
 * Build one variant's filter chain + human-readable label.
 *
 * The rotation/zoom coupling is load-bearing: rotating a W*H frame by θ leaves
 * black corners unless it is first scaled by at least
 *   max((W·cosθ + H·sinθ)/W , (H·cosθ + W·sinθ)/H)
 * At 1080x1920 and θ=0.8° that is 1.025 — so a naive "zoom 1–4%, rotate up to
 * 0.8°" would produce black wedges whenever a low zoom drew alongside a high
 * rotation. The required scale is computed from θ and the zoom is raised to
 * meet it.
 */
// ── Variation tiers ──────────────────────────────────────────────────────────
// [MEASURED 2026-08-18] on a real 480x854 clip, 64-bit DCT pHash, 8 frames.
// Controls: identical=0.00, unrelated clip=30.25.
//
//   tier      pHash dist   crop loss   use
//   quality      ~17.3        5.7%     MAIN accounts — re-serving a proven
//                                      winner; framing must survive
//   balanced     ~19          ~8%      middle ground
//   max          ~21         ~11%      BURNER accounts — displacement first,
//                                      "not visibly broken" is the only bar
//
// Rotation is 0 on quality/balanced. Measured three separate ways it adds
// ~0.00-0.50 pHash distance while forcing a larger zoom (it needs wedge
// clearance), i.e. it spends crop budget for nothing. A small rotation is kept
// on `max` ONLY as transform diversity against detectors we cannot measure —
// not because it helps the metric.
const VARIANT_TIERS = {
  quality:  { rotMax: 0.0, maxShift: 0.029, zoomFloor: 1.060, satR: 0.030, conR: 0.020, briR: 0.015, gamR: 0.020, speedR: 0.015 },
  balanced: { rotMax: 0.0, maxShift: 0.040, zoomFloor: 1.090, satR: 0.050, conR: 0.035, briR: 0.025, gamR: 0.035, speedR: 0.025 },
  max:      { rotMax: 0.6, maxShift: 0.048, zoomFloor: 1.130, satR: 0.090, conR: 0.070, briR: 0.040, gamR: 0.060, speedR: 0.040 },
};
// Back-compat with the old two-value API.
const TIER_ALIASES = { subtle: 'quality', medium: 'max' };
function resolveTier(intensity) {
  const key = TIER_ALIASES[intensity] || intensity;
  return VARIANT_TIERS[key] ? key : 'quality';
}

function buildVariant(rng, W, H, intensity, opts = {}) {
  const lerp = (a, b) => a + rng() * (b - a);
  const tierName = resolveTier(intensity);
  const T = VARIANT_TIERS[tierName];
  const strong = tierName === 'max';   // retained for the few remaining uses

  // Rotation deliberately NOT raised. [MEASURED] it adds only ~+0.50 on top of
  // the framing shift, while 3deg demands zoom >= 1.09 on 480x854 BEFORE the
  // shift budget (~1.17 total) — spending 5% more crop to buy ~0.5 distance.
  // The zoom budget is better spent on shift, which is the real lever.
  const rotDeg = T.rotMax ? lerp(-1, 1) * T.rotMax : 0;
  const rad = Math.abs(rotDeg) * Math.PI / 180;
  const needW = (W * Math.cos(rad) + H * Math.sin(rad)) / W;
  const needH = (H * Math.cos(rad) + W * Math.sin(rad)) / H;
  const needed = Math.max(needW, needH);

  // ASYMMETRIC CROP. A centered crop only ever undoes the zoom; shifting the
  // crop window off-centre moves the whole spatial layout, which displaces far
  // more pixels than a centered zoom of the same magnitude.
  //
  // It costs clearance though: shifting toward an edge eats the margin the
  // rotation wedge needs on that side. Margin per side is (z-1)/2, so a shift
  // of fraction f requires z >= needed + 2f. That term is added below — do not
  // remove it or the crop will walk into the black wedge.
  // [MEASURED 2026-08-18, real 480x854 Kryfex clip, 64-bit DCT pHash, 8 frames]
  // Lever isolation — controls: self=0.00, unrelated clip=30.25:
  //     noise grain ........  0.00   (and 28x the file size)
  //     colour grade .......  3.00
  //     rotation (3deg) .... 10.75
  //     zoom + off-centre crop ... 19.75   <-- the ONLY lever that matters
  //     L3 framing + MAX grade + MAX rotation ... 20.25  (i.e. +0.50 over framing alone)
  //     minimal framing + MAX grade + MAX rotation ... 12.00
  // So appearance cannot buy distance: the framing displacement is the mechanism.
  // WHY: pHash is a 32x32 GRAYSCALE DCT. Downsampling averages grain away and
  // grayscale discards colour, so noise/saturation are invisible to it — but an
  // off-centre crop changes which pixels land in which cell, which survives.
  //
  // The old values (0.012/0.020) scored only 4.75 / 10.75 against the 30.25
  // unrelated-clip baseline — i.e. "would still match". These reach ~22.
  // Do NOT raise further without re-running the border-ring scan on a BRIGHT
  // clip: on dark footage that check is dominated by content, not wedges.
  const maxShift = T.maxShift;
  // Random SIGN but a substantial MAGNITUDE. `lerp(-1,1)*maxShift` could draw
  // near zero, which produced weak variants by luck — [MEASURED 2026-08-18] the
  // per-seed spread was 10.25-17.75 pHash distance purely from that. For a
  // variation tool every output must clear the bar, not just the average.
  const mag = () => (0.60 + rng() * 0.40) * (rng() < 0.5 ? -1 : 1);
  const shiftX = mag() * maxShift;
  const shiftY = mag() * maxShift;
  const shiftCost = 2 * Math.max(Math.abs(shiftX), Math.abs(shiftY));

  // Safety factor 1.2% -> 3.0% on 2026-08-18: DEFENCE-IN-DEPTH, not a bug fix.
  // The 1.2% was derived empirically at the old maxShift (0.020); maxShift is now
  // 0.048, so the constant it was tuned against no longer applies and a wider
  // margin is cheap insurance (~1.8% extra crop).
  //
  // ⚠️ READ THIS BEFORE "FIXING" WEDGES — I chased a phantom three times.
  // A bright-clip border scan reports 5 black pixels (value 0) on ~2 of 30
  // variants. Those are NOT rotation wedges. They are the `vignette` filter
  // below, which darkens the extreme corners by design (added 2026-08-04 as part
  // of the camera-realism layer). PROVEN by control: the identical 30 variants
  // with the vignette stripped score 0/30, with it 2/30. The dark pixels sit at
  // output (0,0),(1,0),(479,0) — output corners — even when the crop origin is
  // 53px inside the margin, which no rotation wedge could reach.
  // On real footage a vignette is a look, not a defect. Do not "fix" it.
  // Floor raised to match the new shift budget. The `needed + shiftCost` term
  // still governs and still guarantees wedge clearance — this only stops a low
  // random draw from wasting the displacement the shift is there to create.
  // Safety factor only matters when there IS a rotation wedge to clear. With
  // rotDeg == 0 the rotate filter is a no-op, so 0.5% (rounding) is plenty and
  // the quality tier keeps its framing instead of paying for a phantom margin.
  const safety = rotDeg === 0 ? 1.005 : 1.030;
  const zoom = Math.max(T.zoomFloor, needed + shiftCost) * safety;

  const sat = lerp(1 - T.satR, 1 + T.satR);
  const con = lerp(1 - T.conR, 1 + T.conR);
  const bri = lerp(-T.briR, T.briR);
  const gam = lerp(1 - T.gamR, 1 + T.gamR);
  // [MEASURED 2026-08-18] grain contributes EXACTLY 0.00 pHash distance while
  // inflating the file 28x (identical L3 variant: 45.5MB with, 1.6MB without —
  // smaller than the 7.4MB source). It is invisible to a 32x32 grayscale DCT.
  // Kept as a parameter so it can be re-enabled for a non-pHash reason, but the
  // filter is no longer emitted. Do not re-add it for "uniqueness" — it does nothing.
  const noise = 0;
  const vig = lerp(Math.PI / 9, Math.PI / 6);
  // The tier's speed jitter is drawn even when the fixed speed-up overrides it, so a
  // given seed still produces the same crop/colour/volume draws with the box on or off.
  const speedJitter = lerp(1 - T.speedR, 1 + T.speedR);
  // ⏩ Speed up 5% is OPT-IN (Mike, 2026-09-06), a sibling of the mirror toggle: a fixed
  // 1.05x playback (video via setpts, audio via atempo so pitch is preserved). It replaces
  // the tier's ±1.5–4% random jitter rather than stacking on it, so the result is exactly
  // 5% faster — not 5% plus a random amount.
  const speed = opts.speedUp ? 1.05 : speedJitter;

  // Even dimensions are required by h264.
  const even = (n) => { const v = Math.round(n); return v % 2 ? v + 1 : v; };
  const sw = even(W * zoom), sh = even(H * zoom);

  // Off-centre crop origin. The old clamp was [0, sw-W], which allowed the crop to
  // sit flush against the scaled frame's edge — where a rotation wedge would live.
  // No wedge was ever actually observed there (see the vignette note above), so
  // this is DEFENCE-IN-DEPTH rather than a fix: rotating an sw*sh frame by θ insets
  // its content from each edge by at most max(sw,sh)*sin|θ|, and clamping into that
  // region is a principled bound that self-adjusts with θ instead of relying on a
  // global multiplier tuned for one parameter set. +1px covers rounding.
  // Kept because maxShift is now 2.4x larger and the crop runs much closer to the
  // edge than when the original margins were validated.
  const wedge = Math.ceil(Math.max(sw, sh) * Math.sin(rad)) + 1;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  // If the margin is too tight to honour the inset on both sides, fall back to a
  // centred crop: losing shift costs some pHash distance, a wedge is a visible defect.
  const okX = (sw - W) >= 2 * wedge, okY = (sh - H) >= 2 * wedge;
  const cx = okX ? clamp(Math.round((sw - W) / 2 + shiftX * W), wedge, sw - W - wedge)
                 : Math.round((sw - W) / 2);
  const cy = okY ? clamp(Math.round((sh - H) / 2 + shiftY * H), wedge, sh - H - wedge)
                 : Math.round((sh - H) / 2);

  // ⭐ SPLIT AT THE RETIME (2026-09-16). A caller that wants to draw ON the picture — the
  // Trial Reel Lab's text-hook burn — must insert its filters BEFORE setpts: drawtext's
  // enable='between(t,…)' window is read off the timestamps of the frames reaching it, so
  // burning after a 1.05x setpts would slide the text off the seconds it was written for.
  // `vf` below is vfPre+vfPost joined, i.e. byte-identical to what every existing caller got.
  const vfPre = [
    `scale=${sw}:${sh}`,
    `rotate=${(rotDeg * Math.PI / 180).toFixed(6)}:ow=${sw}:oh=${sh}`,
    `crop=${W}:${H}:${cx}:${cy}`,
    // Mirror is OPT-IN only. It displaces more pixels than anything else here,
    // but it reverses on-screen text and logos, mirrors the influencer's face,
    // and moves every tattoo to the wrong arm — which for identity-consistent
    // personas (Tatthex, Axel) is a visible break, not a subtle tweak.
    ...(opts.flip ? ['hflip'] : []),
    `eq=saturation=${sat.toFixed(3)}:contrast=${con.toFixed(3)}:brightness=${bri.toFixed(3)}:gamma=${gam.toFixed(3)}`,
    `vignette=a=${vig.toFixed(4)}`,
  ];
  const vfPost = [`setpts=${(1 / speed).toFixed(5)}*PTS`];
  const vf = vfPre.concat(vfPost).join(',');

  // atempo is only valid in [0.5, 2.0]; our range is well inside it.
  const af = `atempo=${speed.toFixed(5)},volume=${lerp(0.97, 1.03).toFixed(3)}`;

  const shiftPx = `${Math.round(shiftX * W)},${Math.round(shiftY * H)}px`;
  return {
    vf, vfPre, vfPost, af,
    label: `zoom ${((zoom - 1) * 100).toFixed(1)}% · rot ${rotDeg.toFixed(2)}° · shift ${shiftPx}${opts.flip ? ' · mirrored' : ''}${opts.speedUp ? ' · +5% speed' : ''} · sat ${sat.toFixed(2)} · ${speed.toFixed(3)}x`,
    tier: tierName,
    params: {
      tier: tierName,
      zoom: +zoom.toFixed(4), rotDeg: +rotDeg.toFixed(3),
      cropX: cx, cropY: cy, shiftX: +shiftX.toFixed(4), shiftY: +shiftY.toFixed(4),
      flip: !!opts.flip, speedUp: !!opts.speedUp,
      sat: +sat.toFixed(3), con: +con.toFixed(3), bri: +bri.toFixed(3), gam: +gam.toFixed(3),
      noise, speed: +speed.toFixed(4),
    },
  };
}

// ─────────────────────────────────────────
// PERCEPTUAL HASH — does a variant still look like the original to a
// fingerprinting system?
//
// This is deliberately NOT SSIM. SSIM measures raw pixel difference, so after a
// crop and a colour grade it always reports a big change — a metric that can
// only ever say "it worked". A DCT perceptual hash is what near-duplicate
// systems actually compute, so its distance answers the question that matters:
// is this variant still going to be matched against the original?
//
// HONEST SCOPE: this is standard 64-bit pHash. It is the same FAMILY as Meta's
// PDQ (both DCT-based) but it is not PDQ, and the thresholds below are the
// common convention, not Meta's. Read it as a strong indicator, not a verdict.
// ─────────────────────────────────────────

const PHASH_N = 32;   // DCT input size
const PHASH_K = 8;    // low-frequency block kept

// cos((2x+1) * u * pi / 2N), precomputed once.
const DCT_COS = (() => {
  const t = [];
  for (let u = 0; u < PHASH_K; u++) {
    t[u] = new Float64Array(PHASH_N);
    for (let x = 0; x < PHASH_N; x++) {
      t[u][x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * PHASH_N));
    }
  }
  return t;
})();

/** 32x32 grayscale bytes -> 64-bit hash as a Buffer(8). */
function pHashFromGray(bytes) {
  // Separable 2D DCT-II, only the KxK low-frequency corner.
  const rows = [];
  for (let y = 0; y < PHASH_N; y++) {
    const r = new Float64Array(PHASH_K);
    for (let u = 0; u < PHASH_K; u++) {
      let s = 0;
      for (let x = 0; x < PHASH_N; x++) s += bytes[y * PHASH_N + x] * DCT_COS[u][x];
      r[u] = s;
    }
    rows.push(r);
  }
  const coeffs = new Float64Array(PHASH_K * PHASH_K);
  for (let u = 0; u < PHASH_K; u++) {
    for (let v = 0; v < PHASH_K; v++) {
      let s = 0;
      for (let y = 0; y < PHASH_N; y++) s += rows[y][v] * DCT_COS[u][y];
      coeffs[u * PHASH_K + v] = s;
    }
  }
  // Median over the block EXCLUDING the DC term — DC encodes overall
  // brightness, so including it makes the hash react to a brightness tweak,
  // which is exactly the kind of change a perceptual hash should ignore.
  const ac = Array.from(coeffs).slice(1).sort((a, b) => a - b);
  const median = (ac[Math.floor(ac.length / 2) - 1] + ac[Math.floor(ac.length / 2)]) / 2;

  const out = Buffer.alloc(8);
  for (let i = 0; i < 64; i++) {
    if (coeffs[i] > median) out[i >> 3] |= (1 << (7 - (i & 7)));
  }
  return out;
}

const POPCOUNT = (() => { const t = new Uint8Array(256); for (let i = 0; i < 256; i++) t[i] = (i & 1) + t[i >> 1]; return t; })();
function hamming(a, b) {
  let d = 0;
  for (let i = 0; i < 8; i++) d += POPCOUNT[a[i] ^ b[i]];
  return d;
}

function probeDuration(filePath) {
  return new Promise((resolve) => {
    ffmpeg.ffprobe(filePath, (err, meta) => resolve(err ? 0 : (meta?.format?.duration || 0)));
  });
}

/**
 * Sample `count` EVENLY SPACED frames as 32x32 gray and hash each.
 *
 * Sampling is duration-relative (fps = count/duration) rather than "the first N
 * frames" — otherwise every comparison would only ever look at the opening
 * moment. Because it is proportional, a variant with a slight speed change
 * still samples the same relative positions as the original, which is what
 * makes the two hash sequences comparable.
 *
 * Frames go to a temp file rather than a pipe: piping raw video introduces
 * flush-timing subtleties between ffmpeg's 'end' and the stream draining, and
 * this is not performance-critical.
 */
async function hashVideo(filePath, count) {
  const dur = await probeDuration(filePath);
  const rate = dur > 0.1 ? (count / dur) : 1;
  const rawPath = `${filePath}.gray`;

  await new Promise((resolve, reject) => {
    ffmpeg(filePath)
      .outputOptions([
        '-vf', `fps=${rate.toFixed(6)},scale=${PHASH_N}:${PHASH_N},format=gray`,
        '-frames:v', String(count),
        '-f', 'rawvideo', '-pix_fmt', 'gray',
      ])
      .output(rawPath)
      .on('end', resolve)
      .on('error', reject)
      .run();
  });

  const buf = fs.readFileSync(rawPath);
  try { fs.unlinkSync(rawPath); } catch (_) {}
  const size = PHASH_N * PHASH_N;
  const hashes = [];
  for (let i = 0; i + size <= buf.length; i += size) {
    hashes.push(pHashFromGray(buf.subarray(i, i + size)));
  }
  if (!hashes.length) throw new Error('No frames hashed');
  return hashes;
}

function verdictFor(distance) {
  // Conventional 64-bit pHash bands. Stated as guidance, not as Meta's rule.
  if (distance <= 10) return { verdict: 'would still match', detail: 'A dedup system would very likely treat this as the same video.' };
  if (distance <= 20) return { verdict: 'borderline', detail: 'Close enough that a match is plausible.' };
  return { verdict: 'likely distinct', detail: 'Far enough apart that a perceptual match is unlikely.' };
}

// POST /api/extract-frames  { videoUrl, count }
// Returns N evenly-spaced frames as base64 JPEGs so the Vercel side can run output QC on a
// finished video. Vercel has no ffmpeg, and all ffmpeg work lives here by convention.
// Deliberately returns base64 rather than hosting: the frames are consumed once, immediately,
// by a Claude vision call — hosting them would mean a second lifecycle to manage and clean up.
// POST /api/extract-audio  { videoUrl, maxSeconds }
// Pulls a clean mono MP3 out of a video so it can be used to CLONE a voice. Accepts an
// Instagram or TikTok link (reusing the same download paths as /api/clone) or a direct
// video URL. Returns base64 — the Vercel side re-hosts it to Blob, which is the only host
// /api/voice/clone will accept.
// Capped at 60s by default: voice cloning needs roughly 10-60s of clean speech, and an
// uncapped extract on a long video would balloon the response for no gain.
// POST /api/assemble-reel
//   { shots: [{url, type:'still'|'video', seconds}], audioUrl?, width?, height? }
// Cuts a finished reel out of the First Week shot list. A deliberate SIBLING of /api/stitch
// rather than an extension of it: stitch is a working feature (Sequence Clips) that caps at
// 6 clips, takes video only, keeps whole clips and strips audio with -an. Every one of those
// is wrong here, and making it polymorphic would risk the feature that already works.
// Stills become clips with a slow Ken Burns push, every shot is cut to its exact timecode,

// Burn a list of {text,start,end} cues onto a video. Shared by the reel assembler and the
// Whisper-driven caption endpoint, so the look and the escaping rules cannot drift apart.
// How the text is separated from the picture behind it.
// ⚠️ Both caption paths used to hard-code a heavy outline (borderw ~12-14% of the font size),
// which at ~34px draws a ~5px black line around every letter — Mike, 2026-09-02: "creates a thick
// black line around the captions, I don't like that". A soft drop shadow keeps the text readable
// over a bright frame without the outlined look, so it is the default. 'outline' restores the old
// heavy edge; 'none' is plain text and is only safe over consistently dark footage.
function captionEdgeArgs(fontSize, edge) {
  const e = String(edge || 'shadow').toLowerCase();
  if (e === 'none') return '';
  if (e === 'outline') return `:borderw=${Math.round(fontSize * 0.14)}:bordercolor=black@0.85`;
  const off = Math.max(1, Math.round(fontSize * 0.05));
  return `:shadowcolor=black@0.55:shadowx=${off}:shadowy=${off}`;
}

// WHERE the text sits. Extracted from burnCueList (2026-09-16) so the caption burn and the
// Trial Reel Lab's text-hook burn cannot drift apart. 'upper' was added for the Lab: a viral
// title overlay sits in the top third, above the subject's face — the three original values
// are byte-unchanged, so every First Week reel renders exactly as before.
function captionYExpr(position) {
  const pos = String(position || 'lower').toLowerCase();
  if (pos === 'upper')  return 'h*0.16';
  if (pos === 'middle') return '(h-text_h)/2';
  if (pos === 'bottom') return 'h-text_h-(h*0.14)';
  return 'h-text_h-(h*0.26)';
}

// ONE drawtext string, built in one place. textfile= (never text=) is what removes filter-string
// escaping — apostrophes, colons, % and backslashes — as a failure mode.
function drawtextCue({ file, fontPath, fontSize, color, edge, y, start, end }) {
  return `drawtext=fontfile='${fontPath}':textfile='${file}':expansion=none:fontsize=${fontSize}` +
         `:fontcolor=${color || 'white'}${captionEdgeArgs(fontSize, edge)}` +
         `:x=(w-text_w)/2:y=${y}:enable='between(t,${Number(start).toFixed(3)},${Number(end).toFixed(3)})'`;
}

// drawtext cannot wrap, so a long line is either shrunk until it fits (what burnCueList does —
// right for a 3-word caption) or BROKEN across lines (right for a title overlay, where shrinking
// a 9-word hook to fit one line would make it unreadable). Greedy fill, balanced-ish: the line
// count is chosen first so the lines come out near-equal instead of "eight words / one word".
function wrapHookText(text, maxCharsPerLine) {
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  const max = Math.max(8, Number(maxCharsPerLine) || 22);
  const total = words.join(' ').length;
  const lineCount = Math.max(1, Math.min(3, Math.ceil(total / max)));
  const target = Math.ceil(total / lineCount);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? cur + ' ' + w : w;
    if (!cur) { cur = next; continue; }
    // Break where the line lands CLOSEST to its share, not the first time it passes it —
    // plain "break when over target" put the whole remainder on the last line (measured:
    // "they said it was" / "impossible: here is the proof", 16 vs 29). `max` is the hard
    // width the chosen font allows and always breaks, whatever the balance says.
    const balanced = lines.length < lineCount - 1
      && next.length > target && (next.length - target) >= (target - cur.length);
    if (balanced || next.length > max) { lines.push(cur); cur = w; }
    else cur = next;
  }
  if (cur) lines.push(cur);
  return lines.join('\n');
}

// One drawtext per cue, each visible only in its own window. Text goes through a FILE
// (textfile=) not inline, which removes filter-string escaping — apostrophes, colons, %
// and backslashes — as a failure mode entirely.
async function burnCueList(inPath, outPath, cues, opts = {}) {
  const fontPath = captionFontPath(opts.font);
  const ratio = CAPTION_SIZES[String(opts.size || 'medium').toLowerCase()] || CAPTION_SIZES.medium;
  const dims = await probeDims(inPath);
  const safeW = dims.width || 1080, safeH = dims.height || 1920;

  const usable = cues
    .map(c => ({ text: String(c.text || '').trim(), start: Number(c.start), end: Number(c.end) }))
    .filter(c => c.text && Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start);
  if (!usable.length) return false;

  // drawtext cannot wrap, so the size is capped by the WIDEST cue. ~0.62em average advance is
  // close enough for these faces; without this the text ran off both edges (measured 2026-08-14).
  const widest = Math.max(...usable.map(c => c.text.length));
  const widthLimited = Math.floor((safeW * 0.92) / (widest * 0.62));
  let fontSize = Math.max(16, Math.min(Math.round(safeH * ratio), widthLimited));
  if (!Number.isFinite(fontSize) || fontSize < 12) fontSize = Math.round(safeH * ratio) || 34;

  // Reels captions sit low-centre by default so they clear the face and the UI chrome.
  const y = captionYExpr(opts.position);

  const filters = [`scale=${safeW}:${safeH}`, 'format=yuv420p'];
  usable.forEach((c, i) => {
    const f = path.join(path.dirname(outPath), `cue_${i}.txt`);
    fs.writeFileSync(f, c.text, 'utf8');
    filters.push(drawtextCue({ file: f, fontPath, fontSize, color: opts.color, edge: opts.edge, y, start: c.start, end: c.end }));
  });

  // ⚠️ MUST use the SYSTEM ffmpeg, never ffmpeg-static. The static build ships WITHOUT libfreetype,
  // so `drawtext` does not exist in it and every burn dies with the cryptic "Filter not found"
  // (exit code 8). That was fixed for the Whisper caption routes on 2026-08-14 and never applied
  // to THIS function — so First Week reel captions failed on every single build from the day the
  // feature shipped (08-28) until 2026-09-01, and the error was invisible because the response
  // never carried captionError. Same bug class, sibling function, one line apart in effect.
  if (!SYSTEM_FFMPEG) throw new Error('no system ffmpeg with drawtext available (ffmpeg-static has no libfreetype, so captions cannot be burned)');
  await new Promise((resolve, reject) => {
    const cmd = ffmpeg(inPath);
    cmd.setFfmpegPath(SYSTEM_FFMPEG);
    cmd
      .videoFilters(filters)
      .outputOptions(['-c:v libx264', '-crf', '18', '-preset veryfast', '-pix_fmt yuv420p', '-an', '-threads 1'])
      .output(outPath)
      .on('error', err => {
        console.error('[captions] ffmpeg failed. cues=%d size=%d dims=%dx%d font=%s',
          usable.length, fontSize, safeW, safeH, fontPath);
        console.error('[captions] chain:', filters.join(',').slice(0, 1200));
        reject(err);
      })
      .on('end', resolve).run();
  });
  return fs.existsSync(outPath);
}

async function probeDims(file) {
  return new Promise(resolve => {
    ffmpeg.ffprobe(file, (err, data) => {
      if (err) return resolve({ width: 0, height: 0 });
      const v = (data.streams || []).find(x => x.codec_type === 'video') || {};
      resolve({ width: Number(v.width) || 0, height: Number(v.height) || 0 });
    });
  });
}


// and the voiceover is muxed over the finished cut.
app.post('/api/assemble-reel', async (req, res) => {
  // Cap 80: a 30s every-beat Beat Edit at 128 BPM is ~64 cuts (was 40).
  const shots = Array.isArray(req.body?.shots) ? req.body.shots.filter(x => x && x.url).slice(0, 80) : [];
  const audioUrl = req.body?.audioUrl || '';
  // Beat Edit flags — all default OFF so the First Week reel caller's ffmpeg
  // command lines stay byte-identical.
  // strict: a failed shot fails the WHOLE request immediately. A silently
  //   skipped shot shifts every later cut off-beat, which is worse than an
  //   error — nobody should pay 3 minutes to learn the edit is garbage.
  // exactLen: segments are cut with -frames:v + tpad clone so a segment can
  //   NEVER come out short (a short segment desyncs everything after it; a
  //   <=300ms freeze inside a 0.5s cut is invisible). Also switches to a
  //   normalize-once-per-URL intermediate so 80 cuts from 5 clips don't decode
  //   the sources 80 times.
  // audioFadeOutSec: fade the soundtrack out over the last N seconds instead
  //   of the hard -shortest chop.
  const strict = req.body?.strict === true;
  const exactLen = req.body?.exactLen === true;
  const audioFadeOutSec = Math.max(0, Math.min(3, Number(req.body?.audioFadeOutSec) || 0));
  // The reel can open with silent shots (the cold open), so the voiceover must not start at 0:00
  // or every spoken noun lands on the wrong picture — "eleven followers" would play over the
  // bed shot instead of the profile screenshot, and the whole reel runs offset from there.
  const audioDelaySec = Math.max(0, Math.min(15, Number(req.body?.audioDelaySec) || 0));
  // audioStartSec: start the soundtrack this far IN, for a track whose music does not
  // begin at 0:00. The Beat Edit needs it because beat detection drops every beat before
  // the first two consecutive real onsets, so a song with a soft intro has nothing to cut
  // on for several seconds — measured on a real report: 66.3 BPM, first beat ~6.4s, so a
  // 10s edit spent 6.4s of it on one held shot. Distinct from audioDelaySec, which pushes
  // the audio LATER for a silent cold open; this pulls the music EARLIER by dropping its
  // intro. They compose: trim first, then delay.
  const audioStartSec = Math.max(0, Math.min(600, Number(req.body?.audioStartSec) || 0));
  // Captions come from the plan's OWN text and timecodes — already written, already timed, and
  // already chunked to <=3 words by the caller. No transcription step, so nothing to mis-hear.
  const cues = Array.isArray(req.body?.captions) ? req.body.captions.slice(0, 200) : [];
  const capStyle = req.body?.captionStyle || {};
  const outW = Math.max(2, Math.round((Number(req.body?.width) || 1080) / 2) * 2);
  const outH = Math.max(2, Math.round((Number(req.body?.height) || 1920) / 2) * 2);
  if (shots.length < 2) return res.status(400).json({ success: false, error: 'Need at least 2 shots to assemble.' });

  const token = `reel_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-'));
  const outputPath = path.join(os.tmpdir(), `tempvid_${token}.mp4`);
  try {
    const normPaths = [];
    // Beat edits reference the same source clip for many segments — download
    // each unique URL once. Failures are cached too, or a dead URL would eat
    // two 90s timeouts PER SHOT that references it.
    const dlCache = new Map();   // url -> local source path
    const dlFailed = new Map();  // url -> error message
    const normCache = new Map(); // url -> whole-clip normalized intermediate (exactLen mode)
    const encodeOpts = ['-r 24', '-c:v libx264', '-crf', '18', '-preset veryfast', '-pix_fmt yuv420p', '-an', '-threads 1'];
    for (let i = 0; i < shots.length; i++) {
      const sh = shots[i];
      const secs = Math.min(10, Math.max(0.3, Number(sh.seconds) || 1));
      // Which second of the source clip to use. Without this the reel always took the FIRST
      // `secs` of a 5s generation — usually the weakest part, because the model eases into the
      // motion. startAt lets the operator pick the good moment instead.
      const startAt = Math.max(0, Math.min(60, Number(sh.startAt) || 0));
      const outPath = path.join(tmpDir, `n${i}.mp4`);
      let srcPath = dlCache.get(sh.url);
      if (!srcPath) {
        if (dlFailed.has(sh.url)) {
          if (strict) return res.status(422).json({ success: false, error: `Shot ${i + 1} uses a clip that could not be downloaded — ${dlFailed.get(sh.url)}`, failedShot: i });
          continue;
        }
        srcPath = path.join(tmpDir, `src${i}`);
        let dlErr = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const dl = await axios.get(sh.url, { responseType: 'arraybuffer', timeout: 90000 });
            fs.writeFileSync(srcPath, Buffer.from(dl.data));
            dlErr = null; break;
          } catch (e) {
            dlErr = e;
            // Retry only what can heal — a 4xx (deleted/forbidden) won't.
            const st = e.response?.status;
            if (st && st >= 400 && st < 500) break;
            await new Promise(r => setTimeout(r, 800));
          }
        }
        if (dlErr) {
          const msg = String(dlErr.message || dlErr).slice(0, 120);
          dlFailed.set(sh.url, msg);
          console.warn(`[reel:${token}] shot ${i + 1} download failed: ${msg}`);
          if (strict) return res.status(422).json({ success: false, error: `Shot ${i + 1} could not be downloaded — ${msg}`, failedShot: i });
          continue;
        }
        dlCache.set(sh.url, srcPath);
      }
      const pad = `scale=${outW}:${outH}:force_original_aspect_ratio=decrease,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
      try {
        if (exactLen && sh.type === 'video') {
          // Normalize the WHOLE clip once per unique URL, then cut every
          // segment from the small intermediate — bounds the work at
          // O(unique clip durations + N cheap cuts) instead of decoding the
          // source once per segment, and incidentally removes the nonzero
          // start_time seek edge case some phone files have.
          let normSrc = normCache.get(sh.url);
          if (!normSrc) {
            normSrc = path.join(tmpDir, `full${i}.mp4`);
            await new Promise((resolve, reject) => {
              ffmpeg().input(srcPath).videoFilters(pad)
                .outputOptions(encodeOpts)
                .output(normSrc).on('end', resolve).on('error', reject).run();
            });
            normCache.set(sh.url, normSrc);
          }
          // -frames:v = the exact frame count (secs arrives quantized to the
          // 24fps grid), tpad clones the last frame forever so a clip that
          // runs out can never yield a SHORT segment — a short segment would
          // desync every later cut from the beat.
          const frames = Math.max(1, Math.round(secs * 24));
          await new Promise((resolve, reject) => {
            ffmpeg().input(normSrc).inputOptions(startAt > 0 ? ['-ss', String(startAt)] : [])
              .videoFilters('tpad=stop=-1:stop_mode=clone')
              .outputOptions([`-frames:v ${frames}`, ...encodeOpts])
              .output(outPath).on('end', resolve).on('error', reject).run();
          });
        } else {
          await new Promise((resolve, reject) => {
            const cmd = ffmpeg();
            if (sh.type === 'video') {
              // Take the FIRST `secs` of the generated clip — shots are cut to a timecode,
              // and a generated clip is 5s regardless of how long the cut needs to be.
              // -ss BEFORE the input is the fast, keyframe-accurate seek; -t after it bounds the
              // duration from that point.
              cmd.input(srcPath).inputOptions(startAt > 0 ? ['-ss', String(startAt)] : []).outputOptions([`-t ${secs}`]).videoFilters(pad);
            } else {
              // Ken Burns: a still with a slow push reads as filmed at a 1s cut. Zoom is
              // computed per shot so the push speed is constant regardless of duration.
              const frames = Math.max(2, Math.round(secs * 24));
              const zoom = `zoompan=z='min(zoom+0.0015,1.10)':d=${frames}:s=${outW}x${outH}:fps=24`;
              cmd.input(srcPath).inputOptions(['-loop 1']).outputOptions([`-t ${secs}`]).videoFilters(`${pad},${zoom}`);
            }
            cmd.outputOptions(encodeOpts)
               .output(outPath).on('end', resolve).on('error', reject).run();
          });
        }
        if (fs.existsSync(outPath)) normPaths.push(outPath);
        else if (strict) return res.status(422).json({ success: false, error: `Shot ${i + 1} produced no output.`, failedShot: i });
      } catch (e) {
        console.warn(`[reel:${token}] shot ${i + 1} normalise failed: ${e.message}`);
        if (strict) return res.status(422).json({ success: false, error: `Shot ${i + 1} failed to process — ${String(e.message || e).slice(0, 120)}`, failedShot: i });
      }
    }
    if (normPaths.length < 2) {
      return res.status(400).json({ success: false, error: 'Could not prepare enough shots — check the generated files.' });
    }

    const silentPath = path.join(tmpDir, 'silent.mp4');
    const listPath = path.join(tmpDir, 'list.txt');
    fs.writeFileSync(listPath, normPaths.map(f => `file '${f}'`).join('\n'));
    await new Promise((resolve, reject) => {
      ffmpeg().input(listPath).inputOptions(['-f concat', '-safe 0'])
        .outputOptions(['-c copy']).output(silentPath)
        .on('end', resolve).on('error', reject).run();
    });

    // Burn onto the silent picture, before the audio mux — drawtext needs a re-encode, and doing
    // it here keeps the mux on `-c:v copy` so the video is encoded exactly once either way.
    let pictPath = silentPath;
    let captionsBurned = false, captionError = '';
    if (cues.length) {
      try {
        const capPath = path.join(tmpDir, 'captioned.mp4');
        if (await burnCueList(silentPath, capPath, cues, capStyle)) { pictPath = capPath; captionsBurned = true; }
        else captionError = 'no usable cues';
      } catch (e) {
        // Fail OPEN: a caption problem must never cost the reel itself. But REPORT it — a silent
        // fail-open is indistinguishable from "captions are off", which is how a broken burn goes
        // unnoticed for weeks.
        captionError = String(e.message || e).slice(0, 200);
        console.warn(`[reel:${token}] captions failed, continuing without: ${captionError}`);
      }
    }

    if (audioUrl) {
      const aPath = path.join(tmpDir, 'vo.mp3');
      const dl = await axios.get(audioUrl, { responseType: 'arraybuffer', timeout: 90000 });
      fs.writeFileSync(aPath, Buffer.from(dl.data));
      // The picture's own length is the target both ways. MEASURED 2026-08-18 with real
      // ffmpeg: a bare `-shortest` cuts the reel down to a SHORT voiceover (a 2s VO on a 6s
      // picture produced a 2.02s file, silently dropping the closing shots), while a bare
      // `-af apad` HANGS forever on a stream-copied video because nothing ever ends the
      // infinite pad. `apad=whole_dur=<picture length>` is the form that works: it pads a
      // short VO with silence to exactly the picture's length, and -shortest still trims a
      // long VO at the last frame so it cannot end on a freeze. Do not drop whole_dur.
      const picSecs = await probeDuration(pictPath);
      await new Promise((resolve, reject) => {
        // -c:v copy: the picture is already correct, so muxing must never re-encode it.
        // atrim on the DECODED stream rather than an input-level `-ss`: sample-accurate on
        // a VBR mp3, and it keeps the whole chain in the one filter string that is already
        // measured. asetpts is not optional — without it the trimmed audio keeps its
        // original timestamps and lands audioStartSec late instead of at 0.
        const trim = audioStartSec > 0 ? `atrim=start=${audioStartSec.toFixed(3)},asetpts=PTS-STARTPTS,` : '';
        const delay = audioDelaySec > 0 ? `adelay=${Math.round(audioDelaySec * 1000)}:all=1,` : '';
        // Optional fade-out over the last audioFadeOutSec so a soundtrack longer than the
        // picture ends musically instead of the hard -shortest chop. After apad on purpose:
        // apad is a no-op when the audio outruns the picture, and the fade must sit at the
        // end of the PICTURE either way.
        const fadeSec = audioFadeOutSec > 0 && Number(picSecs) > 0 ? Math.min(audioFadeOutSec, Number(picSecs) / 2) : 0;
        const fade = fadeSec > 0 ? `,afade=t=out:st=${Math.max(0, Number(picSecs) - fadeSec).toFixed(3)}:d=${fadeSec.toFixed(3)}` : '';
        const pad = trim + delay + (Number(picSecs) > 0 ? `apad=whole_dur=${Number(picSecs).toFixed(3)}` : 'apad=whole_dur=600') + fade;
        ffmpeg().input(pictPath).input(aPath)
          .outputOptions(['-c:v copy', '-c:a aac', '-b:a 192k', '-map 0:v:0', '-map 1:a:0', '-af', pad, '-shortest'])
          .output(outputPath).on('end', resolve).on('error', reject).run();
      });
    } else {
      // pictPath, not silentPath — a reel with no voiceover must still keep its captions.
      fs.copyFileSync(pictPath, outputPath);
    }

    const seconds = await probeDuration(outputPath);
    tempVideos.set(token, { filePath: outputPath, createdAt: Date.now() });
    const publicUrl = `${req.protocol}://${req.get('host')}/api/temp-video/${token}`;
    console.log(`[reel:${token}] assembled ${normPaths.length}/${shots.length} shots, ${seconds}s at ${outW}x${outH}`);
    // ⚠️ captionsBurned / captionError were COMPUTED (see the burn block above) and never returned
    // — so a burn that silently did nothing was indistinguishable from captions being switched off,
    // which is exactly how First Week captions went unnoticed. The 2026-08-25 fix removed these two
    // fields from /api/temp-video (where they were an out-of-scope ReferenceError) but never added
    // them to THIS response, which is the one that owns them. Found 2026-09-01.
    res.json({ success: true, videoUrl: publicUrl, token, shotCount: normPaths.length,
               requested: shots.length, seconds, width: outW, height: outH, hasAudio: !!audioUrl,
               audioDelaySec, captionsRequested: cues.length, captionsBurned, captionError });
  } catch (err) {
    console.error(`[reel:${token}] error:`, err.message);
    res.status(500).json({ success: false, error: String(err.message || err).slice(0, 200) });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// BEAT DETECTION (Beat Edit) — pure JS on mono Float32 PCM, zero dependencies.
// Written for strong-beat music (hardcore / hip-hop / electronic). Pipeline:
// two-band log-compressed frame energy (low band <150Hz weighted 2x — kicks
// dominate, hi-hats must not) -> novelty (positive first difference, moving-
// average normalised WITH a global-mean floor in the denominator, or near-
// silence amplifies its own noise) -> tempo by scoring a fractional-lag comb
// over 60-200 BPM (sub-frame resolution, no integer-lag quantisation) ->
// best phase -> beats tracked PREDICTIVELY from the last snapped beat
// (next = lastSnapped + lag, snap +-3 frames) so snapping corrects drift and
// survives real tracks' ~1% tempo wobble. Autocorrelation is inherently
// ambiguous DOWNWARD (every integer multiple of the true period aligns
// perfectly), so the truth is the FASTEST strong candidate, with extra
// confidence required to leave the 90-180 window.
// Validated 2026-08-28 against a synthetic harness (kick+hat+noise tracks at
// 70-190 BPM, silent intros, +-1% tempo ramps, 3dB SNR) and a real tech house
// mix: precision 90-100%, median beat error 5-9ms. Do not "simplify" the
// normalisation floor or the consecutive-snap intro trim — each closed a
// measured failure.
const BEAT_HOP = 512;
const BEAT_WIN = 1024;

function beatNovelty(pcm, sr) {
  const nFrames = Math.max(0, Math.floor((pcm.length - BEAT_WIN) / BEAT_HOP) + 1);
  if (nFrames < 8) return null;
  // One-pole low-pass at ~150Hz over the whole signal (kick band).
  const a = 1 - Math.exp((-2 * Math.PI * 150) / sr);
  const low = new Float32Array(pcm.length);
  let y = 0;
  for (let i = 0; i < pcm.length; i++) { y += a * (pcm[i] - y); low[i] = y; }

  const logAll = new Float32Array(nFrames);
  const logLow = new Float32Array(nFrames);
  for (let n = 0; n < nFrames; n++) {
    const s = n * BEAT_HOP;
    let eA = 0, eL = 0;
    for (let i = s; i < s + BEAT_WIN; i++) { eA += pcm[i] * pcm[i]; eL += low[i] * low[i]; }
    logAll[n] = Math.log(1 + 1000 * eA);
    logLow[n] = Math.log(1 + 1000 * eL);
  }
  const nov = new Float32Array(nFrames);
  for (let n = 1; n < nFrames; n++) {
    nov[n] = 2 * Math.max(0, logLow[n] - logLow[n - 1]) + Math.max(0, logAll[n] - logAll[n - 1]);
  }
  let gSum = 0;
  for (let n = 0; n < nFrames; n++) gSum += nov[n];
  const gMean = gSum / nFrames;
  const half = Math.round((0.5 * sr) / BEAT_HOP);
  const out = new Float32Array(nFrames);
  let acc = 0;
  const win = 2 * half + 1;
  for (let n = 0; n < Math.min(nFrames, win); n++) acc += nov[n];
  for (let n = 0; n < nFrames; n++) {
    if (n - half - 1 >= 0) acc -= nov[n - half - 1];
    if (n + half < nFrames && n + half >= win) acc += nov[n + half];
    const lo = Math.max(0, n - half), hi = Math.min(nFrames - 1, n + half);
    let mean;
    if (lo === n - half && hi === n + half) mean = acc / win;
    else { let s2 = 0; for (let i = lo; i <= hi; i++) s2 += nov[i]; mean = s2 / (hi - lo + 1); }
    out[n] = nov[n] / (mean + 0.25 * gMean + 1e-6);
  }
  // Loudness envelope (for section-aware cut pacing): the same log energy,
  // smoothed over ~1s and normalised to 0..1 by its 95th percentile so one
  // transient cannot flatten the whole curve. This is what tells the planner
  // "this is the quiet intro" vs "this is the drop".
  const eHalf = Math.round((0.5 * sr) / BEAT_HOP);
  const energy = new Float32Array(nFrames);
  for (let n = 0; n < nFrames; n++) {
    const lo = Math.max(0, n - eHalf), hi = Math.min(nFrames - 1, n + eHalf);
    let s = 0;
    for (let i = lo; i <= hi; i++) s += logAll[i];
    energy[n] = s / (hi - lo + 1);
  }
  const sorted = Array.from(energy).sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)] || 1;
  for (let n = 0; n < nFrames; n++) energy[n] = Math.max(0, Math.min(1, energy[n] / (p95 || 1)));
  return { nov: out, energy };
}

// Linear-interpolated read of the novelty curve at a fractional frame index.
function novAt(nov, t) {
  if (t < 0 || t > nov.length - 1) return 0;
  const i = Math.floor(t), f = t - i;
  return i + 1 < nov.length ? nov[i] * (1 - f) + nov[i + 1] * f : nov[i];
}

// Fractional-lag autocorrelation of the novelty at one candidate beat period,
// measured only from `from` onward (so a quiet intro cannot pollute it).
function periodScore(nov, period, from) {
  let s = 0, c = 0;
  const nMax = nov.length - Math.ceil(period) - 1;
  for (let n = Math.max(0, from | 0); n < nMax; n++) { s += nov[n] * novAt(nov, n + period); c++; }
  return c > 0 ? s / c : 0;
}

// First frame where the track is actually PLAYING — defined by TRANSIENTS, not
// loudness. MEASURED 2026-08-28: a track with an ambient/noise intro has the
// same loudness in the intro as it does BETWEEN kicks once the beat starts
// (RMS median 0.293 vs 0.307) — only the peaks differ (0.33 vs 1.16). So a
// loudness threshold cannot find the downbeat entry, and an energy-based
// version of this function measurably did nothing. A novelty bar can: the
// first real hit is the first frame clearing 60% of the track's peak novelty.
// Why it matters: estimating tempo and phase across an intro mis-phased a
// 5s-intro track in 6 of 12 seeded runs (precision as low as 56%), and a
// 10s intro failed 12/12. Do not swap this back to energy.
// ⚠️ The bar is a PERCENTILE, not the max, and the anchor is capped to the
// first quarter of the track. Both are load-bearing: keying off the max let a
// single loud noise transient raise the bar so high that the anchor landed deep
// into the track, leaving the phase search too few samples — that regressed a
// 3dB-SNR case from 96% to 0% precision (a clean half-beat offbeat lock).
function musicStartFrame(nov, novPeak) {
  // Bar is 60% of the track's PEAK novelty — a percentile bar was measured too
  // low (noise clears it, and both intro cases regressed straight back to
  // 40-56% precision). The positional cap is the separate guard: without it a
  // single loud transient late in a noisy track anchored the analysis deep into
  // the file, starving the phase search and flipping a 3dB case to a half-beat
  // offbeat lock (96% -> 0%). Music that has not started in the first quarter
  // is treated as starting at 0.
  const bar = 0.6 * novPeak;
  const cap = Math.floor(nov.length * 0.25);
  for (let n = 0; n < cap; n++) if (nov[n] >= bar) return n;
  return 0;
}

// Returns { beats, bpm, strengths, energy } on success, or { reason, stats } on
// failure. ⚠️ It must ALWAYS say WHY: this returned a bare null for three very
// different causes (unreadable audio, flat/silent novelty, no stable pulse) and
// the route reported all three as "no clear beats", which sent a real
// investigation chasing the tempo logic when the track was fine. Never collapse
// these back into one message.
function detectBeats(pcm, sr) {
  const secs = pcm.length / sr;
  const nv = beatNovelty(pcm, sr);
  if (!nv) return { reason: 'audio_too_short', stats: { seconds: +secs.toFixed(2) } };
  const nov = nv.nov, energyCurve = nv.energy;
  const fps = sr / BEAT_HOP;
  const nFrames = nov.length;

  // Reject silence / DC: novelty must have real structure.
  let novPeak = 0, novSum = 0;
  for (let n = 0; n < nFrames; n++) { if (nov[n] > novPeak) novPeak = nov[n]; novSum += nov[n]; }
  let peakAbs = 0;
  for (let i = 0; i < pcm.length; i++) { const a = pcm[i] < 0 ? -pcm[i] : pcm[i]; if (a > peakAbs) peakAbs = a; }
  const stats = { seconds: +secs.toFixed(2), novPeak: +novPeak.toFixed(2),
                  novMean: +(novSum / nFrames).toFixed(3), peakAmplitude: +peakAbs.toFixed(4) };
  if (peakAbs < 0.001) return { reason: 'silent_audio', stats };
  if (novPeak < 1.5 || novSum < nFrames * 0.05) return { reason: 'no_structure', stats };

  // Anchor tempo + phase to where the music actually starts.
  const startFrame = musicStartFrame(nov, novPeak);
  const scores = [];
  const scoreOfBpm = (bpm) => periodScore(nov, (fps * 60) / bpm, startFrame);
  let sMax = -1;
  for (let bpm = 60; bpm <= 200; bpm += 0.25) {
    const s = scoreOfBpm(bpm);
    scores.push([bpm, s]);
    if (s > sMax) sMax = s;
  }
  // Local maxima within 15% of the best score are tempo candidates; prefer the
  // FASTEST (sub-harmonics score as high as the truth), but leaving the 90-180
  // window needs >=95% of the best in-window candidate's score.
  const cands = [];
  for (let i = 1; i < scores.length - 1; i++) {
    const [b, s] = scores[i];
    if (s >= 0.85 * sMax && s >= scores[i - 1][1] && s >= scores[i + 1][1]) {
      if (!cands.length || b - cands[cands.length - 1][0] > 3) cands.push([b, s]);
      else if (s > cands[cands.length - 1][1]) cands[cands.length - 1] = [b, s];
    }
  }
  if (!cands.length) cands.push(scores.reduce((a, c) => (c[1] > a[1] ? c : a)));
  const inWin = cands.filter(([b]) => b >= 90 && b <= 180);
  let bpm = 0;
  for (let i = cands.length - 1; i >= 0; i--) {
    const [b, s] = cands[i];
    const ok = (b >= 90 && b <= 180) || !inWin.length || s >= 0.95 * Math.max(...inWin.map(x => x[1]));
    if (ok) { bpm = b; break; }
  }
  if (!bpm) bpm = cands[cands.length - 1][0];
  const lag = (fps * 60) / bpm;

  // Phase: search [0, lag) in quarter-frame steps, triangular +-1 frame kernel.
  let bestPhase = startFrame, bestPhaseScore = -1;
  for (let p = 0; p < lag; p += 0.25) {
    let s = 0;
    for (let t = startFrame + p; t < nFrames - 1; t += lag) {
      s += 0.5 * novAt(nov, t - 1) + novAt(nov, t) + 0.5 * novAt(nov, t + 1);
    }
    if (s > bestPhaseScore) { bestPhaseScore = s; bestPhase = startFrame + p; }
  }

  // Predictive tracking; quiet passages keep the predicted position (coast).
  const SNAP = 3;
  // Energy windows start rising ~1.4 frames BEFORE the true onset — measured
  // as a consistent -32ms bias in the harness, corrected here.
  const ONSET_OFFSET = 1.4;
  const trackGrid = (snapFloor) => {
    const out = [];
    let t = bestPhase;
    while (t < nFrames - 1) {
      let biIdx = Math.round(t), biVal = -1;
      const lo = Math.max(0, Math.round(t) - SNAP), hi = Math.min(nFrames - 1, Math.round(t) + SNAP);
      for (let i = lo; i <= hi; i++) { if (nov[i] > biVal) { biVal = nov[i]; biIdx = i; } }
      const didSnap = biVal >= snapFloor;
      const snapped = didSnap ? biIdx : t;
      const fi = Math.max(0, Math.min(nFrames - 1, Math.round(snapped)));
      out.push({
        t: (snapped + ONSET_OFFSET) * BEAT_HOP / sr,
        snapped: didSnap,
        // How hard THIS beat hits (0..1) — used to find the downbeat when cutting
        // every 2nd/4th beat, and to drive "strong beats only" pacing.
        s: Math.max(0, Math.min(1, nov[fi] / (novPeak || 1))),
        // How loud this part of the TRACK is (0..1) — drives section-aware pacing.
        e: energyCurve[fi],
      });
      t = snapped + lag;
    }
    return out;
  };

  // ⚠️ Keep the snap bar STRICT. A percentile bar was tried and measurably
  // broke the noisy-intro case: a 10s noise lead-in cleared the lower bar,
  // "snapped" twice in a row and defeated the intro trim (precision 100% -> 48%).
  // Noise failing to snap CONSISTENTLY is exactly what makes this rule work.
  // Dense-percussion tracks that barely snap are handled by degrading below,
  // not by lowering this bar.
  const snapFloor = 0.35 * novPeak / 2;
  const raw = trackGrid(snapFloor);
  // Drop everything before the first TWO CONSECUTIVE snapped beats — beats
  // "detected" over a quiet intro are noise-snaps or grid extrapolation.
  let firstReal = -1;
  for (let i = 0; i < raw.length - 1; i++) {
    if (raw[i].snapped && raw[i + 1].snapped) { firstReal = i; break; }
  }
  let keep = firstReal < 0 ? [] : raw.slice(firstReal);
  // ⚠️ Degrade, do not fail. The intro-trim above is a REFINEMENT, and turning
  // it into a hard gate is what made a perfectly good 30s track return "no
  // beats": dense/irregular onsets never produced two consecutive confident
  // snaps, so a usable tempo grid was thrown away entirely. The phase search
  // already starts at the music, so the untrimmed grid is a reasonable edit —
  // far better than nothing. Only give up when there is no real grid at all.
  if (keep.length < 4 && raw.length >= 8) keep = raw;
  if (keep.length < 4) {
    const snapped = raw.filter(b => b.snapped).length;
    return { reason: 'no_stable_pulse',
             stats: { ...stats, bpmGuess: Math.round(bpm * 10) / 10, gridBeats: raw.length,
                      snappedBeats: snapped, snapFloor: +snapFloor.toFixed(2), kept: keep.length } };
  }

  // Refine pass: now that the intro is decided, nudge each kept beat onto the
  // nearest real onset using a LOWER bar than the trim used. The two bars do
  // different jobs and must stay separate — the strict bar is what stops a
  // noise intro faking a pulse (a blanket lower bar dropped a noisy-intro case
  // from 100% to 48% precision), while the trim decision is already made by the
  // time we get here, so refinement is safe. MEASURED in the harness: median
  // distance from a beat to a real onset 56.1ms -> 36.4ms on a real
  // tech-house track, with the intro trim and all synthetic cases unchanged.
  // Bounded to +-2 frames (~46ms) so it can only nudge, never re-time the grid.
  {
    const nz = Array.from(nov).filter(v => v > 0).sort((a, b) => a - b);
    const refineBar = nz.length ? nz[Math.floor(nz.length * 0.85)] : 0;
    if (refineBar > 0 && refineBar < snapFloor) {
      const R = 2;
      for (const b of keep) {
        const c = Math.round((b.t * sr / BEAT_HOP) - ONSET_OFFSET);
        let bi = -1, bv = refineBar;
        for (let i = Math.max(0, c - R); i <= Math.min(nFrames - 1, c + R); i++) {
          if (nov[i] > bv) { bv = nov[i]; bi = i; }
        }
        if (bi >= 0) {
          b.t = (bi + ONSET_OFFSET) * BEAT_HOP / sr;
          b.s = Math.max(0, Math.min(1, nov[bi] / (novPeak || 1)));
          b.e = energyCurve[bi];
        }
      }
      keep.sort((a, b) => a.t - b.t);
    }
  }
  return {
    bpm: Math.round(bpm * 10) / 10,
    beats: keep.map(b => b.t),
    strengths: keep.map(b => Math.round(b.s * 1000) / 1000),
    energy: keep.map(b => Math.round(b.e * 1000) / 1000),
  };
}

// Motion curve for ONE clip — the "which moment of this clip" signal.
// 16x16 gray at 8fps -> mean absolute frame-to-frame difference, normalised by
// the clip's own 95th percentile. Deliberately the same shape as hashVideo
// (temp file, never a pipe — see the rationale above it). No AI, ~1s per clip.
async function clipMotionCurve(filePath, maxSeconds) {
  const dur = await probeDuration(filePath);
  const rawPath = `${filePath}.mgray`;
  const FPS = 8, N = 16;
  await new Promise((resolve, reject) => {
    ffmpeg(filePath)
      .outputOptions(['-vf', `fps=${FPS},scale=${N}:${N},format=gray`, '-t', String(maxSeconds),
                      '-f', 'rawvideo', '-pix_fmt', 'gray'])
      .output(rawPath).on('end', resolve).on('error', reject).run();
  });
  const buf = fs.readFileSync(rawPath);
  try { fs.unlinkSync(rawPath); } catch (_) {}
  const size = N * N;
  const nF = Math.floor(buf.length / size);
  if (nF < 3) return null;
  const motion = new Array(nF).fill(0);
  for (let i = 1; i < nF; i++) {
    let s = 0;
    for (let p = 0; p < size; p++) s += Math.abs(buf[i * size + p] - buf[(i - 1) * size + p]);
    motion[i] = s / size;
  }
  motion[0] = motion[1];
  const sorted = [...motion].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)] || 1;
  return { dur, fps: FPS, motion: motion.map(m => Math.round(Math.min(1, m / (p95 || 1)) * 1000) / 1000) };
}

// POST /api/clip-motion  { clipUrls: [...], maxSeconds }
// Returns a per-clip motion curve so the cut planner can pick WHICH MOMENT of a
// clip to use instead of walking a blind cursor — the thing every comparable
// tool does (GoPro Quik, Beatleap, BeatSync-Engine) and v1 did not.
// Per-clip failures are non-fatal: a null curve makes the planner fall back to
// the cursor for that clip, so one dead URL can never block an edit.
app.post('/api/clip-motion', async (req, res) => {
  const urls = Array.isArray(req.body?.clipUrls) ? req.body.clipUrls.filter(u => /^https?:\/\//i.test(u)).slice(0, 12) : [];
  const maxSeconds = Math.min(120, Math.max(2, parseInt(req.body?.maxSeconds) || 60));
  if (!urls.length) return res.status(400).json({ success: false, error: 'Missing clipUrls' });
  const token = `motion_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-'));
  try {
    const clips = [];
    for (let i = 0; i < urls.length; i++) {
      try {
        const p = path.join(tmpDir, `c${i}`);
        const dl = await axios.get(urls[i], { responseType: 'arraybuffer', timeout: 90000, maxContentLength: 320 * 1024 * 1024 });
        fs.writeFileSync(p, Buffer.from(dl.data));
        const curve = await clipMotionCurve(p, maxSeconds);
        clips.push(curve ? { url: urls[i], ...curve } : { url: urls[i], error: 'too short to analyse' });
        try { fs.unlinkSync(p); } catch (_) {}
      } catch (e) {
        console.warn(`[motion:${token}] clip ${i + 1} failed: ${e.message}`);
        clips.push({ url: urls[i], error: String(e.message || e).slice(0, 120) });
      }
    }
    console.log(`[motion:${token}] analysed ${clips.filter(c => c.motion).length}/${urls.length} clips`);
    res.json({ success: true, clips });
  } catch (err) {
    console.error(`[motion:${token}] error:`, err.message);
    res.status(500).json({ success: false, error: String(err.message || err).slice(0, 200) });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

// POST /api/beat-detect  { audioUrl, maxSeconds }
// Analyses a soundtrack for the Beat Edit feature: returns the BPM and the
// beat timestamps (seconds) of the first `maxSeconds`, plus the full track
// length. Decode goes to a TEMP FILE, never a pipe (same rationale as
// hashVideo above). Pure ffmpeg + JS — no per-run cost, no new deps.
app.post('/api/beat-detect', async (req, res) => {
  const audioUrl = req.body?.audioUrl || '';
  const maxSeconds = Math.min(120, Math.max(10, parseInt(req.body?.maxSeconds) || 90));
  if (!/^https?:\/\//i.test(audioUrl)) return res.status(400).json({ success: false, error: 'Missing or invalid audioUrl' });

  const token = `beat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beat-'));
  try {
    const inputPath = path.join(tmpDir, 'in.audio');
    const dl = await axios.get(audioUrl, { responseType: 'arraybuffer', timeout: 90000, maxContentLength: 80 * 1024 * 1024 });
    fs.writeFileSync(inputPath, Buffer.from(dl.data));
    if (!fs.existsSync(inputPath) || fs.statSync(inputPath).size < 1000) {
      return res.status(400).json({ success: false, error: 'Audio file was empty or could not be downloaded' });
    }
    const rawPath = path.join(tmpDir, 'a.f32');
    await new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .outputOptions(['-vn', '-ac', '1', '-ar', '22050', '-t', String(maxSeconds), '-f', 'f32le'])
        .output(rawPath).on('end', resolve).on('error', reject).run();
    });
    const buf = fs.readFileSync(rawPath);
    const pcm = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
    // ffmpeg can exit 0 having written nothing usable (wrong/partial container,
    // a file with no real audio stream). That is NOT "no beats" — reporting it
    // as such is what made a decode problem look like a detection problem.
    if (pcm.length < 22050) {
      console.error(`[beat:${token}] decode produced ${pcm.length} samples from ${fs.statSync(inputPath).size}B`);
      return res.status(422).json({ success: false, error: 'Could not read any audio from that file — try exporting it as a normal MP3.' });
    }
    const result = detectBeats(pcm, 22050);
    if (result.reason) {
      console.error(`[beat:${token}] ${result.reason} ${JSON.stringify(result.stats)}`);
      const msg = {
        audio_too_short: 'That clip is too short to find a beat in — use at least a few seconds of audio.',
        silent_audio: 'That file decoded to silence — check it plays, and try exporting it as a normal MP3.',
        no_structure: 'No clear beats found in this track — try a song with a stronger beat.',
        no_stable_pulse: 'Found the audio but could not lock onto a steady pulse — try a track with a steadier beat, or a different section of it.',
      }[result.reason] || 'No clear beats found in this track.';
      return res.status(422).json({ success: false, error: msg, reason: result.reason, stats: result.stats });
    }
    const audioSeconds = await probeDuration(inputPath);
    console.log(`[beat:${token}] ${result.bpm} BPM, ${result.beats.length} beats in ${(pcm.length / 22050).toFixed(1)}s analysed (track ${audioSeconds}s)`);
    res.json({ success: true, bpm: result.bpm, beats: result.beats.map(b => Math.round(b * 1000) / 1000),
               strengths: result.strengths, energy: result.energy,
               audioSeconds, analysedSeconds: pcm.length / 22050 });
  } catch (err) {
    console.error(`[beat:${token}] error:`, err.message);
    res.status(500).json({ success: false, error: String(err.message || err).slice(0, 200) });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

app.post('/api/extract-audio', async (req, res) => {
  const { videoUrl } = req.body || {};
  const maxSeconds = Math.min(120, Math.max(5, parseInt(req.body?.maxSeconds) || 60));
  if (!videoUrl) return res.status(400).json({ success: false, error: 'Missing videoUrl' });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-'));
  const inputPath = path.join(tmpDir, 'in.mp4');
  const outPath = path.join(tmpDir, 'out.mp3');
  try {
    const igCanon = igCanonicalUrl(videoUrl);
    const isInstagram = !!igCanon;
    const isTikTok = /tiktok\.com\/@[^/]+\/video\/|tiktok\.com\/t\//.test(videoUrl);

    if (isInstagram) {
      const igA = await downloadInstagramViaApify(igCanon, inputPath);
      // 🔇 2.99.0: a picture-only last-resort file has nothing to extract — say so instead of a raw ffmpeg 500 (reviewer).
      if (igA && igA.silent) return res.status(400).json({ success: false, reason: 'restricted_page', error: 'Instagram only let us fetch this video without its sound right now, so there is no voice to take from it. Try again in a little while.' });
    } else if (isTikTok) {
      await downloadTikTok(videoUrl, inputPath, async () => {
        execSync(`yt-dlp -f "best[ext=mp4]/best" -o "${inputPath}" "${videoUrl}"`, { stdio: 'pipe', timeout: 180000 });
      });
    } else {
      const dl = await axios.get(videoUrl, { responseType: 'arraybuffer', timeout: 180000, maxContentLength: 300 * 1024 * 1024 });
      fs.writeFileSync(inputPath, Buffer.from(dl.data));
    }
    if (!fs.existsSync(inputPath) || fs.statSync(inputPath).size < 1000) {
      return res.status(400).json({ success: false, error: 'Could not download that video — the post may be private, or the link may have expired.' });
    }

    await new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .outputOptions(['-vn', '-ac', '1', '-ar', '44100', '-b:a', '192k', '-t', String(maxSeconds)])
        .audioCodec('libmp3lame')
        .output(outPath)
        .on('end', resolve)
        .on('error', reject)
        .run();
    });
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 2000) {
      return res.status(400).json({ success: false, error: 'That video has no usable audio track.' });
    }
    const seconds = await probeDuration(outPath);
    res.json({ success: true, seconds, b64: fs.readFileSync(outPath).toString('base64') });
  } catch (err) {
    console.error('[extract-audio] error', err.message);
    res.status(500).json({ success: false, error: String(err.message || err).slice(0, 200) });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

app.post('/api/extract-frames', async (req, res) => {
  const { videoUrl } = req.body || {};
  const count = Math.min(5, Math.max(1, parseInt(req.body?.count) || 3));
  // Optional exact timestamps (max 16) — the Studio's day-storyline writer asks for the frame at
  // the MIDPOINT of each shot's window in the cut reel, so Claude describes the picture that is
  // genuinely on screen for that shot rather than an evenly-spaced sample that may straddle a cut.
  const wantStamps = Array.isArray(req.body?.timestamps)
    ? req.body.timestamps.map(Number).filter(n => Number.isFinite(n) && n >= 0).slice(0, 16) : null;
  if (!videoUrl) return res.status(400).json({ success: false, error: 'Missing videoUrl' });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frames-'));
  const inputPath = path.join(tmpDir, 'in.mp4');
  try {
    const dl = await axios.get(videoUrl, { responseType: 'arraybuffer', timeout: 120000, maxContentLength: 200 * 1024 * 1024 });
    fs.writeFileSync(inputPath, Buffer.from(dl.data));

    const dur = await probeDuration(inputPath);
    // Sample strictly INSIDE the clip: the first and last frames of a first-frame-anchored
    // video are the least informative (frame 1 is the anchor we already checked).
    const stamps = [];
    if (wantStamps && wantStamps.length) {
      // clamp inside the clip — a stamp past the end yields no frame at all
      const lim = dur > 0.2 ? dur - 0.05 : 1;
      wantStamps.forEach(t => stamps.push(Math.max(0.05, Math.min(lim, t))));
    } else {
      for (let i = 0; i < count; i++) {
        const frac = (i + 1) / (count + 1);
        stamps.push(Math.max(0.05, (dur > 0.2 ? dur : 1) * frac));
      }
    }

    const frames = [];
    for (let i = 0; i < stamps.length; i++) {
      const outPath = path.join(tmpDir, `f${i}.jpg`);
      try {
        await new Promise((resolve, reject) => {
          ffmpeg(inputPath)
            .seekInput(stamps[i].toFixed(3))
            // `full`: the untouched frame size at near-lossless JPEG — the Ad Spy Video Ads remake edits
            // these frames into keyframes, so a 512 px copy would degrade the reference (2026-10-12).
            .outputOptions(req.body?.full ? ['-frames:v', '1', '-q:v', '2'] : ['-frames:v', '1', '-vf', 'scale=512:-2', '-q:v', '4'])
            .output(outPath)
            .on('end', resolve)
            .on('error', reject)
            .run();
        });
        if (fs.existsSync(outPath)) {
          frames.push({ ts: Number(stamps[i].toFixed(2)), b64: fs.readFileSync(outPath).toString('base64') });
        }
      } catch (e) {
        console.warn('[extract-frames] frame ' + i + ' failed: ' + e.message);
      }
    }
    if (!frames.length) return res.status(500).json({ success: false, error: 'Could not extract any frames' });
    res.json({ success: true, duration: dur, frames });
  } catch (err) {
    console.error('[extract-frames] error', err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

app.post('/api/phash-compare', async (req, res) => {
  const { videoUrl, compareUrls, frames } = req.body || {};
  if (!videoUrl || !Array.isArray(compareUrls) || !compareUrls.length) {
    return res.status(400).json({ success: false, error: 'Need videoUrl and a non-empty compareUrls array' });
  }
  const n = Math.max(3, Math.min(12, parseInt(frames, 10) || 6));
  const urls = compareUrls.slice(0, 10);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phash-'));

  try {
    const grab = async (u, name) => {
      const p = path.join(tmpDir, name);
      const r = await axios.get(u, { responseType: 'arraybuffer', timeout: 120000 });
      fs.writeFileSync(p, Buffer.from(r.data));
      return p;
    };

    const baseHashes = await hashVideo(await grab(videoUrl, 'base.mp4'), n);

    const results = [];
    for (let i = 0; i < urls.length; i++) {
      try {
        const h = await hashVideo(await grab(urls[i], `cmp${i}.mp4`), n);
        const pairs = Math.min(baseHashes.length, h.length);
        if (!pairs) throw new Error('No comparable frames');
        let total = 0, max = 0;
        for (let f = 0; f < pairs; f++) {
          const d = hamming(baseHashes[f], h[f]);
          total += d; if (d > max) max = d;
        }
        const avg = total / pairs;
        results.push({ index: i + 1, url: urls[i], framesCompared: pairs,
          avgDistance: +avg.toFixed(2), maxDistance: max, ...verdictFor(avg) });
      } catch (e) {
        results.push({ index: i + 1, url: urls[i], error: e.message });
      }
    }
    res.json({ success: true, frames: n, bits: 64, baseFrames: baseHashes.length, results });
  } catch (err) {
    console.error('[phash] error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

app.post('/api/variants', async (req, res) => {
  const { videoUrl, count, seed, intensity, flip, speedUp } = req.body || {};
  if (!videoUrl) return res.status(400).json({ success: false, error: 'Missing videoUrl' });
  const n = Math.max(1, Math.min(VARIANT_MAX, parseInt(count, 10) || 3));
  const runSeed = String(seed || Date.now());

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'variants-'));
  const inputPath = path.join(tmpDir, 'input.mp4');

  try {
    const dl = await axios.get(videoUrl, { responseType: 'arraybuffer', timeout: 120000 });
    fs.writeFileSync(inputPath, Buffer.from(dl.data));
    const { width, height } = await getVideoDimensions(inputPath);
    if (!width || !height) throw new Error('Could not read video dimensions');

    const out = [];
    for (let i = 0; i < n; i++) {
      const v = buildVariant(variantRng(runSeed, i), width, height, intensity, { flip: !!flip, speedUp: !!speedUp });
      const token = `var_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const outPath = path.join(os.tmpdir(), `tempvid_${token}.mp4`);

      await new Promise((resolve, reject) => {
        const cmd = ffmpeg(inputPath)
          .outputOptions([
            '-vf', v.vf,
            '-af', v.af,
            // CRF 18 = visually transparent for this purpose. A re-encode is
            // unavoidable here (changing pixels is the whole point), so the
            // job is to make the loss negligible rather than pretend it away.
            '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '128k',
            '-fflags', '+bitexact',
          ]);
        cmd.output(outPath).on('end', resolve).on('error', reject).run();
      });

      if (!fs.existsSync(outPath)) throw new Error(`Variant ${i + 1} produced no file`);
      tempVideos.set(token, { filePath: outPath, createdAt: Date.now() });
      out.push({
        index: i + 1,
        variantId: `${runSeed}-${i + 1}`,
        url: `${req.protocol}://${req.get('host')}/api/temp-video/${token}`,
        label: v.label,
        params: v.params,
        bytes: fs.statSync(outPath).size,
      });
      console.log(`[variants:${runSeed}] ${i + 1}/${n} ${v.label}`);
    }

    res.json({ success: true, seed: runSeed, count: out.length, dimensions: { width, height }, variants: out });
  } catch (err) {
    // An AggregateError (connect failure) has an EMPTY message — name the code so the log and the user see something.
    const message = err.response?.data?.error?.message || err.message || err.code || err.errors?.[0]?.code || 'Variant generation failed';
    console.error(`[variants:${runSeed}] error:`, message, err.code || '', err.response?.status || '');
    res.status(500).json({ success: false, error: message });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

// ─────────────────────────────────────────
// TEXT-HOOK A/B — one video, N burned-in on-screen hooks.
//
// The Trial Reel Lab's other modes change the PICTURE (a spoof re-encode, a new opening clip,
// a new background). This one changes only the words on top of it, which is the cheapest
// high-leverage variable on a reel: same proven body, different text hook, and a win is
// attributable to the text because nothing else moved.
//
// Deliberately NOT an extension of /api/variants: that route makes N mechanically different
// copies of ONE video from a seed, this one makes N differently-WORDED copies, and the count
// is the number of hooks, not a number. It reuses buildVariant so a text variant can carry the
// spoof displacement too — which it should, because N copies differing only in a few hundred
// text pixels are still near-duplicates to a perceptual hash.
//
// ⚠️ ONE ffmpeg pass, not two. Burning and then spoofing would re-encode twice for no reason;
// the drawtext is spliced into the variant chain instead (before setpts — see buildVariant).
// ⚠️ Audio is KEPT here, unlike burnCueList's -an. First Week reels are silent by design and
// mux their voiceover afterwards; a Trial Reel copy that lost its sound would be unpostable.
// ─────────────────────────────────────────

const HOOK_TEXT_MAX = 10;        // same ceiling as VARIANT_MAX — a bigger A/B than that is not a test
const HOOK_DEFAULT_SEC = 2.5;    // a title overlay is the first beat; 2.5s reads without rushing

// ONE ffprobe for everything this route needs. The file already has probeDims (dimensions),
// hasAudioStream (audio) and getVideoDimensions (dimensions again, throwing) — calling three of
// them would run three probes over the same downloaded file to answer one question each.
async function probeMedia(file) {
  return new Promise(resolve => {
    ffmpeg.ffprobe(file, (err, data) => {
      if (err) return resolve({ width: 0, height: 0, duration: 0, hasAudio: false });
      const streams = data.streams || [];
      const v = streams.find(x => x.codec_type === 'video') || {};
      resolve({
        width: Number(v.width) || 0,
        height: Number(v.height) || 0,
        duration: Number(data.format && data.format.duration) || 0,
        hasAudio: streams.some(x => x.codec_type === 'audio'),
      });
    });
  });
}

app.post('/api/text-hooks', async (req, res) => {
  const { videoUrl, seed, intensity, flip, speedUp } = req.body || {};
  const style = req.body?.style || {};
  const hooks = (Array.isArray(req.body?.hooks) ? req.body.hooks : [])
    .map(h => (typeof h === 'string' ? { text: h } : (h || {})))
    .map(h => ({ text: String(h.text || '').trim(), start: Number(h.start), end: Number(h.end) }))
    .filter(h => h.text)
    .slice(0, HOOK_TEXT_MAX);
  if (!videoUrl) return res.status(400).json({ success: false, error: 'Missing videoUrl' });
  if (!hooks.length) return res.status(400).json({ success: false, error: 'No hook text to burn' });
  // Fail LOUDLY on the one environment fault that makes every burn silently impossible — the
  // static ffmpeg build ships without libfreetype, so drawtext simply does not exist in it.
  if (!SYSTEM_FFMPEG) return res.status(500).json({ success: false, error: 'no system ffmpeg with drawtext available (captions cannot be burned)' });

  const runSeed = String(seed || Date.now());
  const tier = intensity ? resolveTier(intensity) : null;   // '' / undefined = burn only, no spoof
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'texthook-'));
  const inputPath = path.join(tmpDir, 'input.mp4');

  try {
    const dl = await axios.get(videoUrl, { responseType: 'arraybuffer', timeout: 120000 });
    fs.writeFileSync(inputPath, Buffer.from(dl.data));
    const { width: W, height: H, duration, hasAudio } = await probeMedia(inputPath);
    if (!W || !H) throw new Error('Could not read video dimensions');

    const fontPath = captionFontPath(style.font);
    const ratio = CAPTION_SIZES[String(style.size || 'xlarge').toLowerCase()] || CAPTION_SIZES.xlarge;
    // Wrap to the width the REQUESTED size allows, then shrink only if a line still overruns.
    // Wrapping first is what keeps a 9-word hook legible: shrinking it to one line would take
    // the font under half the chosen size. 0.62em is the average advance used by burnCueList.
    const nominal = Math.max(16, Math.round(H * ratio));
    const maxChars = Math.max(10, Math.floor((W * 0.90) / (nominal * 0.62)));

    const out = [];
    for (let i = 0; i < hooks.length; i++) {
      const h = hooks[i];
      const start = Number.isFinite(h.start) && h.start >= 0 ? h.start : 0;
      const end = Number.isFinite(h.end) && h.end > start
        ? h.end
        : (duration ? Math.min(duration, start + HOOK_DEFAULT_SEC) : start + HOOK_DEFAULT_SEC);
      const lines = wrapHookText(h.text, maxChars).split('\n');
      const longest = Math.max(...lines.map(l => l.length));
      const widthLimited = Math.floor((W * 0.92) / (longest * 0.62));
      let fontSize = Math.max(16, Math.min(nominal, widthLimited));
      if (!Number.isFinite(fontSize) || fontSize < 12) fontSize = nominal;

      // ⭐ ONE drawtext PER LINE, not one for the whole block. A single drawtext centres the
      // BLOCK and left-aligns the lines inside it (measured 2026-09-16 on a real render: a
      // 2-line hook came out ragged-right with both lines flush left) — ffmpeg's own
      // text_align exists but only on newer builds, and the burn must not depend on the
      // container's ffmpeg version. Placing each line puts x=(w-text_w)/2 on every line, so
      // every line is centred on its own width.
      // The y offsets are NUMBERS here, not the h-relative expressions burnCueList uses: those
      // are written for one line and there is no way to express "this line, of N" in them.
      const lineH = Math.round(fontSize * 1.28);
      const blockH = lineH * lines.length;
      const posName = String(style.position || 'upper').toLowerCase();
      const top = posName === 'middle' ? Math.round((H - blockH) / 2)
                : posName === 'bottom' ? Math.round(H - H * 0.14 - blockH)
                : posName === 'lower'  ? Math.round(H - H * 0.26 - blockH)
                : Math.round(H * 0.16);
      const draws = lines.map((line, k) => {
        const textFile = path.join(tmpDir, `hook_${i}_${k}.txt`);
        fs.writeFileSync(textFile, line, 'utf8');
        return drawtextCue({ file: textFile, fontPath, fontSize, color: style.color, edge: style.edge,
                             y: String(Math.max(0, top + k * lineH)), start, end });
      });

      const v = tier ? buildVariant(variantRng(runSeed, i), W, H, tier, { flip: !!flip, speedUp: !!speedUp }) : null;
      const vf = v ? [...v.vfPre, ...draws, ...v.vfPost] : [`scale=${W}:${H}`, 'format=yuv420p', ...draws];

      const token = `txt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const outPath = path.join(os.tmpdir(), `tempvid_${token}.mp4`);
      await new Promise((resolve, reject) => {
        const cmd = ffmpeg(inputPath);
        cmd.setFfmpegPath(SYSTEM_FFMPEG);   // drawtext lives only in the system build
        const opts = ['-vf', vf.join(','), '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'];
        // Keep the sound. With a spoof tier the audio is retimed with the picture (atempo),
        // so it has to be re-encoded; without one it is copied untouched.
        if (!hasAudio) opts.push('-an');
        else if (v) opts.push('-af', v.af, '-c:a', 'aac', '-b:a', '128k');
        else opts.push('-c:a', 'copy');
        cmd.outputOptions(opts).output(outPath)
          .on('error', err => {
            console.error('[texthook] ffmpeg failed. chain:', vf.join(',').slice(0, 1200));
            reject(err);
          })
          .on('end', resolve).run();
      });
      if (!fs.existsSync(outPath)) throw new Error(`Hook ${i + 1} produced no file`);
      tempVideos.set(token, { filePath: outPath, createdAt: Date.now() });
      out.push({
        index: i + 1,
        text: h.text,
        lines,
        fontSize,
        start: +start.toFixed(2),
        end: +end.toFixed(2),
        url: `${req.protocol}://${req.get('host')}/api/temp-video/${token}`,
        label: v ? v.label : 'text only · no re-framing',
        params: v ? v.params : null,
        bytes: fs.statSync(outPath).size,
      });
      console.log(`[texthook:${runSeed}] ${i + 1}/${hooks.length} "${h.text.slice(0, 40)}"`);
    }

    res.json({ success: true, seed: runSeed, count: out.length, dimensions: { width: W, height: H }, hasAudio, tier, variants: out });
  } catch (err) {
    const message = err.response?.data?.error?.message || err.message;
    console.error(`[texthook:${runSeed}] error:`, message);
    res.status(500).json({ success: false, error: message });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

// ─────────────────────────────────────────
// START
// ─────────────────────────────────────────

// 🧪 RECREATE v2 (2026-10-04) — a separate analysis route next to /api/clone. It shares ONLY the
// download helpers and hookmotion.py with v1 (injected here, never copied); v1 is untouched.
// PRD: docs/prds/RECREATE-V2-PRD.md in the InfluencerFounder docs folder.
require('./v2/cloneV2').mount(app, {
  downloadInstagramViaApify, igCanonicalUrl, downloadTikTok, detectBeats, tempVideos, cleanOldTempVideos, PYTHON, runRecorded, geminiShotLog,
  ffmpegBin: SYSTEM_FFMPEG || process.env.FFMPEG_BIN || ffmpegStatic,
  hookMotionScript: path.join(__dirname, 'hookmotion.py'),
});

// 📁 Assets library compute (the tool's Ad Spy → Assets): scene clips, frames, Whisper, loudness.
require('./assetMedia').mount(app);

app.listen(PORT, () => {
  console.log(`InfluencerFounder Video Analyser running on port ${PORT}`);
});

module.exports = app;

// 🧪 Gemini shot log (owner test B, 2026-10-04) — see shotLogMode in cloneHandler.
const GEMINI_SHOTLOG_PROMPT = `You are logging a short vertical social video for a director who will recreate it shot for shot with a different lead person. Watch the whole video, including the sound.

Return JSON only:
{"cuts":[seconds of every hard cut, to 0.1 s],
 "mainPerson":"one line: who the video is about (the person the camera follows) — describe only clothing and position, never face, hair, beard, skin or age",
 "otherPeople":[{"id":"P1","look":"short physical description","firstSeen":0}],
 "timeline":[{"start":0,"end":0,"who":"MAIN or P1/P2…","action":"what the body does, in plain words","camera":"what the lens does: fixed / pans left / follows / pushes in / pulls back / walks around …","where":"where in the location this happens"}]}

Rules: times to 0.1 s, read from the video's own clock. A new timeline row whenever the action OR the camera changes. Cover 0 s to the end with no gaps. Only what is visible or audible — never guess. If the camera moves with the person, say so in that row.`;
async function geminiShotLog(videoPath, { timeoutMs = 120000 } = {}) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { ok: false, error: 'no GEMINI_API_KEY' };
  const size = fs.statSync(videoPath).size;
  if (size > 18 * 1024 * 1024) return { ok: false, error: `file ${Math.round(size / 1048576)} MB > 18 MB inline limit` };
  const model = process.env.GEMINI_SHOTLOG_MODEL || 'gemini-3.1-pro-preview';
  const t0 = Date.now();
  const r = await axios.post(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    contents: [{ parts: [
      { inline_data: { mime_type: 'video/mp4', data: fs.readFileSync(videoPath).toString('base64') }, video_metadata: { fps: 8 } },
      { text: GEMINI_SHOTLOG_PROMPT },
    ] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
  }, { headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, timeout: timeoutMs, validateStatus: () => true });
  if (r.status !== 200) return { ok: false, error: `gemini ${r.status}: ${String(r.data?.error?.message || '').slice(0, 160)}` };
  const parts = r.data?.candidates?.[0]?.content?.parts || [];
  const txt = parts.filter(p => p && typeof p.text === 'string' && !p.thought).map(p => p.text).join('').trim();
  let log; try { log = JSON.parse(txt); } catch (_) { return { ok: false, error: 'gemini returned no JSON' }; }
  if (!log || !Array.isArray(log.timeline) || !log.timeline.length) return { ok: false, error: 'gemini log had no timeline' };
  return { ok: true, model, secs: Math.round((Date.now() - t0) / 100) / 10, usage: r.data?.usageMetadata || null, log };
}
