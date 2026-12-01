import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { request } from 'node:http';
import { join } from 'node:path';

export const workerDirKey = 'PI_HERDR_SUBAGENT_DIR';
export const maxPromptBytes = 48 * 1024;
export const startupMs = 60_000;
export const unavailableMessage =
  'This worker tab is not available in the current Herdr session.';
const busyMessage =
  'Cannot confirm the worker is idle. Open its tab to inspect or stop it.';
export const disconnectOutput =
  'Cannot reach Pi in this tab. Open the tab to check startup, trust prompts, or errors.';

export type WorkerStatus =
  'starting' | 'running' | 'blocked' | 'completed' | 'failed' | 'aborted';
const usageFields = [
  ['input', '↑'],
  ['output', '↓'],
  ['cacheRead', 'cr:'],
  ['cacheWrite', 'cw:'],
] as const;
type UsageField = (typeof usageFields)[number][0];
export type Usage = { tokens: number; cost: number } & Partial<
  Record<UsageField, number>
>;
export type WorkerSnapshot = {
  status: WorkerStatus;
  output: string;
  sessionFile?: string;
  usage: Usage;
};

export type PaneRef = { pane_id: string; terminal_id: string };
export type PaneLookup = { pane: unknown } | { error: unknown };
export type PaneOwnership =
  | { state: 'owned'; pane: PaneRef }
  | { state: 'gone' };
export type WorkerClosure = {
  closed: true;
  connected: false;
  status?: WorkerStatus | 'disconnected';
  output?: string;
  usage?: Usage;
  sessionFile?: string;
};
export type ClosePlan =
  | { action: 'done' }
  | { action: 'release'; change: WorkerClosure }
  | { action: 'stop'; change: WorkerClosure; pane: PaneRef };

export const active = (status: string) =>
  status === 'starting' || status === 'running' || status === 'blocked';
export const isWorkerDir = (dir: string) =>
  /^\/tmp\/pi-subagent-[a-zA-Z0-9]{6}$/.test(dir);
export const socketPath = (dir: string) => join(dir, 'worker.sock');
export const shellQuote = (value: string) =>
  `'${value.replaceAll("'", "'\\''")}'`;

/**
 * The `code` of the Herdr error envelope, which the CLI writes to stderr and
 * `herdr()` carries in the Error message. Any line may carry the envelope, so a
 * wrapper warning line reveals rather than hides it; only a complete envelope
 * with a string `error.code` counts, so nested codes and truncated JSON do not.
 */
export function herdrErrorCode(error: unknown): string | undefined {
  const message = (error as { message?: unknown } | null)?.message;
  const text =
    typeof message === 'string'
      ? message
      : typeof error === 'string'
        ? error
        : String(error);
  for (const line of text.split('\n').reverse()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.trim());
    } catch {
      continue;
    }
    const code = (parsed as { error?: { code?: unknown } } | null)?.error?.code;
    if (typeof code === 'string' && code) return code;
  }
  return undefined;
}

/** True only when Herdr says the pane does not exist any more. */
export const paneNotFound = (error: unknown) =>
  herdrErrorCode(error) === 'pane_not_found';

const id = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

/**
 * A pane reference is only usable when it names both the pane and its terminal.
 * Anything else is inconclusive, never evidence that a pane is gone, so this
 * throws instead of returning a partial reference.
 */
export function paneRef(value: unknown, source = 'Herdr'): PaneRef {
  const pane = value as Partial<PaneRef> | undefined;
  const paneId = id(pane?.pane_id);
  const terminalId = id(pane?.terminal_id);
  if (!paneId || !terminalId)
    throw new Error(`Incomplete pane from ${source}.`);
  return { pane_id: paneId, terminal_id: terminalId };
}

/**
 * Decide whether the recorded pane still belongs to the worker. The terminal
 * decides: a move may change the pane ID but not the terminal, and the live
 * reference is handed back so callers address the pane Herdr knows now. A pane
 * Herdr no longer knows, or one whose terminal was replaced, is gone; every
 * other lookup failure, including an unusable recorded or returned pane, is
 * rethrown so close cannot hide it.
 */
export function paneOwnership(
  recorded: PaneRef,
  lookup: PaneLookup,
): PaneOwnership {
  // A corrupt snapshot stays inconclusive whatever Herdr answered for its ID.
  const mine = paneRef(recorded, 'the saved worker');
  if ('pane' in lookup) {
    const found = paneRef(lookup.pane);
    return found.terminal_id === mine.terminal_id
      ? { state: 'owned', pane: found }
      : { state: 'gone' };
  }
  if (paneNotFound(lookup.error)) return { state: 'gone' };
  throw lookup.error;
}

/**
 * Resolve the saved worker pane through Herdr. The saved reference is validated
 * and trimmed first, because Herdr does not trim: `pane get ' wB:p7 '` answers
 * pane_not_found for a live `wB:p7`. The normalized reference is used for both
 * the lookup and the terminal comparison.
 */
export async function savedPaneOwnership(
  saved: PaneRef,
  lookup: (paneId: string) => Promise<PaneLookup>,
): Promise<PaneOwnership> {
  const recorded = paneRef(saved, 'the saved worker');
  return paneOwnership(recorded, await lookup(recorded.pane_id));
}

/**
 * Complete a close. The worker directory is removed before the closure is
 * recorded, so a failed removal leaves the worker closable instead of reporting
 * a success that cleaned nothing up.
 */
export async function finishClose(
  change: WorkerClosure,
  remove: () => Promise<unknown>,
  save: (change: WorkerClosure) => void,
): Promise<void> {
  await remove();
  save(change);
}

const closure: WorkerClosure = { closed: true, connected: false };

