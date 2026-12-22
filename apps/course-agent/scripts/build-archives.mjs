import { execFileSync } from 'node:child_process';
import { globSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { SKILLS_DIR } from '@prairielearn/course-agent-skills';

const appDir = path.resolve(import.meta.dirname, '..');
const docsDir = path.resolve(appDir, '../../docs');

function archive(directory, files) {
  return execFileSync(
    'tar',
    ['-czf', '-', '--no-xattrs', '--exclude=.DS_Store', '-C', directory, '--', ...files],
    {
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    },
  ).toString('base64');
}

mkdirSync(path.join(appDir, 'dist'), { recursive: true });
writeFileSync(
  path.join(appDir, 'dist/archives.ts'),
  [
    `export const SKILLS_TAR_GZ_BASE64: string = '${archive(SKILLS_DIR, ['.'])}';`,
    `export const DOCS_TAR_GZ_BASE64: string = '${archive(docsDir, globSync('**/*.md', { cwd: docsDir }))}';`,
    '',
  ].join('\n'),
);
