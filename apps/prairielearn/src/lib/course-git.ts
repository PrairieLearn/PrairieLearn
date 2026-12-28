import path from 'node:path';

import { execa } from 'execa';

import type { ServerJob } from './server-jobs.js';

// A link must be safe even if another link changes during checkout. A named
// component could itself point to the course root, so only count leading "..".
function validateCourseSymlink(file: string, target: string) {
  const parts = target.split('/').filter((part) => part && part !== '.');
  const depth = file.split('/').length - 1;
  const parents = parts.lastIndexOf('..') + 1;
  if (
    !target ||
    path.posix.isAbsolute(target) ||
    target.includes('\0') ||
    parts.some((part) => part.toLowerCase() === '.git') ||
    parents > depth ||
    parts.slice(0, parents).some((part) => part !== '..')
  ) {
    throw new Error(
      `Unsafe course symlink "${file}". Use a relative target inside the course, outside .git, with any .. components at the start.`,
    );
  }
}

/** Under the course lock, validate a ref before checkout and return the exact commit to use. */
async function validateCourseRevision(cwd: string, ref: string): Promise<string> {
  const { stdout } = await execa(
    'git',
    ['rev-parse', '--show-prefix', '--verify', '--end-of-options', `${ref}^{commit}`],
    { cwd },
  );
  const [prefix, revision] = stdout.split('\n');

  // A course in a subdirectory must still be a tree in the incoming commit.
  if (prefix) {
    const { stdout: type } = await execa('git', ['cat-file', '-t', `${revision}:${prefix}`], {
      cwd,
    });
    if (type !== 'tree') {
      throw new Error(`Course path "${prefix}" is not a directory in revision ${revision}`);
    }
  }

  const { stdout: tree } = await execa('git', ['ls-tree', '-r', '-z', revision, '--', '.'], {
    cwd,
  });

  const symlinks: { file: string; oid: string }[] = [];
  for (const entry of tree.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [mode, type, oid] = entry.slice(0, tab).split(' ');
    if (mode === '120000' && type === 'blob') {
      symlinks.push({ file: entry.slice(tab + 1), oid });
    }
  }

  if (symlinks.length > 0) {
    // Read all symlink targets in one process. Git reports byte lengths, and
    // targets can themselves contain newlines.
    const { stdout: bytes } = await execa('git', ['cat-file', '--batch'], {
      cwd,
      input: symlinks.map(({ oid }) => oid + '\n').join(''),
      encoding: 'buffer',
      stripFinalNewline: false,
    });
    const blobs = Buffer.from(bytes);
    let offset = 0;
    for (const { file, oid } of symlinks) {
      const end = blobs.indexOf(10, offset);
      const [id, type, size] = blobs.toString('ascii', offset, end).split(' ');
      if (id !== oid || type !== 'blob') throw new Error('Cannot read course symlink');
      offset = end + 1;
      validateCourseSymlink(file, blobs.toString('utf8', offset, offset + Number(size)));
      offset += Number(size) + 1;
    }
  }

  return revision;
}

/** Only materialize the commit we inspected, even if a remote-tracking ref moves. */
export async function checkoutCourseRevision(
  job: ServerJob,
  options: { cwd: string; env: NodeJS.ProcessEnv },
  target: { branch: string } | { ref: string; clean?: boolean },
) {
  const ref = 'branch' in target ? `refs/remotes/origin/${target.branch}` : target.ref;
  const revision = await validateCourseRevision(options.cwd, ref);
  if ('branch' in target || target.clean) {
    job.info('Clean local files not in remote git repository');
    await job.exec('git', ['clean', '-fdx'], options);
  }
  if ('branch' in target) {
    // -B disambiguates a branch with the same name as a path. Force also
    // discards local changes caused by e.g. line-ending normalization.
    await job.exec('git', ['checkout', '--force', '-B', target.branch, revision], options);
    await job.exec(
      'git',
      ['branch', `--set-upstream-to=refs/remotes/origin/${target.branch}`, target.branch],
      options,
    );
  } else {
    await job.exec('git', ['reset', '--hard', revision], options);
  }
  return revision;
}
