import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { readTextIfExists as readTextIfExistsCore } from 'pi-helper-core';
import { basename, dirname, join, resolve } from 'node:path';
import { findProjectRoot, isDirectory, isFile } from '../src/project/root.ts';

export type Pi = ExtensionAPI;
export type Ctx = ExtensionContext;

export { messageOf, toolText as text } from 'pi-helper-core';

/**
 * Accept a project directory, a `pyproject.toml` path, or nothing (the current
 * directory). Never assume the caller passed a directory.
 */
export async function resolveProjectRoot(
  cwd: string,
  requested?: string,
): Promise<string | undefined> {
  if (!requested) return findProjectRoot(cwd);
  const candidate = resolve(cwd, requested);
  if ((await isFile(candidate)) && basename(candidate) === 'pyproject.toml') {
    return dirname(candidate);
  }
  if ((await isFile(candidate)) && basename(candidate) === 'uv.lock') {
    return dirname(candidate);
  }
  if (await isDirectory(candidate)) return (await findProjectRoot(candidate)) ?? candidate;
  return undefined;
}

export async function hasDirectory(path: string): Promise<boolean> {
  return isDirectory(path);
}

/**
 * Read a small configuration file, or `undefined` when it is absent.
 *
 * The read is bounded because `setup.cfg` and `tox.ini` can be arbitrarily
 * large and only a section header is needed from them.
 */
export function readTextIfExists(path: string, maxBytes = 64 * 1024): Promise<string | undefined> {
  return readTextIfExistsCore(path, maxBytes);
}

/** INI files that can carry pytest configuration, in the order they are read. */
export const PYTEST_INI_FILES = ['pytest.ini', 'tox.ini', 'setup.cfg'] as const;

export async function readPytestIniFiles(
  root: string,
): Promise<Record<string, string | undefined>> {
  const entries = await Promise.all(
    PYTEST_INI_FILES.map(async (name) => [name, await readTextIfExists(join(root, name))] as const),
  );
  return Object.fromEntries(entries);
}
