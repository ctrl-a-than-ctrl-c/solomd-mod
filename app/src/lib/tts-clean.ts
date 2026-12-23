/**
 * Markdown-to-speech text sanitizer and sentence chunker for Text-to-Speech.
 *
 * Pure TypeScript module (no DOM or Tauri dependency) so it can be unit-tested
 * directly with `node --test`.
 */

const FRONTMATTER_RE = /^(?:\uFEFF)?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const HTML_SCRIPT_STYLE_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi;
const FENCED_CODE_RE = /(?:^|\n)[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?\n[ \t]*(?:```|~~~)[ \t]*(?=\n|$)/g;
const BLOCK_MATH_RE = /\$\$[\s\S]*?\$\$/g;
const TABLE_SEP_LINE_RE = /^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*:?-{2,}:?[ \t]*\|?[ \t]*$/gm;
const HR_LINE_RE = /^[ \t]*(?:[-*_][ \t]*){3,}$/gm;
const INLINE_HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\/?>/g;

/**
 * Replace Markdown inline links `[label](url)` and images `![alt](url)` while
 * supporting arbitrarily nested parentheses inside URLs.
 */
function stripInlineLinksAndImages(input: string): string {
  let out = '';
  let i = 0;
  const n = input.length;

  while (i < n) {
    const isImage = input[i] === '!' && i + 1 < n && input[i + 1] === '[';
    const bracketStart = isImage ? i + 1 : input[i] === '[' ? i : -1;
    if (bracketStart < 0) {
      out += input[i];
      i += 1;
      continue;
    }

    // Find matching closing ']' for the label (skip escaped chars).
    let j = bracketStart + 1;
    let labelDepth = 1;
    while (j < n && labelDepth > 0) {
      const ch = input[j];
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (ch === '[') labelDepth += 1;
      else if (ch === ']') labelDepth -= 1;
      j += 1;
    }
    if (labelDepth !== 0 || j >= n || input[j] !== '(') {
      out += input[i];
      i += 1;
      continue;
    }

    // Find matching closing ')' allowing arbitrary paren nesting in URL.
    let k = j + 1;
    let parenDepth = 1;
    while (k < n && parenDepth > 0) {
      const ch = input[k];
      if (ch === '\\') {
        k += 2;
        continue;
      }
      if (ch === '(') parenDepth += 1;
      else if (ch === ')') parenDepth -= 1;
      k += 1;
    }
    if (parenDepth !== 0) {
      out += input[i];
      i += 1;
      continue;
    }

    if (!isImage) {
      out += input.slice(bracketStart + 1, j - 1);
    }
    i = k;
  }

  return out;
}

/**
 * Remove Markdown (and standalone HTML) syntax so TTS engines read natural
 * prose instead of punctuation noise, URLs, frontmatter, scripts, or code.
 */
export function stripMarkdownForSpeech(markdown: string): string {
  if (!markdown) return '';
  let text = markdown.replace(/\r\n?/g, '\n');

  // Drop YAML frontmatter at document start.
  text = text.replace(FRONTMATTER_RE, '\n');

  // Drop HTML comments and script/style blocks (for standalone HTML tabs).
  text = text.replace(HTML_COMMENT_RE, ' ');
  text = text.replace(HTML_SCRIPT_STYLE_RE, ' ');

  // Skip fenced code blocks cleanly (avoid reading symbols/braces aloud).
  text = text.replace(FENCED_CODE_RE, '\n\n');

  // Skip display math blocks.
  text = text.replace(BLOCK_MATH_RE, ' ');

  // Protect inline code spans so snippets like `<div>` survive HTML stripping.
  const codeSpans: string[] = [];
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const token = `\u0000CODE${codeSpans.length}\u0000`;
    codeSpans.push(code);
    return token;
  });

  // Remove reference-style link definitions: [id]: https://...
  text = text.replace(/^[ \t]*\[[^\]\n]+\]:[ \t]*\S+.*$/gm, '');

  // Remove table alignment separator rows.
  text = text.replace(TABLE_SEP_LINE_RE, '');

  // Remove horizontal rules.
  text = text.replace(HR_LINE_RE, '\n');

  // Obsidian embeds: ![[file.png]] -> drop.
  text = text.replace(/!\[\[[^\]]*\]\]/g, '');

  // Wiki-links: [[Target|Label]] -> Label, [[Target]] -> Target.
  text = text.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2');
  text = text.replace(/\[\[([^\]]+)\]\]/g, '$1');

  // Markdown images & links (handles arbitrary nested parens in URLs).
  text = stripInlineLinksAndImages(text);

  // Footnote references: [^1] -> drop.
  text = text.replace(/\[\^[^\]\s]+\]/g, '');

  // Autolinks: <https://...> -> drop raw URL noise.
  text = text.replace(/<https?:\/\/[^>\s]+>/gi, '');

  // Inline LaTeX: $a + b$ -> keep simple content without backslashes.
  // Require non-space right after opening $ and before closing $ to avoid matching currency.
  text = text.replace(/\$([^\s$][^$\n]*[^\s$]|[^\s$])\$/g, (_m, expr: string) => {
    const cleaned = expr.replace(/\\[a-zA-Z]+/g, ' ').replace(/[{}^_]/g, ' ');
    return cleaned.replace(/\s+/g, ' ').trim();
  });

  // Real HTML tags only (keeps prose comparisons like "x < 5 and y > 3").
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/?(?:p|div|li|tr|h[1-6]|blockquote)\b[^>]*>/gi, '\n');
  text = text.replace(INLINE_HTML_TAG_RE, '');

  // Strip block prefixes line by line (headings, quotes, task/bullet/ordered lists, tables).
  const lines = text.split('\n').map((rawLine) => {
    let line = rawLine;
    // Strip callout markers like > [!NOTE] Title
    line = line.replace(/^[ \t]*>[ \t]*\[![A-Za-z0-9_-]+\][+-]?[ \t]*/, '');
    // Strip blockquote > markers
    line = line.replace(/^[ \t]*(?:>[ \t]?)+/, '');
    // Strip ATX heading markers: ## Title -> Title
    line = line.replace(/^[ \t]*#{1,6}[ \t]+/, '');
    // Strip trailing ATX hashes
    line = line.replace(/[ \t]+#{1,6}[ \t]*$/, '');
    // Strip task checkbox prefix: - [x] Do thing -> Do thing
    line = line.replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/, '');
    // Strip bullet/ordered list markers
    line = line.replace(/^[ \t]*[-*+][ \t]+/, '');
    line = line.replace(/^[ \t]*\d+[.)][ \t]+/, '');
    // Convert markdown table rows `| a | b |` to `a, b`
    if (/^[ \t]*\|.*\|[ \t]*$/.test(line)) {
      line = line
        .replace(/^[ \t]*\|/, '')
        .replace(/\|[ \t]*$/, '')
        .split('|')
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(', ');
    }
    return line;
  });
  text = lines.join('\n');

  // Inline emphasis / strikethrough / highlight (keep snake_case intact).
  text = text.replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  text = text.replace(/__([^_\n]+)__/g, '$1');
  text = text.replace(/~~([^~\n]+)~~/g, '$1');
  text = text.replace(/==([^=\n]+)==/g, '$1');
  text = text.replace(/\*([^*\n]+)\*/g, '$1');
  text = text.replace(/(^|[\s([{"'„])_([^_\n]+)_(?=$|[\s)\]}"'.,!?;:])/g, '$1$2');

  // Standalone raw URLs -> drop long URL noise in prose.
  text = text.replace(/https?:\/\/\S+/gi, '');

  // Restore protected inline code spans verbatim.
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeSpans[Number(idx)] ?? '');

  // Decode common HTML entities.
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");

  // Collapse excess whitespace while preserving paragraph boundaries as pauses.
  return text
    .split(/\n{2,}/)
    .map((para) =>
      para
        .split('\n')
        .map((l) => l.replace(/[ \t]{2,}/g, ' ').trim())
        .filter(Boolean)
        .join('. ')
        .replace(/([.!?…:;])\.\s+/g, '$1 ')
        .replace(/\.\./g, '.'),
    )
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Split cleaned speech text into sentence-sized chunks safely under Android's
 * `TextToSpeech.getMaxSpeechInputLength()` (~4000 chars) so pause/resume and
 * rate changes respond quickly at sentence boundaries. Never splits UTF-16
 * surrogate pairs (emoji / CJK Ext-B).
 */
export function splitIntoSpeechChunks(text: string, maxLen = 380): string[] {
  const cleaned = text.trim();
  if (!cleaned) return [];
  const limit = Math.max(80, maxLen);
  const paragraphs = cleaned.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const out: string[] = [];

  for (const para of paragraphs) {
    // Split on sentence endings (Latin + CJK) while keeping the punctuation.
    const sentences = para.match(/[^.!?。！？;；]+(?:[.!?。！？;；]+|$)/g) ?? [para];
    let current = '';

    for (const rawSentence of sentences) {
      const s = rawSentence.trim();
      if (!s) continue;

      if (s.length > limit) {
        if (current) {
          out.push(current);
          current = '';
        }
        // Hard-split long sentences at commas or spaces without breaking surrogates.
        let rest = s;
        while (rest.length > limit) {
          const slice = rest.slice(0, limit);
          let cut = Math.max(slice.lastIndexOf(', '), slice.lastIndexOf('; '), slice.lastIndexOf('、'));
          if (cut < limit * 0.4) {
            cut = slice.lastIndexOf(' ');
          }
          if (cut < 20) {
            cut = limit;
          } else {
            cut += 1;
          }
          if (cut > 1 && isHighSurrogate(rest.charCodeAt(cut - 1))) {
            cut -= 1;
          }
          const part = rest.slice(0, cut).trim();
          if (part) out.push(part);
          rest = rest.slice(cut).trim();
        }
        if (rest) current = rest;
        continue;
      }

      if (!current) {
        current = s;
      } else if (current.length + 1 + s.length <= limit) {
        current = `${current} ${s}`;
      } else {
        out.push(current);
        current = s;
      }
    }

    if (current) {
      out.push(current);
    }
  }

  return out;
}

/** Allowed playback speed steps for the compact player control. */
export const TTS_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

export function nextTtsRate(current: number): number {
  const idx = TTS_RATES.findIndex((r) => Math.abs(r - current) < 0.05);
  if (idx < 0) return 1;
  return TTS_RATES[(idx + 1) % TTS_RATES.length];
}

export function formatTtsRate(rate: number): string {
  const rounded = Math.round(rate * 100) / 100;
  return `${rounded}×`;
}
