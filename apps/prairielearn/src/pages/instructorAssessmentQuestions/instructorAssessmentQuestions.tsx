import { Router } from 'express';
import fs from 'fs-extra';
import { Alert } from 'react-bootstrap';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { flash } from '@prairielearn/flash';
import { Hydrate } from '@prairielearn/react/server';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { JsonFromStringSchema, parseRequestBody } from '@prairielearn/zod';

import { CalculatorPreviewAssets } from '../../components/CalculatorAssets.js';
import { InsufficientCoursePermissionsCardPage } from '../../components/InsufficientCoursePermissionsCard.js';
import { PageLayout } from '../../components/PageLayout.js';
import {
  selectAssessmentQuestionStructure,
  selectAssessmentQuestions,
} from '../../lib/assessment-question.js';
import type { ResolvedAssessmentQuestionStructureRow } from '../../lib/assessment-question.shared.js';
import { compiledScriptTag, compiledStylesheetTag } from '../../lib/assets.js';
import { b64EncodeUnicode } from '../../lib/base64-util.js';
import { extractPageContext } from '../../lib/client/page-context.js';
import { getAssessmentTrpcUrl } from '../../lib/client/url.js';
import { config } from '../../lib/config.js';
import { getCourseOwners } from '../../lib/course.js';
import { getAssessmentInfoJsonPath, getOriginalHash } from '../../lib/editorUtil.js';
import { FileModifyEditor } from '../../lib/editors.js';
import { features } from '../../lib/features/index.js';
import { getPaths } from '../../lib/instructorFiles.js';
import { formatJsonWithPrettier } from '../../lib/prettier.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import { getUrl } from '../../lib/url.js';
import { selectAssessmentToolDefaults, selectZoneToolOverrides } from '../../models/assessment.js';
import {
  selectGroupConfigForAssessment,
  selectGroupRoleNamesForAssessment,
} from '../../models/group.js';
import { selectCourseHasQuestions } from '../../models/questions.js';
import { resetVariantsForAssessmentQuestion } from '../../models/variant.js';
import {
  CalculatorSettingsSchema,
  type EnumAssessmentTool,
  type ZoneAssessmentJson,
  ZoneAssessmentJsonSchema,
} from '../../schemas/infoAssessment.js';

import { AssessmentQuestionsEditor } from './components/AssessmentEditor.js';
import { serializeZonesForJson } from './utils/dataTransform.js';
import { buildHierarchicalAssessment } from './utils/questions.js';

const router = Router();

const SaveQuestionsZonesSchema = JsonFromStringSchema.pipe(z.array(ZoneAssessmentJsonSchema));

const SaveQuestionsSchema = z.object({
  __action: z.literal('save_questions'),
  orig_hash: z.string(),
  zones: SaveQuestionsZonesSchema,
});

