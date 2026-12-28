import * as fs from 'node:fs/promises';
import { join } from 'node:path';

import * as tmp from 'tmp-promise';
import { assert, describe, it } from 'vitest';

import { TEST_COURSE_PATH } from '../lib/paths.js';
import { generateWorkspaceFiles } from '../lib/workspace.js';

async function checkFileContents(targetPath: string, filename: string, expectedContents: string) {
  const fileContents = await fs.readFile(join(targetPath, filename), 'binary');
  assert.equal(fileContents, expectedContents);
}

async function checkFilePermissions(
  targetPath: string,
  filename: string,
  expectedPermissions: number,
) {
  const fileStats = await fs.stat(join(targetPath, filename));
  assert.equal(fileStats.mode & 0o777, expectedPermissions);
}

describe('Workspace dynamic files', function () {
  it('succeeds with valid dynamic files', async () => {
    const targetPath = await tmp.dir({ unsafeCleanup: true });
    const { fileGenerationErrors } = await generateWorkspaceFiles({
      serverFilesCoursePath: join(TEST_COURSE_PATH, 'serverFilesCourse'),
      questionBasePath: join(TEST_COURSE_PATH, 'questions', 'workspace'),
      params: {
        a: 'WORD',
        _workspace_files: [
          { name: 'first_dynamic_file.py', contents: 'a, b = b, a\nprint(a, b)\n' },
          {
            name: 'second_dynamic_file.bin',
            contents: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
            encoding: 'hex',
          },
          {
            name: 'path/with/multiple/dynamic/components.bin',
            contents: 'ABEiM0RVZneImaq7zN3u/w==',
            encoding: 'base64',
          },
          { name: 'blank_file.txt', contents: null },
          { name: 'template_and_dynamic.csv', contents: 'a,b\n1,1\n2,4\n3,9' },
          {
            name: 'reference_file.txt',
            questionFile: 'file_in_question_dir.txt',
          },
          {
            name: 'reference_to_subdir.txt',
            questionFile: 'path/with/another/file.txt',
          },
          {
            name: 'server_file.txt',
            serverFilesCourseFile: 'workspace_file.txt',
          },
          {
            name: 'path/../not_normalized.txt',
            contents: 'File identified by path that is not normalized\n',
          },
        ],
      },
      correctAnswers: {
        b: 35,
      },
      targetPath: targetPath.path,
    });

    assert.lengthOf(fileGenerationErrors, 0);

    // Static files.
    await checkFileContents(
      targetPath.path,
      'starter_code.c',
      '// starter_code.c\n\n#include <stdio.h>\n#include "starter_code.h"\n\nint main()\n{\n    // enter your code\n}\n',
    );
    await checkFileContents(targetPath.path, 'starter_code.h', '// starter_code.h\n');
    await checkFileContents(targetPath.path, 'subdir/other_file.txt', 'Content in subdirectory\n');
    await checkFileContents(
      targetPath.path,
      'binary.bin',
      '\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0A\x0B\x0C\x0D\x0E\x0F',
    );

    // Template files.
    await checkFileContents(targetPath.path, 'first_file.txt', 'A is WORD, while B is 35\n');
    await checkFileContents(targetPath.path, 'second_file.txt', 'The value of params.a is WORD.\n');
    await checkFileContents(
      targetPath.path,
      'path/with/multiple/components.py',
      'b = "WORD"\nprint(b)\n',
    );

    // Dynamic files.
    await checkFileContents(targetPath.path, 'first_dynamic_file.py', 'a, b = b, a\nprint(a, b)\n');
    await checkFileContents(
      targetPath.path,
      'second_dynamic_file.bin',
      '\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0A\x0B\x0C\x0D\x0E\x0F\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1A\x1B\x1C\x1D\x1E\x1F',
    );
    await checkFileContents(
      targetPath.path,
      'path/with/multiple/dynamic/components.bin',
      '\x00\x11\x22\x33\x44\x55\x66\x77\x88\x99\xAA\xBB\xCC\xDD\xEE\xFF',
    );
    await checkFileContents(targetPath.path, 'blank_file.txt', '');
    await checkFileContents(
      targetPath.path,
      'reference_file.txt',
      'This is included in the workspace.\n',
    );
    await checkFileContents(targetPath.path, 'reference_to_subdir.txt', 'Test file.\n');
    await checkFileContents(targetPath.path, 'server_file.txt', 'Content in server files\n');
    await checkFileContents(
      targetPath.path,
      'not_normalized.txt',
      'File identified by path that is not normalized\n',
    );

    // Ensure that template files override static files.
    await checkFileContents(
      targetPath.path,
      'template_and_static.txt',
      'The correct answer is 35.\n',
    );

    // Ensure that dynamic files override template files.
    await checkFileContents(targetPath.path, 'template_and_dynamic.csv', 'a,b\n1,1\n2,4\n3,9');
  });

  it('reports a non-array _workspace_files instead of aborting generation', async () => {
    await tmp.withDir(
      async ({ path }) => {
        const { fileGenerationErrors } = await generateWorkspaceFiles({
          serverFilesCoursePath: join(TEST_COURSE_PATH, 'serverFilesCourse'),
          questionBasePath: join(TEST_COURSE_PATH, 'questions', 'workspaceInvalidDynamicFiles'),
          params: { a: 'STRING', _workspace_files: { name: 'invalid.txt' } },
          correctAnswers: { b: 53 },
          targetPath: path,
        });

        assert.lengthOf(fileGenerationErrors, 1);
        assert.include(fileGenerationErrors[0].msg, 'must be an array');
        await checkFileContents(path, 'static.txt', 'Static content\n');
      },
      { unsafeCleanup: true },
    );
  });

  it('fails with invalid dynamic files', async () => {
    const targetPath = await tmp.dir({ unsafeCleanup: true });
    const { fileGenerationErrors } = await generateWorkspaceFiles({
      serverFilesCoursePath: join(TEST_COURSE_PATH, 'serverFilesCourse'),
      questionBasePath: join(TEST_COURSE_PATH, 'questions', 'workspaceInvalidDynamicFiles'),
      params: {
        a: 'STRING',
        _workspace_files: [
          {
            // Valid file
            name: 'dynamic.txt',
            contents: 'This is a dynamic file.\n',
          },
          {
            // File without a name
            contents: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
            encoding: 'hex',
          },
          null,
          'not an object',
          { name: 42 },
          { name: 'after.txt', contents: 'Still generated' },
          {
            // File with invalid encoding
            name: 'invalid_encoding.bin',
            contents: 'ABEiM0RVZneImaq7zN3u/w==',
            encoding: 'utf-4',
          },
          {
            // File that points outside the home directory in name
            name: '../outside_home.txt',
            contents: 'This file should not be created\n',
          },
          {
            // File whose normalized version points outside the home directory in name
            name: 'path/../../outside_home.txt',
            contents: 'This file should also not be created\n',
          },
          {
            // File with absolute path
            name: '/home/prairie/absolute.txt',
            contents: 'This file should also not be created\n',
          },
          {
            // File that points outside the question directory in questionFile
            name: 'server.py',
            questionFile: '../workspace/server.py',
          },
          {
            // File that points outside the serverFilesCourse directory in serverFilesCourseFile
            name: 'course.json',
            serverFilesCourseFile: '../infoCourse.json',
          },
          {
            // File without contents or questionFile
            name: 'no_contents.txt',
          },
          {
            // File with invalid mode
            name: 'invalid_mode.sh',
            contents: '#!/bin/bash\necho "test"\n',
            mode: 0o777,
          },
        ],
      },
      correctAnswers: {
        b: 53,
      },
      targetPath: targetPath.path,
    });

    // Valid files should still have been created.
    await checkFileContents(targetPath.path, 'static.txt', 'Static content\n');
    await checkFileContents(targetPath.path, 'template.txt', 'A is STRING, while B is 53\n');
    await checkFileContents(targetPath.path, 'dynamic.txt', 'This is a dynamic file.\n');

    const expectedErrors = [
      { file: 'Dynamic file 1', msg: 'field "name"' },
      { file: 'Dynamic file 2', msg: 'must be an object' },
      { file: 'Dynamic file 3', msg: 'must be an object' },
      { file: 'Dynamic file 4', msg: 'name' },
      { file: 'invalid_encoding.bin', msg: 'unsupported file encoding' },
      { file: '../outside_home.txt', msg: 'traverses outside the home directory' },
      { file: 'path/../../outside_home.txt', msg: 'traverses outside the home directory' },
      { file: '/home/prairie/absolute.txt', msg: 'has an absolute path' },
      { file: 'server.py', msg: 'local file outside the question directory' },
      { file: 'course.json', msg: 'local file outside the serverFilesCourse directory' },
      {
        file: 'no_contents.txt',
        msg: 'has neither "contents" nor "questionFile" nor "serverFilesCourseFile"',
        contents: '',
      },
      { file: 'invalid_mode.sh', msg: 'unsupported mode' },
    ];

    for (const expectedError of expectedErrors) {
      const issueError = fileGenerationErrors.find((error) => error.file === expectedError.file);
      assert.isDefined(issueError, `Expected error not found: ${expectedError.file}`);
      assert.include(issueError.msg, expectedError.msg);
      if (expectedError.contents != null) {
        await checkFileContents(targetPath.path, expectedError.file, expectedError.contents);
      } else {
        await fs.access(join(targetPath.path, expectedError.file)).then(
          () => assert.fail(`File ${expectedError.file} should not exist`),
          (err) => assert.equal(err.code, 'ENOENT'),
        );
      }
    }

    assert.lengthOf(fileGenerationErrors, expectedErrors.length);
    await checkFileContents(targetPath.path, 'after.txt', 'Still generated');
  });

  it('preserves executable permissions from static files', async () => {
    const targetPath = await tmp.dir({ unsafeCleanup: true });
    const { fileGenerationErrors } = await generateWorkspaceFiles({
      serverFilesCoursePath: join(TEST_COURSE_PATH, 'serverFilesCourse'),
      questionBasePath: join(TEST_COURSE_PATH, 'questions', 'workspace'),
      params: {
        a: 'example',
      },
      correctAnswers: {
        b: 10,
      },
      targetPath: targetPath.path,
    });

    assert.lengthOf(fileGenerationErrors, 0);

    // Check that the static file with executable permissions is preserved
    const staticScriptPath = join(targetPath.path, 'script.sh');
    const staticScriptStats = await fs.stat(staticScriptPath);
    assert.equal(staticScriptStats.mode & 0o755, 0o755);
  });

  it('preserves executable permissions from template files', async () => {
    const targetPath = await tmp.dir({ unsafeCleanup: true });
    const { fileGenerationErrors } = await generateWorkspaceFiles({
      serverFilesCoursePath: join(TEST_COURSE_PATH, 'serverFilesCourse'),
      questionBasePath: join(TEST_COURSE_PATH, 'questions', 'workspace'),
      params: {
        a: 'test',
      },
      correctAnswers: {
        b: 42,
      },
      targetPath: targetPath.path,
    });

    assert.lengthOf(fileGenerationErrors, 0);

    // Check that the rendered template file has executable permissions
    await checkFilePermissions(targetPath.path, 'script.sh', 0o755);

    // Check that the simple (non-rendered) template file has executable permissions
    await checkFilePermissions(targetPath.path, 'simple_script.sh', 0o755);

    // Verify the content was correctly rendered
    const scriptContent = await fs.readFile(join(targetPath.path, 'script.sh'), 'utf-8');
    assert.include(scriptContent, 'params: test', 'Template should be rendered with params');
  });

  it('preserves executable permissions from dynamic files with mode', async () => {
    const targetPath = await tmp.dir({ unsafeCleanup: true });
    const { fileGenerationErrors } = await generateWorkspaceFiles({
      serverFilesCoursePath: join(TEST_COURSE_PATH, 'serverFilesCourse'),
      questionBasePath: join(TEST_COURSE_PATH, 'questions', 'workspace'),
      params: {
        a: 'dynamic',
        _workspace_files: [
          {
            name: 'executable_script.sh',
            contents: '#!/bin/bash\necho "Executable from params"\n',
            mode: 0o755,
          },
          {
            name: 'non_executable.txt',
            contents: 'Not executable\n',
            mode: 0o644,
          },
          {
            name: 'no_mode_specified.txt',
            contents: 'Default permissions\n',
          },
        ],
      },
      correctAnswers: {
        b: 99,
      },
      targetPath: targetPath.path,
    });

    assert.lengthOf(fileGenerationErrors, 0);

    // Check that dynamic file with mode=0o755 is executable
    await checkFilePermissions(targetPath.path, 'executable_script.sh', 0o755);

    // Check that dynamic file with mode=0o644 is not executable
    await checkFilePermissions(targetPath.path, 'non_executable.txt', 0o644);

    // Check that dynamic file without mode uses default permissions
    await checkFilePermissions(targetPath.path, 'no_mode_specified.txt', 0o644);
  });

  it('rejects symlinks pointing outside the course directory and dereferences in-course links', async () => {
    const base = await tmp.dir({ unsafeCleanup: true });
    try {
      const courseDir = join(base.path, 'course');
      const questionDir = join(courseDir, 'questions', 'q1');
      const serverFilesDir = join(courseDir, 'serverFilesCourse');
      const targetPath = join(base.path, 'target');
      const outsidePath = join(base.path, 'outside.txt');

      await fs.writeFile(outsidePath, 'outside file');
      await fs.mkdir(join(questionDir, 'workspace'), { recursive: true });
      await fs.mkdir(join(questionDir, 'workspaceTemplates'), { recursive: true });
      await fs.mkdir(join(questionDir, 'd1', 'd2', 'd3'), { recursive: true });
      await fs.mkdir(serverFilesDir, { recursive: true });
      await fs.writeFile(join(serverFilesDir, 'override.txt'), 'DYNAMIC');
      await fs.writeFile(join(serverFilesDir, 'shared.txt'), 'SHARED_DATA');
      await fs.mkdir(join(serverFilesDir, 'tpl_dir'), { recursive: true });
      await fs.writeFile(
        join(serverFilesDir, 'tpl_dir', 'hello.txt.mustache'),
        'Hi {{params.who}}',
      );
      await fs.symlink(
        '../../../serverFilesCourse/shared.txt',
        join(questionDir, 'workspace', 'linked.txt'),
      );
      await fs.symlink(
        '../../../serverFilesCourse/tpl_dir',
        join(questionDir, 'workspaceTemplates', 'linked_tpls'),
      );
      await fs.symlink(
        '../../../serverFilesCourse/tpl_dir',
        join(questionDir, 'workspaceTemplates', 'linked_tpls_2'),
      );
      await fs.symlink(outsidePath, join(questionDir, 'link.txt'));
      // The link points to the question directory before the copy and would point to base.path afterward.
      await fs.mkdir(join(questionDir, 'sub', 'nested'), { recursive: true });
      await fs.symlink('../..', join(questionDir, 'sub', 'nested', 'up_link'));
      await fs.mkdir(targetPath, { recursive: true });
      await fs.writeFile(join(targetPath, 'override.txt'), 'STATIC');

      const { fileGenerationErrors } = await generateWorkspaceFiles({
        serverFilesCoursePath: serverFilesDir,
        questionBasePath: questionDir,
        params: {
          who: 'PL',
          _workspace_files: [
            { name: 'copy.txt', questionFile: 'link.txt' },
            { name: 'override.txt', serverFilesCourseFile: 'override.txt' },
            { name: 'repo/.git/config', contents: '[core]\n' },
            { name: 'x', questionFile: 'sub/nested' },
            { name: 'x/up_link/output.txt', contents: 'sample data' },
          ],
        },
        correctAnswers: null,
        targetPath,
      });

      assert.isAtLeast(fileGenerationErrors.length, 2);
      assert.equal(await fs.readFile(join(targetPath, 'linked.txt'), 'utf-8'), 'SHARED_DATA');
      assert.equal(
        await fs.readFile(join(targetPath, 'linked_tpls', 'hello.txt'), 'utf-8'),
        'Hi PL',
      );
      assert.equal(
        await fs.readFile(join(targetPath, 'linked_tpls_2', 'hello.txt'), 'utf-8'),
        'Hi PL',
      );
      assert.equal(await fs.readFile(join(targetPath, 'override.txt'), 'utf-8'), 'DYNAMIC');
      assert.equal(
        await fs.readFile(join(targetPath, 'repo', '.git', 'config'), 'utf-8'),
        '[core]\n',
      );
      await fs.access(join(targetPath, 'copy.txt')).then(
        () => assert.fail('copy.txt should not have been copied'),
        (err) => assert.equal(err.code, 'ENOENT'),
      );
      await fs.access(join(base.path, 'output.txt')).then(
        () => assert.fail('output.txt should not have been written outside targetPath'),
        (err) => assert.equal(err.code, 'ENOENT'),
      );
    } finally {
      await base.cleanup();
    }
  });
});
