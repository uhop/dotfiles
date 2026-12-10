// share/playbash/runner.js — playbook execution machinery.
//
// Everything that actually spawns a child process and surfaces its output
// to the user lives here:
//
//   - ACTIVE_CHILDREN registry + SIGINT/SIGTERM/SIGHUP handlers (top-level
//     side effect of importing this module — installs once per process).
//     A lone Ctrl-C at a live display interrupts one host's current
//     section; a second within 2 s, and SIGTERM/SIGHUP, cancel everything.
//   - probeConnectivity: parallel preflight ssh ping for offline detection.
//   - buildRemoteCommand / buildExecCommand: ssh command line builders.
//   - The stuck-on-input detector (regex over recent output + idle watchdog).
//   - runHost: spawn one playbook child, tee its output to a log, fetch
//     and parse the sidecar after exit.
//   - runHostSingle: single-host wrapper around runHost with a Rectangle.
//   - runRemote: single-host remote run (installed copies, else pushed).
//   - runLocally: single-host @self run as a direct child.
//   - runFanout: multi-host parallel runs through the StatusBoard.
//   - validateCustomPlaybookPath: slash-convention path validator.
//   - expandTemplate: tiny per-host template substitution.
//
// The dispatcher in executable_playbash imports {runRemote, runLocally,
// runFanout, probeConnectivity, validateCustomPlaybookPath, expandTemplate}.

import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {accessSync, constants, createWriteStream, existsSync, mkdirSync, readFileSync, statSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import {
  COLOR,
  HostSlot,
  Rectangle,
  StatusBoard,
  buildStatusLine,
  sanitizeForRect,
  truncateStatus,
} from './render.js';
import {isSelfAddress} from './inventory.js';
import {
  aggregateEvents,
  formatPlainFanoutReport,
  formatPlainReport,
  parseSidecar,
  renderAggregated,
  renderSummary,
} from './sidecar.js';
import {
  ensureWrapper,
  sshRun,
  stagePlaybookDir,
  stagePlaybookFiles,
} from './staging.js';
import {
  LOG_DIR,
  PLAYBOOK_DIR,
  PLAYBOOK_PREFIX,
  STAGING_DIR,
  WRAPPER_MANAGED,
} from './paths.js';
import {die} from './errors.js';
import {shellQuotePath} from './shell-escape.js';
import {run} from './subprocess.js';

// --- global child registry + cleanup on signals ---
//
// Every spawn that owns a process group (detached:true) registers itself
// here so a top-level SIGINT/SIGTERM/SIGHUP can kill the entire group
// before the runner exits. Without this, Ctrl+C delivers SIGINT only to
// node — detached children are in a different process group and survive
// as orphans (bash playbook → upd → sudo blocked on a password prompt).
// Verified on macOS: previously a stuck `playbash run @self daily`
// followed by Ctrl+C left bash + sudo behind indefinitely.
//
// For ssh-backed runs there is a second cleanup channel needed because
// of how ssh ControlMaster multiplexing works: killing the local ssh
// mux client only sends a channel-close to the master, which keeps the
// underlying TCP connection alive and never tells sshd that anything
// went wrong. The remote sshd-session keeps running, never SIGHUPs the
// wrapper, and the wrapper's POLLHUP/EPIPE detectors never fire either.
// Result: the entire bash → playbook → chezmoi → install-packages →
// doas subtree on the target survives as an orphan, holding state
// locks etc. (Observed against the full Linux fleet 2026-04-11.)
//
// The fix: the wrapper writes its remote PID to stdout as the first
// line (`__playbash_wrap_pid <pid>\n`) before pty.fork. The runner
// parses this preamble out of the per-host stream and stores it in
// REMOTE_KILLABLE keyed by the local ssh child PID. On signal cleanup,
// the runner sends `ssh host kill -TERM <remote-pid>` over a *fresh*
// channel — the master happily accepts new channels even when an old
// one is stuck — which delivers SIGTERM directly to the orphaned
// wrapper. The wrapper's signal handler then killpgs its bash subtree
// the way it was always supposed to.
const ACTIVE_CHILDREN = new Set();
const REMOTE_KILLABLE = new Map(); // local ssh pid → {address, remotePid, features}
const HOST_INTERRUPTERS = new Map(); // host name → () => interrupt outcome

export function registerChild(child) {
  if (!child || !child.pid) return;
  ACTIVE_CHILDREN.add(child);
  child.once('close', () => {
    ACTIVE_CHILDREN.delete(child);
    REMOTE_KILLABLE.delete(child.pid);
  });
}

// Mark a local ssh child as having a remote wrapper that needs to be
// killed via a fresh ssh channel on cleanup. Called by makeRemoteChild
// at spawn time; the remote PID is filled in later when the wrapper's
// preamble line lands in the chunk handler.
function trackRemoteWrapper(child, address) {
  if (!child || !child.pid) return;
  REMOTE_KILLABLE.set(child.pid, {
    address,
    remotePid: null,
    features: new Set()
  });
}

// Called from runHost's chunk handler once the `__playbash_wrap_pid N`
// line has been parsed out of the head of the stream.
function recordRemoteWrapperPid(localPid, remotePid, features) {
  const entry = REMOTE_KILLABLE.get(localPid);
  if (entry) {
    entry.remotePid = remotePid;
    entry.features = features;
  }
}

function signalGroup(child, sig) {
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {}
  }
}

function killAllChildren(sig) {
  for (const child of ACTIVE_CHILDREN) signalGroup(child, sig);
}

// Run `script` on a host over a fresh ssh channel. Resolves true when it
// exits 0, false on a failure or after a 4-second timeout. Never throws.
// Detached, so a later Ctrl-C at the terminal cannot cut it short.
function remoteSignal(address, script) {
  return new Promise(resolve => {
    let done = false;
    const finish = ok => { if (!done) { done = true; resolve(ok); } };
    let proc;
    try {
      proc = spawn('ssh', [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=3',
        address, '--', script,
      ], {stdio: ['ignore', 'ignore', 'ignore'], detached: true});
    } catch {
      finish(false);
      return;
    }
    proc.on('error', () => finish(false));
    proc.on('close', code => finish(code === 0));
    setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      finish(false);
    }, 4000).unref();
  });
}

// SIGTERM, give the wrapper half a second to killpg its subtree and exit,
// then SIGKILL whatever's left.
function killRemoteWrapper(address, remotePid) {
  return remoteSignal(
    address,
    `kill -TERM ${remotePid} 2>/dev/null; sleep 0.5; kill -KILL ${remotePid} 2>/dev/null; true`
  );
}

