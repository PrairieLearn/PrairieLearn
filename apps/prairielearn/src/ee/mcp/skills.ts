import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node';

import { SKILLS_DIR } from '@prairielearn/course-agent-skills';
import { logger } from '@prairielearn/logger';

import { config } from '../../lib/config.js';

let skillCatalog: Promise<SkillCatalog> | undefined;

/**
 * The skills as the MCP skills extension serves them, at `skill://prairielearn/<name>/SKILL.md`.
 * Cached in production and reloaded on every call in dev mode so local edits show up at once.
 */
export async function getSkillCatalog() {
  const load = () =>
    loadSkills(SKILLS_DIR, {
      prefix: 'prairielearn',
      onWarning: (warning) => logger.warn('MCP skill not served as published', warning),
    });
  if (config.devMode) {
    skillCatalog = undefined;
    return await load();
  }
  skillCatalog ??= load().catch((err) => {
    skillCatalog = undefined;
    throw err;
  });
  return await skillCatalog;
}

interface SkillSummary {
  name: string;
  description: string;
}

export async function listSkills(catalog?: SkillCatalog): Promise<SkillSummary[]> {
  const loaded = catalog ?? (await getSkillCatalog());
  return loaded.entries
    .map((entry) => ({
      name: entry.frontmatter.name,
      description: entry.frontmatter.description,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Every file in a skill, as paths relative to the skill's directory. */
async function listSkillFiles(name: string) {
  const skillDir = path.join(SKILLS_DIR, name);
  const entries = await fs.readdir(skillDir, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(skillDir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'),
    )
    .filter((relativePath) => !relativePath.split('/').some((part) => part.startsWith('.')))
    .sort();
}

/**
 * One file of a skill, or null if the skill or file does not exist. Only files found by listing
 * the skill's directory are served, so a path cannot reach outside it.
 */
export async function readSkillFile(
  name: string,
  filePath = 'SKILL.md',
  catalog?: SkillCatalog,
): Promise<{ text: string; files: string[] } | null> {
  const skills = await listSkills(catalog);
  if (!skills.some((skill) => skill.name === name)) return null;
  const files = await listSkillFiles(name);
  if (!files.includes(filePath)) return null;
  const text = await fs.readFile(path.join(SKILLS_DIR, name, ...filePath.split('/')), 'utf8');
  return { text, files };
}
