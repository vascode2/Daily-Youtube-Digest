#!/usr/bin/env node
/**
 * collect.js — Fetch recent YouTube videos using yt-dlp
 * Usage: node scripts/collect.js [--days N] [--date YYYY-MM-DD] [--from YYYY-MM-DD --to YYYY-MM-DD]
 *   --days 1  (default) → yesterday only → tmp/raw-YYYY-MM-DD.json
 *   --days 7            → last 7 days   → tmp/raw-YYYY-MM-DD_to_YYYY-MM-DD.json
 */

import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

// Args
const argv = process.argv.slice(2);
const daysIdx = argv.indexOf('--days');
const days = daysIdx >= 0 ? Math.max(1, parseInt(argv[daysIdx + 1], 10) || 1) : 1;
const maxPerChannelIdx = argv.indexOf('--max-per-channel');
// Default cap = 3 in multi-channel mode. Keeps the daily Gemini call count
// predictable and well under the free-tier per-minute quota. Pass
// --max-per-channel 0 to disable, or any N to override.
const maxPerChannel = maxPerChannelIdx >= 0
  ? Math.max(0, parseInt(argv[maxPerChannelIdx + 1], 10) || 0)
  : 3;
const channelIdx = argv.indexOf('--channel');
const singleChannel = channelIdx >= 0 ? argv[channelIdx + 1] : null;
const limitIdx = argv.indexOf('--limit');
const limit = limitIdx >= 0 ? Math.max(1, parseInt(argv[limitIdx + 1], 10) || 10) : 10;
const dateIdx = argv.indexOf('--date');
const dateArg = dateIdx >= 0 ? argv[dateIdx + 1] : null;
const fromIdx = argv.indexOf('--from');
const toIdx = argv.indexOf('--to');
const fromArg = fromIdx >= 0 ? argv[fromIdx + 1] : null;
const toArg = toIdx >= 0 ? argv[toIdx + 1] : null;

// Date range. Default = UTC, but DIGEST_TIMEZONE env var can shift the
// reference timezone (e.g. "Asia/Seoul", "America/New_York", or numeric "+09:00", "-05:00").
// "Yesterday" is computed in this timezone.
const tzOffsetMs = parseTimezoneOffset(process.env.DIGEST_TIMEZONE);
const nowAdjusted = new Date(Date.now() + tzOffsetMs);
let endDate = new Date(nowAdjusted);
endDate.setUTCDate(endDate.getUTCDate() - 1);
let startDate = new Date(endDate);
startDate.setUTCDate(startDate.getUTCDate() - (days - 1));

if (!singleChannel && dateArg) {
  assertIsoDate(dateArg, '--date');
  startDate = new Date(`${dateArg}T00:00:00Z`);
  endDate = new Date(`${dateArg}T00:00:00Z`);
}

if (!singleChannel && fromArg && toArg) {
  assertIsoDate(fromArg, '--from');
  assertIsoDate(toArg, '--to');
  startDate = new Date(`${fromArg}T00:00:00Z`);
  endDate = new Date(`${toArg}T00:00:00Z`);
  if (startDate > endDate) {
    console.error('❌ --from must be earlier than or equal to --to');
    process.exit(1);
  }
}

const endStr = endDate.toISOString().split('T')[0];
const startStr = startDate.toISOString().split('T')[0];
const key = startStr === endStr ? endStr : `${startStr}_to_${endStr}`;

function parseTimezoneOffset(tz) {
  if (!tz) return 0; // UTC default
  // Numeric: "+09:00", "-05:00", "+9", "-5"
  const numMatch = String(tz).match(/^([+-])(\d{1,2})(?::?(\d{2}))?$/);
  if (numMatch) {
    const sign = numMatch[1] === '-' ? -1 : 1;
    const h = parseInt(numMatch[2], 10);
    const m = parseInt(numMatch[3] || '0', 10);
    return sign * (h * 60 + m) * 60 * 1000;
  }
  // Named timezone via Intl
  try {
    const d = new Date();
    const local = new Date(d.toLocaleString('en-US', { timeZone: tz }));
    const utc = new Date(d.toLocaleString('en-US', { timeZone: 'UTC' }));
    return local.getTime() - utc.getTime();
  } catch {
    console.warn(`Unknown DIGEST_TIMEZONE "${tz}", falling back to UTC`);
    return 0;
  }
}