// --- Ctrl-C: interrupt one host, or cancel everything ---
//
// runHostSingle and runFanout register their live display: `finish` clears
// it, and `interrupt`, set when the display is on a terminal, picks the
// host on screen and interrupts its current section. `interrupt` returns
// false when it has nothing to act on, and the press then cancels
// everything, as does every SIGINT without one (no terminal, put/get), a
// second SIGINT within INTERRUPT_REPEAT_MS, SIGTERM, and SIGHUP.
const INTERRUPT_REPEAT_MS = 2000;
const INTERRUPT_LOOKBACK_MS = 1000;
const INTERRUPT_NOTICE_MS = 3000;
const INTERRUPT_HINT = `again within ${INTERRUPT_REPEAT_MS / 1000} s cancels the run`;
let liveDisplay = null;
let lastInterruptAt = -Infinity;

function setLiveDisplay(display) {
  liveDisplay = display;
}

// Interrupt one running host. Returns null when the host is not running,
// else {kind, delivered}: `section` (a SIGINT for its playbook is on the
// way; `delivered` resolves to whether it landed), `host` (its wrapper
// predates the SIGUSR1 handler, so the host was stopped as a whole), or
// `starting` (its wrapper PID has not arrived yet; nothing was sent).
function interruptHost(hostName) {
  const interrupter = HOST_INTERRUPTERS.get(hostName);
  return interrupter ? interrupter() : null;
}

function describeInterrupt(hostName, outcome) {
  if (!outcome)
    return `Ctrl-C: ${hostName} had finished; nothing sent · ${INTERRUPT_HINT}`;
  if (outcome.kind === 'section')
    return `Ctrl-C: sent an interrupt to ${hostName}'s current section · ${INTERRUPT_HINT}`;
  if (outcome.kind === 'host')
    return `Ctrl-C: stopped ${hostName}; its wrapper predates section interrupts · ${INTERRUPT_HINT}`;
  return `Ctrl-C: ${hostName} is still starting; nothing sent · ${INTERRUPT_HINT}`;
}

const undelivered = hostName =>
  `Ctrl-C: the interrupt did not reach ${hostName}`;

let cleaningUp = false;
process.on('SIGINT', () => {
  if (cleaningUp) return;
  const now = Date.now();
  const repeat = now - lastInterruptAt <= INTERRUPT_REPEAT_MS;
  lastInterruptAt = now;
  if (!repeat && liveDisplay?.interrupt?.(now)) return;
  cancelAll('SIGINT');
});
for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => cancelAll(sig));

function cancelAll(sig) {
  if (cleaningUp) return;
  cleaningUp = true;
  // A message written into a live display shifts the rows it redraws.
  liveDisplay?.finish();
  const localCount = ACTIVE_CHILDREN.size;
  const remoteEntries = [...REMOTE_KILLABLE.values()].filter(e => e.remotePid);
  if (localCount > 0 || remoteEntries.length > 0) {
    const parts = [];
    if (localCount > 0) parts.push(`${localCount} local`);
    if (remoteEntries.length > 0) parts.push(`${remoteEntries.length} remote`);
    process.stderr.write(
      `\nplaybash: ${sig} received, terminating ${parts.join(' + ')} child(ren)\n`
    );
  }
  // Local SIGTERM is synchronous and immediate.
  killAllChildren('SIGTERM');
  // Remote kills run in parallel over fresh ssh channels. We give them
  // up to 2 seconds to land before exiting; the per-host kill itself
  // has a 4-second ceiling but we don't want to sit on Ctrl+C waiting
  // for slow networks.
  cleanupAndExit(remoteEntries);
}

async function cleanupAndExit(remoteEntries) {
  if (remoteEntries.length > 0) {
    const kills = remoteEntries.map(e => killRemoteWrapper(e.address, e.remotePid));
    await Promise.race([
      Promise.all(kills),
      new Promise(r => setTimeout(r, 2000)),
    ]);
  } else {
    // Match the old 500ms grace for local-only cleanups.
    await new Promise(r => setTimeout(r, 500));
  }
  process.exit(130);
}

// --- preflight connectivity check ---

// Classify ssh stderr into a short human-readable reason.
// Mirrors the categorisation in doctor.js but returns a single word/phrase
// suitable for the status board and the preflight notice line.
function classifySshFailure(stderr, timedOut) {
  if (timedOut) return 'timeout';
  const s = stderr.toLowerCase();
  if (s.includes('host key verification failed')) return 'host key';
  if (s.includes('permission denied'))            return 'auth denied';
  if (s.includes('connection timed out'))          return 'timeout';
  if (s.includes('connection refused'))            return 'refused';
  if (s.includes('no route to host'))              return 'no route';
  if (s.includes('could not resolve hostname') || s.includes('name or service not known'))
    return 'unknown host';
  if (s.includes('kex_exchange_identification'))   return 'connection drop';
  return 'offline';
}

// Pre-flight connectivity check. Parallel `ssh -o ConnectTimeout=2 true`
// for every target. Returns {online, offline} arrays of {name, address}
// and a `reasons` Map<name, string> for offline hosts.
export async function probeConnectivity(targets) {
  const results = await Promise.all(
    targets.map(async ({name, address}) => {
      const r = await run('ssh', [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=2',
        address, '--', 'true'
      ]);
      return {
        name, address,
        online: r.code === 0,
        reason: r.code === 0 ? null : classifySshFailure(r.stderr, r.timedOut),
      };
    })
  );
  const reasons = new Map();
  for (const r of results) if (!r.online) reasons.set(r.name, r.reason);
  return {
    online: results.filter(r => r.online).map(({name, address}) => ({name, address})),
    offline: results.filter(r => !r.online).map(({name, address}) => ({name, address})),
    reasons,
  };
}

// --- Remote PTY wrapper ---
//
// The actual wrapper is a Python script deployed to every managed host
// at ~/.local/libs/playbash-wrap.py via chezmoi. See that file for the
// rationale (PTY allocation, POLLHUP-on-stdout disconnect detection,
// signal-driven killpg cleanup of the bash subtree).
//
// All this function does is build the remote shell command line.
//
// Trust split: `reportPath` (randomBytes hex), `hostName` (validated
// against [a-zA-Z0-9._-]), `cols`/`rows` (integers), `libs` (constant or
// null), `wrapperPath` (constant, either `~/.local/libs/playbash-wrap.py`
// or `${STAGING_DIR}/playbash-wrap.py`) are all trusted and emitted raw.
// `playbookPath` is the one field that can carry operator-supplied bytes
// — for a push of a single-file custom playbook with a space in its
// basename, it's `${STAGING_DIR}/space test.sh`. `shellQuotePath` quotes
// the non-tilde suffix so the remote shell treats it as one word while
// still expanding the leading `~/`. `exec` so python becomes the direct
// child of sshd's session shell — no intermediate bash -c layer to
// absorb signals.
//
// `installed` runs the copies chezmoi put on the host, behind a guard that
// answers with the wrapper's own "not here" line when either is missing,
// so the runner pushes this machine's copies instead (see runInstalledFirst).
function buildRemoteCommand({
  reportPath,
  hostName,
  cols,
  rows,
  playbookPath,
  wrapperPath,
  libs,
  installed
}) {
  return (
    (installed
      ? `[ -f ${wrapperPath} ] && [ -x ${shellQuotePath(playbookPath)} ] || ` +
        `{ echo __playbash_wrap_noexec; exit 127; }; `
      : '') +
    `LC_ALL=C ` +
    `PLAYBASH_REPORT=${reportPath} ` +
    `PLAYBASH_HOST=${hostName} ` +
    (libs ? `PLAYBASH_LIBS=${libs} ` : '') +
    `PLAYBASH_WRAP_FEATURES=int ` +
    `COLUMNS=${cols} LINES=${rows} ` +
    `exec python3 -u ${wrapperPath} ${shellQuotePath(playbookPath)}`
  );
}

