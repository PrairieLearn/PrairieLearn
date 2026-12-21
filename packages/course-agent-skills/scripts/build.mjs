import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const packageDir = path.resolve(import.meta.dirname, '..');
const skillsDir = path.join(packageDir, 'skills');
const distDir = path.join(packageDir, 'dist');
const archivePath = path.join(distDir, 'skills.tar.gz');

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

execFileSync('tar', ['-czf', archivePath, '--exclude=.DS_Store', '-C', skillsDir, '.'], {
  env: { ...process.env, COPYFILE_DISABLE: '1' },
});

const archiveBase64 = (await readFile(archivePath)).toString('base64');
await rm(archivePath);

await Promise.all([
  writeFile(
    path.join(distDir, 'index.js'),
    "import path from 'node:path';\n\nexport const SKILLS_DIR = path.resolve(import.meta.dirname, '../skills');\n",
  ),
  writeFile(path.join(distDir, 'index.d.ts'), 'export declare const SKILLS_DIR: string;\n'),
  writeFile(
    path.join(distDir, 'archive.js'),
    `export const SKILLS_TAR_GZ_BASE64 = ${JSON.stringify(archiveBase64)};\n`,
  ),
  writeFile(
    path.join(distDir, 'archive.d.ts'),
    'export declare const SKILLS_TAR_GZ_BASE64: string;\n',
  ),
]);