function assertIsoDate(dateValue, flagName) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
    console.error(`❌ ${flagName} must be YYYY-MM-DD format`);
    process.exit(1);
  }
}

const channelsFile = path.join(ROOT, 'config', 'channels.txt');
const keywordsFile = path.join(ROOT, 'config', 'keywords.txt');
const tmpDir = path.join(ROOT, 'tmp');

// Single-channel mode: ignore date range, fetch last N videos from one handle
let mode = 'multi';
let channelKey = null;
if (singleChannel) {
  mode = 'channel';
  const sanitized = singleChannel.replace(/^@/, '').replace(/[^A-Za-z0-9가-힣_-]/g, '');
  channelKey = `channel-${sanitized}-${endStr}`;
}
const outputFile = path.join(tmpDir, `raw-${mode === 'channel' ? channelKey : key}.json`);

fs.mkdirSync(tmpDir, { recursive: true });

// If YOUTUBE_COOKIES_B64 is set (from GitHub Secret in CI), decode to a temp file
// so yt-dlp can use authenticated cookies and bypass anonymous-access restrictions.
let cookiesFile = null;
if (process.env.YOUTUBE_COOKIES_B64) {
  cookiesFile = path.join(tmpDir, 'cookies.txt');
  fs.writeFileSync(cookiesFile, Buffer.from(process.env.YOUTUBE_COOKIES_B64, 'base64'));
  console.log(`🍪 Using YouTube cookies from env (${fs.statSync(cookiesFile).size} bytes)`);

  // Cookie-expiry check: Netscape format columns are
  //   domain  flag  path  secure  expiration  name  value
  // Warn loudly if the most-recently-expiring auth cookie is < 7 days away.
  try {
    const cookieText = fs.readFileSync(cookiesFile, 'utf8');
    const nowSec = Math.floor(Date.now() / 1000);
    const authNames = new Set(['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', '__Secure-1PSID', '__Secure-3PSID']);
    let maxAuthExpiry = 0;
    for (const line of cookieText.split('\n')) {
      if (!line || line.startsWith('#')) continue;
      const parts = line.split('\t');
      if (parts.length < 7) continue;
      const expiry = parseInt(parts[4], 10);
      const name = parts[5];
      if (!Number.isFinite(expiry) || expiry === 0) continue;
      if (authNames.has(name)) maxAuthExpiry = Math.max(maxAuthExpiry, expiry);
    }
    if (maxAuthExpiry > 0) {
      const daysLeft = Math.floor((maxAuthExpiry - nowSec) / 86400);
      if (maxAuthExpiry < nowSec) {
        console.error(`❌ COOKIE EXPIRED — YouTube auth cookies in YOUTUBE_COOKIES_B64 expired ${Math.abs(daysLeft)} day(s) ago. Refresh per README step 7.`);
        process.exit(2); // distinct exit code so CI can flag this clearly
      } else if (daysLeft <= 7) {
        console.warn(`⚠️  COOKIE EXPIRES SOON — auth cookies expire in ${daysLeft} day(s). Refresh per README step 7 before they break the daily run.`);
      } else {
        console.log(`   cookies valid for ~${daysLeft} more day(s)`);
      }
    }
  } catch (err) {
    console.warn(`   (cookie expiry check skipped: ${err.message})`);
  }
}
const cookieArgs = cookiesFile ? ['--cookies', cookiesFile] : [];

// Channels list: from --channel arg (single) or channels.txt (multi)
const channels = mode === 'channel'
  ? [singleChannel]
  : fs.readFileSync(channelsFile, 'utf8')
      .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));

const keywords = mode === 'channel'
  ? []  // no keyword filter in single-channel mode
  : (fs.existsSync(keywordsFile)
    ? fs.readFileSync(keywordsFile, 'utf8')
        .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))
    : []);