// Build a remote command line for `playbash exec` — runs an arbitrary
// command through the PTY wrapper, no playbook or sidecar.
function buildExecCommand({cols, rows, command, wrapperPath, installed}) {
  const escaped = command.replace(/'/g, "'\\''");
  return (
    (installed
      ? `[ -f ${wrapperPath} ] || { echo __playbash_wrap_noexec; exit 127; }; `
      : '') +
    `LC_ALL=C ` +
    `PLAYBASH_WRAP_FEATURES=int ` +
    `COLUMNS=${cols} LINES=${rows} ` +
    `exec python3 -u ${wrapperPath} bash -c '${escaped}'`
  );
}

// --- Interactive input detection ---
//
// A playbook can hang waiting for input it can't get — most commonly a
// `sudo` password prompt from `chezmoi update` when it needs to install
// a system package. We don't have stdin connected to the remote (and
// don't want to), so the prompt would just sit there forever.
//
// We detect two signals from the captured output stream:
//
//   1. Regex match on a sliding window of recent output. Strong signal,
//      fires immediately, very low false-positive risk because the
//      patterns are specific to known prompts.
//   2. Idle threshold — no chunks received for N seconds while the
//      child is still alive. Weak signal, generous default (90s) to
//      avoid killing legitimate slow operations like apt downloads.
//
// On detection: SIGTERM the child, then SIGKILL after a short grace
// period if it hasn't exited. For ssh-backed hosts the remote wrapper is
// also killed via a fresh channel (its TERM handler killpgs the bash
// subtree) — otherwise ControlMaster keeps the remote subtree alive as an
// orphan needing a manual `pkill -f playbash` on the target. Playbook
// steps are idempotent by contract, so post-kill re-runs need no cleanup.
// The host's status word becomes either `needs sudo` (regex matched) or
// `stuck (idle)` (threshold tripped).
// In the summary the host shows as a failure (✗), but with the distinct
// status word so the user can tell it apart from a real non-zero exit.

// Patterns indicating the playbook is hung waiting for input it can't get.
//   - `[sudo] password for X:` — generic Linux sudo
//   - `[sudo: authenticate] Password:` — sudo on some hosts
//   - `doas (user@host) password:` — opendoas
//   - `Password:` alone — su, ssh, mosh
//   - `Sorry, try again` — sudo's first-failure retry message
//   - `sudo: a terminal is required` — macOS sudo's "no tty" error
//     (different from a prompt, but means the same thing for us:
//     this host needs interactive sudo and we can't help here)
const STDIN_PROMPT_RE =
  /(?:\[sudo[^\]]*\]\s*[Pp]assword|^doas\s*\([^)]*\)\s*password|^Password:\s*$|Sorry, try again|sudo: a terminal is required)/m;
const STDIN_RECENT_BUF_MAX = 4096; // bytes of sliding window for regex
const STDIN_KILL_GRACE_MS = 5000; // SIGTERM → SIGKILL grace period
const TAIL_MAX_LINES = 3; // last N non-blank lines kept for failure context

// Idle threshold in seconds. 0 disables the idle check (regex stays
// active). Default 90s — generous enough that apt downloads and brew
// from-source compiles don't trip it, while still catching real hangs.
function stdinWatchTimeoutMs() {
  const raw = process.env.PLAYBASH_STDIN_WATCH_TIMEOUT;
  if (raw === undefined) return 90 * 1000;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return 90 * 1000;
  return n * 1000;
}

// --- runHost: spawn + capture + sidecar fetch ---