/**
 * What a worker that lost its pane or socket records: it is disconnected, and
 * its last known output is kept. The explanation only fills an empty output, so
 * a saved launch error or last turn text is never replaced.
 */
export function disconnectChange(output: string): {
  status: 'disconnected';
  output?: string;
} {
  return {
    status: 'disconnected',
    ...(output ? {} : { output: disconnectOutput }),
  };
}

const releaseChange = (status: string, output: string): WorkerClosure =>
  active(status) ? { ...closure, ...disconnectChange(output) } : closure;

export type CloseState =
  | { kind: 'closed' }
  | { kind: 'unavailable' }
  | { kind: 'gone'; status: string; output: string }
  | { kind: 'pane'; latest: WorkerSnapshot; pane: PaneRef }
  | { kind: 'silent' };

/**
 * Decide what close should do. A closed worker is already done, a gone pane is
 * released without touching Herdr, and a live pane must prove it is idle first.
 */
export function closePlan(state: CloseState): ClosePlan {
  switch (state.kind) {
    case 'closed':
      return { action: 'done' };
    case 'unavailable':
      throw new Error(unavailableMessage);
    case 'gone':
      return {
        action: 'release',
        change: releaseChange(state.status, state.output),
      };
    case 'pane':
      if (active(state.latest.status)) throw new Error(busyMessage);
      return {
        action: 'stop',
        change: { ...state.latest, ...closure },
        pane: state.pane,
      };
    case 'silent':
      // Pi did not answer and the pane is still ours: it must prove it is idle.
      throw new Error(busyMessage);
  }
}

const usableId = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

/**
 * Read the workspace id out of a `herdr pane get` payload. Herdr answers with
 * `{ pane: { workspace_id }, type: 'pane_info' }`, but accept the bare pane too
 * and return undefined for any missing or malformed value.
 */
export function paneWorkspaceId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const candidate =
    'pane' in payload ? (payload as { pane?: unknown }).pane : payload;
  if (!candidate || typeof candidate !== 'object') return undefined;
  return usableId((candidate as { workspace_id?: unknown }).workspace_id);
}

/**
 * Resolve the workspace that currently holds the caller pane. Herdr's inherited
 * caller context is a snapshot, so after a `pane move` the env value points at
 * the old workspace while `pane get` still resolves the moved pane. Herdr sets
 * HERDR_PANE_ID when it injects the caller context, but it can be absent (a pane
 * not managed by Herdr, or an older build), and the CLI can fail, so the
 * inherited value is the fallback: `tab create --workspace` must always receive
 * a name.
 */
export async function resolveWorkspaceId(
  inherited: string,
  paneId: string | undefined,
  readPane: (paneId: string) => Promise<unknown>,
): Promise<string> {
  const id = usableId(paneId);
  if (!id) return inherited;
  try {
    return paneWorkspaceId(await readPane(id)) ?? inherited;
  } catch {
    return inherited;
  }
}

export function addUsage(total: Usage, usage: Usage) {
  total.tokens += usage.tokens;
  total.cost += usage.cost;
  for (const [field] of usageFields) {
    const count = usage[field];
    if (count !== undefined) total[field] = (total[field] ?? 0) + count;
  }
}

function formatTokenCount(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

export function formatUsage(usage: Usage): string {
  const fields: string[] = [];
  let legacyTokens = usage.tokens;
  for (const [field, label] of usageFields) {
    const count = usage[field];
    if (count === undefined) continue;
    fields.push(`${label}${formatTokenCount(count)}`);
    legacyTokens -= count;
  }
  if (!fields.length) fields.push(`tokens:${formatTokenCount(legacyTokens)}`);
  else if (legacyTokens > 0)
    fields.push(`legacy:${formatTokenCount(legacyTokens)}`);
  fields.push(`$${usage.cost.toFixed(4)}`);
  return fields.join(' · ');
}

export function sessionUsage(
  session: ExtensionContext['sessionManager'],
): Usage {
  const total: Usage = {
    tokens: 0,
    cost: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  for (const entry of session.getEntries()) {
    const usage =
      entry.type === 'message'
        ? entry.message.role === 'assistant' ||
          entry.message.role === 'toolResult'
          ? entry.message.usage
          : undefined
        : entry.type === 'usage' ||
            entry.type === 'compaction' ||
            entry.type === 'branch_summary'
          ? entry.usage
          : undefined;
    if (!usage) continue;
    const { input, output, cacheRead, cacheWrite, cost } = usage;
    addUsage(total, {
      tokens: input + output + cacheRead + cacheWrite,
      cost: cost.total,
      input,
      output,
      cacheRead,
      cacheWrite,
    });
  }
  return total;
}

export function settledResult(
  message: AssistantMessage | undefined,
  aborted: boolean,
) {
  const text =
    message?.content
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('\n') ?? '';
  if (aborted || message?.stopReason === 'aborted')
    return { status: 'aborted', output: text || 'Worker aborted.' } as const;
  if (!message || message.stopReason === 'error') {
    return {
      status: 'failed',
      output:
        message?.errorMessage ||
        text ||
        'Pi settled without an assistant response.',
    } as const;
  }
  return {
    status: 'completed',
    output: text || 'Pi settled without a text response.',
  } as const;
}

export function workerRequest(
  dir: string,
  prompt?: string,
): Promise<WorkerSnapshot> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: socketPath(dir),
        path: prompt === undefined ? '/' : '/prompt',
        method: prompt === undefined ? 'GET' : 'POST',
        agent: false,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            const result = JSON.parse(body);
            if (res.statusCode === 200) resolve(result);
            else
              reject(
                new Error(result.error || `Worker HTTP ${res.statusCode}`),
              );
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.setTimeout(3000, () =>
      req.destroy(new Error('Worker did not respond.')),
    );
    req.on('error', reject);
    req.end(prompt);
  });
}
