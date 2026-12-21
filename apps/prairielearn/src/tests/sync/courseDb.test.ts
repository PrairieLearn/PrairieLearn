import * as path from 'path';

import fs from 'fs-extra';
import * as tmp from 'tmp-promise';
import { assert, describe, it } from 'vitest';

import { type QuestionJsonInput } from '../../schemas/index.js';
import * as courseDb from '../../sync/course-db.js';
import * as infofile from '../../sync/infofile.js';

async function withTempDirectory(callback: (dir: string) => Promise<void>) {
  const dir = await tmp.dir({ unsafeCleanup: true });
  try {
    await callback(dir.path);
  } finally {
    await dir.cleanup();
  }
}

async function withTempFile(
  callback: (info: { path: string; dirname: string; basename: string }) => Promise<void>,
) {
  const file = await tmp.file();
  const dirname = path.dirname(file.path);
  const basename = path.basename(file.path);
  try {
    await callback({ path: file.path, dirname, basename });
  } finally {
    await file.cleanup();
  }
}

async function writeQuestion(courseDir: string, qid: string, question: QuestionJsonInput) {
  await fs.mkdirs(path.join(courseDir, 'questions', qid));
  await fs.writeJSON(path.join(courseDir, 'questions', qid, 'info.json'), question);
}

function getQuestion() {
  return {
    uuid: 'f4ff2429-926e-4358-9e1f-d2f377e2036a',
    title: 'Test question',
    topic: 'Test',
    tags: ['test'],
    authors: ['doe@example.org', 'https://orcid.org/0000-0002-1825-0097'],
    type: 'v3',
  } satisfies QuestionJsonInput;
}

function getAlternativeQuestion() {
  return {
    uuid: '697a6188-8215-4806-92a1-592987342b9e',
    title: 'Another test question',
    topic: 'Test',
    tags: ['test'],
    type: 'Calculation',
  } satisfies QuestionJsonInput;
}

const UUID = '1c811569-6d28-4ee5-a2c7-39591bf7cb40';

