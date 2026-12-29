import path from 'node:path';

import type { Response } from 'express';

import { AugmentedError, HttpStatusError } from '@prairielearn/error';
import { FileAccessError, contains } from '@prairielearn/path-utils';

import {
  type CourseFilePaths,
  descriptorPath,
  hasDotfile,
  openCourseFile,
} from '../course-files.js';

export async function sendCourseDownload(
  res: Response,
  {
    getPaths,
    kind,
    immutable = false,
  }: {
    getPaths: () => CourseFilePaths;
    kind: 'instructor' | 'public' | 'client';
    immutable?: boolean;
  },
) {
  const originalCacheControl = res.getHeader('Cache-Control');
  try {
    const paths = getPaths();
    let servedPath = paths.workingPath;
    let file;
    try {
      file = await openCourseFile({
        ...paths,
        rejectDotfiles: kind === 'public',
      });
    } catch (err) {
      if (kind !== 'client' || !(err instanceof FileAccessError)) {
        throw err;
      }
      // Match Express sendFile's default `index: 'index.html'` for client directories.
      servedPath = path.join(paths.workingPath, 'index.html');
      file = await openCourseFile({ ...paths, workingPath: servedPath });
    }
    await using handle = file;
    res.type(path.extname(servedPath) || 'application/octet-stream');
    if (kind !== 'client') {
      const { type, attachment } = res.req.query;
      if (type) res.type(type.toString());
      if (attachment) res.attachment(attachment.toString());
    }
    await new Promise<void>((resolve, reject) => {
      // Serve the retained inode so a rename cannot redirect Express's stat/open operations.
      const options = immutable ? { immutable, maxAge: '31536000s' } : {};
      res.sendFile(descriptorPath(handle.fd), options, (err?: Error) =>
        err ? reject(err) : resolve(),
      );
    });
  } catch (err) {
    if (
      res.req.socket.destroyed &&
      err instanceof Error &&
      'code' in err &&
      (err.code === 'ECONNABORTED' || err.code === 'ECONNRESET' || err.code === 'EPIPE')
    ) {
      return;
    }
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }

    // Remove file headers while preserving upstream cache restrictions for the error page.
    res.removeHeader('Content-Disposition');
    res.removeHeader('Content-Type');
    res.removeHeader('Content-Length');
    res.removeHeader('Content-Range');
    res.removeHeader('Accept-Ranges');
    res.removeHeader('ETag');
    res.removeHeader('Last-Modified');
    if (originalCacheControl === undefined) {
      res.removeHeader('Cache-Control');
    } else {
      res.setHeader('Cache-Control', originalCacheControl);
    }
    if (
      err instanceof FileAccessError ||
      err instanceof AugmentedError ||
      (err instanceof Error &&
        'code' in err &&
        (err.code === 'ENOENT' ||
          err.code === 'ENOTDIR' ||
          err.code === 'EISDIR' ||
          err.code === 'ELOOP'))
    ) {
      throw new HttpStatusError(404, 'Not Found');
    }
    throw err;
  }
}

export async function sendCourseFile(
  res: Response,
  {
    coursePath,
    directory,
    filename,
    immutable,
  }: { coursePath: string; directory: string; filename: string; immutable?: boolean },
) {
  const root = path.join(coursePath, directory);
  const workingPath = path.join(root, filename);
  const hasParentSegment = filename.split(/[/\\]/).includes('..');
  if (!contains(root, workingPath) || hasParentSegment || hasDotfile(filename)) {
    throw new HttpStatusError(404, 'Not Found');
  }
  await sendCourseDownload(res, {
    getPaths: () => ({ coursePath, workingPath }),
    kind: 'client',
    immutable,
  });
}
