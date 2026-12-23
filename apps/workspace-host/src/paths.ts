import { constants } from 'node:fs';
import { access, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { WorkspaceError } from './errors';

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  if (relative === '') return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function normalizeRelative(input: string): string {
  if (input.includes('\0')) {
    throw new WorkspaceError('INVALID_PATH', 'Path contains a null byte');
  }
  if (path.isAbsolute(input) || /^[a-zA-Z]:/.test(input) || input.startsWith('\\\\') || input.startsWith('\\')) {
    throw new WorkspaceError('INVALID_PATH', 'Path must be relative to the project root');
  }
  // Wire paths always use forward slashes so Windows and POSIX hosts agree.
  const segments = input.split(/[\\/]+/).filter((segment) => segment.length > 0 && segment !== '.');
  if (segments.some((segment) => segment === '..')) {
    throw new WorkspaceError('OUTSIDE_PROJECT', 'Path may not leave the project root');
  }
  return segments.join(path.sep);
}

async function nearestExistingParent(candidate: string): Promise<string> {
  let current = candidate;
  for (;;) {
    try {
      await lstat(current);
      return current;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) {
        throw new WorkspaceError('OUTSIDE_PROJECT', 'Path has no existing parent directory');
      }
      current = parent;
    }
  }
}

/**
 * Resolves a wire path to a real filesystem path and rejects traversal and
 * symlink escapes. For files that do not exist yet, the closest existing
 * ancestor is checked instead.
 */
export async function resolveInsideRoot(realRoot: string, wirePath: string): Promise<string> {
  const normalized = normalizeRelative(wirePath);
  const candidate = path.resolve(realRoot, normalized);
  if (!isInside(realRoot, candidate)) {
    throw new WorkspaceError('OUTSIDE_PROJECT', 'Path may not leave the project root');
  }

  let existing: string;
  try {
    await lstat(candidate);
    existing = candidate;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    existing = await nearestExistingParent(path.dirname(candidate));
  }

  const realExisting = await realpath(existing);
  if (!isInside(realRoot, realExisting)) {
    throw new WorkspaceError('OUTSIDE_PROJECT', 'Path resolves outside the project root');
  }
  return candidate;
}

export function toWirePath(relativePath: string): string {
  return relativePath.split(path.sep).join('/');
}

/** For paths that must already exist before they can be realpath-checked. */
export async function resolveExisting(realRoot: string, wirePath: string): Promise<string> {
  const candidate = await resolveInsideRoot(realRoot, wirePath);
  try {
    await access(candidate, constants.F_OK);
  } catch {
    throw new WorkspaceError('NOT_FOUND', `File not found: ${wirePath}`);
  }
  return realpath(candidate);
}

export function relativeWirePath(root: string, candidate: string): string {
  return toWirePath(path.relative(root, candidate));
}
