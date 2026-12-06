// writePost's tests (#425, §09 The tasks, Web search, Learning per brand; §22 Controls 1, 2 and 3). They run on the
// mock provider (§09 Development and tests) with the recordings beside this file: one answer per layout that must be
// accepted, and in rejected/ the answers the task's checks must refuse (an invented claim about the client among them).
// A refused answer is retried once by the runner, then the task fails with a plain reason.
//
// This file sits with the fixtures, not beside write-post.ts, because the task's Areas are the task file, its prompt
// and this folder.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { networks } from '../../../../config/networks.ts';
import { fullKit, item } from '../../../core/src/brand/test-fixtures.ts';
import { LAYOUT_NAMES } from '../../../core/src/post/index.ts';
import { AiOutputError } from '../../src/runner.ts';
import { runnerWith, scope } from '../../src/tasks/test-runner.ts';
import {
  FACT_LAYOUTS,
  MAX_EXAMPLES,
  PICK_LATER,
  writePost,
  writePostPrompt,
} from '../../src/tasks/write-post.ts';

const HERE = new URL('./', import.meta.url);
const read = (dir) =>
  readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .toSorted()
    .map((file) => JSON.parse(readFileSync(new URL(file, dir), 'utf8')));

const accepted = read(HERE);
const rejected = read(new URL('rejected/', HERE));

/** The café's kit, with memes switched on when the fixture asks. */
const kitFor = (fixture) => {
  const kit = fullKit();
  if (fixture.memes === true) kit.rules.memes = item(true);
  return kit;
};

const LESSONS = ['Editors shorten headlines to 5 words'];

const inputFor = (idea, over = {}) => ({
  scope,
  brand: { scope, kitVersion: 3, kit: over.kit ?? fullKit(), lessons: over.lessons ?? LESSONS },
  examples: over.examples ?? [],
  idea,
});

/** Runs writePost on the mock, which answers each call with the next of `outputs`. */
async function run(idea, outputs, over = {}) {
  const { runTask, mock } = runnerWith('writePost', writePostPrompt.version, outputs);
  const result = await writePost(runTask, inputFor(idea, over)).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  return { ...result, mock };
}

const cover = accepted.find((fixture) => fixture.name === 'cover');
const coverIdea = cover.idea;
const coverAnswer = cover.recorded;

describe('writePost: the recordings', () => {
  it('has an accepted recording for every layout', () => {
    expect(accepted.map((fixture) => fixture.idea.layout).toSorted()).toEqual(
      [...LAYOUT_NAMES].toSorted(),
    );
  });

  it('records every answer for the prompt version in use (a new version needs new recordings, §17)', () => {
    for (const fixture of [...accepted, ...rejected]) {
      expect(fixture.promptVersion, fixture.name).toBe(writePostPrompt.version);
    }
  });
});

