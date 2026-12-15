import * as url from 'node:url';

import { Router } from 'express';
import fs from 'fs-extra';
import z from 'zod';

import * as error from '@prairielearn/error';
import { Hydrate } from '@prairielearn/react/server';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';

import { InsufficientCoursePermissionsCardPage } from '../../components/InsufficientCoursePermissionsCard.js';
import { PageLayout } from '../../components/PageLayout.js';
import { SafeQuestionsPageDataSchema } from '../../components/QuestionsTable.shared.js';
import { extractPageContext } from '../../lib/client/page-context.js';
import {
  PublicCourseInstanceSchema,
  PublicTagSchema,
  PublicTopicSchema,
} from '../../lib/client/safe-db-types.js';
import { getCourseTrpcUrl } from '../../lib/client/url.js';
import { config } from '../../lib/config.js';
import { getCourseOwners } from '../../lib/course.js';
import { features } from '../../lib/features/index.js';
import { isEnterprise } from '../../lib/license.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import { canConsumePublicQuestions } from '../../lib/sharing-validation.js';
import { getSearchParams, getUrl } from '../../lib/url.js';
import { createAuthzMiddleware } from '../../middlewares/authzHelper.js';
import { selectCourseInstancesWithStaffAccess } from '../../models/course-instances.js';
import { selectOptionalQuestionByQid } from '../../models/question.js';
import { selectQuestionsForCourse } from '../../models/questions.js';
import { selectTagsByCourseId } from '../../models/tags.js';
import { selectTopicsByCourseId } from '../../models/topics.js';

import { InstructorQuestionsTable } from './instructorQuestions.html.js';

const router = Router();

router.get(
  '/',
  createAuthzMiddleware({
    oneOfPermissions: ['has_course_permission_preview'],
    unauthorizedUsers: 'passthrough',
  }),
  typedAsyncHandler<'course' | 'course-instance'>(async function (req, res) {
    const { authz_data: authzData, course } = extractPageContext(res.locals, {
      pageType: 'course',
      accessType: 'instructor',
    });

    if (!authzData.has_course_permission_preview) {
      // Access denied, but instead of sending them to an error page, we'll show
      // them an explanatory message and prompt them to get view permissions.
      const courseOwners = await getCourseOwners(course.id);
      res.status(403).send(
        InsufficientCoursePermissionsCardPage({
          resLocals: res.locals,
          navContext: {
            type: 'instructor',
            page: 'course_admin',
            subPage: 'questions',
          },
          courseOwners,
          pageTitle: 'Questions',
          requiredPermissions: 'Previewer',
        }),
      );
      return;
    }

    const courseInstances = await selectCourseInstancesWithStaffAccess({
      course,
      authzData,
    });

    const rawQuestions = await selectQuestionsForCourse(
      course.id,
      courseInstances.map((ci) => ci.id),
      true,
    );

    const questions = rawQuestions.map((q) => SafeQuestionsPageDataSchema.parse(q));
    const topics = await selectTopicsByCourseId(course.id);
    const tags = await selectTagsByCourseId(course.id);

    const courseDirExists = await fs.pathExists(course.path);
    const search = getUrl(req).search;

    const showAddQuestionButton =
      authzData.has_course_permission_edit && !course.example_course && courseDirExists;
    const canAddLinkedQuestionsToAssessments =
      showAddQuestionButton && (await canConsumePublicQuestions(course));
    const showAiGenerateQuestionButton =
      authzData.has_course_permission_edit &&
      !course.example_course &&
      isEnterprise() &&
      (await features.enabledFromLocals('ai-question-generation', res.locals));

    const mappedCourseInstances = z.array(PublicCourseInstanceSchema).parse(courseInstances);
    const mappedTopics = z.array(PublicTopicSchema).parse(topics);
    const mappedTags = z.array(PublicTagSchema).parse(tags);
    const trpcCsrfToken = generatePrefixCsrfToken(
      { url: getCourseTrpcUrl(course.id), authn_user_id: res.locals.authn_user.id },
      config.secretKey,
    );

    res.send(
      PageLayout({
        resLocals: res.locals,
        pageTitle: 'Questions',
        navContext: {
          type: 'instructor',
          page: 'course_admin',
          subPage: 'questions',
        },
        options: {
          fullWidth: true,
          fullHeight: true,
        },
        content: (
          <Hydrate fullHeight>
            <InstructorQuestionsTable
              questions={questions}
              courseInstances={mappedCourseInstances}
              topics={mappedTopics}
              tags={mappedTags}
              courseId={course.id}
              currentCourseInstanceId={res.locals.course_instance?.id}
              showAddQuestionButton={showAddQuestionButton}
              showAiGenerateQuestionButton={showAiGenerateQuestionButton}
              showSharingSets={res.locals.question_sharing_enabled}
              canEditQuestions={showAddQuestionButton}
              canAddLinkedQuestionsToAssessments={canAddLinkedQuestionsToAssessments}
              urlPrefix={res.locals.urlPrefix}
              trpcCsrfToken={trpcCsrfToken}
              search={search}
            />
          </Hydrate>
        ),
      }),
    );
  }),
);

// This route will redirect to a question preview based on the QID.
// This is meant to support automated testing of questions when one might not
// want to jump through hoops to get a question ID from a QID.
router.get(
  '/qid/*',
  createAuthzMiddleware({
    oneOfPermissions: ['has_course_permission_preview'],
    unauthorizedUsers: 'passthrough',
  }),
  typedAsyncHandler<'course' | 'course-instance'>(async (req, res) => {
    // Access control may not matter as much here, since we'll still deny
    // access after the redirect, but doing this will allow us to avoid
    // leaking the existence or non-existence of questions to viewers,
    // which can't hurt.
    if (!res.locals.authz_data.has_course_permission_preview) {
      // Access denied, but instead of sending them to an error page, we'll show
      // them an explanatory message and prompt them to get view permissions.
      const courseOwners = await getCourseOwners(res.locals.course.id);
      res.status(403).send(
        InsufficientCoursePermissionsCardPage({
          resLocals: res.locals,
          navContext: {
            type: 'instructor',
            page: 'course_admin',
            subPage: 'questions',
          },
          courseOwners,
          pageTitle: 'Questions',
          requiredPermissions: 'Previewer',
        }),
      );
      return;
    }

    const question = await selectOptionalQuestionByQid({
      qid: req.params[0],
      course_id: res.locals.course.id,
    });

    if (!question) {
      throw new error.HttpStatusError(404, 'Question not found');
    }

    // Forward all query parameters except `qid`. Specifically, we want to support
    // `variant_seed` for previewing questions with a specific seed.
    const searchParams = getSearchParams(req);
    searchParams.delete('qid');

    res.redirect(
      url.format({
        pathname: `${res.locals.urlPrefix}/question/${question.id}/preview`,
        search: searchParams.toString(),
      }),
    );
  }),
);

export default router;
