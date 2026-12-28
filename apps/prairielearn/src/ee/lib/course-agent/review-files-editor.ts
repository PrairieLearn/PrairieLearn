import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import fs from 'fs-extra';

import { resolveCoursePath } from '../../../lib/course-files.js';
import { Editor, type MultiEditor } from '../../../lib/editors.js';

import type { DownloadedReview } from './client.js';

/** Writes files a chunk at a time, since `FileUploadEditor` needs them all in memory. */
export class ReviewFilesEditor extends Editor {
  private files: string[];
  private read: DownloadedReview['read'];

  constructor({
    locals,
    files,
    read,
  }: Pick<ConstructorParameters<typeof MultiEditor>[0], 'locals'> & {
    files: string[];
    read: DownloadedReview['read'];
  }) {
    const more = files.length > 3 ? ` and ${files.length - 3} more` : '';
    super({ locals, description: `Upload ${files.slice(0, 3).join(', ')}${more}` });
    this.files = files;
    this.read = read;
  }

  async write() {
    if (this.files.length === 0) return null;
    const pathsToAdd: string[] = [];
    for (const file of this.files) {
      const target = await resolveCoursePath(this.course.path, file);
      await fs.ensureDir(path.dirname(target));
      await writeFile(target, this.read(file));
      pathsToAdd.push(target);
    }
    return { pathsToAdd, commitMessage: this.description };
  }
}
