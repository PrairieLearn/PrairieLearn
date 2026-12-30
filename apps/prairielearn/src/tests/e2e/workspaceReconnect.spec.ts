import type { FrameLocator, Page, WebSocketRoute } from '@playwright/test';

import * as sqldb from '@prairielearn/postgres';

import type { CourseInstance, Workspace } from '../../lib/db-types.js';
import { selectQuestionByQid } from '../../models/question.js';

import { expect, test } from './fixtures.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

async function updateWorkspace(workspaceId: string, state: Workspace['state'], version: number) {
  await sqldb.executeRow(sql.update_workspace, { workspace_id: workspaceId, state, version });
}

/**
 * Opens a running workspace whose container is stubbed out. `reconnect()` drops the
 * page's socket and waits for it to rejoin the workspace, including the server's reply.
 * Since the tests write directly to the database, the page never sees the changes made
 * in between, just like a laptop that was asleep.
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
  await updateWorkspace(workspaceId, 'running', 1);

  let containerLoads = 0;
  await page.route(`**/pl/workspace/${workspaceId}/container/`, async (route) => {
    containerLoads += 1;
    await route.fulfill({ contentType: 'text/html', body: `Container load ${containerLoads}` });
  });

  // `joinWorkspace` is the only event with an acknowledgement (`43`). It can arrive over
  // either transport, depending on how quickly the connection is upgraded.
  let joins = 0;
  const countJoins = (payload: string) => {
    joins += payload.split('\x1e').filter((packet) => packet.startsWith('43/workspace,')).length;
  };
  page.on('requestfinished', async (request) => {
    if (!request.url().includes('transport=polling')) return;
    const response = await request.response();
    countJoins(await response!.text());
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
    server.onMessage((message) => {
      ws.send(message);
      countJoins(message.toString());
    });
  });

  await page.goto(`/pl/workspace/${workspaceId}`);
  const container = page.frameLocator('iframe[title="Workspace"]');
  await expect(container.getByText('Container load 1')).toBeVisible();
  await expect.poll(() => ({ sockets: sockets.length, joins })).toEqual({ sockets: 1, joins: 1 });

  return {
    workspaceId,
    container,
    reconnect: async () => {
      const expected = sockets.length + 1;
      await sockets.at(-1)!.close();
      await expect
        .poll(() => ({ sockets: sockets.length, joins }))
        .toEqual({ sockets: expected, joins: expected });
    },
  };
}

test('keeps the editor loaded after missing a reboot', async ({ page, courseInstance }) => {
  const { workspaceId, container, reconnect } = await openWorkspace(page, courseInstance);
  const state = page.locator('#state');

  // Record navigations as the page starts them, since their requests are only sent later.
  const navigations = await page.locator('iframe#workspace').evaluateHandle((iframe) => {
    const urls: (string | null)[] = [];
    new MutationObserver((records) => {
      urls.push(...records.map(() => iframe.getAttribute('src')));
    }).observe(iframe, { attributeFilter: ['src'] });
    return urls;
  });

  // The whole reboot happened while the page was offline.
  await updateWorkspace(workspaceId, 'running', 1);
  await reconnect();
  await expect(state).toHaveText('running');
  await expect(container.getByText('Container load 1')).toBeVisible();

  // The page reconnects partway through the reboot.
  await updateWorkspace(workspaceId, 'launching', 1);
  await reconnect();
  await expect(state).toHaveText('launching');
  await expect(container.getByText('Container load 1')).toBeVisible();

  await updateWorkspace(workspaceId, 'running', 1);
  await reconnect();
  await expect(state).toHaveText('running');
  await expect(container.getByText('Container load 1')).toBeVisible();
  expect(await navigations.jsonValue()).toEqual([]);
});

test('reloads the editor after missing a reset', async ({ page, courseInstance }) => {
  const { workspaceId, container, reconnect } = await openWorkspace(page, courseInstance);
  await enableUnloadPrompt(page, container);

  await updateWorkspace(workspaceId, 'running', 2);
  await reconnect();

  await expect(container.getByText('Container load 2')).toBeVisible();
});

async function enableUnloadPrompt(page: Page, container: FrameLocator) {
  // Browsers only show the "Leave site?" prompt after the user has interacted with the page.
  const body = container.locator('body');
  await body.evaluate(() => {
    window.addEventListener('beforeunload', (event) => event.preventDefault());
  });
  await body.click();
  page.on('dialog', (dialog) => dialog.dismiss());
}

test('unloads a stopped editor even if it tries to prevent navigation', async ({
  page,
  courseInstance,
}) => {
  const { workspaceId, container, reconnect } = await openWorkspace(page, courseInstance);
  await enableUnloadPrompt(page, container);

  await updateWorkspace(workspaceId, 'stopped', 1);
  await reconnect();
  await expect(page.getByText('Workspace stopped due to inactivity')).toBeVisible();
  await expect(container.getByText('Container load 1')).toHaveCount(0);

  await updateWorkspace(workspaceId, 'running', 1);
  await reconnect();
  await expect(container.getByText('Container load 2')).toBeVisible();
});

test('unloads the editor as soon as another tab resets the workspace', async ({
  page,
  courseInstance,
}) => {
  const { container } = await openWorkspace(page, courseInstance);
  await enableUnloadPrompt(page, container);

  // Submit the reset without navigating this tab or starting the next workspace.
  const csrfToken = await page.locator('#resetModal input[name="__csrf_token"]').inputValue();
  await page.request.post(page.url(), {
    form: { __action: 'reset', __csrf_token: csrfToken },
    failOnStatusCode: true,
  });

  await expect(page.getByText('Loading workspace')).toBeVisible();
  await expect(container.getByText('Container load 1')).toHaveCount(0);
});

test('unloads the editor when reconnecting during a reset', async ({ page, courseInstance }) => {
  const { workspaceId, container, reconnect } = await openWorkspace(page, courseInstance);
  await enableUnloadPrompt(page, container);

  await updateWorkspace(workspaceId, 'launching', 2);
  await reconnect();
  await expect(page.getByText('Loading workspace')).toBeVisible();
  await expect(page.getByTitle('Workspace', { exact: true })).toBeHidden();
  await expect(container.getByText('Container load 1')).toHaveCount(0);

  await updateWorkspace(workspaceId, 'running', 2);
  await reconnect();
  await expect(container.getByText('Container load 2')).toBeVisible();
});