// Spawn the playbook child for one host, tee its raw output to the log
// file, hand sanitized chunks to the caller via `onChunk`, fetch and parse
// the sidecar after exit, and return everything the caller needs to render
// a summary. Does NOT touch the terminal directly (no Rectangle, no
// status line, no exit). Both the single-host wrapper and the fan-out
// runner go through here.
//
// Throws on spawn failure; sidecar fetch errors are non-fatal (logged to
// stderr) and result in an empty event list.
async function runHost({
  playbook,
  hostName,
  makeChild,
  getSidecarText,
  onChunk,
  sudoPassword
}) {
  const cols = process.stdout.columns || 80;
  const rows = process.stdout.rows || 24;

  const logDir = join(LOG_DIR, hostName, playbook);
  mkdirSync(logDir, {recursive: true});
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = join(logDir, `${stamp}.log`);
  const log = createWriteStream(logPath);

  const start = Date.now();

  // Stuck-on-input detector state. `stuckReason` is null until a signal
  // fires; after that it's 'sudo', 'wrong password', 'idle', or
  // 'interrupted' (Ctrl-C stopped a host whose wrapper predates SIGUSR1).
  let stuckReason = null;
  let recentBuf = '';
  let lastChunkAt = Date.now();
  let idleTimer = null;
  let killTimer = null;
  const idleTimeoutMs = stdinWatchTimeoutMs();

  // Rolling tail of the last N non-blank lines (from stdout AND stderr)
  // for the post-run failure-context display. ANSI codes are stripped
  // before storing so the printed context stays clean.
  const tailBuf = [];
  let tailLineFragment = '';
  const appendToTail = textChunk => {
    const cleaned = textChunk
      .toString('utf8')
      .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '') // strip CSI
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // strip OSC
      .replace(/\r/g, '');
    tailLineFragment += cleaned;
    const lines = tailLineFragment.split('\n');
    tailLineFragment = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      tailBuf.push(line.trim());
      if (tailBuf.length > TAIL_MAX_LINES) tailBuf.shift();
    }
  };

  let noExec = false;
  let result;
  try {
    result = await new Promise((resolve, reject) => {
      let child;
      try {
        child = makeChild({cols, rows});
      } catch (err) {
        reject(err);
        return;
      }
      registerChild(child);

      const killChild = reason => {
        if (stuckReason) return;
        stuckReason = reason;
        // Send to the entire process group, not just the immediate child.
        // The child may be a shell that's blocked in `wait()` on a
        // foreground subprocess (e.g. `sleep`); SIGTERM to the shell
        // alone can leave the subprocess running and keep the stdout
        // pipe open, which delays our `close` event indefinitely.
        // Killing the group hits the shell AND its descendants.
        // The spawn must use `detached: true` for this to work — see the
        // makeChild call sites.
        signalGroup(child, 'SIGTERM');
        // Remote cleanup on every stuck cancel (decision 2026-07-11): a hung
        // host otherwise needs a manual `pkill -f playbash` on the target.
        // Playbook steps are idempotent by contract — after the kill, re-running
        // the playbook interactively on that host must need no cleanup.
        const entry = REMOTE_KILLABLE.get(child.pid);
        if (entry && entry.remotePid) void killRemoteWrapper(entry.address, entry.remotePid);
        // Under ssh ControlMaster, SIGTERM kills the mux client but the
        // master may keep the channel's pipes open. Destroying the stdio
        // streams unblocks the 'close' event so runHost can resolve.
        try { child.stdout.destroy(); } catch {}
        try { child.stderr.destroy(); } catch {}
        if (child.stdin) try { child.stdin.destroy(); } catch {}
        killTimer = setTimeout(() => signalGroup(child, 'SIGKILL'), STDIN_KILL_GRACE_MS);
      };

      // See interruptHost. A local child is its playbook's process group,
      // so SIGINT goes straight to it; a remote one goes through the
      // wrapper's SIGUSR1, unless the wrapper predates it, where SIGUSR1
      // would end the wrapper without cleanup.
      HOST_INTERRUPTERS.set(hostName, () => {
        const entry = REMOTE_KILLABLE.get(child.pid);
        if (!entry) {
          signalGroup(child, 'SIGINT');
          return {kind: 'section', delivered: Promise.resolve(true)};
        }
        if (!entry.remotePid) return {kind: 'starting'};
        if (entry.features.has('int')) {
          return {
            kind: 'section',
            delivered: remoteSignal(
              entry.address,
              `kill -USR1 ${entry.remotePid}`
            )
          };
        }
        killChild('interrupted');
        return {kind: 'host'};
      });

      // Idle watchdog. Only armed when the user hasn't disabled it via
      // PLAYBASH_STDIN_WATCH_TIMEOUT=0. Polls at half the threshold,
      // capped at 5s, floored at 1s — so a 90s threshold polls every
      // 5s, a 2s test threshold polls every 1s.
      if (idleTimeoutMs > 0) {
        const pollMs = Math.max(
          1000,
          Math.min(5000, Math.floor(idleTimeoutMs / 2))
        );
        idleTimer = setInterval(() => {
          if (stuckReason) return;
          if (Date.now() - lastChunkAt > idleTimeoutMs) killChild('idle');
        }, pollMs);
      }

      let sudoInjections = 0;
      const WRONG_PASSWORD_RE = /Sorry, try again|Authentication failed/;

      const checkForStuck = chunk => {
        recentBuf = (recentBuf + chunk.toString('utf8')).slice(
          -STDIN_RECENT_BUF_MAX
        );
        if (stuckReason) return;

        // Count how many password prompts have appeared so far.
        const promptMatches = recentBuf.match(new RegExp(STDIN_PROMPT_RE.source, 'gm'));
        const promptCount = promptMatches ? promptMatches.length : 0;

        if (sudoPassword) {
          // Inject on the first prompt only.
          if (sudoInjections === 0 && promptCount >= 1) {
            try { child.stdin.write(sudoPassword + '\n'); } catch {}
            sudoInjections = 1;
            return;
          }

          // After injection: wrong password if we see the failure message
          // OR a second prompt (meaning sudo rejected and re-prompted).
          if (sudoInjections > 0 && WRONG_PASSWORD_RE.test(recentBuf)) {
            killChild('wrong password');
            return;
          }
          if (sudoInjections > 0 && promptCount >= 2) {
            killChild('wrong password');
            return;
          }
          return;
        }

        // No --sudo: kill on prompt as before.
        if (promptCount >= 1) killChild('sudo');
      };

      // Strip the wrapper's `__playbash_wrap_pid <N>` preamble from the
      // very head of the stdout stream. The preamble exists so the
      // runner can kill the wrapper directly via a fresh ssh channel on
      // Ctrl+C — see the REMOTE_KILLABLE block at the top of this file.
      // Buffer the head until we see a newline OR 256 bytes (whichever
      // comes first); if we matched, store the PID and forward only the
      // post-newline bytes; otherwise forward as-is for backward compat
      // with hosts running the pre-fix wrapper.
      let preambleParsed = false;
      let preambleBuf = Buffer.alloc(0);
      const PREAMBLE_RE = /^__playbash_wrap_pid (\d+)((?: [a-z]+)*)\r?\n/;
      const NOEXEC_RE = /^__playbash_wrap_noexec\r?\n/;
      const stripPreamble = chunk => {
        if (preambleParsed) return chunk;
        preambleBuf = Buffer.concat([preambleBuf, chunk]);
        const nl = preambleBuf.indexOf(0x0a);
        if (nl < 0 && preambleBuf.length < 256) return null; // wait for more
        const head = preambleBuf.subarray(0, nl >= 0 ? nl + 1 : preambleBuf.length).toString('utf8');
        const m = head.match(PREAMBLE_RE);
        let rest;
        if (m && nl >= 0) {
          recordRemoteWrapperPid(
            child.pid,
            parseInt(m[1], 10),
            new Set(m[2].split(' ').filter(Boolean))
          );
          rest = preambleBuf.subarray(nl + 1);
        } else if (nl >= 0 && NOEXEC_RE.test(head)) {
          noExec = true;
          rest = preambleBuf.subarray(nl + 1);
        } else {
          rest = preambleBuf;
        }
        preambleParsed = true;
        preambleBuf = null;
        return rest;
      };

      child.stdout.on('data', chunk => {
        const trimmed = stripPreamble(chunk);
        if (trimmed === null) return; // still waiting for the preamble newline
        if (trimmed.length === 0) return;
        // Log gets the trimmed byte stream (forensic copy minus the
        // wrapper's preamble line). The display path gets the sanitized
        // version so terminal queries from remote tools cannot reach
        // the user's terminal regardless of mode.
        log.write(trimmed);
        if (onChunk) onChunk(sanitizeForRect(trimmed));

        lastChunkAt = Date.now();
        appendToTail(trimmed);
        checkForStuck(trimmed);
      });
      child.stderr.on('data', chunk => {
        log.write(chunk);
        // stderr does not feed the live display (rectangle / status board)
        // but it does feed the failure-context tail and the stuck-on-input
        // detector. macOS sudo writes its "a terminal is required" error
        // to stderr only — without this, the local @self path would
        // miss it entirely.
        lastChunkAt = Date.now();
        appendToTail(chunk);
        checkForStuck(chunk);
      });
      child.on('error', reject);
      child.on('close', (code, signal) => {
        HOST_INTERRUPTERS.delete(hostName);
        if (idleTimer) clearInterval(idleTimer);
        if (killTimer) clearTimeout(killTimer);
        resolve({code, signal});
      });
    });
  } catch (err) {
    HOST_INTERRUPTERS.delete(hostName);
    if (idleTimer) clearInterval(idleTimer);
    if (killTimer) clearTimeout(killTimer);
    await new Promise(resolve => log.end(resolve));
    throw new Error(`failed to spawn for ${hostName}: ${err.message}`);
  }

  await new Promise(resolve => log.end(resolve));
  // A host without the playbook ran nothing, so its log is empty noise.
  if (noExec) {
    try {
      if (statSync(logPath).size === 0) unlinkSync(logPath);
    } catch {}
  }

  // Flush any trailing partial line into the tail buffer (rare — most
  // stream chunks end on a newline — but matters for processes that die
  // mid-line without a final \n).
  if (tailLineFragment.trim()) {
    tailBuf.push(tailLineFragment.trim());
    if (tailBuf.length > TAIL_MAX_LINES) tailBuf.shift();
  }

  let events = [];
  if (!noExec) {
    try {
      const text = await getSidecarText();
      events = parseSidecar(text, hostName);
    } catch (err) {
      process.stderr.write(
        `playbash: failed to fetch sidecar for ${hostName}: ${err.message}\n`
      );
    }
  }

  // Emit a sidecar event for stuck-process detection so the notification
  // summary (--report) has a single source of truth for all actionable
  // events. The sidecar file on the remote host won't contain this (the
  // process was killed), so we inject it into the parsed events array.
  // A host stopped by Ctrl-C is the operator's own act, not a finding.
  if (stuckReason && stuckReason !== 'interrupted') {
    const stuckEvent = {
      ts: new Date().toISOString(),
      level: 'action',
    };
    if (stuckReason === 'sudo') {
      stuckEvent.kind = 'needs-sudo';
      stuckEvent.msg = 'playbook prompted for password';
    } else if (stuckReason === 'wrong password') {
      stuckEvent.kind = 'wrong-password';
      stuckEvent.msg = 'sudo password rejected';
    } else {
      stuckEvent.kind = 'stuck-idle';
      stuckEvent.msg = `no output for ${Math.round(idleTimeoutMs / 1000)}s`;
    }
    events.push(stuckEvent);
  }

  const elapsedMs = Date.now() - start;
  // A stuck run is treated as a failure regardless of how it exited
  // (the kill we delivered may show as `signal SIGTERM` or as a
  // wait-status from the wrapped script). The status word reflects the
  // detection signal so the user can distinguish "needs sudo" from a
  // genuine non-zero exit.
  // The noexec line means the host lacks the installed copies, and
  // runInstalledFirst pushes them; a run it does not retry reports a skip.
  const ok = noExec || (!stuckReason && !result.signal && result.code === 0);
  const statusWord = noExec
    ? 'skipped'
    : stuckReason
    ? stuckReason === 'sudo'
      ? 'needs sudo'
      : stuckReason === 'wrong password'
        ? 'wrong password'
        : stuckReason === 'interrupted'
          ? 'interrupted'
          : 'stuck (idle)'
    : result.signal
      ? `signal ${result.signal}`
      : `exit ${result.code}`;

  return {
    result,
    events,
    logPath,
    elapsedMs,
    ok,
    statusWord,
    stuckReason,
    noExec,
    tail: tailBuf
  };
}

