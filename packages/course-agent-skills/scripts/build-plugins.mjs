import { execFileSync } from 'node:child_process';
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

const packageDir = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(packageDir, '../..');
const skillsDir = path.join(packageDir, 'skills');
const pluginsSrcDir = path.join(packageDir, 'plugins');
const iconSourcePath = path.join(packageDir, 'assets', 'icon.png');
const pluginsOutDir = path.join(packageDir, 'dist', 'plugins');
const openaiDir = path.join(pluginsOutDir, 'openai');
const openaiZipPath = path.join(pluginsOutDir, 'prairielearn-openai-plugin.zip');
const claudeDir = path.join(pluginsOutDir, 'claude');

const excludeDsStore = (src) => path.basename(src) !== '.DS_Store';

await rm(pluginsOutDir, { recursive: true, force: true });
await Promise.all([
  mkdir(path.join(openaiDir, 'assets'), { recursive: true }),
  mkdir(path.join(claudeDir, '.claude-plugin'), { recursive: true }),
]);

await Promise.all([
  cp(path.join(pluginsSrcDir, 'openai'), openaiDir, { recursive: true, filter: excludeDsStore }),
  cp(iconSourcePath, path.join(openaiDir, 'assets', 'icon.png')),
  cp(skillsDir, path.join(openaiDir, 'skills'), { recursive: true, filter: excludeDsStore }),

  cp(path.join(pluginsSrcDir, 'claude'), claudeDir, { recursive: true, filter: excludeDsStore }),
  cp(iconSourcePath, path.join(claudeDir, '.claude-plugin', 'icon.png')),
  cp(path.join(repoRoot, 'LICENSE'), path.join(claudeDir, 'LICENSE')),
  cp(skillsDir, path.join(claudeDir, 'skills'), { recursive: true, filter: excludeDsStore }),
]);

execFileSync('zip', ['-q', '-r', '-X', openaiZipPath, '.'], {
  cwd: openaiDir,
  env: { ...process.env, COPYFILE_DISABLE: '1' },
});

process.stdout.write(
  [
    'Built plugins:',
    `- OpenAI directory: ${path.relative(repoRoot, openaiDir)}`,
    `- OpenAI ZIP:       ${path.relative(repoRoot, openaiZipPath)}`,
    `- Claude directory: ${path.relative(repoRoot, claudeDir)}`,
    '',
  ].join('\n'),
);