router.get(
  '/',
  typedAsyncHandler<'assessment'>(async (req, res) => {
    const pageContext = extractPageContext(res.locals, {
      pageType: 'assessment',
      accessType: 'instructor',
    });

    if (!pageContext.authz_data.has_course_permission_preview) {
      // Access denied, but instead of sending them to an error page, we'll show
      // them an explanatory message and prompt them to get view permissions.
      const courseOwners = await getCourseOwners(pageContext.course.id);
      res.status(403).send(
        InsufficientCoursePermissionsCardPage({
          resLocals: res.locals,
          navContext: {
            type: 'instructor',
            page: 'assessment',
            subPage: 'questions',
          },
          courseOwners,
          pageTitle: 'Questions',
          requiredPermissions: 'Previewer',
        }),
      );
      return;
    }

    const [questionRows, structureRows] = await Promise.all([
      selectAssessmentQuestions({ assessment_id: pageContext.assessment.id }),
      selectAssessmentQuestionStructure({ assessment_id: pageContext.assessment.id }),
    ]);

    const resolvedStructureRows = structureRows.filter(
      (row): row is ResolvedAssessmentQuestionStructureRow => row.qid != null,
    );
    if (resolvedStructureRows.length !== structureRows.length) {
      res.send(
        PageLayout({
          resLocals: res.locals,
          pageTitle: 'Questions',
          navContext: { type: 'instructor', page: 'assessment', subPage: 'questions' },
          content: (
            <Alert variant="warning">
              Some questions in this assessment could not be resolved. Fix any sync errors for this
              assessment and sync the course again.
            </Alert>
          ),
        }),
      );
      return;
    }

    const assessmentPath = getAssessmentInfoJsonPath(res.locals);

    const origHash = (await getOriginalHash(assessmentPath)) ?? '';

    const groupConfig = await selectGroupConfigForAssessment(res.locals.assessment.id);
    const groupsConfigured = groupConfig != null;
    const groupRoles = groupConfig
      ? await selectGroupRoleNamesForAssessment(res.locals.assessment.id)
      : [];
    const assessmentCanView = res.locals.assessment.json_can_view?.length
      ? res.locals.assessment.json_can_view
      : undefined;
    const assessmentCanSubmit = res.locals.assessment.json_can_submit?.length
      ? res.locals.assessment.json_can_submit
      : undefined;

    const zoneToolRows = await selectZoneToolOverrides({
      assessment_id: res.locals.assessment.id,
    });
    const toolsByZoneNumber = new Map<number, NonNullable<ZoneAssessmentJson['tools']>>();
    for (const row of zoneToolRows) {
      const tools = toolsByZoneNumber.get(row.zone_number) ?? {};
      tools[row.tool] = {
        enabled: row.enabled,
        ...CalculatorSettingsSchema.parse(row.settings),
      };
      toolsByZoneNumber.set(row.zone_number, tools);
    }

    // We use the database instead of the contents on disk as we want to consider the database as the 'source of truth'
    // for doing operations.
    const jsonZones = buildHierarchicalAssessment(resolvedStructureRows, toolsByZoneNumber);

    // Load assessment-level tool defaults for zone inheritance display.
    const assessmentToolDefaultRows = await selectAssessmentToolDefaults({
      assessment_id: res.locals.assessment.id,
    });
    const assessmentToolDefaults: Partial<Record<EnumAssessmentTool, boolean>> = {};
    for (const row of assessmentToolDefaultRows) {
      assessmentToolDefaults[row.tool] = row.enabled;
    }

    const [questionSharingEnabled, consumePublicQuestionsEnabled, printingAvailable] =
      await Promise.all([
        features.enabledFromLocals('question-sharing', res.locals),
        features.enabledFromLocals('consume-public-questions', res.locals),
        !pageContext.course.example_course &&
          features.enabledFromLocals('printable-assessments', res.locals),
      ]);

    const canEdit =
      pageContext.authz_data.has_course_permission_edit && !res.locals.course.example_course;

    const courseHasQuestions = await selectCourseHasQuestions(pageContext.course.id);

    const trpcCsrfToken = generatePrefixCsrfToken(
      {
        url: getAssessmentTrpcUrl({
          courseInstanceId: res.locals.course_instance.id,
          assessmentId: res.locals.assessment.id,
        }),
        authn_user_id: res.locals.authn_user.id,
      },
      config.secretKey,
    );

    const search = getUrl(req).search;

    res.send(
      PageLayout({
        resLocals: res.locals,
        postContent: CalculatorPreviewAssets(),
        pageTitle: 'Questions',
        headContent: [
          compiledScriptTag('instructorAssessmentQuestionsClient.ts'),
          compiledStylesheetTag('splitPane.css'),
          compiledStylesheetTag('instructorAssessmentQuestions.css'),
        ],
        navContext: {
          type: 'instructor',
          page: 'assessment',
          subPage: 'questions',
        },
        options: {
          fullWidth: true,
          contentPadding: false,
        },
        content: (
          <Hydrate>
            <AssessmentQuestionsEditor
              course={pageContext.course}
              courseInstance={pageContext.course_instance}
              questionRows={questionRows}
              jsonZones={jsonZones}
              assessment={pageContext.assessment}
              assessmentToolDefaults={assessmentToolDefaults}
              assessmentCalculatorType={
                CalculatorSettingsSchema.parse(
                  // oxlint-disable-next-line typescript/no-unnecessary-condition
                  assessmentToolDefaultRows.find((row) => row.tool === 'calculator')?.settings ??
                    {},
                ).type
              }
              groupsConfigured={groupsConfigured}
              groupRoles={groupRoles}
              assessmentCanView={assessmentCanView}
              assessmentCanSubmit={assessmentCanSubmit}
              groupsPageUrl={`${pageContext.urlPrefix}/assessment/${res.locals.assessment.id}/groups`}
              hasCoursePermissionPreview={pageContext.authz_data.has_course_permission_preview}
              hasCourseInstancePermissionEdit={
                pageContext.authz_data.has_course_instance_permission_edit
              }
              canEdit={canEdit}
              printingAvailable={printingAvailable}
              courseHasQuestions={courseHasQuestions}
              csrfToken={res.locals.__csrf_token}
              origHash={origHash}
              trpcCsrfToken={trpcCsrfToken}
              search={search}
              questionSharingEnabled={questionSharingEnabled}
              consumePublicQuestionsEnabled={consumePublicQuestionsEnabled}
            />
          </Hydrate>
        ),
      }),
    );
  }),
);