if (mode === 'channel') {
  console.log(`🎯 Channel mode: ${singleChannel}, last ${limit} videos (no date filter)`);
} else {
  console.log(`📅 Range: ${startStr} → ${endStr} (${days} day${days > 1 ? 's' : ''})`);
  console.log(`🌐 Timezone: ${process.env.DIGEST_TIMEZONE || 'UTC (default)'}`);
}
console.log(`📺 Channels: ${channels.length}`);
console.log(`🔑 Keywords: ${keywords.length > 0 ? keywords.join(', ') : 'none (all videos)'}\n`);

const ytdlpCheck = spawnSync('yt-dlp', ['--version'], { encoding: 'utf8' });
if (ytdlpCheck.error || ytdlpCheck.status !== 0) {
  console.error('❌ yt-dlp not found in PATH. Install: https://github.com/yt-dlp/yt-dlp/releases');
  process.exit(1);
}

const startStrYtdlp = startStr.replace(/-/g, '');
const endStrYtdlp = endStr.replace(/-/g, '');

// A channel's video tab lists newest-first, so reaching a date months back means
// walking every upload since then. Size the scan from the target date's age;
// daily runs stay at 10-35 entries, a backfill for an old date goes deeper.
const scanAgeDays = Math.max(0, Math.ceil((Date.now() - endDate.getTime()) / 86400000));
const PLAYLIST_END = mode === 'channel'
  ? limit
  : scanAgeDays > 7
    ? Math.min(400, Math.ceil(scanAgeDays * 1.5) + 20)
    : Math.max(10, days * 5);

// Concurrency: how many channels to fetch in parallel.
// Default 5 keeps us under YouTube's per-IP burst limit while cutting wall-time ~5x.
const concurrencyIdx = argv.indexOf('--concurrency');
const concurrency = Math.max(1, Math.min(
  10,
  concurrencyIdx >= 0 ? parseInt(argv[concurrencyIdx + 1], 10) || 5 :
    parseInt(process.env.DIGEST_CONCURRENCY || '', 10) || 5
));
// Daily/weekly runs stay sequential: a handful of entries per channel is fast
// enough, and it keeps the request burst low. Deep backfills need real
// parallelism to finish at all, so they use the configured concurrency.
const effectiveConcurrency = scanAgeDays > 7 ? concurrency : 1;
console.log(`⚙️  Concurrency: ${effectiveConcurrency} channel${effectiveConcurrency > 1 ? 's' : ''} in parallel\n`);

// Non-blocking yt-dlp run. spawnSync blocks the event loop, which silently
// serialized the whole pool — the concurrency above only works with this.
function runYtdlp(args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: -1, stdout, stderr: `${stderr}\n${err.message}`.trim(), timedOut });
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, timedOut });
    });
  });
}

