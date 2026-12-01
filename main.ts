// Token radar entry, radar-11 (Node 22+, standard library only).
//
// One sealed snapshot in, one ranked board out. The program reads
// /input/snapshot.json (or --input <file|dir>), scores every rankable
// pre-token protocol with the model in lib/model.ts, and writes the board,
// the dashboard's data, the dashboard itself, the screenshots and the
// dossier to /output (or MAKEFUN_OUTPUT_DIR outside the grader).
//
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
//
// Determinism is a property of the output, not a hope: every sort carries
// a slug tie-break, the bootstrap refits run on a fixed seed, and no
// timestamp or random value enters any file — two runs on the same snapshot
// write the same bytes, which the gate then checks.

import { cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, fnv1a, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));

// Caps the gate enforces, checked here first so a bad build fails loud
// and early instead of passing a dossier the gate then refuses. The
// dashboard text cap is the binding one: the page must stay under it.
const LIMIT = {
  textBytes: 65_536,
  imageBytes: 524_288,
  imageLong: 1440,
  imageShort: 800,
  imageMax: 4,
  fileName: /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/,
  dashboardFiles: 400,
  dashboardTotal: 4_194_304,
};

// Every failure is this class: run() catches it once, prints one line and
// exits 1, so no step can die halfway through a write without saying so.
class Abort extends Error {}

/** argv into { name: value } for --name value and --name=value pairs. */
function flagsOf(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 2) out[a.slice(2, eq)] = a.slice(eq + 1);
    else if (i + 1 < argv.length) out[a.slice(2)] = argv[++i];
  }
  return out;
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Image dimensions from the header bytes; null when the file is neither PNG nor JPEG. */
function imageSize(buf) {
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  if (buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) return null;
      const marker = buf[off + 1];
      const span = buf.readUInt16BE(off + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { h: buf.readUInt16BE(off + 5), w: buf.readUInt16BE(off + 7) };
      }
      off += 2 + span;
    }
  }
  return null;
}

// Each step takes the shared state and returns one report line. The steps
// run in order; a step that throws Abort stops the run before any later
// step writes.
const steps = [
  async function locateInput(s) {
    const given = s.flags.input ?? '/input';
    s.snapshotPath = given.endsWith('.json') ? given : join(given, 'snapshot.json');
    if (!(await exists(s.snapshotPath))) {
      throw new Abort(`no snapshot at ${s.snapshotPath}: pass --input <snapshot.json|directory> or mount the sealed /input`);
    }
    s.outDir = s.flags.output ?? s.env.MAKEFUN_OUTPUT_DIR ?? '/output';
    return `input ${s.snapshotPath} -> ${s.outDir}`;
  },
  async function score(s) {
    s.snapshot = parseSnapshot(await readFile(s.snapshotPath, 'utf8'));
    const { board, radar } = buildRadar(s.snapshot);
    const issue = boardIssue(board, s.snapshot);
    if (issue !== null) throw new Abort(`the model wrote a board the gate refuses: ${issue}`);
    // The dashboard recomputes this over the board it renders and shows whether it matches.
    radar.checksum = fnv1a(JSON.stringify({ rows: board }));
    await mkdir(s.outDir, { recursive: true });
    await writeFile(join(s.outDir, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
    await writeFile(join(s.outDir, 'data.js'), dataScript(radar));
    s.board = board;
    s.radar = radar;
    return `${s.snapshot.protocols.length} protocols, ${s.snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${radar.early_size} early, ${radar.live_size} live set aside)`;
  },
  async function copyDashboard(s) {
    const from = join(HERE, 'dashboard');
    const to = join(s.outDir, 'dashboard');
    await mkdir(to, { recursive: true });
    const names = (await readdir(from, { withFileTypes: true }))
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
    if (names.length === 0) throw new Abort('dashboard/ is empty: the page is the entry');
    for (const n of names) await cp(join(from, n), join(to, n));
    s.dashboardFiles = names;
    return `dashboard: ${names.length} files`;
  },
  async function copyShots(s) {
    const from = join(HERE, 'screenshots');
    const to = join(s.outDir, 'screenshots');
    await mkdir(to, { recursive: true });
    const names = (await readdir(from, { withFileTypes: true }))
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
    // Three are required (board, detail, filtered); a fourth, the model
    // tab, is double insurance — the gate only checks the images are
    // legal, never their content, so the shots are viewed by eye before
    // this runs.
    if (names.length < 3) {
      throw new Abort(`screenshots/ holds ${names.length} image${names.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view`);
    }
    for (const name of names) {
      if (!LIMIT.fileName.test(name)) {
        throw new Abort(`screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters`);
      }
      const buf = await readFile(join(from, name));
      if (buf.length > LIMIT.imageBytes) {
        throw new Abort(`screenshots/${name} is ${buf.length} bytes: the gate caps one at ${LIMIT.imageBytes}`);
      }
      const dims = imageSize(buf);
      if (dims === null) throw new Abort(`screenshots/${name} is not a whole PNG or JPEG`);
      const long = Math.max(dims.w, dims.h);
      const short = Math.min(dims.w, dims.h);
      if (long > LIMIT.imageLong || short < LIMIT.imageShort) {
        throw new Abort(`screenshots/${name} is ${dims.w}x${dims.h}: the long side caps at ${LIMIT.imageLong} and the short side floors at ${LIMIT.imageShort}`);
      }
      await cp(join(from, name), join(to, name));
    }
    s.shots = names;
    return `screenshots: ${names.length} images`;
  },
  async function seal(s) {
    await writeFile(
      join(s.outDir, 'dossier.json'),
      buildDossier(s.outDir, {
        text_max_bytes: LIMIT.textBytes,
        screenshots: { max: LIMIT.imageMax, max_bytes: LIMIT.imageBytes },
        dashboard: { max_files: LIMIT.dashboardFiles, max_bytes: LIMIT.dashboardTotal },
      }),
    );
    return `dossier: sealed`;
  },
];

async function run(argv, env) {
  const s = { flags: flagsOf(argv), env };
  const lines = [];
  for (const step of steps) lines.push(await step(s));
  process.stdout.write(`token radar: ${lines.join('\n token radar: ')}\n`);
}

run(process.argv.slice(2), process.env).catch((err) => {
  process.stderr.write(`token radar: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
