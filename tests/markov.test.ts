import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { MarkovModel, parseMarkovAddress } from '../src/markov.js';

const compiler = fileURLToPath(new URL('../scripts/build-markov.mjs', import.meta.url));
const firstLongWord = 'я'.repeat(3000), secondLongWord = 'а'.repeat(3000);
let directory: string, output: string, model: MarkovModel, terminalModel: MarkovModel;

function compileFixture(name: string, messages: unknown[]): MarkovModel {
  const input = join(directory, name + '.json');
  const binary = join(directory, name + '.bin');
  writeFileSync(input, JSON.stringify({ messages }));
  execFileSync(process.execPath, [compiler, input, binary], { stdio: 'pipe' });
  return new MarkovModel(Uint8Array.from(readFileSync(binary)).buffer);
}

before(() => {
  directory = mkdtempSync(join(tmpdir(), 'markov-test-'));
  output = join(directory, 'model.bin');
  const messages = [
    'Про синего кота!', 'про синего кота', ['Про ', { type: 'bold', text: 'сине' }, 'го кита?'],
    'Мы видели синего пса', 'стоп', 'вход эх эх эх эх эх', 'размер ' + firstLongWord + ' ' + secondLongWord,
    'путь для поздно', 'путь для рано',
  ].map(text => ({ type: 'message', text }));
  model = compileFixture('model', [...messages, { type: 'service', text: 'служебное' }]);
  terminalModel = compileFixture('terminal', ['как дела', 'какома', 'как новая тропа', 'чужой'].map(text => ({ type: 'message', text })));
});
after(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

test('Cyrillic address opens a prompt only as the first complete word', () => {
  assert.equal(parseMarkovAddress('  КаКоМа, как дома?'), 'как дома?');
  assert.equal(parseMarkovAddress('КАКОМА!'), '');
  assert.equal(parseMarkovAddress('какома—завтра'), 'завтра');
  for (const input of ['эту какома знают', 'какомами', 'какома_бот', 'kakoma, привет', 'как ома']) {
    assert.equal(parseMarkovAddress(input), null, input);
  }
});

test('an exact configured mention can appear anywhere in ordinary text', () => {
  const name = '@Our_Test_Bot';
  assert.equal(parseMarkovAddress('@OUR_TEST_BOT, доброе утро', name), 'доброе утро');
  assert.equal(parseMarkovAddress('Хочу, @our_test_bot, про утро!', name), 'Хочу, про утро!');
  assert.equal(parseMarkovAddress('Ну и как @our_test_bot?', name), 'Ну и как');
  assert.equal(parseMarkovAddress('какома, @our_test_bot, привет', name), 'привет');
  for (const input of ['почта@our_test_bot', '@our_test_bot2', '@our_test_bot_extra', '@other_bot', '/help@our_test_bot']) {
    assert.equal(parseMarkovAddress(input, name), null, input);
  }
  assert.equal(parseMarkovAddress('@our_test_bot'), null);
});

test('a hidden pair samples observed continuations by weight, including rich-text fragments', () => {
  assert.equal(model.generate('а ПРО синего?', () => 0.65), 'кота');
  assert.equal(model.generate('а ПРО синего?', () => 0.7), 'кита');
  assert.equal(model.generate('кота и про синего?', () => 0), 'кита');
  assert.equal(model.generate('видели синего?', () => 0), 'пса');
});

test('a hidden single word starts a continuation and subsequent steps exclude all input words', () => {
  assert.equal(model.generate('кот, а видели?', () => 0), 'синего пса');
  assert.equal(model.generate('поздно? путь', () => 0), 'для рано');
  const longPrompt = 'ПОЗДНО! ' + 'незнакомо '.repeat(80) + 'путь';
  assert.equal(model.generate(longPrompt, () => 0), 'для рано');
  assert.equal(model.generate('путь', () => 0, 'какОма, путь https://test/ПОЗДНО'), 'для рано');
  assert.equal(model.generate('путь', () => 0, '@ПОЗДНО, путь'), 'для рано');
});

test('terminal prompts produce an independent reply, excluding the complete original address', () => {
  const original = 'какОма, как дела?';
  const prompt = parseMarkovAddress(original)!;
  for (const random of [0, 0.1, 0.5, 0.99]) {
    assert.equal(terminalModel.generate(prompt, () => random, original), 'чужой');
  }
  const internalStart = terminalModel.generate('как дела чужой', () => 0, original + ' чужой');
  assert.ok(internalStart && internalStart.split(' ').every(word => ['новая', 'тропа'].includes(word)));
  assert.equal(terminalModel.generate('как дела чужой новая тропа', () => 0, original + ' чужой новая тропа'), null);
});

test('unknown and empty prompts can use observed message starts', () => {
  assert.equal(model.generate('', () => 0), 'про синего кота');
  assert.equal(model.generate('служебное @видели https://кот.рф', () => 0), 'про синего кота');
});

test('repeating and long continuations respect Telegram reply bounds', () => {
  assert.equal(model.generate('вход', () => 0)?.split(' ').length, 32);
  assert.equal(model.generate('размер', () => 0), firstLongWord);
  assert.equal(model.generate(firstLongWord, () => 0), secondLongWord);
});

test('an unsupported or empty export cannot overwrite an existing model', () => {
  const original = readFileSync(output);
  for (const data of [{ chats: { list: [] } }, { messages: [{ type: 'message', text: '?!' }] }]) {
    const input = join(directory, 'invalid.json');
    writeFileSync(input, JSON.stringify(data));
    const result = spawnSync(process.execPath, [compiler, input, output]);
    assert.equal(result.status, 1);
    assert.deepEqual(readFileSync(output), original);
  }
});