// Run the host's installed copies first. A host without them answers "not
// here" at once, gets this machine's copies pushed, and runs again; a
// failed push is that host's failure. `attempt` is {makeChild,
// getSidecarText}; `pushAttempt` stages and returns the second one.
async function runInstalledFirst(runAttempt, attempt, pushAttempt) {
  const summary = await runAttempt(attempt);
  if (!summary.noExec || !pushAttempt || cleaningUp) return summary;
  let pushed;
  try {
    pushed = await pushAttempt();
  } catch (err) {
    return {
      result: {code: 1, signal: null},
      events: [],
      logPath: '',
      elapsedMs: summary.elapsedMs,
      ok: false,
      statusWord: truncateStatus(err.message),
      stuckReason: null,
      noExec: false,
      tail: [],
      label: '(pushed)'
    };
  }
  return {...(await runAttempt(pushed)), label: '(pushed)'};
}

// Single-host wrapper around runHost: owns a Rectangle for live output,
// prints the status line and summary, and exits with the host's exit
// code. Used by both the remote and local single-host paths.
async function runHostSingle({
  playbook,
  hostName,
  label,
  rectHeight,
  verbose,
  report,
  sudoPassword,
  makeChild,
  getSidecarText,
  pushAttempt
}) {
  const rect = new Rectangle(rectHeight);
  rect.start();

  let live = true;
  const note = text => {
    if (!live) return;
    if (rect.active) rect.feed(`\n${COLOR.magenta}${text}${COLOR.reset}\n`);
    else process.stderr.write(`${text}\n`);
  };
  setLiveDisplay({
    finish: () => {
      live = false;
      rect.finish();
    },
    interrupt:
      rect.active || process.stderr.isTTY
        ? () => {
            const outcome = interruptHost(hostName);
            if (!outcome) return false;
            note(describeInterrupt(hostName, outcome));
            outcome.delivered?.then(ok => ok || note(undelivered(hostName)));
            return true;
          }
        : null
  });

  let summary;
  try {
    summary = await runInstalledFirst(
      attempt =>
        runHost({
          playbook,
          hostName,
          ...attempt,
          sudoPassword,
          onChunk: chunk => {
            if (rect.active) rect.feed(chunk);
            else process.stdout.write(chunk);
          }
        }),
      {makeChild, getSidecarText},
      pushAttempt
    );
  } catch (err) {
    live = false;
    setLiveDisplay(null);
    rect.finish();
    die(err.message, 1);
  }

  live = false;
  setLiveDisplay(null);
  rect.finish();

  const elapsed = (summary.elapsedMs / 1000).toFixed(1);
  process.stderr.write(
    buildStatusLine({
      ok: summary.ok,
      hostName,
      playbook,
      label: summary.label ?? label,
      status: summary.statusWord,
      elapsed
    }) + '\n'
  );
  renderSummary(summary.events, {verbose});
  if (!summary.ok) {
    // Tail (last few non-blank output lines) gives the user the
    // actionable bit without making them open the log file.
    renderFailureTail(summary.tail);
    // Log path only on failure — when the run is fine, you don't reach
    // for the log; when it failed, you do. `playbash log` finds any past
    // run regardless. A failed push ran nothing and has none.
    if (summary.logPath) {
      process.stderr.write(`  ${COLOR.dim}↳ ${summary.logPath}${COLOR.reset}\n`);
    }
  }

  if (report) {
    const text = formatPlainReport({
      hostName,
      playbook,
      ok: summary.ok,
      statusWord: summary.statusWord,
      events: summary.events,
      logPath: summary.logPath,
      elapsedMs: summary.elapsedMs
    });
    if (text) process.stdout.write(text);
  }

  // Skip if a signal handler is already cleaning up — its async cleanup
  // will call process.exit(130) once the remote-kill ssh subprocesses
  // have had a chance to deliver their commands. Without this guard,
  // our normal exit could race with cleanup and cut it short.
  if (!cleaningUp) process.exit(summary.result.code ?? 1);
}

