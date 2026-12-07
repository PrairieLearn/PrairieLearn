import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node';

import { logger } from '@prairielearn/logger';

import { config } from '../../lib/config.js';
import { REPOSITORY_ROOT_PATH } from '../../lib/paths.js';

/**
 * The course agent's skills, which its sandbox image also copies. Serving them from here means a
 * connected agent always gets the skills that match this PrairieLearn version.
 */
const SKILLS_ROOT = path.join(REPOSITORY_ROOT_PATH, 'packages/course-agent-skills/skills');

let skillCatalog: Promise<SkillCatalog> | undefined;

/**
 * The skills as the MCP skills extension serves them, at `skill://prairielearn/<name>/SKILL.md`.
 * Cached in production and reloaded on every call in dev mode so local edits show up at once.
 */
export async function getSkillCatalog() {
  const load = () =>
    loadSkills(SKILLS_ROOT, {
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

export async function listSkills(): Promise<SkillSummary[]> {
  const catalog = await getSkillCatalog();
  return catalog.entries
    .map((entry) => ({
      name: entry.frontmatter.name,
      description: entry.frontmatter.description,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Every file in a skill, as paths relative to the skill's directory. */
async function listSkillFiles(name: string) {
  const entries = await fs.readdir(path.join(SKILLS_ROOT, name), {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path
        .relative(path.join(SKILLS_ROOT, name), path.join(entry.parentPath, entry.name))
        .split(path.sep)
        .join('/'),
    )
    .sort();
}

/**
 * One file of a skill, or null if the skill or file does not exist. Only files found by listing
 * the skill's directory are served, so a path cannot reach outside it.
 */
export async function readSkillFile(
  name: string,
  filePath = 'SKILL.md',
): Promise<{ text: string; files: string[] } | null> {
  const skills = await listSkills();
  if (!skills.some((skill) => skill.name === name)) return null;
  const files = await listSkillFiles(name);
  if (!files.includes(filePath)) return null;
  const text = await fs.readFile(path.join(SKILLS_ROOT, name, ...filePath.split('/')), 'utf8');
  return { text, files };
}
