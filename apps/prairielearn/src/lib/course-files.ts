import path from 'node:path';

import fs from 'fs-extra';

import { FileAccessError, contains, openFileWithinDirectory } from '@prairielearn/path-utils';

export interface CourseFilePaths {
  coursePath: string;
  workingPath: string;
  rootPath?: string;
  invalidRootPaths?: string[];
  rejectDotfiles?: boolean;
}

export function descriptorPath(fd: number) {
  return `${process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd'}/${fd}`;
}

function outsideGit(relativePath: string) {
  return !relativePath.split(path.sep).some((part) => part.toLowerCase() === '.git');
}

export function hasDotfile(relativePath: string) {
  return relativePath.split(path.sep).some((part) => part.startsWith('.') && part !== '.');
}

function checkCoursePath(root: string, filename: string) {
  if (!contains(root, filename) || !outsideGit(path.relative(root, filename))) {
    throw new FileAccessError('File is outside the allowed directory.');
  }
}

/** Also protect reads from existing checkouts and locally managed courses. */
export async function openCourseFile({
  coursePath,
  workingPath,
  rootPath,
  invalidRootPaths,
  rejectDotfiles = false,
}: CourseFilePaths) {
  const resolvedWorkingPath = path.resolve(coursePath, workingPath);
  checkCoursePath(coursePath, resolvedWorkingPath);
  if (rejectDotfiles && hasDotfile(path.relative(coursePath, resolvedWorkingPath))) {
    throw new FileAccessError('File is outside the allowed directory.');
  }

  let realRootPath: string | null = null;
  let realInvalidRootPaths: (string | null)[] = [];
  if (rootPath !== undefined || (invalidRootPaths && invalidRootPaths.length > 0)) {
    [realRootPath, realInvalidRootPaths] = await Promise.all([
      rootPath !== undefined ? fs.realpath(rootPath) : null,
      Promise.all(
        (invalidRootPaths ?? []).map(async (invalidRootPath) => {
          try {
            return await fs.realpath(invalidRootPath);
          } catch (err) {
            if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
            throw err;
          }
        }),
      ),
    ]);
  }

  const isAllowed = (relativePath: string, resolvedPath: string) =>
    outsideGit(relativePath) &&
    (!rejectDotfiles || !hasDotfile(relativePath)) &&
    (realRootPath === null || contains(realRootPath, resolvedPath)) &&
    !realInvalidRootPaths.some((p) => p !== null && contains(p, resolvedPath));

  return await openFileWithinDirectory(coursePath, resolvedWorkingPath, isAllowed);
}

export async function readCourseFile(
  coursePath: string,
  filePath: string,
  encoding: BufferEncoding = 'utf8',
) {
  await using file = await openCourseFile({ coursePath, workingPath: filePath });
  return await file.readFile(encoding);
}

export async function readCourseJson<T = any>(coursePath: string, filePath: string): Promise<T> {
  const contents = await readCourseFile(coursePath, filePath);
  // Strip UTF-8 BOM to match fs-extra's readJson behavior.
  return JSON.parse(contents.replace(/^\uFEFF/, '')) as T;
}

