const decoder = new TextDecoder();
const MAX_WORDS = 32;
const MAX_TEXT_LENGTH = 4096;
export const MODEL_MAGIC = 0x324b524d; // "MRK2", little-endian
export const HEADER_SIZE = 20;

function normalizedWords(text: string, skipLinksAndMentions = false): string[] {
  const normalized = text.normalize('NFC').toLowerCase();
  const content = skipLinksAndMentions
    ? normalized.replace(/https?:\/\/\S+|www\.\S+|@[\p{L}\p{N}_]+/giu, ' ') : normalized;
  const words = content.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [];
  return words.filter(word => word.length <= MAX_TEXT_LENGTH);
}

export function tokenize(text: string): string[] {
  return normalizedWords(text, true);
}

export function parseMarkovAddress(text: string, username?: string): string | null {
  if (/^\s*\//u.test(text)) return null;
  const prefix = /^\s*какома(?![\p{L}\p{M}\p{N}_])/iu.exec(text);
  const prompt = prefix ? text.slice(prefix[0].length).replace(/^(?:\s|(?!@)\p{P})+/u, '').trimEnd() : text;
  const ownName = username?.replace(/^@/, '').toLowerCase();
  if (ownName) {
    for (const match of prompt.matchAll(/(?<![\p{L}\p{M}\p{N}_@./+\-])@([a-z\d_]+)(?![\p{L}\p{M}\p{N}_])/giu)) {
      if (match[1].toLowerCase() !== ownName) continue;
      const before = prompt.slice(0, match.index).trim();
      const after = prompt.slice(match.index + match[0].length).replace(/^[\s\p{P}]+/u, '').trimEnd();
      return [before, after].filter(Boolean).join(' ');
    }
  }
  return prefix ? prompt : null;
}

// Sections: header, word offsets, contexts (last ID, previous ID, first edge),
// edges (next word ID, cumulative frequency), UTF-8 dictionary. ID 0 marks
// both message boundaries. Binary searches touch only the rows a reply uses.
export class MarkovModel {
  private readonly data: DataView;
  private readonly dictionary: Uint8Array;
  private readonly wordCount: number;
  private readonly contextCount: number;
  private readonly edgeCount: number;
  private readonly contexts: number;
  private readonly edges: number;

  constructor(bytes: ArrayBuffer) {
    this.data = new DataView(bytes);
    if (bytes.byteLength < HEADER_SIZE || this.uint(0) !== MODEL_MAGIC) throw new Error('Invalid Markov model');
    this.wordCount = this.uint(4);
    this.contextCount = this.uint(8);
    this.edgeCount = this.uint(12);
    this.contexts = HEADER_SIZE + (this.wordCount + 1) * 4;
    this.edges = this.contexts + this.contextCount * 12;
    const dictionaryOffset = this.edges + this.edgeCount * 8;
    if (!this.wordCount || !this.contextCount || !this.edgeCount || dictionaryOffset + this.uint(16) !== bytes.byteLength) {
      throw new Error('Invalid Markov model sections');
    }
    this.dictionary = new Uint8Array(bytes, dictionaryOffset);
  }

  private uint(offset: number): number {
    return this.data.getUint32(offset, true);
  }

  private word(id: number): string {
    const at = HEADER_SIZE + id * 4;
    return decoder.decode(this.dictionary.subarray(this.uint(at), this.uint(at + 4)));
  }

  private wordId(word: string): number {
    let low = 1, high = this.wordCount;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = this.word(mid);
      if (candidate === word) return mid;
      if (candidate < word) low = mid + 1;
      else high = mid;
    }
    return 0;
  }

  private lowerContext(last: number, previous: number): number {
    let low = 0, high = this.contextCount;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const at = this.contexts + mid * 12;
      const lastId = this.uint(at);
      if (lastId < last || (lastId === last && this.uint(at + 4) < previous)) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  private context(last: number, previous: number): number {
    const index = this.lowerContext(last, previous);
    const at = this.contexts + index * 12;
    return index < this.contextCount && this.uint(at) === last && this.uint(at + 4) === previous ? index : -1;
  }

  private contextEndingWith(word: number, random: () => number): number {
    const start = this.lowerContext(word, 0);
    const end = this.lowerContext(word + 1, 0);
    return start + Math.floor(random() * (end - start));
  }

  private nextWord(context: number, blocked: Set<number>, allowEnd: boolean, random: () => number): number {
    const row = this.contexts + context * 12;
    const start = this.uint(row + 8);
    const end = context + 1 < this.contextCount ? this.uint(row + 20) : this.edgeCount;
    let low = start, high = end - 1;
    const ticket = Math.floor(random() * this.uint(this.edges + high * 8 + 4));
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (ticket < this.uint(this.edges + mid * 8 + 4)) high = mid;
      else low = mid + 1;
    }
    const chosen = this.uint(this.edges + low * 8);
    const allowed = (id: number) => id === 0 ? allowEnd : !blocked.has(id);
    if (allowed(chosen)) return chosen;

    // When the ordinary binary-search draw hits an excluded edge, draw again
    // among the remaining counts. No rejected words advance the chain.
    let total = 0, previous = 0;
    for (let i = start; i < end; i++) {
      const offset = this.edges + i * 8;
      const cumulative = this.uint(offset + 4);
      if (allowed(this.uint(offset))) total += cumulative - previous;
      previous = cumulative;
    }
    if (!total) return 0;
    let remaining = Math.floor(random() * total);
    previous = 0;
    for (let i = start; i < end; i++) {
      const offset = this.edges + i * 8;
      const id = this.uint(offset), cumulative = this.uint(offset + 4);
      if (allowed(id)) {
        remaining -= cumulative - previous;
        if (remaining < 0) return id;
      }
      previous = cumulative;
    }
    return 0;
  }

  generate(prompt: string, random = Math.random, originalText = prompt): string | null {
    const promptWords = tokenize(prompt);
    const knownIds = new Map<string, number>();
    for (const word of new Set([...normalizedWords(originalText), ...promptWords])) {
      const id = this.wordId(word);
      if (id) knownIds.set(word, id);
    }
    const blocked = new Set(knownIds.values());
    const eligibleWords = this.wordCount - 1 - blocked.size;
    if (!eligibleWords) return null;
    const ids = promptWords.slice(-64).map(word => knownIds.get(word) ?? 0);
    let last = 0, context = 0;
    for (let i = ids.length - 1; i >= 1; i--) {
      if (!ids[i] || !ids[i - 1]) continue;
      const pair = this.context(ids[i], ids[i - 1]);
      if (pair < 0) continue;
      context = pair;
      last = ids[i];
      break;
    }
    if (!last) {
      const known = ids.reverse().find(id => id !== 0);
      if (known) {
        context = this.contextEndingWith(known, random);
        last = known;
      }
    }
    let next = this.nextWord(context, blocked, false, random);
    if (!next && last) {
      last = 0;
      next = this.nextWord(0, blocked, false, random);
    }
    if (!next) {
      // Every message start is excluded. Pick an independent allowed word
      // by rank, skipping the input IDs without scanning the whole dictionary.
      next = 1 + Math.floor(random() * eligibleWords);
      for (const excluded of [...blocked].sort((a, b) => a - b)) {
        if (excluded > next) break;
        next++;
      }
      context = this.contextEndingWith(next, random);
    } else {
      context = this.context(next, last);
    }

    const output: string[] = [];
    let length = 0;
    while (next && context >= 0 && output.length < MAX_WORDS) {
      const word = this.word(next);
      length += word.length + (output.length ? 1 : 0);
      if (length > MAX_TEXT_LENGTH) break;
      output.push(word);
      last = next;
      next = this.nextWord(context, blocked, true, random);
      if (next) context = this.context(next, last);
    }
    return output.length ? output.join(' ') : null;
  }
}

let deployedModel: MarkovModel | undefined;

export function setMarkovModel(bytes: ArrayBuffer): void {
  deployedModel = bytes.byteLength ? new MarkovModel(bytes) : undefined;
}

export function generateMarkovReply(prompt: string, originalText = prompt): string | null {
  return deployedModel?.generate(prompt, Math.random, originalText) ?? null;
}