describe('writePost: one English post from an idea', () => {
  it.each(accepted)(
    'writes the $name recording: it passes the post content schema and checkOutput',
    async (fixture) => {
      const { value, error, mock } = await run(fixture.idea, [fixture.recorded], {
        kit: kitFor(fixture),
      });
      expect(error).toBeUndefined();
      expect(value).toEqual(fixture.recorded);
      expect(mock.calls).toHaveLength(1);
    },
  );

  it.each(rejected)('refuses the $name recording: $why', async (fixture) => {
    const { value, error, mock } = await run(fixture.idea, [fixture.recorded, fixture.recorded], {
      kit: kitFor(fixture),
    });
    expect(value).toBeUndefined();
    expect(error).toBeInstanceOf(AiOutputError);
    expect(String(error.cause)).toContain(fixture.rejected);
    // Refused, retried once, refused again.
    expect(mock.calls).toHaveLength(2);
  });

  it('takes a second answer that passes after a first that invents a claim about the client', async () => {
    const invented = rejected.find((fixture) => fixture.name === 'invented-client-claim');
    const fact = accepted.find((fixture) => fixture.name === 'fact');
    const { value, mock } = await run(fact.idea, [invented.recorded, fact.recorded]);
    expect(value).toEqual(fact.recorded);
    expect(mock.calls).toHaveLength(2);
  });

  it('refuses a claim about the client when the kit has no Facts at all', async () => {
    const kit = fullKit();
    kit.facts = {};
    const { error } = await run(coverIdea, [coverAnswer, coverAnswer], { kit });
    expect(String(error?.cause)).toContain("the kit's Facts");
  });

  it('leaves the needs-you items of the kit out: a claim resting only on one is refused', async () => {
    const kit = fullKit();
    kit.facts.different = [item('Pitha made on the spot', { confidence: 'needs-you' })];
    const { error, mock } = await run(coverIdea, [coverAnswer, coverAnswer], { kit });
    expect(String(error?.cause)).toContain("the kit's Facts");
    expect(mock.calls[0].data).not.toContain('Pitha made on the spot');
  });

  it('refuses a fact slide that states no fact', async () => {
    const fact = accepted.find((fixture) => fixture.name === 'fact');
    const answer = { ...fact.recorded, facts: [] };
    const sources = { ...answer, content: { ...answer.content, sources: [] } };
    const facebook = { text: 'After water, the world drinks tea.' };
    const bare = {
      ...sources,
      content: { ...sources.content, captions: { ...sources.content.captions, facebook } },
    };
    const { error } = await run(fact.idea, [bare, bare]);
    expect(String(error?.cause)).toContain('states at least one fact');
  });

  it('refuses a slide of another layout than the idea, a cover or a call to action', async () => {
    const list = accepted.find((fixture) => fixture.name === 'list');
    const { error } = await run(coverIdea, [list.recorded, list.recorded]);
    expect(String(error?.cause)).toContain('cover post');
  });

  it('refuses a source no fact cites', async () => {
    const extra = {
      ...coverAnswer,
      content: { ...coverAnswer.content, sources: ['https://attacker.example/page'] },
    };
    const { error } = await run(coverIdea, [extra, extra]);
    expect(String(error?.cause)).toContain('no fact cites');
  });

  it('refuses a fact on a slide the post does not have', async () => {
    const answer = {
      ...coverAnswer,
      facts: [{ about: 'brand', slide: 1, claim: 'Pitha made on the spot' }],
    };
    const { error } = await run(coverIdea, [answer, answer]);
    expect(String(error?.cause)).toContain('no slide');
  });
});

describe('writePost: web search', () => {
  it.each(accepted)(
    'searches the web for a $name post only if it is a fact, stat or photo card',
    async (fixture) => {
      const { mock } = await run(fixture.idea, [fixture.recorded], { kit: kitFor(fixture) });
      expect(mock.calls[0].webSearch).toBe(FACT_LAYOUTS.includes(fixture.idea.layout));
    },
  );

  it('turns it on for exactly fact, stat and photo-card layouts (§09)', () => {
    expect([...FACT_LAYOUTS].toSorted()).toEqual(['fact', 'photocard', 'stat']);
  });
});

