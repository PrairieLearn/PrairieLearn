import { type Response, Router } from 'express';
import asyncHandler from 'express-async-handler';

import * as error from '@prairielearn/error';
import * as sqldb from '@prairielearn/postgres';
import { generateSignedToken } from '@prairielearn/signed-token';
import * as workspaceUtils from '@prairielearn/workspace-utils';

import { config } from '../../lib/config.js';
import { createSubmissionGracePeriodClientConfig } from '../../lib/submission-grace-period-client.js';

import { Workspace } from './workspace.html.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

function getNavTitleHref(res: Response, publicQuestionEndpoint: boolean): string {
  const { variant_id } = res.locals;

  if (publicQuestionEndpoint) {
    return `/pl/public/course/${res.locals.course_id}/question/${res.locals.question_id}/preview?variant_id=${variant_id}`;
  } else if (res.locals.assessment == null) {
    // Instructor preview. This could be a preview at either the course or course
    // instance level. Generate a link appropriately.
    if (res.locals.course_instance) {
      return `/pl/course_instance/${res.locals.course_instance.id}/instructor/question/${res.locals.question_id}/preview?variant_id=${variant_id}`;
    } else {
      return `/pl/course/${res.locals.course_id}/question/${res.locals.question_id}/preview?variant_id=${variant_id}`;
    }
  } else {
    // Student assessment. If it's a homework, we'll include the variant ID in the URL
    // in case this workspace is for a non-current variant.
    const query = res.locals.assessment.type === 'Homework' ? `?variant_id=${variant_id}` : '';
    return `/pl/course_instance/${res.locals.course_instance.id}/instance_question/${res.locals.instance_question_id}${query}`;
  }
}

export default function ({ publicQuestionEndpoint }: { publicQuestionEndpoint: boolean }) {
  const router = Router();

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      let navTitle: string, pageTitle: string | undefined, pageNote: string | undefined;

      if (publicQuestionEndpoint || res.locals.assessment == null) {
        // public or instructor preview
        pageTitle = 'Workspace Preview';
        pageNote = res.locals.question.qid;
        navTitle = res.locals.question.qid;
      } else {
        // student assessment
        pageTitle = 'Workspace';
        navTitle = `${res.locals.instance_question_info.question_number} - ${res.locals.course.short_name}`;
      }

      const navTitleHref = getNavTitleHref(res, publicQuestionEndpoint);
      const submissionGrace =
        res.locals.assessment?.type === 'Exam'
          ? await createSubmissionGracePeriodClientConfig({
              course: res.locals.course,
              course_instance: res.locals.course_instance,
              assessment: res.locals.assessment,
              assessment_instance: res.locals.assessment_instance,
              user: res.locals.user,
              authn_user: res.locals.authn_user,
              assessment_instance_remaining_ms: res.locals.assessment_instance_remaining_ms,
              authz_result: res.locals.authz_result,
              req_date: res.locals.req_date,
            })
          : null;

      res.send(
        Workspace({
          pageTitle,
          pageNote,
          navTitle,
          navTitleHref,
          submissionGrace,
          showLogs:
            res.locals.authz_data?.has_course_instance_permission_view ||
            res.locals.authz_data?.has_course_permission_preview,
          heartbeatIntervalSec: config.workspaceHeartbeatIntervalSec,
          visibilityTimeoutSec: config.workspaceVisibilityTimeoutSec,
          socketToken: generateSignedToken(
            { workspace_id: res.locals.workspace_id.toString() },
            config.secretKey,
          ),
          resLocals: res.locals,
        }),
      );
    }),
  );

  router.post(
    '/',
    asyncHandler(async (req, res, next) => {
      const workspace_id = res.locals.workspace_id;

      if (req.body.__action === 'reboot') {
        await workspaceUtils.updateWorkspaceState(workspace_id, 'stopped', 'Rebooting container');
        await sqldb.execute(sql.update_workspace_rebooted_at_now, {
          workspace_id,
        });
        res.redirect(req.originalUrl);
      } else if (req.body.__action === 'reset') {
        await sqldb.runInTransactionAsync(async () => {
          await workspaceUtils.updateWorkspaceState(
            workspace_id,
            'uninitialized',
            'Resetting container',
          );
          await sqldb.execute(sql.increment_workspace_version, { workspace_id });
        });
        res.redirect(req.originalUrl);
      } else {
        return next(new error.HttpStatusError(400, `unknown __action: ${req.body.__action}`));
      }
    }),
  );

  return router;
}