// Per-channel fetch — pure function, safe to run in parallel.
async function fetchChannel(channel) {
  const handle = channel.startsWith('@') ? channel : `@${channel}`;
  const url = `https://www.youtube.com/${handle}/videos`;
  const out = [];
  const log = [];
  const push = (msg) => log.push(msg);

  push(`Fetching ${handle}...`);

  const listResult = await runYtdlp([
    ...cookieArgs,
    '--dump-json',
    '--skip-download',
    '--ignore-no-formats-error',
    '--extractor-args', 'youtube:player_client=default,web,android,ios',
    '--playlist-end', String(PLAYLIST_END),
    '--ignore-errors',
    '--no-warnings',
    url
  ], Math.max(180000, PLAYLIST_END * 2500));

  if (listResult.timedOut) {
    push(`  ⚠️  yt-dlp hit the ${Math.round(Math.max(180000, PLAYLIST_END * 2500) / 1000)}s timeout; using partial output`);
  }

  if (listResult.status !== 0 && !listResult.stdout) {
    const stderr = (listResult.stderr || '').split('\n').filter(Boolean).slice(0, 3).join(' | ');
    push(`  ❌ yt-dlp failed: ${stderr.slice(0, 400)}`);
    return { handle, videos: out, log };
  }
  if (listResult.stderr && listResult.stderr.length > 0) {
    const errLines = listResult.stderr.split('\n').filter(l => l.trim() && !l.includes('WARNING')).slice(0, 2).join(' | ');
    if (errLines) push(`  ⚠️  yt-dlp stderr: ${errLines.slice(0, 300)}`);
  }

  const videos = listResult.stdout.split('\n').filter(Boolean).map(l => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);

  if (videos.length === 0) {
    push(`  ⏭️  No videos in metadata response`);
    return { handle, videos: out, log };
  }
  push(`  → Got ${videos.length} videos with full metadata`);
  if (videos[0]) push(`     newest upload_date: ${videos[0].upload_date} (target: ${startStrYtdlp}..${endStrYtdlp})`);

  let matched = 0;
  let savedThisChannel = 0;
  const skipped = []; // videos that matched the date range but were dropped because the cap was reached

  for (const video of videos) {
    const videoId = video.id;
    const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;

    const uploadDate = video.upload_date;
    if (!uploadDate) continue;
    if (mode !== 'channel') {
      if (uploadDate < startStrYtdlp) break;
      if (uploadDate > endStrYtdlp) continue;
    }

    matched++;

    if (keywords.length > 0) {
      const titleLower = (video.title || '').toLowerCase();
      const descLower = (video.description || '').toLowerCase();
      const ok = keywords.some(kw =>
        titleLower.includes(kw.toLowerCase()) || descLower.includes(kw.toLowerCase())
      );
      if (!ok) {
        push(`  ⏭️  Skipped (no keyword): ${video.title}`);
        continue;
      }
    }

    // Cap check happens AFTER date+keyword filters so the skipped list only
    // contains videos that would otherwise have been summarized.
    const cap = mode === 'channel' ? limit : maxPerChannel;
    if (cap > 0 && savedThisChannel >= cap) {
      skipped.push({ videoId, title: video.title || 'Untitled' });
      push(`  ↪️  Over cap (${cap}): ${video.title}`);
      continue;
    }

    let transcript = '';
    let transcriptSegments = [];
    let hasTranscript = false;
    let transcriptSource = 'description';

    // Primary path: the playlist --dump-json already carries direct caption
    // URLs (YouTube timedtext API) in `subtitles` / `automatic_captions`, plus
    // the original spoken `language`. Fetching those URLs directly avoids a
    // second yt-dlp call per video — the main source of HTTP 429 rate-limiting —
    // and lets us prefer the ORIGINAL language so the transcript is a real
    // transcription, not a machine-translation of it.
    const candidates = buildCaptionCandidates(video);
    for (const cand of candidates) {
      const vtt = await fetchWithRetry(cand.url);
      if (!vtt) continue;
      const segs = parseVTTSegments(vtt);
      if (segs.length < 3) continue;
      transcriptSegments = segs;
      transcript = segs.map(s => s.text).join(' ').replace(/\s+/g, ' ').trim();
      if (transcript.length > 100) {
        hasTranscript = true;
        transcriptSource = `${cand.kind}:${cand.lang}`;
        break;
      }
    }

    // Fallback: if direct fetch produced nothing (missing/expired URLs, odd
    // formats), let yt-dlp resolve subtitles itself — original language first,
    // manual + auto, with retries/backoff to ride out transient rate-limits.
    if (!hasTranscript) {
      const fb = fetchSubsViaYtdlp(videoUrl, videoId, video.language);
      if (fb.segments.length >= 3) {
        transcriptSegments = fb.segments;
        transcript = fb.text;
        hasTranscript = fb.text.length > 100;
        if (hasTranscript) transcriptSource = `ytdlp:${fb.lang}`;
      }
    }

    const uploadDateStr = `${uploadDate.slice(0,4)}-${uploadDate.slice(4,6)}-${uploadDate.slice(6,8)}`;

    out.push({
      channel: handle,
      channelName: video.channel || video.uploader || handle,
      videoId,
      title: video.title || 'Untitled',
      language: video.language || '',
      views: video.view_count || 0,
      uploadDate: uploadDateStr,
      duration: video.duration || 0,
      transcript: transcript || video.description || '',
      transcriptSegments,
      description: video.description || '',
      hasTranscript
    });
    savedThisChannel++;

    push(`  📝 [${uploadDateStr}] ${video.title} ${hasTranscript ? `(${transcriptSource})` : '(desc only)'}`);
  }

  if (matched === 0) push(`  ⏭️  No videos in range`);
  const channelName = out[0]?.channelName || handle;
  return { handle, channelName, videos: out, skipped, log };
}

