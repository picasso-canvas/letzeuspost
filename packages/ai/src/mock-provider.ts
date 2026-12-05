// The mock provider (#404, §09 Development and tests, §17 Test data): builders never call the live API, so their code
// and tests run on recorded responses. A recording belongs to a task and the version of its prompt; a changed prompt
// gets a new version, so it needs a new recording (§17: "re-recorded when a prompt version changes"). A call with no
// recording is refused, never answered with a guess.
import type { AiProvider, AiRequest, AiResponse } from './provider.ts';

/** The responses recorded for one task's prompt version, replayed in the order they were recorded. */
export interface AiFixture {
  readonly task: AiRequest['task'];
  readonly promptVersion: number;
  readonly responses: readonly AiResponse[];
}

/** A call the mock has no recorded response for. */
export class MissingFixtureError extends Error {
  override readonly name = 'MissingFixtureError';
}

const keyOf = (task: string, promptVersion: number) => `${task}@${String(promptVersion)}`;
const named = (task: string, promptVersion: number) =>
  `${task}, prompt version ${String(promptVersion)}`;

/**
 * A provider that answers each call with the next response recorded for its task and prompt version, and refuses a
 * call it has none for (another task, another version, or one past the last recording). `calls` keeps every request
 * it was sent, in order, so a test can read what reached the model.
 */
export function mockProvider(
  fixtures: readonly AiFixture[],
): AiProvider & { readonly calls: readonly AiRequest[] } {
  const queues = new Map<string, { responses: readonly AiResponse[]; next: number }>();
  for (const { task, promptVersion, responses } of fixtures) {
    const key = keyOf(task, promptVersion);
    if (queues.has(key)) throw new Error(`two recordings for ${named(task, promptVersion)}`);
    queues.set(key, { responses, next: 0 });
  }
  const calls: AiRequest[] = [];
  return {
    calls,
    complete: (request) => {
      calls.push(request);
      const queue = queues.get(keyOf(request.task, request.promptVersion));
      const name = named(request.task, request.promptVersion);
      if (queue === undefined) {
        return Promise.reject(new MissingFixtureError(`no recorded response for ${name}`));
      }
      const response = queue.responses[queue.next];
      if (response === undefined) {
        return Promise.reject(
          new MissingFixtureError(
            `no recorded response left for ${name} (${String(queue.responses.length)} recorded)`,
          ),
        );
      }
      queue.next += 1;
      // A copy, so a caller that changes its output can't change the recording.
      return Promise.resolve(structuredClone(response));
    },
  };
}
