import path from 'node:path';

import { z } from 'zod';

import { execute, loadSqlEquiv, queryRows, runInTransactionAsync } from '@prairielearn/postgres';

import { DEFAULT_ASSESSMENT_MODULE_NAME } from '../../lib/assessment-modules.shared.js';
import { type AssessmentModule, type Course } from '../../lib/db-types.js';
import { selectAssessmentModulesForCourse } from '../../models/assessment-module.js';
import { hasOtherErroredAssessments } from '../../models/assessment.js';
import { type AssessmentJson } from '../../schemas/infoAssessment.js';
import { type CourseData, loadInfoFile } from '../course-db.js';
import * as infofile from '../infofile.js';

import { determineOperationsForEntities } from './entity-list.js';

const sql = loadSqlEquiv(import.meta.url);

interface DesiredAssessmentModule {
  name: string;
  /** TODO: make non-nullable once we make this non-null in the database schema. */
  heading: string | null;
}

function getAssessmentModuleChanges({
  courseModules,
  existingModules,
  knownNames,
  isInfoCourseValid,
  deleteUnused,
}: {
  courseModules: DesiredAssessmentModule[];
  existingModules: AssessmentModule[];
  knownNames: Set<string>;
  isInfoCourseValid: boolean;
  deleteUnused: boolean;
}) {
  return determineOperationsForEntities<DesiredAssessmentModule>({
    courseEntities: courseModules,
    extraEntities: [
      {
        name: DEFAULT_ASSESSMENT_MODULE_NAME,
        heading: 'Default module',
        implicit: true,
      },
    ],
    existingEntities: existingModules,
    knownNames,
    makeImplicitEntity: (name) => ({
      name,
      heading: name,
      implicit: true,
    }),
    comparisonProperties: ['heading'],
    isInfoCourseValid,
    deleteUnused,
  });
}

export async function sync(courseId: string, courseData: CourseData) {
  // We can only safely remove unused assessment modules if both `infoCourse.json`
  // and all `infoAssessment.json` files are valid.
  const isInfoCourseValid = !infofile.hasErrors(courseData.course);
  const areAllInfoAssessmentsValid = Object.values(courseData.courseInstances).every((ci) => {
    return Object.values(ci.assessments).every((a) => !infofile.hasErrors(a));
  });
  const knownNames = new Set<string>();
  Object.values(courseData.courseInstances).forEach((ci) => {
    Object.values(ci.assessments).forEach((a) => {
      if (!infofile.hasErrors(a) && a.data?.module !== undefined) {
        knownNames.add(a.data.module);
      }
    });
  });
  const changes = getAssessmentModuleChanges({
    courseModules: courseData.course.data?.assessmentModules ?? [],
    existingModules: await selectAssessmentModulesForCourse(courseId),
    knownNames,
    isInfoCourseValid,
    deleteUnused: isInfoCourseValid && areAllInfoAssessmentsValid,
  });
  await applyAssessmentModuleChanges(courseId, changes);
}

/** Plan the same catalog as full sync using the unchanged assessments and the validated edit. */
export async function planDefaultModuleChange({
  course,
  assessmentId,
  moduleName,
  existingModules,
}: {
  course: Course;
  assessmentId?: string;
  moduleName: string | undefined;
  existingModules: AssessmentModule[];
}) {
  const courseModules = existingModules.filter((module) => !module.implicit);
  // The foreign key is the same whether a file omits the module or explicitly names Default.
  // Only the latter contributes a used name ahead of the built-in fallback in the catalog.
  const needDefaultPaths =
    !course.sync_errors &&
    moduleName !== DEFAULT_ASSESSMENT_MODULE_NAME &&
    !courseModules.some((module) => module.name === DEFAULT_ASSESSMENT_MODULE_NAME);
  const [uses, otherErrors] = await Promise.all([
    queryRows(
      sql.select_other_module_uses,
      {
        course_id: course.id,
        assessment_id: assessmentId ?? null,
        default_module: DEFAULT_ASSESSMENT_MODULE_NAME,
        need_default_paths: needDefaultPaths,
      },
      z.object({
        name: z.string(),
        instance: z.string().nullable(),
        short_name: z.string().nullable(),
      }),
    ),
    hasOtherErroredAssessments(course.id, assessmentId ? [assessmentId] : []),
  ]);
  const knownNames = new Set(uses.map((row) => row.name));
  knownNames.delete(DEFAULT_ASSESSMENT_MODULE_NAME);
  if (moduleName !== undefined) knownNames.add(moduleName);
  if (needDefaultPaths) {
    for (const row of uses) {
      if (row.name !== DEFAULT_ASSESSMENT_MODULE_NAME) continue;
      if (row.instance === null || row.short_name === null) return null;
      const metadata = await loadInfoFile<Pick<AssessmentJson, 'module'>>({
        coursePath: course.path,
        filePath: path.join(
          'courseInstances',
          row.instance,
          'assessments',
          row.short_name,
          'infoAssessment.json',
        ),
      });
      if (!metadata?.data || infofile.hasErrors(metadata)) return null;
      if (metadata.data.module === DEFAULT_ASSESSMENT_MODULE_NAME) {
        knownNames.add(DEFAULT_ASSESSMENT_MODULE_NAME);
        break;
      }
      if (metadata.data.module !== undefined) return null;
    }
  }
  return getAssessmentModuleChanges({
    courseModules,
    existingModules,
    knownNames,
    isInfoCourseValid: !course.sync_errors,
    deleteUnused: !course.sync_errors && !otherErrors,
  });
}

export async function applyAssessmentModuleChanges(
  courseId: string,
  {
    entitiesToCreate: assessmentModulesToCreate,
    entitiesToUpdate: assessmentModulesToUpdate,
    entitiesToDelete: assessmentModulesToDelete,
  }: ReturnType<typeof getAssessmentModuleChanges>,
) {
  if (
    assessmentModulesToCreate.length > 0 ||
    assessmentModulesToUpdate.length > 0 ||
    assessmentModulesToDelete.length > 0
  ) {
    await runInTransactionAsync(async () => {
      if (assessmentModulesToCreate.length > 0) {
        await execute(sql.insert_assessment_modules, {
          course_id: courseId,
          modules: assessmentModulesToCreate.map((am) =>
            JSON.stringify([am.name, am.heading, am.number, am.implicit]),
          ),
        });
      }

      if (assessmentModulesToUpdate.length > 0) {
        await execute(sql.update_assessment_modules, {
          course_id: courseId,
          modules: assessmentModulesToUpdate.map((am) =>
            JSON.stringify([am.name, am.heading, am.number, am.implicit]),
          ),
        });
      }

      if (assessmentModulesToDelete.length > 0) {
        await execute(sql.delete_assessment_modules, {
          course_id: courseId,
          modules: assessmentModulesToDelete,
        });
      }
    });
  }
}