/** Copy a file or directory from a course checkout while ensuring every target stays inside it. */
export async function copyContainedCoursePath(
  coursePath: string,
  source: string,
  dest: string,
  options: {
    errorOnExist?: boolean;
    overwrite?: boolean;
    skipReadme?: boolean;
    dereference?: boolean;
  } = {},
) {
  const resolvedSource = path.resolve(coursePath, source);
  checkCoursePath(coursePath, resolvedSource);
  const [realCoursePath, realSource] = await Promise.all([
    fs.realpath(coursePath),
    fs.realpath(resolvedSource),
  ]);
  checkCoursePath(realCoursePath, realSource);

  // Even without cycles, multiple symlinks can cause the same subtree to be copied
  // many times. Limit the total entries and bytes copied when following symlinks.
  let remainingEntries = 100_000;
  let remainingBytes = 5 * 1024 ** 3;
  await fs.copy(realSource, dest, {
    errorOnExist: options.errorOnExist ?? false,
    overwrite: options.overwrite ?? true,
    dereference: options.dereference ?? false,
    filter: async (src) => {
      if (path.basename(src).toLowerCase() === '.git') return false;
      if (options.skipReadme && src === path.join(realSource, 'README.md')) return false;
      if (options.dereference && (--remainingEntries < 0 || remainingBytes < 0)) return false;
      let stat = await fs.lstat(src);
      if (stat.isSymbolicLink()) {
        let resolved: string;
        try {
          resolved = await fs.realpath(src);
        } catch (err) {
          if (
            !options.dereference &&
            err instanceof Error &&
            'code' in err &&
            err.code === 'ENOENT'
          ) {
            // Preserve dangling relative links whose target still resolves inside
            // the course (e.g. cross-chunk or container-only relative links).
            const target = await fs.readlink(src);
            if (path.isAbsolute(target)) {
              throw new FileAccessError('File is outside the allowed directory.');
            }
            checkCoursePath(realCoursePath, path.resolve(path.dirname(src), target));
            return true;
          }
          throw err;
        }
        checkCoursePath(realCoursePath, resolved);
        if (!options.dereference) return true;
        stat = await fs.stat(resolved);
        if (stat.isDirectory()) {
          // Reject symlink cycles (including strict ancestors) before fs-extra recurses.
          let ancestor = path.dirname(src);
          while (contains(realSource, ancestor)) {
            if (contains(resolved, await fs.realpath(ancestor))) {
              throw new Error(`Cannot copy cyclic symlink directory: ${src}`);
            }
            if (ancestor === realSource) break;
            ancestor = path.dirname(ancestor);
          }
        }
      }
      if (options.dereference && stat.isFile()) remainingBytes -= stat.size;
      return remainingBytes >= 0;
    },
  });
  // Throw here instead of in the filter so that in-flight copies finish
  // before the caller removes the partially copied directory.
  if (remainingEntries < 0 || remainingBytes < 0) {
    throw new Error('Course copy exceeds 100,000 entries or 5 GiB after following symlinks.');
  }
}

// A target path may have missing parents. Resolve the deepest existing prefix,
// even when it's a dangling link (in which case realpath must fail).
async function resolveExistingPrefix(filename: string): Promise<string> {
  try {
    await fs.lstat(filename);
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) throw err;
    return path.join(await resolveExistingPrefix(path.dirname(filename)), path.basename(filename));
  }
  return await fs.realpath(filename);
}

/** Resolve a path within a non-course directory (e.g. workspace or grading dir), allowing `.git`. */
export async function resolveContainedPath(rootDir: string, ...parts: string[]) {
  const filename = path.resolve(rootDir, ...parts);
  if (!contains(rootDir, filename)) {
    throw new FileAccessError('File is outside the allowed directory.');
  }
  const [root, target] = await Promise.all([fs.realpath(rootDir), resolveExistingPrefix(filename)]);
  if (!contains(root, target)) {
    throw new FileAccessError('File is outside the allowed directory.');
  }
  return path.join(rootDir, path.relative(root, target));
}

/** Resolve a path within a course directory outside `.git`, following existing symlinks. */
export async function resolveCoursePath(coursePath: string, ...parts: string[]) {
  const filename = path.resolve(coursePath, ...parts);
  checkCoursePath(coursePath, filename);
  const [root, target] = await Promise.all([
    fs.realpath(coursePath),
    resolveExistingPrefix(filename),
  ]);
  checkCoursePath(root, target);
  return path.join(coursePath, path.relative(root, target));
}

/** Rename, unlink and exclusive creation act on the entry itself, even if it's a link. */
export async function resolveCourseEntry(coursePath: string, filename: string) {
  const entry = path.resolve(coursePath, filename);
  checkCoursePath(coursePath, entry);
  const parent = await resolveCoursePath(coursePath, path.dirname(entry));
  return path.join(parent, path.basename(entry));
}