// Tiny concurrency limiter — runs `tasks` with at most `n` in flight.
async function runWithConcurrency(items, n, taskFn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      // spawnSync inside still blocks this worker, but other workers run
      // concurrently in their own microtask queues — the OS schedules the
      // child processes in parallel. Net effect: ~Nx wall-time speedup.
      results[i] = await Promise.resolve().then(() => taskFn(items[i]));
    }
  });
  await Promise.all(workers);
  return results;
}

const channelResults = await runWithConcurrency(channels, effectiveConcurrency, fetchChannel);

// Print logs in original channel order so output stays readable
const results = [];
const skippedByChannel = {}; // { "@handle": { channelName, items: [{videoId,title}] } }
let okChannels = 0;
let failedChannels = 0;
let totalSkipped = 0;
for (const r of channelResults) {
  for (const line of r.log) console.log(line);
  results.push(...r.videos);
  if (r.skipped && r.skipped.length > 0) {
    skippedByChannel[r.handle] = { channelName: r.channelName || r.handle, items: r.skipped };
    totalSkipped += r.skipped.length;
  }
  if (r.log.some(l => l.includes('❌'))) failedChannels++;
  else okChannels++;
}

fs.writeFileSync(outputFile, JSON.stringify(results, null, 2));
// Sibling skipped-*.json (only when there is something to record). Read by the
// summarizer to render an "other uploads" list under each channel section.
const skippedFile = path.join(tmpDir, `skipped-${mode === 'channel' ? channelKey : key}.json`);
if (totalSkipped > 0) {
  fs.writeFileSync(skippedFile, JSON.stringify(skippedByChannel, null, 2));
  console.log(`   Skipped (over cap): ${totalSkipped} video(s) → ${path.relative(ROOT, skippedFile)}`);
} else if (fs.existsSync(skippedFile)) {
  // Avoid stale data from a previous run with the same key.
  fs.unlinkSync(skippedFile);
}
console.log(`\n✅ Saved ${results.length} videos to ${outputFile}`);
console.log(`   Channels: ${okChannels} ok, ${failedChannels} failed`);

// Empty-collection alert: distinguishes "no uploads yesterday" (normal) from
// "every channel exploded" (cookies expired / IP banned / yt-dlp broken).
// Multi-day runs (--days 7) where 0 videos came back from N>=10 channels are
// almost always a systemic failure, not a quiet day.
if (mode !== 'channel') {
  const allFailed = channels.length > 0 && failedChannels === channels.length;
  const suspiciousEmpty = results.length === 0 && (days >= 3 || channels.length >= 8);
  if (allFailed) {
    console.error(`\n❌ ALL ${channels.length} channels failed. Likely cause: cookies expired, IP blocked, or yt-dlp outdated. Check earlier ❌ lines.`);
    process.exit(3); // CI flag: systemic failure
  } else if (suspiciousEmpty) {
    console.warn(`\n⚠️  EMPTY COLLECTION — 0 videos across ${channels.length} channels over ${days} day(s). Possible auth/cookie issue or YouTube rate-limit. Investigate before assuming a quiet day.`);
    // Don't exit non-zero here — a genuinely quiet weekend can match this.
    // CI workflow will see "0 videos" in the summarize/publish steps and skip.
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Build an ordered list of caption tracks to try, straight from the metadata
// JSON. Preference: ORIGINAL spoken language first (so we get a true
// transcription rather than a machine-translation), then English, then Korean.
// Within each language, manual subtitles beat auto-generated captions.
function buildCaptionCandidates(video) {
  const subs = video.subtitles || {};
  const autos = video.automatic_captions || {};
  const order = [...new Set([video.language, 'en', 'ko'].filter(Boolean))];
  const candidates = [];
  const seen = new Set();

  // Resolve a desired base language (e.g. "en") against a track map's keys,
  // matching exact first then a regional variant ("en-US").
  const resolveKey = (map, want) => {
    if (map[want]) return want;
    const base = want.split('-')[0];
    return Object.keys(map).find(k => k !== 'live_chat' && k.split('-')[0] === base) || null;
  };
  const pushTrack = (map, want, kind) => {
    const key = resolveKey(map, want);
    if (!key) return;
    const tag = `${kind}:${key}`;
    if (seen.has(tag)) return;
    const tracks = Array.isArray(map[key]) ? map[key] : [];
    const best = tracks.find(t => t.ext === 'vtt') || tracks.find(t => t.url);
    if (best && best.url) {
      seen.add(tag);
      candidates.push({ url: best.url, kind, lang: key });
    }
  };

  for (const want of order) pushTrack(subs, want, 'manual');
  for (const want of order) pushTrack(autos, want, 'auto');
  return candidates;
}

// Fetch a caption URL with retry + backoff. YouTube's timedtext endpoint
// occasionally answers 429/5xx under burst load; a few backed-off retries
// recover almost all of those without hammering the server.
async function fetchWithRetry(url, { tries = 4, timeoutMs = 30000 } = {}) {
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept-Language': 'en,ko;q=0.9'
        }
      }).finally(() => clearTimeout(timer));
      if (res.status === 429 || res.status >= 500) {
        await sleep(700 * (attempt + 1) + Math.floor(Math.random() * 400));
        continue;
      }
      if (!res.ok) return null;
      return await res.text();
    } catch {
      await sleep(500 * (attempt + 1));
    }
  }
  return null;
}