describe('course database', () => {
  describe('JSON file loading', () => {
    it('loads a valid json file', async () => {
      await withTempFile(async (file) => {
        const json = {
          uuid: UUID,
          foo: 'bar',
        };
        await fs.writeJson(file.path, json);
        const result = await courseDb.loadInfoFile({
          coursePath: file.dirname,
          filePath: file.basename,
        });
        assert(result !== null);
        assert.isFalse(infofile.hasErrors(result));
        assert.isFalse(infofile.hasWarnings(result));
        assert.equal(result.uuid, UUID);
        assert.deepEqual(result.data, json);
      });
    });

    it('errors if UUID is missing from valid file', async () => {
      await withTempFile(async (file) => {
        const json = { foo: 'bar' };
        await fs.writeJson(file.path, json);
        const result = await courseDb.loadInfoFile({
          coursePath: file.dirname,
          filePath: file.basename,
        });
        assert(result !== null);
        assert.isTrue(infofile.hasErrors(result));
      });
    });

    it('errors if UUID is not valid UUID', async () => {
      await withTempFile(async (file) => {
        const json = { uuid: 'bar' };
        await fs.writeJson(file.path, json);
        const result = await courseDb.loadInfoFile({
          coursePath: file.dirname,
          filePath: file.basename,
        });
        assert(result !== null);
        assert.isTrue(infofile.hasErrors(result));
      });
    });

    it('finds a UUID in a malformed file', async () => {
      await withTempFile(async (file) => {
        const json = `{{malformed, "uuid":"${UUID}"`;
        await fs.writeFile(file.path, json);
        const result = await courseDb.loadInfoFile({
          coursePath: file.dirname,
          filePath: file.basename,
        });
        assert(result !== null);
        assert.isTrue(infofile.hasErrors(result));
        assert.isFalse(infofile.hasWarnings(result));
        assert.isUndefined(result.data);
        assert.equal(result.uuid, UUID);
      });
    });

    it('errors if no UUID is found in malformed file', async () => {
      await withTempFile(async (file) => {
        const json = `{{malformed, "uid":"${UUID}"`;
        await fs.writeFile(file.path, json);
        const result = await courseDb.loadInfoFile({
          coursePath: file.dirname,
          filePath: file.basename,
        });
        assert(result !== null);
        assert.isTrue(infofile.hasErrors(result));
        assert.isFalse(infofile.hasWarnings(result));
        assert.isUndefined(result.data);
        assert.isUndefined(result.uuid);
      });
    });

    it('errors if two UUIDs are found in malformed file', async () => {
      await withTempFile(async (file) => {
        const json = `{{malformed, "uuid":"${UUID}","uuid": "${UUID}"}`;
        await fs.writeJson(file.path, json);
        const result = await courseDb.loadInfoFile({
          coursePath: file.dirname,
          filePath: file.basename,
        });
        assert(result !== null);
        assert.isTrue(infofile.hasErrors(result));
        assert.isFalse(infofile.hasWarnings(result));
        assert.isUndefined(result.data);
        assert.isUndefined(result.uuid);
      });
    });
  });

  describe('questions loading', () => {
    it('loads some questions successfully', async () => {
      await withTempDirectory(async (dir) => {
        const question1 = getQuestion();
        const question2 = getAlternativeQuestion();
        await writeQuestion(dir, 'question1', getQuestion());
        await writeQuestion(dir, 'question2', getAlternativeQuestion());
        const result = await courseDb.loadQuestions({ coursePath: dir, sharingEnabled: false });
        assert.equal(Object.keys(result).length, 2);
        assert.isFalse(infofile.hasErrors(result['question1']));
        assert.isFalse(infofile.hasWarnings(result['question1']));
        assert.isFalse(infofile.hasErrors(result['question2']));
        assert.isFalse(infofile.hasWarnings(result['question2']));
        assert.equal(result['question1'].data?.uuid, question1.uuid);
        assert.equal(result['question2'].data?.uuid, question2.uuid);
      });
    });

    it('errors if two questions share a UUID', async () => {
      await withTempDirectory(async (dir) => {
        await writeQuestion(dir, 'question1', getQuestion());
        await writeQuestion(dir, 'question2', getQuestion());
        await writeQuestion(dir, 'question3', getAlternativeQuestion());
        const result = await courseDb.loadQuestions({ coursePath: dir, sharingEnabled: false });
        assert.equal(Object.keys(result).length, 3);
        assert.match(
          infofile.stringifyWarnings(result['question1']),
          /UUID.*is used in other questions/,
        );
        assert.isFalse(infofile.hasErrors(result['question1']));
        assert.match(
          infofile.stringifyWarnings(result['question2']),
          /UUID.*is used in other questions/,
        );
        assert.isFalse(infofile.hasErrors(result['question2']));
        assert.isFalse(infofile.hasErrors(result['question3']));
        assert.isFalse(infofile.hasWarnings(result['question3']));
      });
    });

    it('omits file contents from sync errors when info.json links outside the course', async () => {
      await withTempDirectory(async (baseDir) => {
        const courseDir = path.join(baseDir, 'course');
        const questionDir = path.join(courseDir, 'questions', 'q1');
        const outsidePath = path.join(baseDir, 'outside.txt');
        await fs.mkdir(questionDir, { recursive: true });
        await fs.writeFile(outsidePath, 'outside file contents');
        await fs.symlink(outsidePath, path.join(questionDir, 'info.json'));

        const result = await courseDb.loadQuestions({
          coursePath: courseDir,
          sharingEnabled: false,
        });
        const errorText = infofile.stringifyErrors(result['q1']);
        assert.isTrue(infofile.hasErrors(result['q1']));
        assert.notInclude(errorText, 'outside file contents');
      });
    });
  });
});
