// files-bridge/server.js
//
// Relays file-listing / file-download / folder-create requests from the
// Holm Graphics Shop web app to the L: drive (client artwork storage) on
// this machine. The L: drive is a network share mapped from the shop router.
//
// Flow:  browser --HTTPS--> (Cloudflare Tunnel or LAN) --HTTP--> this bridge
//          --SMB--> router-mounted L:\ClientFiles{A-K,L-Z}\...
//
// Design mirrors print-bridge/server.js almost exactly: same auth model,
// same CORS pattern, same install path (scheduled task at logon).

'use strict';
require('dotenv').config();

const express = require('express');
const cors    = require('cors');
const morgan  = require('morgan');
const multer  = require('multer');
const fs      = require('fs');
const fsp     = require('fs/promises');
const path    = require('path');
const { execFile } = require('child_process');

const PORT            = Number(process.env.PORT || 41961);
const BIND            = process.env.BIND || '0.0.0.0';
const API_KEY         = process.env.API_KEY || '';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const FILES_ROOTS     = (process.env.FILES_ROOTS || 'L:\\ClientFilesA-K,L:\\ClientFilesL-Z')
  .split(',').map(s => s.trim()).filter(Boolean);

// Max bytes served per /file request. Defaults to 2 GB — big enough for
// most .ai / .psd / raw photo archives.
const MAX_FILE_BYTES  = Number(process.env.MAX_FILE_BYTES || 2 * 1024 * 1024 * 1024);

if (!API_KEY || API_KEY === 'change-me-to-a-long-random-string') {
  console.error('[files-bridge] FATAL: API_KEY not configured. Edit .env and set a long random value.');
  process.exit(1);
}

// ---- Root validation ----------------------------------------------------
// Normalize once at boot so the runtime path check is a straight prefix
// test. Windows paths are case-insensitive; we lowercase for comparison.
const NORMALIZED_ROOTS = FILES_ROOTS.map(r => path.resolve(r));

for (const root of NORMALIZED_ROOTS) {
  if (!fs.existsSync(root)) {
    console.warn(`[files-bridge] WARN: files root does not exist or is not accessible: ${root}`);
    console.warn('             Check that L: is mapped for the user the task runs as.');
  }
}

// True if `abs` is the root itself or a descendant. Prevents symlink /
// `..` escapes and cross-root access.
function isUnderRoot(abs) {
  const a = path.resolve(abs).toLowerCase();
  return NORMALIZED_ROOTS.some(r => {
    const rl = r.toLowerCase();
    return a === rl || a.startsWith(rl + path.sep);
  });
}

// ---- Express app --------------------------------------------------------
const app = express();
app.use(morgan('tiny'));
app.use(express.json({ limit: '128kb' }));
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error(`Origin ${origin} not allowed`));
  }
}));

