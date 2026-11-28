import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEADER_SIZE, MODEL_MAGIC, tokenize } from '../src/markov.ts';

function messageText(message) {
  if (message?.type !== 'message') return '';
  if (typeof message.text === 'string') return message.text;
  if (!Array.isArray(message.text)) return '';
  return message.text.map(part => typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '').join('');
}

function buildModel(chat) {
  if (!Array.isArray(chat?.messages)) throw new Error('Expected a Telegram Desktop JSON export of a single chat with a messages array.');
  const words = ['']; // Zero is the beginning/end of a message.
  const ids = new Map();
  const states = new Map(); // Last word -> previous word -> continuations and counts.
  let contextCount = 0, edgeCount = 0, messages = 0;

  function wordId(word) {
    let id = ids.get(word);
    if (id === undefined) {
      id = words.length;
      ids.set(word, id);
      words.push(word);
    }
    return id;
  }

  function observe(previous, last, next) {
    let byPrevious = states.get(last);
    if (!byPrevious) states.set(last, byPrevious = new Map());
    let counts = byPrevious.get(previous);
    if (!counts) {
      byPrevious.set(previous, counts = new Map());
      contextCount++;
    }
    const count = counts.get(next) ?? 0;
    if (count === 0) edgeCount++;
    counts.set(next, count + 1);
  }

  for (const message of chat.messages) {
    const tokens = tokenize(messageText(message));
    if (!tokens.length) continue;
    messages++;
    let previous = 0, last = 0;
    for (const token of tokens) {
      const next = wordId(token);
      observe(previous, last, next);
      previous = last;
      last = next;
    }
    observe(previous, last, 0);
  }
  if (!messages) throw new Error('The export contains no text messages with words.');

  // Re-number the dictionary in lexical order so the runtime can find words
  // without allocating a JS object for each word, context or edge.
  const sorted = [...words].sort();
  const diskId = new Uint32Array(words.length);
  for (let i = 1; i < sorted.length; i++) diskId[ids.get(sorted[i])] = i;
  const dictionarySize = sorted.reduce((sum, word) => sum + Buffer.byteLength(word), 0);
  const contextOffset = HEADER_SIZE + (words.length + 1) * 4;
  const edgeOffset = contextOffset + contextCount * 12;
  const dictionaryOffset = edgeOffset + edgeCount * 8;
  const bytes = Buffer.alloc(dictionaryOffset + dictionarySize);
  const header = [MODEL_MAGIC, words.length, contextCount, edgeCount, dictionarySize];
  header.forEach((value, i) => bytes.writeUInt32LE(value, i * 4));

  let dictionaryCursor = 0, contextCursor = contextOffset, edgeCursor = edgeOffset;
  for (let last = 0; last < sorted.length; last++) {
    bytes.writeUInt32LE(dictionaryCursor, HEADER_SIZE + last * 4);
    dictionaryCursor += bytes.write(sorted[last], dictionaryOffset + dictionaryCursor, 'utf8');
    const byPrevious = states.get(last === 0 ? 0 : ids.get(sorted[last]));
    const previousIds = [...byPrevious.keys()].sort((a, b) => diskId[a] - diskId[b]);
    for (const previous of previousIds) {
      bytes.writeUInt32LE(last, contextCursor);
      bytes.writeUInt32LE(diskId[previous], contextCursor + 4);
      bytes.writeUInt32LE((edgeCursor - edgeOffset) / 8, contextCursor + 8);
      contextCursor += 12;
      let cumulative = 0;
      for (const [next, count] of byPrevious.get(previous)) {
        cumulative += count;
        bytes.writeUInt32LE(diskId[next], edgeCursor);
        bytes.writeUInt32LE(cumulative, edgeCursor + 4);
        edgeCursor += 8;
      }
    }
  }
  bytes.writeUInt32LE(dictionaryCursor, HEADER_SIZE + sorted.length * 4);
  return { bytes, messages, vocabulary: ids.size, contextCount, edgeCount };
}

async function main() {
  const [input, output, ...extra] = process.argv.slice(2);
  if (!input || extra.length) throw new Error('Usage: node scripts/build-markov.mjs path/to/result.json [output.bin]');
  const target = output ? resolve(output) : fileURLToPath(new URL('../src/private/markov.bin', import.meta.url));
  if (!target.toLowerCase().endsWith('.bin')) throw new Error('Model output must use a .bin extension.');
  const source = await realpath(input);
  if (source === await realpath(target).catch(() => target)) throw new Error('Input and output must be different files.');
  const inputText = await readFile(source, 'utf8');
  let chat;
  try { chat = JSON.parse(inputText.replace(/^\uFEFF/, '')); }
  catch { throw new Error('Invalid JSON. Export a single chat in machine-readable JSON format.'); }
  const { bytes, messages, vocabulary, contextCount, edgeCount } = buildModel(chat);
  await mkdir(dirname(target), { recursive: true });
  const temp = target + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
  console.log(`Compiled ${messages} messages, ${vocabulary} words, ${contextCount} contexts, ${edgeCount} transitions (${bytes.length} bytes).`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
