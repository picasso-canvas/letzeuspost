// writePost's tests (#425, §09 The tasks, Web search, Learning per brand; §22 Controls 1, 2 and 3). They run on the
// mock provider (§09 Development and tests) with the recordings beside this file: one answer per layout that must be
// accepted, and in rejected/ the answers the task's checks must refuse (an invented claim about the client among them).
// A recording of a fact, stat or photo-card post lists in `searched` the pages its web searches returned, as the
// provider reports them (#425 Decision 1). A refused answer is retried once by the runner, then the task fails with a
// plain reason.
//
// This file sits with the fixtures, not beside write-post.ts, because the task's Areas are the task file, its prompt
// and this folder.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { networks } from '../../../../config/networks.ts';
import { fullKit, item } from '../../../core/src/brand/test-fixtures.ts';
import { LAYOUT_NAMES } from '../../../core/src/post/index.ts';
import { mockProvider } from '../../src/mock-provider.ts';
import { AiOutputError, createRunner } from '../../src/runner.ts';
import { scope } from '../../src/tasks/test-runner.ts';
import {
  FACT_LAYOUTS,
  MAX_EXAMPLES,
  PICK_LATER,
  writePost,
  writePostPrompt,
} from '../../src/tasks/write-post.ts';
import { sampleKit } from './sample-kits.mjs';

const HERE = new URL('./', import.meta.url);
const read = (dir) =>
  readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .toSorted()
    .map((file) => JSON.parse(readFileSync(new URL(file, dir), 'utf8')));

const accepted = read(HERE);
const rejected = read(new URL('rejected/', HERE));

/**
 * The fixture's sample brand's kit (§17 Test data, with a Bangla name: sample-kits.mjs), or the café's, with memes
 * switched on when the fixture asks.
 */
const kitFor = (fixture) => {
  const kit = fixture.brand === undefined ? fullKit() : sampleKit(fixture.brand);
  if (fixture.memes === true) kit.rules.memes = item(true);
  return kit;
};

const LESSONS = ['Editors shorten headlines to 5 words'];

const inputFor = (idea, over = {}) => ({
  scope,
  brand: { scope, kitVersion: 3, kit: over.kit ?? fullKit(), lessons: over.lessons ?? LESSONS },
  examples: over.examples ?? [],
  idea,
  language: over.language ?? 'en',
});

const usage = { inputTokens: 1_000, outputTokens: 500, cachedTokens: 0, cacheWriteTokens: 0 };

/**
 * Runs writePost on the mock, which answers each call with the next of `outputs`. A call whose recording has
 * `over.searched` says its web searches returned those pages (#425 Decision 1); without it, they returned none.
 */