// Render the captured tail of output (last few non-blank lines) under a
// failed host's status line. Truncates each line to terminal width minus
// the indent so it doesn't wrap and break the surrounding layout.
function renderFailureTail(tail) {
  if (!tail || tail.length === 0) return;
  const cols = process.stderr.columns || process.stdout.columns || 80;
  const indent = '  … ';
  const max = Math.max(20, cols - indent.length);
  for (const line of tail) {
    let truncated = line;
    if (truncated.length > max) truncated = truncated.slice(0, max - 1) + '…';
    process.stderr.write(`${COLOR.dim}${indent}${truncated}${COLOR.reset}\n`);
  }
}

// --- shared utilities ---

// Tiny per-host template substitution. Today only `{host}` is used, but
// the regex form is general so future variables can slot in.
export function expandTemplate(template, vars) {
  return template.replace(/\{(\w+)\}/g, (m, key) => vars[key] ?? m);
}

// Validate a custom playbook path (slash convention). Returns 'file' or
// 'dir' on success, throws Error with a clear message on failure. The
// caller decides whether to die() or mark a single host as failed —
// fanout needs the latter so a malformed templated path doesn't kill
// in-flight runs on other hosts.
//
// File case: path must exist and be a regular file. The staging code
// chmods the uploaded copy +x on the remote, so a non-executable source
// file is fine — same as today.
//
// Directory case: must contain main.sh as the entry point, and main.sh
// must be a regular executable file. We require the executable bit on
// purpose so the playbook is "runnable by hand" inside the dir for
// debugging — same property the design doc calls out for single files.
export function validateCustomPlaybookPath(path) {
  if (!existsSync(path)) throw new Error(`script not found: ${path}`);
  const stats = statSync(path);
  if (stats.isDirectory()) {
    const entry = join(path, 'main.sh');
    if (!existsSync(entry)) {
      throw new Error(`directory playbook ${path} has no main.sh entry point`);
    }
    const entryStats = statSync(entry);
    if (!entryStats.isFile()) {
      throw new Error(`${entry} is not a regular file`);
    }
    if ((entryStats.mode & 0o111) === 0) {
      throw new Error(`${entry} must be executable (run: chmod +x ${entry})`);
    }
    return 'dir';
  }
  if (!stats.isFile()) {
    throw new Error(`${path} is not a regular file or directory`);
  }
  return 'file';
}

// --- shared spawn / job-prep helpers ---
//
// runRemote, runLocally, and runFanout's per-host launcher all build the
// same shapes: a "remote job" (wrapper path + playbook path + libs path,
// for ssh-backed runs) or a "local job" (childCmd + childArgs + env, for
// @self runs). Before extraction this was ~150 lines of duplication.
//
// Each helper either returns a value or throws Error. The caller decides
// whether to die() (single-host paths) or mark a per-host failure
// (fan-out path) — neither helper does any output of its own.

const SSH_BASE_ARGS = ['-o', 'BatchMode=yes'];
const CHILD_SPAWN_OPTS = {
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true // own process group so killChild can group-kill
};
const CHILD_SPAWN_OPTS_SUDO = {
  stdio: ['pipe', 'pipe', 'pipe'],
  detached: true
};

// Build a fresh per-run sidecar report path. baseDir is `/tmp` for the
// remote case (works on every Unix we support without thinking about
// $TMPDIR) and `tmpdir()` for the operator-side @self case.
function makeReportPath(baseDir) {
  return `${baseDir}/playbash-report-${randomBytes(8).toString('hex')}.jsonl`;
}

// Build the wrapper/playbook/libs triple for an ssh-backed run. Throws on
// validation or staging failure; the caller wraps in try/catch and either
// die()s (single-host) or marks the host as a per-host failure (fan-out).
//
//   installed=true → the chezmoi-installed paths, no staging; the command
//                    line checks they exist (buildRemoteCommand)
//   playbook=null  → exec mode: stage the wrapper alone via ensureWrapper
//   playbook=set   → playbook mode: stage wrapper + helper + playbook (or
//                    directory tree) via stagePlaybook*
async function prepareRemoteJob({playbook, customPath, customPathKind, hostName, address, installed}) {
  if (installed) {
    return {
      wrapperPath: WRAPPER_MANAGED,
      playbookPath: playbook ? `~/.local/bin/playbash-${playbook}` : undefined,
      libs: null,
      installed: true
    };
  }
  if (!playbook) {
    return {
      wrapperPath: await ensureWrapper(address, hostName),
      playbookPath: undefined,
      libs: null
    };
  }
  const resolvedPath = customPath ? expandTemplate(customPath, {host: hostName}) : null;
  let kind = 'file';
  // Trust the dispatcher's pre-computed kind for non-templated paths; only
  // templated paths (customPathKind === null) need per-host validation here.
  if (resolvedPath) kind = customPathKind ?? validateCustomPlaybookPath(resolvedPath); // throws
  const remoteName = kind === 'dir'
    ? await stagePlaybookDir(address, hostName, resolvedPath)
    : await stagePlaybookFiles(address, hostName, playbook, resolvedPath);
  return {
    wrapperPath: `${STAGING_DIR}/playbash-wrap.py`,
    playbookPath: `${STAGING_DIR}/${remoteName}`,
    libs: STAGING_DIR
  };
}

// A path runs in place, absolute so a directory's main.sh finds its
// siblings through $0; a file without its exec bit runs by its #! line, as
// the executable copy push mode stages on a remote host would.
function localPlaybookCommand({playbook, customPath, customPathKind, hostName}) {
  if (!customPath) {
    const playbookPath = join(PLAYBOOK_DIR, `${PLAYBOOK_PREFIX}${playbook}`);
    if (!existsSync(playbookPath)) {
      throw new Error(`local playbook not found: ${playbookPath}`);
    }
    return [playbookPath];
  }
  const path = resolve(expandTemplate(customPath, {host: hostName}));
  const kind = customPathKind ?? validateCustomPlaybookPath(path);
  if (kind === 'dir') return [join(path, 'main.sh')];
  try {
    accessSync(path, constants.X_OK);
    return [path];
  } catch {
    const line = readFileSync(path, 'utf8').split(/\r?\n/, 1)[0];
    if (!line.startsWith('#!')) {
      throw new Error(`${path} is not executable and has no #! line`);
    }
    return [...line.slice(2).trim().split(/\s+/), path];
  }
}