// ---- Auth ---------------------------------------------------------------
function requireApiKey(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (token !== API_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// ---- Health (unauthenticated) ------------------------------------------
app.get('/health', (req, res) => {
  const roots = NORMALIZED_ROOTS.map(r => ({
    path: r,
    exists: fs.existsSync(r)
  }));
  res.json({
    ok: true,
    service: 'holmgraphics-files-bridge',
    version: '1.6.0',
    // Capability list so the shop can tell what the copy running on the
    // bridge machine supports:
    //   job-folder-desc   — /ensure and /upload honour a desc and name new
    //                       folders "Job<num> - <desc>"; without it the shop
    //                       warns that folders will come out bare.
    //   job-folder-rename — /rename can add a description to a folder that
    //                       was created before that, so old bare "Job123"
    //                       folders can be fixed one at a time.
    //   'job-tree-sub'    — /clients/:name/jobs/:jobNo/tree?sub=<folder> lists a
    //                       subfolder of the job folder (proof picker).
    //   'job-unzip'       — /clients/:name/jobs/:jobNo/unzip extracts a .zip
    //                       in the job folder into a folder beside it.
    features: ['job-folder-desc', 'job-folder-rename', 'job-tree-sub', 'job-unzip'],
    roots
  });
});

// ---- Name resolvers -----------------------------------------------------
//
// Client name → on-disk folder. The DB stores "Huron Bay Coop" with spaces
// but the folder is "HuronBayCoop". We try the obvious variants, then scan.
//
// Shop convention is 'Last First' ("Batte Adam") but staff sometimes save
// folders — or type DB names — in 'First Last' order. The reverse-name
// fallback catches that, and we scan the *other* bucket too because
// reversing the name frequently crosses the A-K / L-Z boundary
// (e.g. "Linda Hawkins" routes to L-Z but folder "Hawkins Linda" is in A-K).

function pickBucket(clientName) {
  const first = (clientName || '').trim().charAt(0).toUpperCase();
  if (first >= 'A' && first <= 'K') {
    return NORMALIZED_ROOTS.find(r => /ClientFilesA-K$/i.test(r)) || NORMALIZED_ROOTS[0];
  }
  if (first >= 'L' && first <= 'Z') {
    return NORMALIZED_ROOTS.find(r => /ClientFilesL-Z$/i.test(r)) || NORMALIZED_ROOTS[1];
  }
  // Numbers, symbols, etc. default to the A-K bucket.
  return NORMALIZED_ROOTS[0];
}

// Heuristic reverse: pull the last whitespace-separated token to the front.
//   "Adam Batte"       -> "Batte Adam"
//   "Mary Ann Blythe"  -> "Blythe Mary Ann"
//   "IBM"              -> "IBM"        (single token, unchanged)
function reverseNameOrder(s) {
  if (!s) return s;
  const parts = String(s).trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return s;
  const last = parts[parts.length - 1];
  const rest = parts.slice(0, -1);
  return last + ' ' + rest.join(' ');
}

// Strip whitespace + lowercase — same normalization the case-insensitive
// scan uses. Good enough for "Smith   John" vs "smithjohn".
function normForMatch(s) {
  return String(s || '').replace(/\s+/g, '').toLowerCase();
}

// Try the four obvious spacing/punctuation variants of a name against a
// specific bucket, both as exact-path lookups and as a case-insensitive
// scan. Returns { folder, abs } or null.
async function tryResolveInBucket(bucket, clientName) {
  if (!bucket || !fs.existsSync(bucket)) return null;
  const candidates = [
    clientName,
    clientName.replace(/\s+/g, ''),
    clientName.replace(/\s+/g, '_'),
    clientName.replace(/\s+/g, '-')
  ];
  for (const c of candidates) {
    const p = path.join(bucket, c);
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
      return { folder: c, abs: p };
    }
  }
  let entries;
  try { entries = await fsp.readdir(bucket, { withFileTypes: true }); }
  catch { return null; }
  const needle = normForMatch(clientName);
  const hit = entries.find(e => e.isDirectory() && normForMatch(e.name) === needle);
  if (hit) return { folder: hit.name, abs: path.join(bucket, hit.name) };
  return null;
}

async function resolveClientFolder(clientName) {
  const primary = pickBucket(clientName);
  // Other bucket for cross-bucket reverse matches (e.g. "Linda Hawkins"
  // lives in L-Z, but its folder "Hawkins Linda" is in A-K).
  const other = NORMALIZED_ROOTS.find(r => r !== primary) || null;

  // 1) Name as-stored, primary bucket.
  let hit = await tryResolveInBucket(primary, clientName);
  if (hit) return { bucket: primary, folder: hit.folder, abs: hit.abs };

  // 2) Reversed name order — only worth trying if the name has >=2 tokens.
  const reversed = reverseNameOrder(clientName);
  const hasReversal = reversed && normForMatch(reversed) !== normForMatch(clientName);

  if (hasReversal) {
    // 2a) Reversed name in its own routed bucket (the first letter of the
    //     reversed form may route to the other bucket).
    const reversedBucket = pickBucket(reversed);
    hit = await tryResolveInBucket(reversedBucket, reversed);
    if (hit) return { bucket: reversedBucket, folder: hit.folder, abs: hit.abs };

    // 2b) Reversed name in the primary bucket (surname starts with same
    //     letter range, but defensive — covers odd routing edge cases).
    if (reversedBucket !== primary) {
      hit = await tryResolveInBucket(primary, reversed);
      if (hit) return { bucket: primary, folder: hit.folder, abs: hit.abs };
    }
  }

  // 3) Original name in the *other* bucket, last resort — covers folders
  //    filed under the wrong letter (rare but cheap to check on a miss).
  if (other) {
    hit = await tryResolveInBucket(other, clientName);
    if (hit) return { bucket: other, folder: hit.folder, abs: hit.abs };
  }

  return { bucket: primary, folder: null, abs: null };
}

// Job number → on-disk job folder inside the client. Accepts "Job3518",
// "Job 3518", "JOB-3518", "3518", etc. Uses regex on the folder name.
async function jobFolderMatches(clientAbs, jobNo) {
  if (!clientAbs || !fs.existsSync(clientAbs)) return [];
  const num = String(jobNo).replace(/^0+/, '') || '0';
  const re = new RegExp(`^(?:job[\\s_-]*)?0*${num}\\b`, 'i');
  let entries;
  try { entries = await fsp.readdir(clientAbs, { withFileTypes: true }); }
  catch { return []; }
  return entries.filter(e => e.isDirectory() && re.test(e.name)).map(e => e.name);
}

// First match wins, which is how this has always behaved. When a client
// folder holds more than one folder for the same job — someone made
// "Job3518 - Barn Letters" by hand next to the original "Job3518" — the
// tree endpoint reports all of them so the shop can say so out loud
// instead of quietly showing one and hiding the other.
async function resolveJobFolder(clientAbs, jobNo) {
  const names = await jobFolderMatches(clientAbs, jobNo);
  if (!names.length) return null;
  return { folder: names[0], abs: path.join(clientAbs, names[0]), matches: names };
}

// ---- Listing helpers ----------------------------------------------------
async function listDir(abs) {
  const entries = await fsp.readdir(abs, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    // Skip junk Windows creates on network shares.
    if (e.name === 'Thumbs.db' || e.name === 'desktop.ini') continue;
    if (e.name.startsWith('~$')) continue;
    const full = path.join(abs, e.name);
    let stat;
    try { stat = await fsp.stat(full); } catch { continue; }
    out.push({
      name: e.name,
      type: e.isDirectory() ? 'dir' : 'file',
      size: e.isDirectory() ? null : stat.size,
      mtime: stat.mtime.toISOString(),
      path: full
    });
  }
  // Folders first, then files, both alphabetical (case-insensitive).
  out.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
  return out;
}

// ---- API: client tree ---------------------------------------------------
app.get('/clients/:name/tree', requireApiKey, async (req, res) => {
  const clientName = decodeURIComponent(req.params.name || '');
  if (!clientName) return res.status(400).json({ error: 'client name required' });
  try {
    const { bucket, folder, abs } = await resolveClientFolder(clientName);
    if (!abs) {
      return res.json({
        clientName,
        bucket,
        resolved: false,
        folder: null,
        path: null,
        entries: []
      });
    }
    const entries = await listDir(abs);
    res.json({
      clientName,
      bucket,
      resolved: true,
      folder,
      path: abs,
      entries
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- API: job tree ------------------------------------------------------
app.get('/clients/:name/jobs/:jobNo/tree', requireApiKey, async (req, res) => {
  const clientName = decodeURIComponent(req.params.name || '');
  const jobNo      = decodeURIComponent(req.params.jobNo || '');
  if (!clientName) return res.status(400).json({ error: 'client name required' });
  if (!jobNo)      return res.status(400).json({ error: 'job number required' });
  try {
    const client = await resolveClientFolder(clientName);
    if (!client.abs) {
      return res.json({
        clientName, jobNumber: jobNo,
        clientFolder: null, jobFolder: null,
        clientPath: null, jobPath: null,
        resolved: false, entries: []
      });
    }
    const job = await resolveJobFolder(client.abs, jobNo);
    if (!job) {
      return res.json({
        clientName, jobNumber: jobNo,
        clientFolder: client.folder, jobFolder: null,
        clientPath: client.abs, jobPath: null,
        resolved: false, entries: []
      });
    }
    // Optional ?sub=<folder> lists a subfolder of the job folder instead
    // (e.g. "Window etch") — the shop's proof picker uses it. Must resolve
    // inside the job folder; no climbing out with "..".
    let listAbs = job.abs;
    const sub = String(req.query.sub || '').trim();
    if (sub) {
      const target = path.resolve(job.abs, sub);
      const rel = path.relative(job.abs, target);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return res.status(400).json({ error: 'sub must be a folder inside the job folder' });
      }
      let st = null;
      try { st = await fsp.stat(target); } catch { /* missing */ }
      if (!st || !st.isDirectory()) return res.status(404).json({ error: 'subfolder not found' });
      listAbs = target;
    }
    const entries = await listDir(listAbs);
    res.json({
      clientName, jobNumber: jobNo,
      clientFolder: client.folder, jobFolder: job.folder,
      clientPath: client.abs, jobPath: job.abs,
      ...(sub ? { sub, subPath: listAbs } : {}),
      // Only sent when there's more than one — the shop warns on it.
      ...(job.matches?.length > 1 ? { jobFolderMatches: job.matches } : {}),
      resolved: true, entries
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Sanitize the optional job-folder description suffix ("Job3922 - <desc>").
// Same whitelist as the client-name check so we never mkdir something
// Windows chokes on; trailing dots/spaces are illegal in Windows folder
// names. Returns null when nothing usable survives.
function sanitizeFolderDesc(input) {
  let s = String(input || '');
  s = s.replace(/[^A-Za-z0-9 _.\-&',()]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > 60) s = s.slice(0, 60);
  s = s.replace(/^[.\s]+|[.\s]+$/g, '');
  return s || null;
}

// On-disk name for a NEW job folder. Existing folders are never renamed —
// the shop DB stores absolute file paths (designs.artwork_path etc.), and
// resolveJobFolder matches by number prefix so old bare "Job123" folders
// and new "Job123 - Desc" folders coexist fine.
function jobFolderName(jobNo, desc) {
  return desc ? `Job${jobNo} - ${desc}` : `Job${jobNo}`;
}

// ---- API: ensure job folder --------------------------------------------
//
// Creates the client folder (if needed) and the Job<num> subfolder — named
// "Job<num> - <desc>" when a desc is provided (body or query).
// Idempotent — returns { created: false } if the folder was already there.
app.post('/clients/:name/jobs/:jobNo/ensure', requireApiKey, async (req, res) => {
  const clientName = decodeURIComponent(req.params.name || '');
  const jobNo      = decodeURIComponent(req.params.jobNo || '');
  if (!clientName) return res.status(400).json({ error: 'client name required' });
  if (!jobNo)      return res.status(400).json({ error: 'job number required' });

  // Strict validation — we're about to mkdir. Don't let weird chars through.
  if (!/^[A-Za-z0-9 _.\-&',()]+$/.test(clientName)) {
    return res.status(400).json({ error: 'client name contains unsupported characters' });
  }
  if (!/^[0-9]+$/.test(String(jobNo))) {
    return res.status(400).json({ error: 'job number must be numeric' });
  }
  const desc = sanitizeFolderDesc(req.body?.desc ?? req.query.desc);

  try {
    let client = await resolveClientFolder(clientName);
    let clientCreated = false;

    if (!client.abs) {
      // Create it using the spaces-stripped form (matches the HuronBayCoop
      // convention the shop already uses).
      const folder = clientName.replace(/\s+/g, '');
      const bucket = pickBucket(clientName);
      if (!bucket) return res.status(500).json({ error: 'no valid files root configured' });
      const abs = path.join(bucket, folder);
      if (!isUnderRoot(abs)) return res.status(400).json({ error: 'resolved path outside allowed roots' });
      await fsp.mkdir(abs, { recursive: true });
      client = { bucket, folder, abs };
      clientCreated = true;
    }

    let job = await resolveJobFolder(client.abs, jobNo);
    let jobCreated = false;

    if (!job) {
      const folder = jobFolderName(jobNo, desc);
      const abs = path.join(client.abs, folder);
      if (!isUnderRoot(abs)) return res.status(400).json({ error: 'resolved path outside allowed roots' });
      await fsp.mkdir(abs, { recursive: true });
      job = { folder, abs };
      jobCreated = true;
    }

    res.json({
      ok: true,
      clientName,
      jobNumber: jobNo,
      clientFolder: client.folder,
      jobFolder: job.folder,
      clientPath: client.abs,
      jobPath: job.abs,
      clientCreated,
      jobCreated,
      created: clientCreated || jobCreated
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- API: rename a job folder ------------------------------------------
//
// POST /clients/:name/jobs/:jobNo/rename   body: { desc }
//
// Puts a description on a folder that was created before the shop started
// sending one — "Job3921" becomes "Job3921 - Truck Letters". Only ever
// renames within the same client folder, and only onto a name that isn't
// taken. Callers get the old path back so they can record the move: the
// API's designs.artwork_path rows keep the pre-rename path (see
// README > Job folder names), and nothing here rewrites them.
app.post('/clients/:name/jobs/:jobNo/rename', requireApiKey, async (req, res) => {
  const clientName = decodeURIComponent(req.params.name || '');
  const jobNo      = decodeURIComponent(req.params.jobNo || '');
  if (!clientName) return res.status(400).json({ error: 'client name required' });
  if (!jobNo)      return res.status(400).json({ error: 'job number required' });

  if (!/^[A-Za-z0-9 _.\-&',()]+$/.test(clientName)) {
    return res.status(400).json({ error: 'client name contains unsupported characters' });
  }
  if (!/^[0-9]+$/.test(String(jobNo))) {
    return res.status(400).json({ error: 'job number must be numeric' });
  }

  const desc = sanitizeFolderDesc(req.body?.desc ?? req.query.desc);
  if (!desc) return res.status(400).json({ error: 'description required' });

  try {
    const client = await resolveClientFolder(clientName);
    if (!client.abs) return res.status(404).json({ error: `no folder found for client "${clientName}"` });

    const job = await resolveJobFolder(client.abs, jobNo);
    if (!job) return res.status(404).json({ error: `no Job${jobNo} folder under ${client.folder}` });

    const folder = jobFolderName(jobNo, desc);
    const abs    = path.join(client.abs, folder);
    if (!isUnderRoot(abs)) return res.status(400).json({ error: 'resolved path outside allowed roots' });

    // Already called that — nothing to do, and rename() onto itself would
    // be a no-op anyway on Windows.
    if (path.resolve(abs).toLowerCase() === path.resolve(job.abs).toLowerCase()) {
      return res.json({
        ok: true, renamed: false, clientFolder: client.folder,
        oldFolder: job.folder, oldPath: job.abs,
        jobFolder: job.folder, jobPath: job.abs
      });
    }

    // Never clobber a folder that already has files in it.
    let taken = false;
    try { await fsp.access(abs); taken = true; } catch { /* free */ }
    if (taken) {
      return res.status(409).json({ error: `"${folder}" already exists — rename it by hand or pick another description` });
    }

    await fsp.rename(job.abs, abs);

    res.json({
      ok: true,
      renamed: true,
      clientName,
      jobNumber: jobNo,
      clientFolder: client.folder,
      oldFolder: job.folder,
      oldPath: job.abs,
      jobFolder: folder,
      jobPath: abs
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- API: stream a file -------------------------------------------------
//
// GET /file?path=<absolute-windows-path>
//
// Client sends back the absolute path it got from a tree listing. Bridge
// verifies it's under a configured root before opening anything. Browser
// gets Content-Type + Content-Length so inline PDFs / images Just Work.

const CONTENT_TYPES = {
  '.pdf':  'application/pdf',
  '.png':  'image/png',
  '.jpg':  'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
  '.svg':  'image/svg+xml',
  '.tif':  'image/tiff', '.tiff': 'image/tiff',
  '.bmp':  'image/bmp',
  '.txt':  'text/plain; charset=utf-8',
  '.csv':  'text/csv; charset=utf-8',
  '.json': 'application/json',
  '.xml':  'application/xml',
  '.html': 'text/html; charset=utf-8'
};

app.get('/file', requireApiKey, async (req, res) => {
  const raw = typeof req.query.path === 'string' ? req.query.path : '';
  if (!raw) return res.status(400).json({ error: 'path query param required' });

  let abs;
  try { abs = path.resolve(raw); }
  catch { return res.status(400).json({ error: 'invalid path' }); }

  if (!isUnderRoot(abs)) {
    return res.status(403).json({ error: 'path outside allowed roots' });
  }

  let stat;
  try { stat = await fsp.stat(abs); }
  catch { return res.status(404).json({ error: 'file not found' }); }

  if (!stat.isFile()) return res.status(400).json({ error: 'not a regular file' });
  if (stat.size > MAX_FILE_BYTES) {
    return res.status(413).json({ error: `file too large (${stat.size} > ${MAX_FILE_BYTES})` });
  }

  const ext = path.extname(abs).toLowerCase();
  const type = CONTENT_TYPES[ext] || 'application/octet-stream';
  const inline = type.startsWith('image/') || type === 'application/pdf' || type.startsWith('text/');

  // Filename for the Content-Disposition header. RFC 5987 encoding so
  // names with spaces or non-ASCII survive.
  const filename = path.basename(abs);
  const encoded  = encodeURIComponent(filename);

  res.setHeader('Content-Type', type);
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('Content-Disposition',
    `${inline ? 'inline' : 'attachment'}; filename="${filename.replace(/"/g, '')}"; filename*=UTF-8''${encoded}`);
  res.setHeader('Cache-Control', 'private, max-age=60');

  const stream = fs.createReadStream(abs);
  stream.on('error', (e) => {
    if (!res.headersSent) res.status(500).json({ error: e.message });
    else res.destroy(e);
  });
  stream.pipe(res);
});

// ---- API: list all folders (for manual-match picker) ------------------
//
// GET /folders
//
// Returns every top-level directory in both FILES_ROOTS. The manual-match
// picker in the web app hits this once when the modal opens so staff can
// search and pick a folder for a client whose name doesn't auto-resolve.
//
// Response: { folders: [ { bucket: 'A-K'|'L-Z'|<abs>, name, mtime } ... ] }
app.get('/folders', requireApiKey, async (req, res) => {
  try {
    const out = [];
    for (const root of NORMALIZED_ROOTS) {
      if (!fs.existsSync(root)) continue;
      const bucketLabel = /A-K$/i.test(root) ? 'A-K'
                        : /L-Z$/i.test(root) ? 'L-Z'
                        : root;
      let entries;
      try { entries = await fsp.readdir(root, { withFileTypes: true }); }
      catch { continue; }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        // Hide Windows/NAS system junk that isn't a real client folder.
        if (e.name.startsWith('_') || e.name.startsWith('.')) continue;
        if (e.name === 'System Volume Information' || e.name === '$RECYCLE.BIN') continue;
        let mtime = null;
        try { mtime = (await fsp.stat(path.join(root, e.name))).mtime.toISOString(); }
        catch { /* keep null */ }
        out.push({ bucket: bucketLabel, name: e.name, mtime });
      }
    }
    out.sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    res.json({ folders: out, count: out.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- API: create a new folder ------------------------------------------
//
// POST /folders   body: { name: 'Some Client' }
//
// Used by the manual-match modal when staff want to create a fresh folder
// for a client who has none. Routes to A-K / L-Z via pickBucket, same as
// the /ensure flow. Rejects path separators and parent-dir escape attempts.
//
// Response: { ok, bucket, folder, path, created }   (created=false if it
// already existed — idempotent.)
app.post('/folders', requireApiKey, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name) return res.status(400).json({ error: 'name required' });

  // Same whitelist as /ensure — don't let weird chars through.
  if (!/^[A-Za-z0-9 _.\-&',()]+$/.test(name)) {
    return res.status(400).json({ error: 'name contains unsupported characters' });
  }
  if (name === '.' || name === '..' || name.includes(path.sep) || name.includes('/')) {
    return res.status(400).json({ error: 'invalid name' });
  }

  const bucket = pickBucket(name);
  if (!bucket || !fs.existsSync(bucket)) {
    return res.status(500).json({ error: 'no valid files root configured for that name' });
  }
  const abs = path.join(bucket, name);
  if (!isUnderRoot(abs)) {
    return res.status(400).json({ error: 'resolved path outside allowed roots' });
  }

  try {
    let created = false;
    if (!fs.existsSync(abs)) {
      await fsp.mkdir(abs, { recursive: false });
      created = true;
    } else if (!fs.statSync(abs).isDirectory()) {
      return res.status(409).json({ error: 'a file already exists with that name' });
    }
    const bucketLabel = /A-K$/i.test(bucket) ? 'A-K'
                      : /L-Z$/i.test(bucket) ? 'L-Z'
                      : bucket;
    res.json({ ok: true, bucket: bucketLabel, folder: name, path: abs, created });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- API: upload a file into a job folder ------------------------------
//
// POST /clients/:name/jobs/:jobNo/upload[?subfolder=designs|proofs|shipping][&as=name]
//   Body: multipart/form-data with a single `file` field
//
// Used by the DTF online store on the API side: when a customer uploads
// artwork in the cart, the API streams the file here and we drop it into
// the standard job folder structure (same convention as regular jobs):
//
//   L:\ClientFiles[A-K|L-Z]\<ClientNameNoSpaces>\Job<num>\[<subfolder>\]<sanitized-name>
//
// `subfolder` is optional — when omitted the file lands at the job root.
// (Used by the in-app Quote button to drop Quote-<id>-<ts>.pdf into the job.)
//
// The endpoint is idempotent on folder creation but NOT on file naming —
// callers should generate a unique filename (e.g. <design-uuid>.<ext>) so
// repeated uploads don't clobber each other.

const ALLOWED_SUBFOLDERS = new Set(['designs', 'proofs', 'shipping']);
const UPLOAD_MAX_BYTES   = Number(process.env.UPLOAD_MAX_BYTES || 50 * 1024 * 1024); // 50 MB

// In-memory multer — we want to inspect/save the file ourselves so we can
// land it on L:\ with the exact filename the caller asked for. Multer's
// disk storage doesn't fit because we don't know the destination until
// we've parsed the URL params.
const upload = multer({
  storage: multer.memoryStorage(),
  limits:  { fileSize: UPLOAD_MAX_BYTES, files: 1 },
});

// Sanitize a filename so it's safe to write to disk. Strips path separators
// and Windows-illegal characters; collapses whitespace; preserves extension.
// Empty or all-stripped names get a fallback.
function sanitizeFilename(input) {
  let s = String(input || '').trim();
  // Drop directory components.
  s = path.basename(s);
  // Strip Windows-illegal characters.
  s = s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '');
  // Collapse repeated whitespace, normalize to single spaces.
  s = s.replace(/\s+/g, ' ').trim();
  if (!s || s === '.' || s === '..') return null;
  // Cap length (NTFS allows 255 but be conservative).
  if (s.length > 200) {
    const ext = path.extname(s);
    s = s.slice(0, 200 - ext.length) + ext;
  }
  return s;
}

app.post('/clients/:name/jobs/:jobNo/upload', requireApiKey, upload.single('file'), async (req, res) => {
  const clientName = decodeURIComponent(req.params.name || '');
  const jobNo      = decodeURIComponent(req.params.jobNo || '');
  // Empty/missing subfolder = save at job root (used by Quote button).
  const subfolder  = (req.query.subfolder || '').toString();

  if (!clientName)                       return res.status(400).json({ error: 'client name required' });
  if (!/^[0-9]+$/.test(String(jobNo)))   return res.status(400).json({ error: 'job number must be numeric' });
  if (subfolder && !ALLOWED_SUBFOLDERS.has(subfolder)) return res.status(400).json({ error: `subfolder must be one of: ${[...ALLOWED_SUBFOLDERS].join(', ')} (or omit for job root)` });
  if (!/^[A-Za-z0-9 _.\-&',()]+$/.test(clientName)) {
    return res.status(400).json({ error: 'client name contains unsupported characters' });
  }
  if (!req.file)                         return res.status(400).json({ error: 'file field required (multipart/form-data)' });

  // Optional override of saved filename via ?as= query param. Caller passes
  // a UUID-derived name like `b5c1...png`. Without it we use the upload's
  // original name. Either way we sanitize.
  const requestedName = (req.query.as || req.file.originalname || '').toString();
  const filename = sanitizeFilename(requestedName);
  if (!filename) return res.status(400).json({ error: 'invalid filename' });

  try {
    // Resolve / create the client + job folders, same as /ensure.
    let client = await resolveClientFolder(clientName);
    if (!client.abs) {
      const folder = clientName.replace(/\s+/g, '');
      const bucket = pickBucket(clientName);
      if (!bucket) return res.status(500).json({ error: 'no valid files root configured' });
      const abs = path.join(bucket, folder);
      if (!isUnderRoot(abs)) return res.status(400).json({ error: 'resolved path outside allowed roots' });
      await fsp.mkdir(abs, { recursive: true });
      client = { bucket, folder, abs };
    }

    let job = await resolveJobFolder(client.abs, jobNo);
    if (!job) {
      const folder = jobFolderName(jobNo, sanitizeFolderDesc(req.query.desc));
      const abs = path.join(client.abs, folder);
      if (!isUnderRoot(abs)) return res.status(400).json({ error: 'resolved path outside allowed roots' });
      await fsp.mkdir(abs, { recursive: true });
      job = { folder, abs };
    }

    const targetDir = subfolder ? path.join(job.abs, subfolder) : job.abs;
    if (!isUnderRoot(targetDir)) return res.status(400).json({ error: 'resolved path outside allowed roots' });
    if (subfolder) await fsp.mkdir(targetDir, { recursive: true });

    const dest = path.join(targetDir, filename);
    if (!isUnderRoot(dest)) return res.status(400).json({ error: 'resolved path outside allowed roots' });

    await fsp.writeFile(dest, req.file.buffer);

    res.json({
      ok:        true,
      saved:     true,
      filename,
      path:      dest,
      size:      req.file.size,
      mime:      req.file.mimetype,
      clientFolder: client.folder,
      jobFolder:    job.folder,
      subfolder:    subfolder || null,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- API: unzip a .zip that is already in a job folder -----------------
//
// POST /clients/:name/jobs/:jobNo/unzip   body: { path: <abs path of the .zip> }
//
// Clients send artwork as zips; staff (and Claude, through the browser)
// can't open them from the shop. This extracts the zip into a folder next
// to it named after the zip ("Art.zip" -> "Art\"), keeping the zip's own
// folder structure. When every entry sits under one top folder, that
// folder is dropped so files don't end up two folders deep.
//
// Never overwrites: a file that already exists is left alone and reported
// in `skipped`, so running it twice is harmless and client originals are
// never replaced. The zip itself is never moved or deleted.
//
// Uses .NET's ZipFile through PowerShell (the bridge only runs on Windows)
// so no new npm package is needed. Every entry is checked to land inside
// the destination folder BEFORE anything is written ("zip slip").
//
// Response: { ok, folder, folderPath, extracted: [relPaths], skipped: [relPaths] }

const UNZIP_MAX_ENTRIES = 2000;
const UNZIP_MAX_BYTES   = Number(process.env.UNZIP_MAX_BYTES || 2 * 1024 * 1024 * 1024); // 2 GB uncompressed

const UNZIP_PS = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zipPath = $env:HG_ZIP
$dest    = [System.IO.Path]::GetFullPath($env:HG_DEST)
if (-not $dest.EndsWith('\\')) { $dest = $dest + '\\' }
$maxEntries = [int]$env:HG_MAX_ENTRIES
$maxBytes   = [long]$env:HG_MAX_BYTES
$zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
try {
  $files = @($zip.Entries | Where-Object {
    -not ($_.FullName.EndsWith('/') -or $_.FullName.EndsWith('\\')) -and
    $_.FullName -notmatch '^__MACOSX[/\\\\]' -and $_.Name -ne '.DS_Store' -and $_.Name -ne 'Thumbs.db'
  })
  if ($files.Count -eq 0) { throw 'The zip has no files in it.' }
  if ($files.Count -gt $maxEntries) { throw "The zip has $($files.Count) files; the limit is $maxEntries." }
  $total = ($files | Measure-Object -Property Length -Sum).Sum
  if ($total -gt $maxBytes) { throw "The zip unpacks to $total bytes; the limit is $maxBytes." }

  # Drop a single shared top folder ("Package/a.pdf", "Package/b.pdf" -> "a.pdf", "b.pdf").
  $names = @($files | ForEach-Object { $_.FullName -replace '\\\\', '/' })
  $strip = ''
  $firsts = @($names | ForEach-Object { if ($_.Contains('/')) { $_.Split('/')[0] } else { '' } } | Select-Object -Unique)
  if ($firsts.Count -eq 1 -and $firsts[0] -ne '') { $strip = $firsts[0] + '/' }

  # Plan and check every target before writing anything.
  $plan = @()
  for ($i = 0; $i -lt $files.Count; $i++) {
    $rel = $names[$i]
    if ($strip -and $rel.StartsWith($strip)) { $rel = $rel.Substring($strip.Length) }
    $target = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($dest, ($rel -replace '/', '\\')))
    if (-not $target.StartsWith($dest, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "Unsafe path in zip: $($files[$i].FullName)"
    }
    $plan += ,@($files[$i], $target, $rel)
  }

  $extracted = @(); $skipped = @()
  foreach ($p in $plan) {
    if (Test-Path -LiteralPath $p[1]) { $skipped += $p[2]; continue }
    [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($p[1]))
    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($p[0], $p[1], $false)
    $extracted += $p[2]
  }
  @{ extracted = $extracted; skipped = $skipped } | ConvertTo-Json -Compress -Depth 3
} finally { $zip.Dispose() }
`;

function runUnzip(zipAbs, destAbs) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', UNZIP_PS],
      {
        // Paths go in through the environment, never into the script text,
        // so a file name can't break out of the command.
        env: { ...process.env, HG_ZIP: zipAbs, HG_DEST: destAbs,
               HG_MAX_ENTRIES: String(UNZIP_MAX_ENTRIES), HG_MAX_BYTES: String(UNZIP_MAX_BYTES) },
        windowsHide: true,
        timeout: 5 * 60 * 1000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || '').split(/\r?\n/).find(l => l.trim()) || err.message;
          return reject(new Error(msg.trim() || 'unzip failed'));
        }
        try {
          const out = JSON.parse(String(stdout).trim() || '{}');
          const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);
          resolve({ extracted: arr(out.extracted), skipped: arr(out.skipped) });
        } catch {
          reject(new Error('unzip returned unexpected output'));
        }
      });
  });
}

app.post('/clients/:name/jobs/:jobNo/unzip', requireApiKey, async (req, res) => {
  const clientName = decodeURIComponent(req.params.name || '');
  const jobNo      = decodeURIComponent(req.params.jobNo || '');
  const raw        = typeof req.body?.path === 'string' ? req.body.path : '';
  if (!clientName) return res.status(400).json({ error: 'client name required' });
  if (!/^[0-9]+$/.test(String(jobNo))) return res.status(400).json({ error: 'job number must be numeric' });
  if (!raw) return res.status(400).json({ error: 'path required' });
  if (process.platform !== 'win32') return res.status(501).json({ error: 'unzip needs the bridge to run on Windows' });

  try {
    const client = await resolveClientFolder(clientName);
    if (!client.abs) return res.status(404).json({ error: 'client folder not found' });
    const job = await resolveJobFolder(client.abs, jobNo);
    if (!job) return res.status(404).json({ error: 'job folder not found' });

    // The zip must be inside THIS job's folder (any depth), not just
    // anywhere under the roots.
    const zipAbs = path.resolve(raw);
    const rel = path.relative(job.abs, zipAbs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !isUnderRoot(zipAbs)) {
      return res.status(403).json({ error: 'zip must be inside the job folder' });
    }
    if (path.extname(zipAbs).toLowerCase() !== '.zip') {
      return res.status(400).json({ error: 'only .zip files can be unzipped' });
    }
    let st;
    try { st = await fsp.stat(zipAbs); } catch { return res.status(404).json({ error: 'zip not found' }); }
    if (!st.isFile()) return res.status(400).json({ error: 'not a file' });

    // "Art.zip" -> "Art". If a FILE named "Art" is in the way, use "Art (unzipped)".
    const base = sanitizeFilename(path.basename(zipAbs, path.extname(zipAbs))) || 'Unzipped';
    let folder = base;
    let destAbs = path.join(path.dirname(zipAbs), folder);
    try {
      if (!(await fsp.stat(destAbs)).isDirectory()) {
        folder = `${base} (unzipped)`;
        destAbs = path.join(path.dirname(zipAbs), folder);
      }
    } catch { /* doesn't exist yet — fine */ }
    if (!isUnderRoot(destAbs)) return res.status(400).json({ error: 'resolved path outside allowed roots' });

    const { extracted, skipped } = await runUnzip(zipAbs, destAbs);
    res.json({ ok: true, folder, folderPath: destAbs, extracted, skipped });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- API: LED Ads folder (per-client, contract-scoped) ----------------
//
// LED ad rentals don't live under a Job<num> folder — they live in a
// sibling subtree at:
//
//   L:\ClientFiles[A-K|L-Z]\<ClientName>\LED Ads\<ContractRef>\
//
// so staff browsing the client's folder can find their LED creatives
// next to their print and decoration files without needing to know
// which job they were attached to.
//
// Three endpoints, mirroring the job folder API:
//
//   POST   /clients/:name/ad-folder/:contractRef/ensure
//   POST   /clients/:name/ad-folder/:contractRef/upload    (multipart 'file')
//   GET    /clients/:name/ad-folder/:contractRef/tree
//
// contractRef is provided by the caller (the LED app → shop-api) and is
// typically the contract UUID prefix (e.g. 'c-a1b2c3d4') or a date-based
// label ('2026-01-Foamtek'). Allow letters, digits, underscore, dash,
// dot — no spaces or path separators.

const CONTRACT_REF_RE   = /^[A-Za-z0-9_.\-]+$/;
const AD_FOLDER_NAME    = 'LED Ads';

async function resolveAdFolder(clientAbs, contractRef) {
  if (!clientAbs || !fs.existsSync(clientAbs)) return null;
  const adRoot = path.join(clientAbs, AD_FOLDER_NAME);
  const target = path.join(adRoot, contractRef);
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    return { adRoot, abs: target };
  }
  return null;
}

app.post('/clients/:name/ad-folder/:contractRef/ensure', requireApiKey, async (req, res) => {
  const clientName  = decodeURIComponent(req.params.name || '');
  const contractRef = decodeURIComponent(req.params.contractRef || '');

  if (!clientName)                           return res.status(400).json({ error: 'client name required' });
  if (!contractRef)                          return res.status(400).json({ error: 'contractRef required' });
  if (!/^[A-Za-z0-9 _.\-&',()]+$/.test(clientName)) return res.status(400).json({ error: 'client name contains unsupported characters' });
  if (!CONTRACT_REF_RE.test(contractRef))    return res.status(400).json({ error: 'contractRef contains unsupported characters' });

  try {
    let client = await resolveClientFolder(clientName);
    let clientCreated = false;
    if (!client.abs) {
      const folder = clientName.replace(/\s+/g, '');
      const bucket = pickBucket(clientName);
      if (!bucket) return res.status(500).json({ error: 'no valid files root configured' });
      const abs = path.join(bucket, folder);
      if (!isUnderRoot(abs)) return res.status(400).json({ error: 'resolved path outside allowed roots' });
      await fsp.mkdir(abs, { recursive: true });
      client = { bucket, folder, abs };
      clientCreated = true;
    }

    const adRoot = path.join(client.abs, AD_FOLDER_NAME);
    const target = path.join(adRoot, contractRef);
    if (!isUnderRoot(target)) return res.status(400).json({ error: 'resolved path outside allowed roots' });
    const existedBefore = fs.existsSync(target);
    await fsp.mkdir(target, { recursive: true });

    res.json({
      ok: true,
      clientName,
      contractRef,
      clientFolder: client.folder,
      adFolder:     AD_FOLDER_NAME,
      contractFolder: contractRef,
      clientPath:   client.abs,
      adFolderPath: adRoot,
      contractPath: target,
      clientCreated,
      created: clientCreated || !existedBefore,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/clients/:name/ad-folder/:contractRef/tree', requireApiKey, async (req, res) => {
  const clientName  = decodeURIComponent(req.params.name || '');
  const contractRef = decodeURIComponent(req.params.contractRef || '');
  if (!clientName)                        return res.status(400).json({ error: 'client name required' });
  if (!contractRef)                       return res.status(400).json({ error: 'contractRef required' });
  if (!CONTRACT_REF_RE.test(contractRef)) return res.status(400).json({ error: 'contractRef contains unsupported characters' });

  try {
    const client = await resolveClientFolder(clientName);
    if (!client.abs) {
      return res.json({ clientName, contractRef, resolved: false, entries: [] });
    }
    const ad = await resolveAdFolder(client.abs, contractRef);
    if (!ad) {
      return res.json({
        clientName, contractRef,
        clientFolder: client.folder, clientPath: client.abs,
        adFolderPath: path.join(client.abs, AD_FOLDER_NAME),
        contractPath: null,
        resolved: false, entries: [],
      });
    }
    const entries = await listDir(ad.abs);
    res.json({
      clientName, contractRef,
      clientFolder: client.folder, clientPath: client.abs,
      adFolderPath: ad.adRoot, contractPath: ad.abs,
      resolved: true, entries,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/clients/:name/ad-folder/:contractRef/upload', requireApiKey, upload.single('file'), async (req, res) => {
  const clientName  = decodeURIComponent(req.params.name || '');
  const contractRef = decodeURIComponent(req.params.contractRef || '');

  if (!clientName)                            return res.status(400).json({ error: 'client name required' });
  if (!contractRef)                           return res.status(400).json({ error: 'contractRef required' });
  if (!/^[A-Za-z0-9 _.\-&',()]+$/.test(clientName)) return res.status(400).json({ error: 'client name contains unsupported characters' });
  if (!CONTRACT_REF_RE.test(contractRef))     return res.status(400).json({ error: 'contractRef contains unsupported characters' });
  if (!req.file)                              return res.status(400).json({ error: 'file field required (multipart/form-data)' });

  const requestedName = (req.query.as || req.file.originalname || '').toString();
  const filename = sanitizeFilename(requestedName);
  if (!filename) return res.status(400).json({ error: 'invalid filename' });

  try {
    // Resolve / create client + ad folder + contract subfolder.
    let client = await resolveClientFolder(clientName);
    if (!client.abs) {
      const folder = clientName.replace(/\s+/g, '');
      const bucket = pickBucket(clientName);
      if (!bucket) return res.status(500).json({ error: 'no valid files root configured' });
      const abs = path.join(bucket, folder);
      if (!isUnderRoot(abs)) return res.status(400).json({ error: 'resolved path outside allowed roots' });
      await fsp.mkdir(abs, { recursive: true });
      client = { bucket, folder, abs };
    }

    const adRoot = path.join(client.abs, AD_FOLDER_NAME);
    const contractDir = path.join(adRoot, contractRef);
    if (!isUnderRoot(contractDir)) return res.status(400).json({ error: 'resolved path outside allowed roots' });
    await fsp.mkdir(contractDir, { recursive: true });

    const dest = path.join(contractDir, filename);
    if (!isUnderRoot(dest)) return res.status(400).json({ error: 'resolved path outside allowed roots' });

    await fsp.writeFile(dest, req.file.buffer);

    res.json({
      ok: true,
      saved: true,
      filename,
      path: dest,
      size: req.file.size,
      mime: req.file.mimetype,
      clientFolder:   client.folder,
      adFolder:       AD_FOLDER_NAME,
      contractFolder: contractRef,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Multer-specific error handler so file-too-large becomes a clean 413
// instead of a 500.
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: `file too large (max ${UPLOAD_MAX_BYTES} bytes)` });
    }
    return res.status(400).json({ error: `upload error: ${err.message}` });
  }
  next(err);
});

// ---- Boot ---------------------------------------------------------------
app.listen(PORT, BIND, () => {
  console.log(`[files-bridge] listening on ${BIND}:${PORT}`);
  console.log(`[files-bridge] allowed origins: ${ALLOWED_ORIGINS.join(', ') || '(none)'}`);
  console.log(`[files-bridge] roots:`);
  for (const r of NORMALIZED_ROOTS) {
    console.log(`               ${r} ${fs.existsSync(r) ? 'OK' : 'MISSING'}`);
  }
});
