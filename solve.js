// A faster drop-in for makefun-diff 1.0.0.
//
// Same answer, byte for byte: the same line splitting, the same Myers edit
// script (longest common prefix, then longest common suffix, then the greedy
// search with the deletion-preferred tie-break, no edge pruning, snakes
// followed as far as they go, first path to reach both ends), the same patch
// format (header, hunks with 3 lines of context, deletions before insertions,
// "%" after a line with no newline).
//
// Where the reference keeps a linked list of path components per diagonal
// (one object per cell, one per snake), this keeps the search in flat
// Int32Arrays: one V snapshot per edit depth d, V[d] holding, per diagonal k,
// the furthest old-line count reached after the snake. The edit script is
// then rebuilt by walking those snapshots backwards, applying the same
// tie-break at every step, so the script it rebuilds is the same one the
// forward search found. Lines are interned to integer ids once, so every
// comparison in the search is an integer comparison.
//
// Written fresh for this entry; no code is copied from the reference.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** The patch's first word, and the kept lines a hunk shows around a change. */
const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

/** Interned lines: id -> the line, newline included, or bare when it had none. */
const lineIds = new Map();
const lineText = [];

/** One id per distinct line, shared by every case this process answers. */
function intern(line) {
  let id = lineIds.get(line);
  if (id === undefined) {
    id = lineText.length;
    lineIds.set(line, id);
    lineText.push(line);
  }
  return id;
}

/**
 * A text's lines as integer ids: cut after every "\n", a last line with no
 * "\n" a line too, the empty text no lines at all.
 */
function tokenize(text) {
  const ids = [];
  let start = 0;
  for (;;) {
    const at = text.indexOf('\n', start);
    if (at === -1) break;
    ids.push(intern(text.slice(start, at + 1)));
    start = at + 1;
  }
  if (start < text.length) ids.push(intern(text.slice(start)));
  return Int32Array.from(ids);
}

// ---------------------------------------------------------------- Myers's search

/** Flat snapshots of V, one per depth: V[d] starts at d*d and holds 2d+1 entries. */
let snap = new Int32Array(1 << 20);
let snapCap = snap.length;

/** Grow the snapshot buffer so it holds (need) entries, keeping what is in it. */
function ensureSnap(need) {
  if (need <= snapCap) return;
  let next = snapCap;
  while (next < need) next *= 2;
  const grown = new Int32Array(next);
  grown.set(snap.subarray(0, snapCap));
  snap = grown;
  snapCap = next;
}

/** The runs of the edit script of a into b: [{ kind, count }], in order. */
function myersRuns(a, b) {
  const n = a.length;
  const m = b.length;
  // Depth 0: the snake from the start.
  let x = 0;
  while (x < n && x < m && a[x] === b[x]) x++;
  snap[0] = x;
  if (x === n && x === m) return [{ kind: KEEP, count: n }];

  // The forward search: for d = 1, 2, ... and each diagonal k from -d to d
  // in steps of 2, the furthest old count on k is one old line past the
  // (d-1)-point on k-1 (a deletion) or the (d-1)-point on k+1 (an
  // insertion), whichever reaches further into the old text, the deletion
  // when both reach one point; a move past either text's end is no
  // candidate. From there the snake runs as far as it goes. The first
  // diagonal to reach both ends ends the search, at depth D.
  let D = -1;
  const maxEdit = n + m;
  outer: for (let d = 1; d <= maxEdit; d++) {
    ensureSnap((d + 1) * (d + 1));
    const base = d * d;
    const pbase = (d - 1) * (d - 1);
    const end = 2 * d;
    for (let i = 0; i <= end; i += 2) {
      const k = i - d;
      let xv = -1;
      if (i >= 2) {
        const del = snap[pbase + i - 2];
        if (del >= 0 && del < n) {
          const xd = del + 1;
          if (xd > xv) xv = xd;
        }
      }
      if (i <= end - 2) {
        const ins = snap[pbase + i];
        if (ins >= 0 && ins < m + k + 1) {
          if (ins > xv) xv = ins;
        }
      }
      if (xv < 0) {
        snap[base + i] = -1;
        continue;
      }
      let yv = xv - k;
      while (xv < n && yv < m && a[xv] === b[yv]) {
        xv++;
        yv++;
      }
      snap[base + i] = xv;
      if (xv === n && yv === m) {
        D = d;
        break outer;
      }
    }
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // The script, rebuilt backwards from (n, m): at each depth the same
  // tie-break over the same snapshots picks the step the search took, and
  // the snake between the landing point and the depth's furthest point is
  // all kept lines.
  const runs = [];
  const addRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  let cx = n;
  let cy = m;
  for (let d = D; d >= 1; d--) {
    const k = cx - cy;
    const pbase = (d - 1) * (d - 1);
    const j = k + d;
    let del = -1;
    let ins = -1;
    if (j >= 2) {
      const v = snap[pbase + j - 2];
      if (v >= 0 && v < n) del = v + 1;
    }
    if (j <= 2 * d - 2) {
      const v = snap[pbase + j];
      if (v >= 0 && v < m + k + 1) ins = v;
    }
    if (del >= ins) {
      // A deletion: the snake ran from (del, del - k) to (cx, cy).
      addRun(KEEP, cx - del);
      addRun(DELETE, 1);
      cx = del - 1;
      cy = del - k;
    } else {
      // An insertion: the snake ran from (ins, ins - k) to (cx, cy).
      addRun(KEEP, cy - (ins - k));
      addRun(INSERT, 1);
      cx = ins;
      cy = ins - k - 1;
    }
  }
  addRun(KEEP, cx);
  runs.reverse();
  return runs;
}

// ---------------------------------------------------------------- the patch

/** One patch line: its op, the line, a newline, and "%" when it had none. */
function pushLine(out, op, id) {
  const line = lineText[id];
  if (line.charCodeAt(line.length - 1) === 10) out.push(op, line);
  else out.push(op, line, '\n%\n');
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const midA = a.subarray(prefix, n - suffix);
  const midB = b.subarray(prefix, m - suffix);
  let midRuns;
  if (midA.length === 0 && midB.length === 0) midRuns = [];
  else if (midA.length === 0) midRuns = [{ kind: INSERT, count: midB.length }];
  else if (midB.length === 0) midRuns = [{ kind: DELETE, count: midA.length }];
  else midRuns = myersRuns(midA, midB);

  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  pushRun(KEEP, prefix);
  for (const r of midRuns) pushRun(r.kind, r.count);
  pushRun(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) pushLine(out, '=', a[at]);
      for (let i = 0; i < c.dels; i++) pushLine(out, '-', a[c.o + i]);
      for (let i = 0; i < c.ins; i++) pushLine(out, '+', b[c.p + i]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine(out, '=', a[at]);
  }
  return out.join('');
}