// Build the local-job tuple for an @self run: a makeChild closure that
// runHost can call, plus a getSidecarText fetcher. Throws if the playbook
// is not found locally — caller decides die vs per-host fail.
function prepareLocalJob({playbook, command, customPath, customPathKind, hostName, sudoPassword}) {
  const [childCmd, ...childArgs] = command
    ? ['bash', '-c', command]
    : localPlaybookCommand({playbook, customPath, customPathKind, hostName});
  const reportPath = playbook ? makeReportPath(tmpdir()) : '';
  const baseEnv = {...process.env, LC_ALL: 'C'};
  if (playbook) {
    baseEnv.PLAYBASH_REPORT = reportPath;
    baseEnv.PLAYBASH_HOST = hostName;
  }
  const spawnOpts = sudoPassword ? CHILD_SPAWN_OPTS_SUDO : CHILD_SPAWN_OPTS;
  return {
    makeChild: ({cols, rows}) => spawn(childCmd, childArgs, {
      ...spawnOpts,
      env: {...baseEnv, COLUMNS: String(cols), LINES: String(rows)}
    }),
    getSidecarText: makeLocalSidecarFetcher(reportPath)
  };
}

// Spawn a remote ssh child running `wrapped` (the full remote command
// line — either a buildRemoteCommand or buildExecCommand result), and
// register it for remote-kill cleanup. The remote PID gets filled in
// later when runHost parses the wrapper's `__playbash_wrap_pid` preamble.
function makeRemoteChild(address, wrapped, sudoPassword) {
  const spawnOpts = sudoPassword ? CHILD_SPAWN_OPTS_SUDO : CHILD_SPAWN_OPTS;
  const child = spawn('ssh', [...SSH_BASE_ARGS, address, '--', wrapped], spawnOpts);
  trackRemoteWrapper(child, address);
  return child;
}

// Build a "fetch and clean up the remote sidecar file" closure. Returns
// an empty-string fetcher if reportPath is falsy (exec mode, no sidecar).
function makeRemoteSidecarFetcher(address, reportPath) {
  if (!reportPath) return async () => '';
  return async () => {
    const r = await sshRun(address, `cat ${reportPath} 2>/dev/null; rm -f ${reportPath}`);
    return r.stdout;
  };
}

// Build a "read and unlink the local sidecar file" closure. Returns an
// empty-string fetcher if reportPath is falsy (exec mode, no sidecar).
function makeLocalSidecarFetcher(reportPath) {
  if (!reportPath) return async () => '';
  return async () => {
    let text = '';
    try { text = readFileSync(reportPath, 'utf8'); } catch {}
    try { unlinkSync(reportPath); } catch {}
    return text;
  };
}

// One remote attempt for `job`: the command line and the sidecar it
// writes, at a fresh report path each time.
function remoteAttempt({job, playbook, command, hostName, address, sudoPassword}) {
  const reportPath = playbook ? makeReportPath('/tmp') : '';
  return {
    makeChild: ({cols, rows}) => {
      const wrapped = command
        ? buildExecCommand({
            cols,
            rows,
            command,
            wrapperPath: job.wrapperPath,
            installed: job.installed
          })
        : buildRemoteCommand({reportPath, hostName, cols, rows, ...job});
      return makeRemoteChild(address, wrapped, sudoPassword);
    },
    getSidecarText: makeRemoteSidecarFetcher(address, reportPath)
  };
}

// The attempts for one remote host: the installed copies first, with a
// pushed second attempt when the host has none; `push` stages from the start.
async function remoteAttempts({playbook, command, customPath, customPathKind, hostName, address, push, sudoPassword}) {
  const attemptFor = async installed =>
    remoteAttempt({
      job: await prepareRemoteJob({
        playbook,
        customPath,
        customPathKind,
        hostName,
        address,
        installed
      }),
      playbook,
      command,
      hostName,
      address,
      sudoPassword
    });
  if (push) return {attempt: await attemptFor(false), pushAttempt: null};
  return {attempt: await attemptFor(true), pushAttempt: () => attemptFor(false)};
}

// --- runRemote / runLocally / runFanout ---

export async function runRemote({
  playbook,
  command,
  customPath,
  customPathKind,
  hostName,
  address,
  rectHeight,
  verbose,
  report,
  push,
  sudoPassword
}) {
  let attempts;
  try {
    attempts = await remoteAttempts({
      playbook,
      command,
      customPath,
      customPathKind,
      hostName,
      address,
      push,
      sudoPassword
    });
  } catch (err) {
    die(err.message);
  }
  await runHostSingle({
    playbook: playbook || 'exec',
    hostName,
    rectHeight,
    verbose,
    report,
    sudoPassword,
    label: null,
    ...attempts.attempt,
    pushAttempt: attempts.pushAttempt
  });
}

export async function runLocally({
  playbook,
  command,
  customPath,
  customPathKind,
  hostName,
  rectHeight,
  verbose,
  report,
  sudoPassword
}) {
  let job;
  try {
    job = prepareLocalJob({playbook, command, customPath, customPathKind, hostName, sudoPassword});
  } catch (err) {
    die(err.message);
  }
  await runHostSingle({
    playbook: playbook || 'exec',
    hostName,
    rectHeight,
    verbose,
    report,
    sudoPassword,
    label: '(local)',
    makeChild: job.makeChild,
    getSidecarText: job.getSidecarText
  });
}

// Render the post-run fan-out output: per-host summary lines in input
// order, the footer (`done in Xs · N ok, M failed, ...`), and the
// cross-host aggregated events section. Returns `{failCount}` so the
// caller can set the process exit code.
//
// `showCapturedOutput` toggles between the two rendering modes:
//   true  → exec/put/get — show slot.capturedOutput under each host
//           status line, no sidecar events (none were collected).
//   false → playbook — show renderSummary(events) and, for failed hosts,
//           the failure tail plus log path.
function renderFanoutSummary(slots, {logLabel, verbose, showCapturedOutput}) {
  let okCount = 0;
  let failCount = 0;
  let offlineCount = 0;
  let skippedCount = 0;
  for (const slot of slots) {
    if (slot.isOffline) offlineCount++;
    else if (slot.statusWord === 'skipped') skippedCount++;
    else if (slot.state === 'ok') okCount++;
    else failCount++;
    const elapsed = (slot.elapsedMs / 1000).toFixed(1);
    process.stderr.write(
      buildStatusLine({
        ok: slot.state === 'ok',
        hostName: slot.name,
        playbook: logLabel,
        label: slot.label,
        status: slot.statusWord,
        elapsed
      }) + '\n'
    );
    if (showCapturedOutput) {
      if (slot.capturedOutput && slot.capturedOutput.trim()) {
        for (const line of slot.capturedOutput.trimEnd().split('\n')) {
          process.stderr.write(`  ${line}\n`);
        }
      }
      if (
        slot.state !== 'ok' &&
        !slot.isOffline &&
        slot.statusWord !== 'skipped'
      ) {
        if (slot.logPath) {
          process.stderr.write(`  ${COLOR.dim}↳ ${slot.logPath}${COLOR.reset}\n`);
        }
      }
    } else {
      renderSummary(slot.events, {verbose});
      if (slot.state !== 'ok') {
        renderFailureTail(slot.tail);
        if (slot.logPath) {
          process.stderr.write(`  ${COLOR.dim}↳ ${slot.logPath}${COLOR.reset}\n`);
        }
      }
    }
  }

  // Footer line + cross-host aggregation.
  const ranSlots = slots.filter(
    s => !s.isOffline && s.statusWord !== 'skipped'
  );
  const totalElapsed =
    ranSlots.length > 0
      ? ((Date.now() - ranSlots[0].startedAt) / 1000).toFixed(1)
      : '0.0';
  const summaryParts = [];
  if (okCount > 0) summaryParts.push(`${okCount} ok`);
  if (failCount > 0)
    summaryParts.push(`${COLOR.bold}${COLOR.red}${failCount} failed${COLOR.reset}`);
  if (skippedCount > 0)
    summaryParts.push(`${COLOR.dim}${skippedCount} skipped${COLOR.reset}`);
  if (offlineCount > 0)
    summaryParts.push(`${COLOR.dim}${offlineCount} offline${COLOR.reset}`);
  process.stderr.write(
    `\n${COLOR.dim}done in ${totalElapsed}s${COLOR.reset} · ${summaryParts.join(', ')}\n`
  );

  renderAggregated(aggregateEvents(slots));

  return {failCount};
}

