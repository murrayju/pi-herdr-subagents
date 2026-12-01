import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  active,
  addUsage,
  closePlan,
  disconnectChange,
  disconnectOutput,
  finishClose,
  formatUsage,
  herdrErrorCode,
  isWorkerDir,
  paneNotFound,
  paneOwnership,
  paneRef,
  paneWorkspaceId,
  resolveWorkspaceId,
  savedPaneOwnership,
  sessionUsage,
  settledResult,
  shellQuote,
  socketPath,
  workerRequest,
  type ClosePlan,
  type PaneRef,
  type WorkerSnapshot,
} from '../protocol.ts';

const changeOf = (plan: ClosePlan) => {
  if (plan.action === 'done') throw new Error('expected a close change');
  return plan.change;
};

test('escape prompt text for a POSIX shell without executing substitutions', () => {
  const prompt = "'quoted'\n$(echo unexpected) `echo unexpected` $HOME\n";
  const result = execFileSync('sh', ['-c', `printf %s ${shellQuote(prompt)}`], {
    encoding: 'utf8',
  });
  assert.equal(result, prompt);
  assert.equal(isWorkerDir('/tmp/pi-subagent-aT9psC'), true);
  assert.equal(isWorkerDir('/tmp/pi-subagent-aT9psC/../other'), false);
});

test('sum persisted assistant, extension, and compaction usage', () => {
  const usage = {
    input: 4,
    output: 3,
    cacheRead: 5,
    cacheWrite: 6,
    cost: { total: 0.25 },
  };
  const session = {
    getEntries: () => [
      { type: 'message', message: { role: 'assistant', usage } },
      { type: 'message', message: { role: 'toolResult', usage } },
      { type: 'message', message: { role: 'toolResult' } },
      { type: 'usage', usage },
      { type: 'compaction', usage },
      { type: 'branch_summary', usage },
      { type: 'custom', data: { usage } },
    ],
  } as unknown as ExtensionContext['sessionManager'];
  assert.deepEqual(sessionUsage(session), {
    tokens: 90,
    cost: 1.25,
    input: 20,
    output: 15,
    cacheRead: 25,
    cacheWrite: 30,
  });
});

test('format separate token counts and retain legacy usage', () => {
  const usage = { tokens: 1200, cost: 0.01 };
  assert.equal(formatUsage(usage), 'tokens:1.2k · $0.0100');

  const splitUsage = {
    tokens: 1_233_508,
    cost: 0.0496,
    input: 8,
    output: 1_600,
    cacheRead: 1_200_000,
    cacheWrite: 31_900,
  };
  assert.equal(
    formatUsage(splitUsage),
    '↑8 · ↓1.6k · cr:1.2M · cw:32k · $0.0496',
  );
  addUsage(usage, splitUsage);
  assert.equal(
    formatUsage(usage),
    '↑8 · ↓1.6k · cr:1.2M · cw:32k · legacy:1.2k · $0.0596',
  );
});

test('distinguish successful, failed, and aborted Pi runs', () => {
  const message = {
    stopReason: 'stop',
    content: [
      { type: 'thinking', thinking: 'private reasoning' },
      { type: 'text', text: 'Worker output' },
    ],
  } as AssistantMessage;
  assert.deepEqual(settledResult(message, false), {
    status: 'completed',
    output: 'Worker output',
  });
  assert.deepEqual(
    settledResult(
      { ...message, stopReason: 'error', errorMessage: 'No model' },
      false,
    ),
    { status: 'failed', output: 'No model' },
  );
  assert.equal(settledResult(undefined, true).status, 'aborted');
  assert.equal(settledResult(undefined, false).status, 'failed');
});

test('resolve the workspace that holds the caller pane at launch time', async () => {
  const lookedUp: string[] = [];
  const workspace = await resolveWorkspaceId('wKB', 'wKB:pG', async (paneId) => {
    lookedUp.push(paneId);
    return {
      type: 'pane_info',
      pane: { pane_id: paneId, workspace_id: 'wMA' },
    };
  });
  assert.deepEqual(lookedUp, ['wKB:pG']);
  assert.equal(workspace, 'wMA');
  assert.equal(
    await resolveWorkspaceId('wKB', '  wKB:pG  ', async (paneId) => {
      lookedUp.push(paneId);
      return { pane: { workspace_id: 'wMA' } };
    }),
    'wMA',
  );
  assert.deepEqual(lookedUp, ['wKB:pG', 'wKB:pG']);
});