// Last-resort transcript fetch: let yt-dlp resolve and download subtitles
// itself. Used only when the direct caption URLs from metadata fail. Requests
// the original language first (plus en/ko), manual + auto, with retries.
function fetchSubsViaYtdlp(videoUrl, videoId, origLang) {
  const langs = [...new Set([origLang, 'ko', 'en'].filter(Boolean))];
  const subLangs = [...new Set(langs.flatMap(l => [l, `${l}.*`]))].join(',');

  spawnSync('yt-dlp', [
    ...cookieArgs,
    '--write-subs',
    '--write-auto-subs',
    '--sub-langs', subLangs,
    '--sub-format', 'vtt/best',
    '--skip-download',
    '--ignore-no-formats-error',
    '--extractor-args', 'youtube:player_client=default,web,android,ios',
    '--no-warnings',
    '--retries', '5',
    '--extractor-retries', '3',
    '--retry-sleep', '3',
    '-o', path.join(tmpDir, `%(id)s.%(ext)s`),
    videoUrl
  ], { encoding: 'utf8', timeout: 120000 });

  const vttFiles = fs.readdirSync(tmpDir).filter(f => f.startsWith(videoId) && f.endsWith('.vtt'));
  let result = { segments: [], text: '', lang: '' };
  if (vttFiles.length > 0) {
    // Prefer the original-language file if yt-dlp wrote several.
    const preferred = origLang
      ? (vttFiles.find(f => f.includes(`.${origLang}.`)) || vttFiles[0])
      : vttFiles[0];
    try {
      const vttContent = fs.readFileSync(path.join(tmpDir, preferred), 'utf8');
      const segments = parseVTTSegments(vttContent);
      const text = segments.map(s => s.text).join(' ').replace(/\s+/g, ' ').trim();
      const langMatch = preferred.match(new RegExp(`^${videoId}\\.([^.]+)\\.vtt$`));
      result = { segments, text, lang: langMatch ? langMatch[1] : (origLang || 'unknown') };
    } catch {}
    vttFiles.forEach(f => { try { fs.unlinkSync(path.join(tmpDir, f)); } catch {} });
  }
  return result;
}

function parseVTTSegments(vtt) {
  const segments = [];
  const blocks = vtt.split(/\r?\n\r?\n+/);
  const seen = new Set();

  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const tsIdx = lines.findIndex(l => l.includes('-->'));
    if (tsIdx < 0) continue;

    const timeLine = lines[tsIdx];
    const m = timeLine.match(/^(\d{2}:\d{2}:\d{2}(?:\.\d{3})?)\s+-->\s+(\d{2}:\d{2}:\d{2}(?:\.\d{3})?)/);
    if (!m) continue;

    const text = lines
      .slice(tsIdx + 1)
      .map(l => l.replace(/<[^>]+>/g, '').trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!text) continue;

    const start = m[1].split('.')[0];
    const end = m[2].split('.')[0];
    const dedupKey = `${start}|${text}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    segments.push({ start, end, text });
  }

  return segments;
}