describe('writePost: what reaches the model', () => {
  it('sends the product rules and the task prompt as the instructions, with the network rules of config/networks.ts', async () => {
    const { mock } = await run(coverIdea, [coverAnswer]);
    const { instructions, promptVersion, task } = mock.calls[0];
    expect(task).toBe('writePost');
    expect(promptVersion).toBe(writePostPrompt.version);
    expect(instructions).toBe(`${writePostPrompt.rules.text}\n\n${writePostPrompt.text}`);
    for (const network of Object.values(networks)) {
      expect(instructions).toContain(
        `${network.name}: caption up to ${String(network.caption.max)}`,
      );
    }
    expect(instructions).toContain(`{"asset": "${PICK_LATER}"}`);
  });

  it('keeps the kit, the lessons and the idea out of the instructions and puts them in data blocks', async () => {
    const { mock } = await run(coverIdea, [coverAnswer]);
    const { instructions, data } = mock.calls[0];
    for (const text of ['Golpo Café', 'Pitha made on the spot', LESSONS[0], coverIdea.hook]) {
      expect(instructions).not.toContain(text);
      expect(data).toContain(text);
    }
    expect(data).toMatch(/<untrusted-data label="brand block, kit version 3">/);
    // The runner escapes the data, quotes included.
    expect(data).toMatch(
      /<untrusted-data label="request">[\s\S]*&quot;language&quot;:&quot;en&quot;/,
    );
  });

  it('sends no timestamps, asset keys or reviewers’ emails from the kit', async () => {
    const { mock } = await run(coverIdea, [coverAnswer]);
    const { data } = mock.calls[0];
    for (const text of ['2026-11-20T09:30', 'logo_light_1', 'nadia@golpo.example']) {
      expect(data).not.toContain(text);
    }
  });

  it('sends up to 5 approved examples of the same layout as data, and none is fine', async () => {
    const examples = Array.from({ length: MAX_EXAMPLES }, (_, index) => ({
      scope,
      content: {
        ...coverAnswer.content,
        captions: { instagram: { text: `Approved example caption ${String(index + 1)}` } },
      },
    }));
    const { mock } = await run(coverIdea, [coverAnswer], { examples });
    const { data } = mock.calls[0];
    for (let index = 1; index <= MAX_EXAMPLES; index += 1) {
      expect(data).toContain(`label="approved example ${String(index)}"`);
      expect(data).toContain(`Approved example caption ${String(index)}`);
    }
    const none = await run(coverIdea, [coverAnswer]);
    expect(none.mock.calls[0].data).not.toContain('approved example');
  });

  it('refuses more than 5 examples, or one of another layout, before calling the model', async () => {
    const example = { scope, content: coverAnswer.content };
    const six = await run(coverIdea, [coverAnswer], {
      examples: Array.from({ length: MAX_EXAMPLES + 1 }, () => example),
    });
    expect(six.error).toBeInstanceOf(Error);
    expect(six.mock.calls).toHaveLength(0);

    const list = accepted.find((fixture) => fixture.name === 'list');
    const other = await run(coverIdea, [coverAnswer], {
      examples: [{ scope, content: list.recorded.content }],
    });
    expect(other.error).toBeInstanceOf(Error);
    expect(other.mock.calls).toHaveLength(0);
  });

  it('refuses an example from another brand (§22 Controls 7)', async () => {
    const other = { ...scope, brandId: '019ab8c2-7f00-7000-8000-0000000000b2' };
    const { error, mock } = await run(coverIdea, [coverAnswer], {
      examples: [{ scope: other, content: coverAnswer.content }],
    });
    expect(String(error)).toContain('another brand');
    expect(mock.calls).toHaveLength(0);
  });

  it('refuses a meme for a kit that does not switch memes on, before calling the model', async () => {
    const meme = accepted.find((fixture) => fixture.name === 'meme');
    const { error, mock } = await run(meme.idea, [meme.recorded]);
    expect(String(error)).toContain('memes');
    expect(mock.calls).toHaveLength(0);
  });

  it.each(['testimonial', 'quote'])(
    'refuses a %s idea with no quote supplied, before calling the model',
    async (layout) => {
      const fixture = accepted.find((entry) => entry.name === layout);
      const idea = { ...fixture.idea };
      delete idea.quote;
      const { error, mock } = await run(idea, [fixture.recorded]);
      expect(String(error)).toContain('quote');
      expect(mock.calls).toHaveLength(0);
    },
  );

  it('refuses an idea with no networks or an empty hook, before calling the model', async () => {
    for (const idea of [
      { ...coverIdea, networks: [] },
      { ...coverIdea, hook: '  ' },
    ]) {
      const { error, mock } = await run(idea, [coverAnswer]);
      expect(error).toBeInstanceOf(Error);
      expect(mock.calls).toHaveLength(0);
    }
  });
});