router.post(
  '/',
  typedAsyncHandler<'assessment'>(async (req, res) => {
    if (req.body.__action === 'reset_question_variants') {
      if (!res.locals.authz_data.has_course_instance_permission_edit) {
        throw new HttpStatusError(403, 'Access denied (must be course instance editor)');
      }

      if (res.locals.assessment.type === 'Exam') {
        // See https://github.com/PrairieLearn/PrairieLearn/issues/12977
        throw new HttpStatusError(403, 'Cannot reset variants for Exam assessments');
      }

      await resetVariantsForAssessmentQuestion({
        assessment_id: res.locals.assessment.id,
        unsafe_assessment_question_id: req.body.unsafe_assessment_question_id,
        authn_user_id: res.locals.authn_user.id,
      });
      res.redirect(req.originalUrl);
    } else if (req.body.__action === 'save_questions') {
      if (!res.locals.authz_data.has_course_permission_edit) {
        throw new HttpStatusError(403, 'Access denied (must be course editor)');
      }

      const body = parseRequestBody(req, SaveQuestionsSchema);

      const assessmentPath = getAssessmentInfoJsonPath(res.locals);

      if (!(await fs.pathExists(assessmentPath))) {
        throw new HttpStatusError(400, 'infoAssessment.json does not exist');
      }

      const paths = getPaths(undefined, res.locals);
      const assessmentInfo = JSON.parse(await fs.readFile(assessmentPath, 'utf8'));

      // Strip default values from zones data.
      const filteredZones = serializeZonesForJson(body.zones);

      // Update the zones with the filtered data
      assessmentInfo.zones = filteredZones;

      const formattedJson = await formatJsonWithPrettier(JSON.stringify(assessmentInfo));

      const editor = new FileModifyEditor({
        locals: res.locals,
        container: {
          rootPath: paths.rootPath,
          invalidRootPaths: paths.invalidRootPaths,
        },
        filePath: assessmentPath,
        editContents: b64EncodeUnicode(formattedJson),
        origHash: body.orig_hash,
      });

      const serverJob = await editor.prepareServerJob();
      try {
        await editor.executeWithServerJob(serverJob, {
          assessmentEdit: { assessmentId: res.locals.assessment.id, infoPath: assessmentPath },
        });
      } catch {
        return res.redirect(res.locals.urlPrefix + '/edit_error/' + serverJob.jobSequenceId);
      }

      flash('success', 'Assessment questions updated successfully');
      return res.redirect(req.originalUrl);
    } else {
      throw new HttpStatusError(400, `unknown __action: ${req.body.__action}`);
    }
  }),
);

export default router;
