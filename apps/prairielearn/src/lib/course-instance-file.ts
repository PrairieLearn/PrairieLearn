interface CourseInstanceDirectories {
  hasCourseInstance: (shortName: string) => boolean;
  hasAssessment: (shortName: string, assessmentShortName: string) => boolean;
}

function findDirectory(parts: string[], exists: (name: string) => boolean) {
  for (let end = 1; end < parts.length; end++) {
    const name = parts.slice(0, end).join('/');
    if (exists(name)) return { name, rest: parts.slice(end) };
  }
  return null;
}

/** Course discovery stops at the first directory containing the entity's info file. */
export function resolveCourseInstanceFile(
  file: string,
  { hasCourseInstance, hasAssessment }: CourseInstanceDirectories,
) {
  const [root, ...parts] = file.split('/');
  if (root !== 'courseInstances') return null;
  const instance = findDirectory(parts, hasCourseInstance);
  if (!instance) return null;
  const courseInstanceName = instance.name;
  const [directory, ...rest] = instance.rest;
  if (directory === 'clientFilesCourseInstance' && rest.length > 0) {
    return { kind: 'clientFilesCourseInstance' as const, courseInstanceName };
  }
  if (directory !== 'assessments') return null;
  const assessment = findDirectory(rest, (assessmentShortName) =>
    hasAssessment(courseInstanceName, assessmentShortName),
  );
  if (!assessment) return null;
  const assessmentShortName = assessment.name;
  if (assessment.rest.length === 1 && assessment.rest[0] === 'infoAssessment.json') {
    return { kind: 'metadata' as const, courseInstanceName, assessmentShortName, file };
  }
  if (assessment.rest.length > 1 && assessment.rest[0] === 'clientFilesAssessment') {
    return { kind: 'clientFiles' as const, courseInstanceName, assessmentShortName, file };
  }
  return null;
}