test('read a bare or enveloped pane workspace id and trim it', async () => {
  assert.equal(paneWorkspaceId({ pane: { workspace_id: '  wMA\n' } }), 'wMA');
  assert.equal(paneWorkspaceId({ workspace_id: 'wMA' }), 'wMA');
});

test('fall back to the inherited workspace when the pane payload has no usable id', async () => {
  const unusable = [
    undefined,
    null,
    'wMA',
    {},
    { type: 'pane_info' },
    { pane: undefined },
    { pane: null },
    { pane: {} },
    { pane: { workspace_id: undefined } },
    { pane: { workspace_id: null } },
    { pane: { workspace_id: '' } },
    { pane: { workspace_id: '   ' } },
    { pane: { workspace_id: 7 } },
    { pane: { workspace_id: { id: 'wMA' } } },
  ];
  for (const payload of unusable)
    assert.equal(
      await resolveWorkspaceId('wKB', 'wKB:pG', async () => payload),
      'wKB',
      `payload ${JSON.stringify(payload)}`,
    );
});

test('fall back to the inherited workspace when the pane lookup fails or is skipped', async () => {
  assert.equal(
    await resolveWorkspaceId('wKB', 'wKB:pG', async () => {
      throw new Error('{"code":"pane_not_found"}');
    }),
    'wKB',
  );
  assert.equal(
    await resolveWorkspaceId('wKB', 'wKB:pG', async () => {
      throw new Error('herdr exited 1');
    }),
    'wKB',
  );
  const lookedUp: string[] = [];
  const readPane = async (paneId: string) => {
    lookedUp.push(paneId);
    return { pane: { workspace_id: 'wMA' } };
  };
  assert.equal(await resolveWorkspaceId('wKB', undefined, readPane), 'wKB');
  assert.equal(await resolveWorkspaceId('wKB', '', readPane), 'wKB');
  assert.equal(await resolveWorkspaceId('wKB', '   ', readPane), 'wKB');
  assert.deepEqual(lookedUp, []);
});

test('always hand a workspace string to tab create', async () => {
  const empty = await resolveWorkspaceId('', undefined, async () => undefined);
  assert.equal(typeof empty, 'string');
  const kept = await resolveWorkspaceId('wKB', 'wKB:pG', async () => ({}));
  assert.equal(kept, 'wKB');
});

test('query status and surface follow-up rejection through a Unix socket', async () => {
  const dir = await mkdtemp('/tmp/pi-subagent-');
  const output = {
    status: 'completed',
    output: 'Result',
    usage: { tokens: 8, cost: 0.001 },
  };
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      res.end(JSON.stringify(output));
      return;
    }
    let prompt = '';
    for await (const chunk of req.setEncoding('utf8')) prompt += chunk;
    if (
      req.method === 'POST' &&
      req.url === '/prompt' &&
      prompt === 'Try again'
    ) {
      res.writeHead(409).end(JSON.stringify({ error: 'Worker is busy.' }));
    } else {
      res.writeHead(400).end(JSON.stringify({ error: 'Unexpected request.' }));
    }
  });
  try {
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(socketPath(dir), resolve),
    );
    assert.deepEqual(await workerRequest(dir), output);
    await assert.rejects(workerRequest(dir, 'Try again'), /Worker is busy/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
  await assert.rejects(workerRequest(dir), { code: 'ENOENT' });
});

// Closing a worker depends on two signals: whether Pi in the worker tab is
// still active (close must refuse), and whether the worker socket answers.
test('classify the statuses that block close as active', () => {
  for (const status of ['starting', 'running', 'blocked'])
    assert.equal(active(status), true, status);
  for (const status of ['completed', 'failed', 'aborted', 'disconnected'])
    assert.equal(active(status), false, status);
});

