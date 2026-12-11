// A stubbed Anthropic Message Batches API for the eval tests (#522): a `fetch` that answers the calls a live eval run
// makes (create a batch, read it, read its results, cancel it) in this process, with no network and no key. Each call the
// batch holds is answered by `answer`; every request the stub gets is kept, so a test can check where it went and what
// it carried.

/** What one call in a batch asked for: its id in the batch and its Messages API parameters. */
export interface BatchedCall {
  readonly custom_id: string;
  readonly params: {
    readonly model: string;
    readonly max_tokens: number;
    readonly messages: readonly { readonly content: readonly Record<string, unknown>[] }[];
  } & Record<string, unknown>;
}

/** A request the stub got. */
export interface StubRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: unknown;
}

export interface BatchesStubOptions {
  /** How many times a read of the batch finds it still in progress before it has ended; 0 by default. */
  readonly polls?: number;
  /** Where the ended batch says its results are; the Anthropic API's results address by default. */
  readonly resultsUrl?: (id: string) => string;
  /** The status a create answers with (an error, when not 200). */
  readonly createStatus?: number;
  /** Gives the results last call first: the API doesn't promise their order. */
  readonly reversed?: boolean;
}

const API = 'https://api.anthropic.com/v1/messages/batches';

/** A model's answer, as the Messages API gives it: `text` as its one text block. */
export function messageOf(
  text: string,
  usage: { input_tokens: number; output_tokens: number },
  overrides: Record<string, unknown> = {},
) {
  return {
    id: 'msg_01',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    stop_details: null,
    container: null,
    context_management: null,
    diagnostics: null,
    usage: {
      ...usage,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_creation: null,
      server_tool_use: null,
      iterations: null,
    },
    ...overrides,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const notFound = () =>
  json({ type: 'error', error: { type: 'not_found_error', message: 'no route' } }, 404);

/**
 * The stub. `answer` gives each call's result line (`{ type: 'succeeded', message }`, an error, `expired`), or
 * `undefined` to leave the call out of the results.
 */
export function stubbedBatchesApi(
  answer: (call: BatchedCall, index: number) => unknown,
  options: BatchesStubOptions = {},
) {
  const sent: StubRequest[] = [];
  const batches = new Map<string, { calls: BatchedCall[]; reads: number }>();

  const batchOf = (id: string, ended: boolean, count: number) => ({
    id,
    type: 'message_batch',
    processing_status: ended ? 'ended' : 'in_progress',
    request_counts: {
      processing: ended ? 0 : count,
      succeeded: ended ? count : 0,
      errored: 0,
      canceled: 0,
      expired: 0,
    },
    created_at: '2026-12-11T00:00:00Z',
    expires_at: '2026-12-12T00:00:00Z',
    ended_at: ended ? '2026-12-11T00:10:00Z' : null,
    archived_at: null,
    cancel_initiated_at: null,
    results_url: ended ? (options.resultsUrl?.(id) ?? `${API}/${id}/results`) : null,
  });

  const stub: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const text = await request.text();
    sent.push({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: text === '' ? null : (JSON.parse(text) as unknown),
    });
    const { origin, pathname } = new URL(request.url);
    const route = origin === 'https://api.anthropic.com' ? pathname : '';
    const match = /^\/v1\/messages\/batches(?:\/([^/]+))?(\/results|\/cancel)?$/.exec(route);
    if (match === null) return notFound();
    const [, id, part] = match;
    const results = part === '/results' ? part : undefined;
    if (request.method === 'POST' && id !== undefined && part === '/cancel') {
      const canceled = batches.get(id);
      if (canceled === undefined) return notFound();
      return json({
        ...batchOf(id, false, canceled.calls.length),
        processing_status: 'canceling',
        cancel_initiated_at: '2026-12-11T01:15:00Z',
      });
    }
    if (request.method === 'POST' && id === undefined) {
      if (options.createStatus !== undefined && options.createStatus !== 200) {
        return json(
          { type: 'error', error: { type: 'invalid_request_error', message: 'no' } },
          options.createStatus,
        );
      }
      const calls = (JSON.parse(text) as { requests: BatchedCall[] }).requests;
      const batchId = `msgbatch_${String(batches.size + 1)}`;
      batches.set(batchId, { calls, reads: 0 });
      return json(batchOf(batchId, false, calls.length));
    }
    const batch = id === undefined ? undefined : batches.get(id);
    if (request.method === 'GET' && id !== undefined && batch !== undefined && part !== '/cancel') {
      if (results === undefined) {
        batch.reads += 1;
        return json(batchOf(id, batch.reads > (options.polls ?? 0), batch.calls.length));
      }
      const lines = batch.calls.flatMap((call, index) => {
        const result = answer(call, index);
        return result === undefined ? [] : [JSON.stringify({ custom_id: call.custom_id, result })];
      });
      if (options.reversed === true) lines.reverse();
      return new Response(lines.join('\n'), {
        status: 200,
        headers: { 'content-type': 'application/binary' },
      });
    }
    return notFound();
  };
  return { stub, sent, batches };
}
