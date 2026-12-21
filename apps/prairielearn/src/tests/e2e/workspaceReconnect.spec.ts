import type { Page, WebSocketRoute } from '@playwright/test';

import * as sqldb from '@prairielearn/postgres';

import type { CourseInstance, Workspace } from '../../lib/db-types.js';
import { selectQuestionByQid } from '../../models/question.js';

import { expect, test } from './fixtures.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

async function setWorkspaceLaunch(
  workspaceId: string,
  state: Workspace['state'],
  launchUuid: string,
) {
  await sqldb.executeRow(sql.set_workspace_launch, {
    workspace_id: workspaceId,
    state,
    launch_uuid: launchUuid,
  });
}

/**
 * Opens a running workspace whose container is stubbed out. `reconnect()` drops the
 * page's socket and waits for it to rejoin the workspace. Since the tests write
 * directly to the database, the page never sees the changes made in between, just
 * like a laptop that was asleep.
 */
async function openWorkspace(page: Page, courseInstance: CourseInstance) {
  const question = await selectQuestionByQid({
    qid: 'workspace',
    course_id: courseInstance.course_id,
  });

  await page.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/question/${question.id}/preview`,
  );
  const href = await page.getByRole('link', { name: 'Open workspace' }).getAttribute('href');
  const workspaceId = href!.match(/\/pl\/workspace\/(\d+)/)![1];
  await setWorkspaceLaunch(workspaceId, 'running', 'first-launch');

  let containerLoads = 0;
  await page.route(`**/pl/workspace/${workspaceId}/container/`, async (route) => {
    containerLoads += 1;
    await route.fulfill({ contentType: 'text/html', body: `Container load ${containerLoads}` });
  });

  // Socket.IO starts with HTTP polling and then upgrades to a WebSocket. Closing the
  // WebSocket only disconnects the page once the upgrade packet (`5`) has been sent.
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/socket\.io\//, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      server.send(message);
      if (message === '5') sockets.push(ws);
    });
  });

  await page.goto(`/pl/workspace/${workspaceId}`);
  const container = page.frameLocator('iframe[title="Workspace"]');
  await expect(container.getByText('Container load 1')).toBeVisible();
  await expect.poll(() => sockets.length).toBe(1);

  return {
    workspaceId,
    container,
    reconnect: async () => {
      const previousSockets = sockets.length;
      await sockets.at(-1)!.close();
      await expect.poll(() => sockets.length).toBe(previousSockets + 1);
    },
    getContainerLoads: () => containerLoads,
  };
}

test('keeps the workspace loaded when reconnecting to the same launch', async ({
  page,
  courseInstance,
}) => {
  const { container, reconnect, getContainerLoads } = await openWorkspace(page, courseInstance);

  await reconnect();
  await reconnect();

  await expect(container.getByText('Container load 1')).toBeVisible();
  expect(getContainerLoads()).toBe(1);
});

test('reloads the workspace after missing a relaunch', async ({ page, courseInstance }) => {
  const { workspaceId, container, reconnect } = await openWorkspace(page, courseInstance);

  await setWorkspaceLaunch(workspaceId, 'running', 'second-launch');
  await reconnect();

  await expect(container.getByText('Container load 2')).toBeVisible();
});

test('unloads the workspace when reconnecting during a relaunch', async ({
  page,
  courseInstance,
}) => {
  const { workspaceId, container, reconnect } = await openWorkspace(page, courseInstance);

  await setWorkspaceLaunch(workspaceId, 'launching', 'second-launch');
  await reconnect();
  await expect(page.getByText('Loading workspace')).toBeVisible();
  await expect(page.getByTitle('Workspace', { exact: true })).toBeHidden();

  await setWorkspaceLaunch(workspaceId, 'running', 'second-launch');
  await reconnect();
  await expect(container.getByText('Container load 2')).toBeVisible();
});
