// Codex ships its protocol generator in the native executable rather than a
// TypeScript library. Keep only types imported by the app and their dependencies.
// CI checks that regeneration agrees with the pinned runtime.
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { execa } from 'execa';
import { Project } from 'ts-morph';

const root = path.resolve(import.meta.dirname, '..');
const output = path.join(root, 'generated');
const cli = path.join(root, 'node_modules/@openai/codex/bin/codex.js');
const version = await execa(process.execPath, [cli, '--version']);
const pinnedVersion = await execa('pnpm', ['config', 'get', 'catalog.entries["@openai/codex"]'], {
  cwd: path.resolve(root, '../..'),
});
if (version.stdout !== `codex-cli ${pinnedVersion.stdout}`) {
  throw new Error('Codex generator version does not match the pinned runtime');
}
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await execa(process.execPath, [
  cli,
  'app-server',
  'generate-ts',
  '--experimental',
  '--out',
  path.join(output, 'types'),
]);
const project = new Project({ skipAddingFilesFromTsConfig: true });
const types = project.addSourceFilesAtPaths(path.join(output, 'types/**/*.ts'));
for (const source of types) {
  for (const declaration of [
    ...source.getImportDeclarations(),
    ...source.getExportDeclarations(),
  ]) {
    const specifier = declaration.getModuleSpecifierValue();
    if (specifier?.startsWith('.')) declaration.setModuleSpecifier(`${specifier}.js`);
  }
  await source.save();
}
// Follow app imports transitively without retaining unrelated protocol definitions.
const pending = project.addSourceFilesAtPaths(path.join(root, 'src/**/*.{ts,tsx}'));
const reachable = new Set();
while (pending.length > 0) {
  const source = pending.pop();
  if (reachable.has(source)) continue;
  reachable.add(source);
  pending.push(
    ...source
      .getReferencedSourceFiles()
      .filter((dependency) => dependency.getFilePath().startsWith(`${output}/types/`)),
  );
}
for (const source of types) {
  if (!reachable.has(source)) await rm(source.getFilePath());
}
// Run from the repository root so oxfmt uses the repository's `.oxfmtrc.json`.
await execa('oxfmt', [output], { cwd: path.resolve(root, '../..'), preferLocal: true });