// Run a list of targets in parallel through the StatusBoard, then print
// per-host summaries (in input order) and the aggregated section.
// When `transfer` is provided (for put/get), each host runs the simple
// transfer callback instead of the full runHost pipeline.
export async function runFanout({
  playbook,
  command,
  customPath,
  customPathKind,
  targets,
  rectHeight,
  verbose,
  report,
  parallelLimit,
  push,
  offlineNames,
  offlineReasons,
  transfer,
  sudoPassword
}) {
  const logLabel = playbook || transfer?.label || 'exec';
  const effectiveRect = transfer ? 0 : (rectHeight ?? 5);
  const slots = targets.map(t => new HostSlot(t.name, t.address, effectiveRect));
  const board = new StatusBoard(slots, {playbook: logLabel, rectHeight: effectiveRect});
  board.start();

  setLiveDisplay({
    finish: () => board.finish(),
    interrupt:
      !transfer && board.active
        ? at => {
            const name = board.focusAt(at - INTERRUPT_LOOKBACK_MS);
            if (!name) return false;
            const outcome = interruptHost(name);
            if (outcome?.kind === 'section')
              board.pinFocus(name, INTERRUPT_NOTICE_MS);
            board.note(describeInterrupt(name, outcome), INTERRUPT_NOTICE_MS);
            outcome?.delivered?.then(
              ok => ok || board.note(undelivered(name), INTERRUPT_NOTICE_MS)
            );
            return true;
          }
        : null
  });

  const launchOne = async slot => {
    if (offlineNames.has(slot.name)) {
      const reason = offlineReasons?.get(slot.name) || 'offline';
      board.hostFinished(slot.name, {
        ok: false, statusWord: reason, isOffline: true,
        events: [], logPath: '', elapsedMs: 0
      });
      return;
    }
    board.hostStarted(slot.name);

    // Transfer mode (put/get): simple async callback, no PTY/sidecar/log.
    if (transfer) {
      const start = Date.now();
      try {
        const message = await transfer.fn(slot.name, slot.address);
        const summary = {
          ok: true, statusWord: '', events: [], logPath: '', elapsedMs: Date.now() - start
        };
        if (message) summary.capturedOutput = message;
        board.hostFinished(slot.name, summary);
      } catch (err) {
        const detail = err.stderr ? `${err.message}\n${err.stderr}` : err.message;
        board.hostFinished(slot.name, {
          ok: false, statusWord: truncateStatus(err.message),
          capturedOutput: detail,
          events: [], logPath: '', elapsedMs: Date.now() - start
        });
      }
      return;
    }

    // Per-host template miss is a "skip" (expected — not every host
    // has a `./reports/{host}/`); other validation/staging errors are
    // "fail this host" so other in-flight runs are not affected.
    const resolvedPath = customPath ? expandTemplate(customPath, {host: slot.name}) : null;
    if (resolvedPath && !existsSync(resolvedPath)) {
      board.hostFinished(slot.name, {
        ok: true, statusWord: 'skipped', events: [], logPath: '', elapsedMs: 0
      });
      return;
    }

    const isSelf = await isSelfAddress(slot.address);
    let attempt;
    let pushAttempt = null;

    if (isSelf) {
      try {
        attempt = prepareLocalJob({
          playbook,
          command,
          customPath,
          customPathKind,
          hostName: slot.name,
          sudoPassword
        });
      } catch (err) {
        board.hostFinished(slot.name, {
          ok: false,
          statusWord: customPath ? truncateStatus(err.message) : 'no script',
          events: [], logPath: '', elapsedMs: 0
        });
        return;
      }
    } else {
      try {
        ({attempt, pushAttempt} = await remoteAttempts({
          playbook,
          command,
          customPath,
          customPathKind,
          hostName: slot.name,
          address: slot.address,
          push,
          sudoPassword
        }));
      } catch (err) {
        board.hostFinished(slot.name, {
          ok: false, statusWord: truncateStatus(err.message),
          events: [], logPath: '', elapsedMs: 0
        });
        return;
      }
    }

    try {
      const capturedChunks = command ? [] : null;
      const summary = await runInstalledFirst(
        next =>
          runHost({
            playbook: logLabel,
            hostName: slot.name,
            ...next,
            sudoPassword,
            onChunk: chunk => {
              board.hostChunk(slot.name, chunk);
              if (capturedChunks) capturedChunks.push(chunk);
            }
          }),
        attempt,
        pushAttempt
      );
      if (capturedChunks) summary.capturedOutput = capturedChunks.join('');
      board.hostFinished(slot.name, summary);
    } catch (err) {
      board.hostFinished(slot.name, {
        ok: false, statusWord: 'spawn err', events: [], logPath: '', elapsedMs: 0
      });
      process.stderr.write(`playbash: ${slot.name}: ${err.message}\n`);
    }
  };

  // Concurrency-limited launcher. parallelLimit === 0 means unlimited.
  const queue = [...slots];
  const inFlight = new Set();
  const limit = parallelLimit > 0 ? parallelLimit : queue.length;
  const launchNext = () => {
    while (queue.length > 0 && inFlight.size < limit) {
      const slot = queue.shift();
      const p = launchOne(slot).finally(() => {
        inFlight.delete(p);
        launchNext();
      });
      inFlight.add(p);
    }
  };
  launchNext();
  while (inFlight.size > 0) {
    await Promise.race(inFlight);
  }

  setLiveDisplay(null);
  board.finish();

  const {failCount} = renderFanoutSummary(slots, {
    logLabel,
    verbose,
    showCapturedOutput: !!(transfer || command)
  });

  if (report) {
    const text = formatPlainFanoutReport(slots, {playbook: logLabel});
    if (text) process.stdout.write(text);
  }

  // Skip if a signal handler is already cleaning up — see runHostSingle.
  if (!cleaningUp) process.exit(failCount > 0 ? 1 : 0);
}