test('read settled and busy snapshots for the close idle check', async () => {
  const dir = await mkdtemp('/tmp/pi-subagent-');
  let snapshot: WorkerSnapshot | undefined;
  const server = createServer((_req, res) => {
    if (!snapshot) {
      res.writeHead(503).end(JSON.stringify({ error: 'Worker is starting.' }));
      return;
    }
    res.end(JSON.stringify(snapshot));
  });
  try {
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(socketPath(dir), resolve),
    );
    // No answer means no idle confirmation, so close has to refuse.
    await assert.rejects(workerRequest(dir), /Worker is starting/);
    snapshot = {
      status: 'running',
      output: '',
      usage: { tokens: 0, cost: 0 },
    };
    assert.equal(active((await workerRequest(dir)).status), true);
    snapshot = {
      status: 'completed',
      output: 'Done',
      usage: { tokens: 1, cost: 0 },
    };
    const settled = await workerRequest(dir);
    assert.equal(active(settled.status), false);
    assert.equal(settled.output, 'Done');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('classify a Herdr pane as gone only when Herdr says so', () => {
  const pane = { pane_id: 'wB:p7', terminal_id: 'term_original' };
  const notFound = new Error(
    '{"error":{"code":"pane_not_found","message":"pane wB:p7 not found"},"id":"cli:pane:get"}',
  );
  // Herdr no longer has the pane: the worker can be released.
  assert.deepEqual(paneOwnership(pane, { error: notFound }), { state: 'gone' });
  // Herdr reused the pane for another terminal: the worker is gone too.
  assert.deepEqual(
    paneOwnership(pane, { pane: { ...pane, terminal_id: 'term_reused' } }),
    { state: 'gone' },
  );
  // The recorded terminal still owns the pane, and the live reference comes
  // back so close can address the pane Herdr knows now.
  assert.deepEqual(paneOwnership(pane, { pane }), { state: 'owned', pane });
  assert.deepEqual(
    paneOwnership(
      { pane_id: 'wA:p1', terminal_id: 'term_original' },
      { pane: { pane_id: 'wB:p9', terminal_id: 'term_original' } },
    ),
    {
      state: 'owned',
      pane: { pane_id: 'wB:p9', terminal_id: 'term_original' },
    },
  );

  assert.equal(herdrErrorCode(notFound), 'pane_not_found');
  assert.equal(paneNotFound(notFound), true);
  assert.equal(herdrErrorCode(notFound.message), 'pane_not_found');
  assert.equal(paneNotFound('plain failure'), false);
  assert.equal(paneNotFound(undefined), false);

  // Only the envelope's own error.code counts, not the first "code" in the text.
  const nested = new Error(
    '{"error":{"details":{"code":"pane_not_found"},"code":"ipc_error"},"id":"cli:pane:get"}',
  );
  assert.equal(herdrErrorCode(nested), 'ipc_error');
  assert.equal(paneNotFound(nested), false);
  // A truncated envelope is not an envelope.
  assert.equal(herdrErrorCode('{"error":{"code":"pane_not_found"'), undefined);
  assert.equal(paneNotFound('{"error":{"code":"pane_not_found"'), false);
  assert.equal(herdrErrorCode('{"error":{"code":42}}'), undefined);
  assert.equal(herdrErrorCode('Herdr pane close failed.'), undefined);
  // Odd input must yield undefined instead of throwing: a JSON null line, a
  // JSON array, and an object whose message is not a string.
  assert.equal(herdrErrorCode('null'), undefined);
  assert.equal(herdrErrorCode('[1,2]'), undefined);
  assert.equal(herdrErrorCode({ message: null }), undefined);
  assert.equal(
    herdrErrorCode('{"error":{"code":"pane_not_found"}}\nnull'),
    'pane_not_found',
  );

  // A wrapper warning line must reveal the envelope, not hide it.
  const line = '{"error":{"code":"pane_not_found","id":"cli:pane:get"}}';
  for (const text of [`mise WARN deprecated\n${line}`, `${line}\nnote`]) {
    assert.equal(herdrErrorCode(text), 'pane_not_found');
    assert.equal(paneNotFound(new Error(text)), true);
  }
  // Extra text does not make a truncated envelope complete.
  assert.equal(herdrErrorCode(`warn\n{"error":{"code":"pane_not_found"`), undefined);

  // A malformed pane payload is inconclusive: never evidence of a dead pane.
  assert.deepEqual(paneRef({ ...pane }), pane);
  for (const malformed of [
    { pane_id: 'wB:p7' },
    { terminal_id: 'term_original' },
    { pane_id: '', terminal_id: 'term_original' },
    { pane_id: 'wB:p7', terminal_id: '' },
    { pane_id: 'wB:p7', terminal_id: '   ' },
    { pane_id: '   ', terminal_id: 'term_original' },
    { pane_id: 'wB:p7', terminal_id: 42 },
    {},
  ])
    assert.throws(
      () => paneOwnership(pane, { pane: malformed as unknown as PaneRef }),
      /Incomplete pane/,
    );
  assert.throws(() => paneRef(undefined), /Incomplete pane/);

  // The recorded reference matters as much as the returned one: a snapshot
  // without a usable terminal must never look like a replaced terminal.
  for (const recorded of [
    { pane_id: 'wB:p7' },
    { pane_id: 'wB:p7', terminal_id: undefined },
    { pane_id: 'wB:p7', terminal_id: '  ' },
  ])
    assert.throws(
      () => paneOwnership(recorded as unknown as PaneRef, { pane }),
      /Incomplete pane/,
    );
  // A blank saved pane ID makes Herdr answer pane_not_found; that answer must
  // not release a worker whose socket still answers.
  assert.throws(
    () =>
      paneOwnership(
        { pane_id: '  ', terminal_id: 'term_original' },
        { error: notFound },
      ),
    /Incomplete pane/,
  );

  // Whitespace is trimmed and a moved pane ID is not a mismatch: only the
  // terminal decides.
  assert.deepEqual(
    paneOwnership(
      { pane_id: ' wB:p7 ', terminal_id: ' term_original ' },
      { pane: { pane_id: 'wB:p9', terminal_id: 'term_original' } },
    ),
    {
      state: 'owned',
      pane: { pane_id: 'wB:p9', terminal_id: 'term_original' },
    },
  );
  assert.deepEqual(
    paneOwnership(
      { pane_id: 'wB:p7', terminal_id: ' term_original ' },
      { pane: { pane_id: 'wB:p7', terminal_id: 'term_other ' } },
    ),
    { state: 'gone' },
  );

  // Every other Herdr or IPC failure must reach the caller unchanged.
  const otherCode = new Error(
    '{"error":{"code":"pane_busy","message":"pane is busy"},"id":"cli:pane:close"}',
  );
  const socketError = Object.assign(new Error('connect ENOENT'), {
    code: 'ENOENT',
  });
  const malformed = new Error('Herdr returned no pane for it.');
  for (const failure of [otherCode, socketError, malformed]) {
    assert.equal(paneNotFound(failure), false);
    assert.throws(
      () => paneOwnership(pane, { error: failure }),
      (error) => error === failure,
    );
  }
});

test('plan close for closed, gone, unavailable, busy, and idle workers', () => {
  const snapshot = (status: WorkerSnapshot['status']): WorkerSnapshot => ({
    status,
    output: `${status} output`,
    usage: { tokens: 3, cost: 0.01 },
  });
  const change = { closed: true, connected: false };
  const pane = { pane_id: 'wB:p7', terminal_id: 'term_1' };

  // Close is idempotent: a closed worker is returned untouched.
  assert.deepEqual(closePlan({ kind: 'closed' }), { action: 'done' });

  // A worker whose pane died is released without another Herdr call.
  assert.deepEqual(
    closePlan({ kind: 'gone', status: 'completed', output: 'done' }),
    { action: 'release', change },
  );

  // A worker from another Herdr session still cannot be closed.
  assert.throws(
    () => closePlan({ kind: 'unavailable' }),
    /not available in the current Herdr session/,
  );

  // A live pane must prove it is idle before close touches it, and a failed
  // socket check followed by a still-owned pane refuses the same way.
  for (const status of ['starting', 'running', 'blocked'] as const)
    assert.throws(
      () => closePlan({ kind: 'pane', latest: snapshot(status), pane }),
      /Cannot confirm the worker is idle/,
    );
  assert.throws(
    () => closePlan({ kind: 'silent' }),
    /Cannot confirm the worker is idle/,
  );

  // An idle live pane is closed, keeping its last snapshot, and the plan
  // carries the verified pane so a stop can only close the pane it checked.
  assert.deepEqual(
    closePlan({ kind: 'pane', latest: snapshot('completed'), pane }),
    {
      action: 'stop',
      change: { ...snapshot('completed'), ...change },
      pane,
    },
  );
});

test('release a gone worker, keeping its saved output and usage', () => {
  const saved = {
    status: 'blocked' as const,
    output: 'last turn output',
    usage: { tokens: 9, cost: 0.02, input: 4, output: 5 },
    connected: true,
    closed: false,
  };
  const released = {
    ...saved,
    status: 'disconnected',
    closed: true,
    connected: false,
  };
  const merged = (worker: { status: string; output: string }, ...change: object[]) => ({
    ...worker,
    ...Object.assign({}, ...change),
  });
  const gone = (status: string, output: string) =>
    changeOf(closePlan({ kind: 'gone', status, output }));

  assert.equal(
    disconnectOutput,
    'Cannot reach Pi in this tab. Open the tab to check startup, trust prompts, or errors.',
  );
  // The poll and the release share one decision: a saved output is kept, and
  // the explanation only fills an empty one.
  assert.deepEqual(disconnectChange('launch error'), { status: 'disconnected' });
  assert.deepEqual(disconnectChange(''), {
    status: 'disconnected',
    output: disconnectOutput,
  });

  // Close before any poll: an active worker stops counting as running, and its
  // output and usage are kept.
  for (const status of ['starting', 'running', 'blocked'])
    assert.deepEqual(
      merged({ ...saved, status }, gone(status, saved.output)),
      released,
    );

  // Poll first: the poll keeps the output, and the later release keeps it too.
  const polled = { ...saved, ...disconnectChange(saved.output) };
  assert.deepEqual(polled, { ...saved, status: 'disconnected' });
  assert.deepEqual(merged(polled, gone(polled.status, polled.output)), released);

  // With no output saved, either order ends with the explanation.
  const empty = { ...saved, output: '' };
  const explained = { ...released, output: disconnectOutput };
  assert.deepEqual(
    merged(empty, gone(empty.status, empty.output)),
    explained,
  );
  const polledEmpty = { ...empty, ...disconnectChange(empty.output) };
  assert.deepEqual(
    merged(polledEmpty, gone(polledEmpty.status, polledEmpty.output)),
    explained,
  );

  // A settled worker keeps its own status and output, and its usage.
  for (const status of ['completed', 'failed', 'aborted', 'disconnected'])
    assert.deepEqual(
      merged({ ...saved, status }, gone(status, saved.output)),
      { ...saved, status, closed: true, connected: false },
    );
});

test('normalize the saved pane id before Herdr is asked', async () => {
  const asked: string[] = [];
  const owned = await savedPaneOwnership(
    { pane_id: ' wB:p7 ', terminal_id: ' term_1 ' },
    async (paneId) => {
      asked.push(paneId);
      return { pane: { pane_id: paneId, terminal_id: 'term_1' } };
    },
  );
  // Herdr does not trim, so the trimmed id must be the one it sees.
  assert.deepEqual(asked, ['wB:p7']);
  assert.deepEqual(owned, {
    state: 'owned',
    pane: { pane_id: 'wB:p7', terminal_id: 'term_1' },
  });

  // An unusable saved reference is rejected before any Herdr call is made.
  let called = false;
  await assert.rejects(
    savedPaneOwnership({ pane_id: '  ', terminal_id: 'term_1' }, async () => {
      called = true;
      return { error: new Error('unreachable') };
    }),
    /Incomplete pane/,
  );
  assert.equal(called, false);

  // A lookup failure for the normalized id is classified as usual.
  await assert.rejects(
    savedPaneOwnership({ pane_id: 'wB:p7', terminal_id: 'term_1' }, async () => ({
      error: Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }),
    })),
    /connect ENOENT/,
  );
  assert.deepEqual(
    await savedPaneOwnership(
      { pane_id: ' wB:p7 ', terminal_id: 'term_1' },
      async () => ({
        error: new Error('{"error":{"code":"pane_not_found"},"id":"cli:pane:get"}'),
      }),
    ),
    { state: 'gone' },
  );
});

test('clean up before recording a close, so a failed removal stays retryable', async () => {
  const change = { closed: true as const, connected: false as const };

  const order: string[] = [];
  await finishClose(
    change,
    async () => {
      order.push('remove');
    },
    (recorded) => {
      order.push('save');
      assert.deepEqual(recorded, change);
    },
  );
  assert.deepEqual(order, ['remove', 'save']);

  // A failed removal records nothing, so a retry can still finish the job.
  const failed: string[] = [];
  await assert.rejects(
    finishClose(
      change,
      async () => {
        failed.push('remove');
        throw Object.assign(new Error('EACCES: permission denied'), {
          code: 'EACCES',
        });
      },
      () => {
        failed.push('save');
      },
    ),
    /EACCES/,
  );
  assert.deepEqual(failed, ['remove']);
});
