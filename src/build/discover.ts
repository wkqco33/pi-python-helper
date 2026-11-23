import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

const IGNORED_DIRECTORIES = new Set([
  '.git',
  '.venv',
  'venv',
  '.tox',
  '.nox',
  '__pycache__',
  '.mypy_cache',
  '.ruff_cache',
  '.pytest_cache',
  'node_modules',
  'build',
  'dist',
  '.eggs',
  'site-packages',
]);

const MAX_WALKED_FILES = 5000;

/** Walk the project for Python files, skipping environments and caches. */
export async function listPythonFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0 && files.length < MAX_WALKED_FILES) {
    const directory = stack.pop() as string;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= MAX_WALKED_FILES) break;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name) || entry.name.endsWith('.egg-info')) continue;
        stack.push(path);
      } else if (entry.isFile() && entry.name.endsWith('.py')) {
        files.push(
          path
            .slice(root.length)
            .replace(/^[/\\]/, '')
            .replace(/\\/g, '/'),
        );
      }
    }
  }
  return files.sort();
}

export async function listTestFiles(root: string): Promise<string[]> {
  const { isTestFile } = await import('../project/paths.ts');
  return (await listPythonFiles(root)).filter(isTestFile);
}
