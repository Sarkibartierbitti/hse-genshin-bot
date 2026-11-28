import { mkdir, writeFile } from 'node:fs/promises';

// A fresh checkout builds with the generator disabled. Keep an owner's model on subsequent builds.
const directory = new URL('../src/private/', import.meta.url);
await mkdir(directory, { recursive: true });
try {
  await writeFile(new URL('markov.bin', directory), '', { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
