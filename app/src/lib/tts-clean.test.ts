import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatTtsRate,
  nextTtsRate,
  splitIntoSpeechChunks,
  stripMarkdownForSpeech,
} from './tts-clean.ts';

test('stripMarkdownForSpeech removes frontmatter, comments, code blocks, and images', () => {
  const md = [
    '---',
    'title: Geheim',
    'tags: [a, b]',
    '---',
    '',
    '# Hallo Welt',
    '<!-- unsichtbar -->',
    'Das ist ein **wichtiger** Test mit [Link](https://example.com/a(b)).',
    '![Foto](_assets/pic.png)',
    '```ts',
    'const x = 1;',
    '```',
    'Und weiter mit [[Zielnotiz|Lesbarer Name]].',
  ].join('\n');

  const out = stripMarkdownForSpeech(md);
  assert.doesNotMatch(out, /title:|Geheim|unsichtbar|https:\/\/|pic\.png|const x|Zielnotiz/);
  assert.match(out, /Hallo Welt/);
  assert.match(out, /Das ist ein wichtiger Test mit Link\./);
  assert.match(out, /Und weiter mit Lesbarer Name\./);
});

test('stripMarkdownForSpeech preserves snake_case, currency, lists, and tables', () => {
  const md = [
    'Die Variable my_var_name kostet 100 $ und 200 $.',
    '',
    '- [x] Erledigt',
    '- Offener Punkt',
    '1. Erster Schritt',
    '',
    '| Name | Wert |',
    '| --- | --- |',
    '| Alpha | 42 |',
  ].join('\n');

  const out = stripMarkdownForSpeech(md);
  assert.match(out, /my_var_name/);
  assert.match(out, /100 \$/);
  assert.match(out, /Erledigt/);
  assert.match(out, /Offener Punkt/);
  assert.match(out, /Erster Schritt/);
  assert.match(out, /Name, Wert/);
  assert.match(out, /Alpha, 42/);
  assert.doesNotMatch(out, /\| --- \|/);
});

test('stripMarkdownForSpeech returns empty string for empty or syntax-only input', () => {
  assert.equal(stripMarkdownForSpeech(''), '');
  assert.equal(stripMarkdownForSpeech('---\na: 1\n---\n\n![alt](img.png)\n\n---'), '');
});

test('splitIntoSpeechChunks keeps chunks within maxLen and splits long sentences safely', () => {
  const longText = [
    'Erster kurzer Satz. Zweiter kurzer Satz!',
    'Dies ist ein sehr langer Satz ohne Punkt, '.repeat(20),
  ].join('\n\n');

  const chunks = splitIntoSpeechChunks(longText, 160);
  assert.ok(chunks.length >= 4);
  for (const c of chunks) {
    assert.ok(c.length <= 160, `chunk too long: ${c.length}`);
    assert.ok(c.trim().length > 0);
  }
});

test('nextTtsRate cycles through configured playback speeds', () => {
  assert.equal(nextTtsRate(0.75), 1);
  assert.equal(nextTtsRate(1), 1.25);
  assert.equal(nextTtsRate(1.5), 2);
  assert.equal(nextTtsRate(2), 0.75);
  assert.equal(formatTtsRate(1.25), '1.25×');
  assert.equal(formatTtsRate(1), '1×');
});

test('stripMarkdownForSpeech preserves inequalities, inline HTML in code, nested URL parens, and strips script/style', () => {
  const md = [
    'If x < 5 and y > 3 then ok.',
    'Use `<div>` in templates.',
    'See [Docs](https://example.com/a(b(c))).',
    '<style>body { color: red; }</style>',
    '<script>alert("no");</script>',
    '<p>Sichtbarer HTML-Text.</p>',
  ].join('\n\n');

  const out = stripMarkdownForSpeech(md);
  assert.match(out, /If x < 5 and y > 3 then ok\./);
  assert.match(out, /Use <div> in templates\./);
  assert.match(out, /See Docs\./);
  assert.doesNotMatch(out, /color: red|alert\(|example\.com/);
  assert.match(out, /Sichtbarer HTML-Text\./);
});

test('splitIntoSpeechChunks never splits UTF-16 surrogate pairs', () => {
  const s = `${'a'.repeat(379)}😀${'b'.repeat(20)}`;
  const chunks = splitIntoSpeechChunks(s, 380);
  assert.equal(chunks.length, 2);
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      const code = c.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = c.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, 'unpaired high surrogate');
        i += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        assert.fail('unpaired low surrogate');
      }
    }
  }
});