async function run(idea, outputs, over = {}) {
  const searched = over.searched === undefined ? {} : { searchedUrls: over.searched };
  const mock = mockProvider([
    {
      task: 'writePost',
      promptVersion: writePostPrompt.version,
      responses: outputs.map((output) => ({ output, usage, ...searched })),
    },
  ]);
  const { runTask } = createRunner({
    providers: { anthropic: mock },
    recordUsage: () => Promise.resolve(),
  });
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
        searched: fixture.searched,
      });
      expect(error).toBeUndefined();
      expect(value).toEqual(fixture.recorded);
      expect(mock.calls).toHaveLength(1);
    },
  );

  it.each(rejected)('refuses the $name recording: $why', async (fixture) => {
    const { value, error, mock } = await run(fixture.idea, [fixture.recorded, fixture.recorded], {
      kit: kitFor(fixture),
      searched: fixture.searched,
      language: fixture.language,
    });
    expect(value).toBeUndefined();
    expect(error).toBeInstanceOf(AiOutputError);
    expect(String(error.cause)).toContain(fixture.rejected);
    // Refused, retried once, refused again.
    expect(mock.calls).toHaveLength(2);
  });

  it('reads the brand’s name with a Bangla suffix, hyphen or none, as naming the brand (#426 Argus F1)', async () => {
    const suffixed = rejected.find((fixture) => fixture.name === 'bn-brand-suffix-world-number');
    for (const text of [
      'গল্প ক্যাফেতে প্রতিদিন ২০০ কোটি কাপ চা।',
      'গল্পক্যাফের প্রতিদিন ২০০ কোটি কাপ চা।',
      'Golpoতে প্রতিদিন ২০০ কোটি কাপ চা।',
      'Golpo-তে প্রতিদিন ২০০ কোটি কাপ চা।',
    ]) {
      const { content } = suffixed.recorded;
      const answer = {
        ...suffixed.recorded,
        content: { ...content, captions: { ...content.captions, facebook: { text } } },
      };
      const { error } = await run(suffixed.idea, [answer, answer], {
        searched: suffixed.searched,
        language: 'bn',
      });
      expect(String(error?.cause), text).toContain(suffixed.rejected);
    }
    // Not the name: another word that starts with its letters. Taken, though the caption holds a number from the web
    // and Bangla words its fact doesn't have (Zeus, 2026-12-07: Decision 2's word check is gone).
    const { content } = suffixed.recorded;
    const story = {
      ...suffixed.recorded,
      content: {
        ...content,
        captions: {
          ...content.captions,
          facebook: { text: 'গল্পের মতো, প্রতিদিন ২০০ কোটি কাপ চা।' },
        },
      },
    };
    const { value, error } = await run(suffixed.idea, [story], {
      searched: suffixed.searched,
      language: 'bn',
    });
    expect(error).toBeUndefined();
    expect(value).toEqual(story);
  });

  it('refuses the kit’s Bangla name, with a suffix, inside a world claim, on a slide or in a caption (#426 Cerberus F1; Zeus, 2026-12-07)', async () => {
    const named = rejected.filter((fixture) => fixture.refusedAt !== undefined);
    expect(named.map((fixture) => fixture.name).toSorted()).toEqual([
      'bn-golpo-name-world-claim-caption',
      'bn-golpo-name-world-claim-slide',
      'bn-ironline-name-world-claim-caption',
      'bn-ironline-name-world-claim-slide',
    ]);
    for (const fixture of named) {
      const { error } = await run(fixture.idea, [fixture.recorded, fixture.recorded], {
        kit: kitFor(fixture),
        searched: fixture.searched,
        language: fixture.language,
      });
      expect(error, fixture.name).toBeInstanceOf(AiOutputError);
      const paths = JSON.parse(String(error.cause)).map((issue) => issue.path.join('.'));
      expect(paths, fixture.name).toEqual(fixture.refusedAt);
    }
  });

  it('refuses a world claim that holds any of the kit’s names, with a Bangla suffix, hyphen or none (#426 Cerberus F1)', async () => {
    const slide = rejected.find((fixture) => fixture.name === 'bn-golpo-name-world-claim-slide');
    const { content, facts } = slide.recorded;
    for (const name of ['গল্প ক্যাফে-তে', 'গল্পক্যাফের', 'Golpo-তে', 'Golpo Café-র']) {
      const said = `${name} প্রতিদিন ২০০ কোটি কাপ চা পান হয়`;
      const answer = {
        content: { ...content, slides: [{ ...content.slides[0], body: `${said}।` }] },
        facts: [{ ...facts[0], claim: said }],
      };
      const { error } = await run(slide.idea, [answer, answer], {
        kit: kitFor(slide),
        searched: slide.searched,
        language: 'bn',
      });
      expect(error, name).toBeInstanceOf(AiOutputError);
      const paths = JSON.parse(String(error.cause)).map((issue) => issue.path.join('.'));
      expect(paths, name).toContain('facts.0.claim');
    }
  });

  it('takes a lead-in by a number from the web: a field may hold Bangla words its fact doesn’t (Zeus, 2026-12-07)', async () => {
    const slide = rejected.find((fixture) => fixture.name === 'bn-golpo-name-world-claim-slide');
    const { content, facts } = slide.recorded;
    const answer = {
      content: {
        ...content,
        slides: [{ ...content.slides[0], body: 'লেখা: প্রতিদিন ২০০ কোটি কাপ চা পান হয়।' }],
        captions: { facebook: { text: 'লেখা: প্রতিদিন ২০০ কোটি কাপ চা পান হয়, ভাবুন তো!' } },
      },
      facts: [{ ...facts[0], claim: 'প্রতিদিন ২০০ কোটি কাপ চা পান হয়' }],
    };
    const { value, error } = await run(slide.idea, [answer], {
      kit: kitFor(slide),
      searched: slide.searched,
      language: 'bn',
    });
    expect(error).toBeUndefined();
    expect(value).toEqual(answer);
  });

  it('refuses a stat whose label names the brand by a number from the web: its number and label read as one field (#426 Cerberus F2)', async () => {
    const english = accepted.find((fixture) => fixture.name === 'stat');
    const bangla = rejected.find((fixture) => fixture.name === 'bn-brand-suffix-world-number');
    for (const [fixture, language, label, claim] of [
      [
        english,
        'en',
        'cups of tea drunk at Golpo Café every day',
        '2 billion cups of tea drunk every day',
      ],
      [bangla, 'bn', 'কাপ চা পান হয় গল্প ক্যাফেতে, প্রতিদিন', '২০০ কোটি কাপ চা পান হয় প্রতিদিন'],
    ]) {
      const { content, facts } = fixture.recorded;
      const answer = {
        content: {
          ...content,
          slides: [{ ...content.slides[0], label }],
          captions: { ...content.captions, facebook: { text: content.captions.instagram.text } },
        },
        facts: [{ ...facts[0], claim }],
      };
      const { error } = await run(fixture.idea, [answer, answer], {
        searched: fixture.searched,
        language,
      });
      expect(error, language).toBeInstanceOf(AiOutputError);
      const paths = JSON.parse(String(error.cause)).map((issue) => issue.path.join('.'));
      expect(paths, language).toEqual(['content.slides.0.number']);
    }
  });

  it('refuses a language it doesn’t write, before any call (#426 Cerberus F2)', async () => {
    const { error, mock } = await run(coverIdea, [coverAnswer], { language: 'fr' });
    expect(error).toBeInstanceOf(z.ZodError);
    expect(mock.calls).toHaveLength(0);
  });

  it('takes a second answer that passes after a first that invents a claim about the client', async () => {
    const invented = rejected.find((fixture) => fixture.name === 'invented-client-claim');
    const fact = accepted.find((fixture) => fixture.name === 'fact');
    const { value, mock } = await run(fact.idea, [invented.recorded, fact.recorded], {
      searched: fact.searched,
    });
    expect(value).toEqual(fact.recorded);
    expect(mock.calls).toHaveLength(2);
  });

  it('refuses a claim about the client that leaves the order of its fact (#425 Decision 3)', async () => {
    const reordered = {
      ...coverAnswer,
      facts: [{ about: 'brand', slide: 0, claim: 'The spot made on pitha' }],
    };
    const { error } = await run(coverIdea, [reordered, reordered]);
    expect(String(error?.cause)).toContain("the kit's Facts");
  });

  it('takes a claim about the client copied from one fact, with words left out and the brand named', async () => {
    const shortened = {
      ...coverAnswer,
      facts: [{ about: 'brand', slide: 0, claim: 'Golpo Café: pitha made on the spot' }],
    };
    const { value } = await run(coverIdea, [shortened]);
    expect(value).toEqual(shortened);
  });

  it('refuses a claim only the alt text says: a claim is copied from what the slide shows (#425 Decision 4)', async () => {
    const stat = accepted.find((fixture) => fixture.name === 'stat');
    const [fact] = stat.recorded.facts;
    // "are" is in the alt text alone.
    const claim = '2 billion cups of tea are drunk around the world every day';
    const answer = { ...stat.recorded, facts: [{ ...fact, claim }] };
    const { error } = await run(stat.idea, [answer, answer], { searched: stat.searched });
    expect(String(error?.cause)).toContain(`slide 0 doesn't say`);
    expect(String(error?.cause)).toContain(claim);
  });

  it('takes a slide that names the brand with the numbers of its claims about the brand (#425 Decision 4)', async () => {
    const cta = accepted.find((fixture) => fixture.name === 'cta');
    expect(cta.recorded.content.slides[1].alt).toContain('Golpo Café');
    const { value, error } = await run(cta.idea, [cta.recorded]);
    expect(error).toBeUndefined();
    expect(value).toEqual(cta.recorded);
  });

  it('refuses a number in a list item that no fact listed for its slide holds (#425 Decision 2)', async () => {
    const list = accepted.find((fixture) => fixture.name === 'list');
    const slide = list.recorded.content.slides[0];
    const items = [...slide.items.slice(0, -1), 'Made 500 times a day'];
    const answer = {
      ...list.recorded,
      content: { ...list.recorded.content, slides: [{ ...slide, items }] },
    };
    const { error } = await run(list.idea, [answer, answer]);
    expect(String(error?.cause)).toContain('Every number on a list slide');
  });

  it('refuses a number in a hashtag the kit doesn’t have, and takes one the kit has', async () => {
    const withTag = (hashtags) => ({
      ...coverAnswer,
      content: {
        ...coverAnswer.content,
        captions: { ...coverAnswer.content.captions, instagram: { text: 'Pitha week!', hashtags } },
      },
    });
    const invented = withTag(['#golpocafe', '#12branches']);
    const refused = await run(coverIdea, [invented, invented]);
    expect(String(refused.error?.cause)).toContain('Every number in a caption');

    const kit = fullKit();
    kit.voice.hashtags = [item('#golpo2019')];
    const own = withTag(['#golpo2019']);
    const taken = await run(coverIdea, [own], { kit });
    expect(taken.value).toEqual(own);
  });

  it('reads no number in a link: a caption may link a source whose address has digits', async () => {
    const fact = accepted.find((fixture) => fixture.name === 'fact');
    const url = 'https://www.fao.org/2024/tea-12/';
    const answer = {
      ...fact.recorded,
      content: {
        ...fact.recorded.content,
        captions: {
          ...fact.recorded.content.captions,
          facebook: { text: `After water, the world drinks tea. Source: ${url}` },
        },
        sources: [url],
      },
      facts: [{ ...fact.recorded.facts[0], url }],
    };
    const { value, error } = await run(fact.idea, [answer], { searched: [url] });
    expect(error).toBeUndefined();
    expect(value).toEqual(answer);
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
      const { mock } = await run(fixture.idea, [fixture.recorded], {
        kit: kitFor(fixture),
        searched: fixture.searched,
      });
      expect(mock.calls[0].webSearch).toBe(FACT_LAYOUTS.includes(fixture.idea.layout));
    },
  );

  it('takes a fact only from a page this call’s searches returned, never one the answer names alone (#425 Decision 1)', async () => {
    const fact = accepted.find((fixture) => fixture.name === 'fact');
    const [url] = fact.searched;
    const returned = await run(fact.idea, [fact.recorded], { searched: [url] });
    expect(returned.value).toEqual(fact.recorded);

    const other = await run(fact.idea, [fact.recorded, fact.recorded], {
      searched: ['https://www.fao.org/'],
    });
    expect(String(other.error?.cause)).toContain(`${url} isn't`);
    const none = await run(fact.idea, [fact.recorded, fact.recorded]);
    expect(String(none.error?.cause)).toContain('web searches returned');
    expect(none.mock.calls).toHaveLength(2);
  });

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
