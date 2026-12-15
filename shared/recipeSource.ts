export function collapse(text: string): string {
  return text.normalize("NFC").replace(/\s+/g, " ").trim();
}

/**
 * `collapse`, except that a run of whitespace containing a line break becomes one "\n" rather than a space, so
 * numbers on different lines are never read as one quantity. Replacing each "\n" with a space gives `collapse`.
 */
function collapseKeepingLines(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\s+/g, (run) => (/[\n\r\p{Zl}\p{Zp}]/u.test(run) ? "\n" : " "))
    .trim();
}

const NUMBER = /\p{N}/u;
const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;
/** Letters of scripts that put spaces between words, where a letter next to another letter is inside a word. */
const CASED_LETTER = /[\p{Lu}\p{Ll}\p{Lt}]/u;

/**
 * One number as written: 2, 1.5, .5, 1,000, 1:30, ½ or 1½. A minus sign belongs to it (−4, or -18 after a space in
 * the middle of a line); a hyphen at the start of a line is a bullet.
 */
const NUMBER_PART = String.raw`(?:(?<= )-|−)?\.?\p{N}+(?:[.,:]\p{N}+)*`;
/**
 * What makes numbers a single quantity, where a line break inside it counts like a space unless the next line could
 * be a new list entry:
 * - a fraction bar, with or without spaces or a line break on either side (1/2, 1 / 2, "1" then "/ 2" on the next
 *   line, "1/" then "2");
 * - a dash, with or without spaces (4-6, 4 - 6, 4 – 6, 1-1/2), or ending a line; a dash starting a line is a bullet;
 * - "to" or "or" between numbers (4 to 6, 1 or 2), also wrapped onto the next line;
 * - the space in a mixed number on one line (1 1/2, 1 ½). A whole number ending one line and a fraction starting the
 *   next ("Serves 4" then "1/2 cup butter") stay apart.
 */
const NUMBER_JOIN = String.raw`(?:[ \n]?[/⁄][ \n]?| ?[–—−-][ \n]?|[ \n](?:to|or)[ \n]| (?=\p{N}+[ \n]?[/⁄][ \n]?\p{N}|[¼-¾⅐-⅞]))`;
const QUANTITY = String.raw`${NUMBER_PART}(?:${NUMBER_JOIN}${NUMBER_PART})*`;

/** A note ready for matching: whitespace collapsed, with the positions that fall inside a quantity marked. */
interface SourceText {
  text: string;
  /** Same indices as text, with line breaks retained to locate ingredient headings. */
  lines: string;
  /** `insideQuantity[i]` is 1 when position i (between characters i - 1 and i) splits a quantity. */
  insideQuantity: Uint8Array;
}

export function sourceText(source: string): SourceText {
  const lined = collapseKeepingLines(source);
  const insideQuantity = new Uint8Array(lined.length + 1);
  const quantities = new RegExp(QUANTITY, "giu");
  for (let match = quantities.exec(lined); match; match = quantities.exec(lined)) {
    insideQuantity.fill(1, match.index + 1, quantities.lastIndex);
  }
  return { lines: lined, text: lined.replace(/\n/g, " "), insideQuantity };
}

/** Whether two adjacent characters belong to the same word, or are a number and its unit or degree sign. */
function joined(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return false;
  if (NUMBER.test(left) && (LETTER_OR_NUMBER.test(right) || right === "°")) return true;
  if (left === "°" && CASED_LETTER.test(right)) return true;
  return CASED_LETTER.test(left) && (CASED_LETTER.test(right) || NUMBER.test(right));
}

/** Whether an excerpt may start or end at this position of the note. */
function cutsCleanly(source: SourceText, at: number): boolean {
  return !source.insideQuantity[at] && !joined(source.text[at - 1], source.text[at]);
}

/** Position of the next whole excerpt in a prepared note. Both inputs use collapsed whitespace. */
export function excerptIndex(source: SourceText, text: string, from = 0): number {
  if (!text) return -1;
  const haystack = source.text;
  for (let start = haystack.indexOf(text, from); start !== -1; start = haystack.indexOf(text, start + 1)) {
    if (cutsCleanly(source, start) && cutsCleanly(source, start + text.length)) return start;
  }
  return -1;
}
