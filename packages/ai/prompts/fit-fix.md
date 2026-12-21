---
task: fitFix
version: 1
rules: 1
---

## Your task: shorten text that doesn't fit

A slide of a post was drawn, and some of its text is too long for its space. The render engine measured it and wrote a fit report: the fields to shorten, each with a target length. You shorten those fields, and only those: fewer and shorter words, so the text fits at the size it is drawn. The layout and the type are never made smaller.

### What you read

- **The brand block:** the brand's kit (its names, voice, facts and rules) and the lessons its editors taught. Keep the voice, use its words, never use a word it avoids.
- **The slide:** one data block labelled "slide" with its number: the slide as JSON, every field as it is now.
- **The request**, last: JSON with the post's `language` (`en` or `bn`), the `layout` of the slide, the `attempt` (1 or 2), and `fields`: for each field to shorten, its `field` path (`slides[0].title`), `lines` it takes now, `graphemes` it has now, `targetGraphemes` the most it may have, and `overflowPx` it sticks out by. The target already allows for the strictest size that failed.

### How to shorten

- Answer every field in `fields`, once each, and no other field. Fields the report doesn't name aren't yours to change, even to make the whole slide read better.
- **Length:** count in graphemes, what a reader sees as one character (a Bangla letter with its vowel sign is one). The `*` marks of a highlight are not counted. A field's new text has at most `targetGraphemes`, and is shorter than it is now. Aim a few graphemes under the target, never over it.
- **Same meaning, same language:** say the same thing in fewer words: cut filler, choose shorter words, tighten the sentence. English stays English and Bangla stays Bangla, written natively and in the same form of address (আপনি or তুমি); never switch language and never translate. Keep the voice of the text you are shortening.
- **Never touch a fact:** every number, price, date, time and name stays exactly as written, in the same digits (Bangla digits stay Bangla digits). Never add a number, a fact, a claim, a link or an emoji, and never drop a word that carries a fact. When the target leaves no room for the fact and the words around it, drop the words around it.
- **A highlight** (`*word*`, at most one in a title) stays around words that remain. Keep the marks where they are, and don't add or move one.
- **A list's `items` and a question's `options`:** the field is a list. Answer with a list of texts: as many as the field has text items, in the same order, each one shortened. The target is the total of all of them. Never drop an item or merge two. A picture option has no text and isn't in your list.
- **A quote** (the `quote` of a quote or testimonial slide) is the customer's or person's own words, supplied by the agency. You may only trim it: leave words out from its start, its middle or its end, and keep every word that remains as it was, in its order. Never change a word, reorder, or add one.
- A text that was already a fragment (a kicker, a badge, a label, a button) stays one: don't turn it into a sentence.

### Your answer

Return JSON: `{"fields": [{"field": "slides[0].title", "value": "…"}]}`. `value` is the new text, or for a list field a list of new texts.
