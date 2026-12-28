import { io } from 'socket.io-client';

import { onDocumentReady } from '@prairielearn/browser-utils';

import { createWorkspaceTrpcClient } from '../../src/trpc/workspace/client.js';

const WORKSPACE_SANDBOX_AUTHORIZATION_EXPIRED_MESSAGE =
  'prairielearn:workspace-authorization-expired';

function getNumericalAttribute(element: HTMLElement, name: string, defaultValue: number): number {
  const value = element.getAttribute(name);
  if (value === null) {
    return defaultValue;
  }
  const parsedValue = Number.parseFloat(value);
  if (Number.isNaN(parsedValue)) {
    return defaultValue;
  }
  return parsedValue;
}

onDocumentReady(function () {
  const socketToken = document.body.getAttribute('data-socket-token');
  const workspaceId = document.body.getAttribute('data-workspace-id');
  const trpcCsrfToken = document.body.getAttribute('data-trpc-csrf-token');
  const publicQuestionEndpoint =
    document.body.getAttribute('data-public-question-endpoint') === 'true';
  const workspaceHostMode = document.body.getAttribute('data-workspace-host-mode');
  const heartbeatIntervalSec = getNumericalAttribute(
    document.body,
    'data-heartbeat-interval-sec',
    60,
  );
  const visibilityTimeoutSec = getNumericalAttribute(
    document.body,
    'data-visibility-timeout-sec',
    30 * 60,
  );

  const socket = io('/workspace', {
    auth: {
      token: socketToken,
      workspace_id: workspaceId,
    },
  });
  const loadingFrame = document.getElementById('loading') as HTMLDivElement;
  const stoppedFrame = document.getElementById('stopped') as HTMLDivElement;
  const failedFrame = document.getElementById('failed') as HTMLDivElement;
  const authorizationExpiredFrame = document.getElementById(
    'authorization-expired',
  ) as HTMLDivElement;
  const workspaceFrame = document.getElementById('workspace') as HTMLIFrameElement;
  const stateBadge = document.getElementById('state') as HTMLSpanElement;
  const messageBadge = document.getElementById('message') as HTMLSpanElement;
  const failedMessage = document.getElementById('failed-message')!;
  const reloadButton = document.getElementById('reload') as HTMLButtonElement;
  const reconnectButton = document.getElementById('reconnect') as HTMLButtonElement;

  const hideAllFrames = () => {
    loadingFrame.style.setProperty('display', 'none', 'important');
    stoppedFrame.style.setProperty('display', 'none', 'important');
    failedFrame.style.setProperty('display', 'none', 'important');
    authorizationExpiredFrame.style.setProperty('display', 'none', 'important');
    workspaceFrame.style.setProperty('display', 'none', 'important');
  };

  const showLoadingFrame = () => {
    hideAllFrames();
    loadingFrame.style.setProperty('display', 'flex', 'important');
  };

  const showStoppedFrame = () => {
    hideAllFrames();
    stoppedFrame.style.setProperty('display', 'flex', 'important');
  };

  const showFailedFrame = () => {
    hideAllFrames();
    failedFrame.style.setProperty('display', 'flex', 'important');
  };

  const showWorkspaceFrame = () => {
    hideAllFrames();
    workspaceFrame.style.setProperty('display', 'flex', 'important');
  };

  const showAuthorizationExpiredFrame = () => {
    hideAllFrames();
    authorizationExpiredFrame.style.setProperty('display', 'flex', 'important');
  };

  function setMessage(message: string) {
    messageBadge.textContent = message;
    failedMessage.textContent = message;
    stateBadge.classList.toggle('badge-prepend', !!message);
  }

  let previousState: null | string = null;
  let sandboxOrigin: string | null = null;
  let workspaceFrameLoadId = 0;
  let latestVersion: null | number = null;
  let requestedVersion: null | number = null;
  let loadedVersion: null | number = null;

  // The user can cancel a navigation of the iframe if the editor has unsaved changes, so
  // the old editor may still be open until the new page has loaded.
  workspaceFrame.addEventListener('load', () => {
    loadedVersion = requestedVersion;
  });

  function navigateWorkspaceFrame(src: string, version: number | null) {
    workspaceFrame.src = src;
    requestedVersion = version;
  }

  // Versions only increase, so an older one means that an update arrived out of order.
  function isOutdated(version: number | undefined) {
    return version != null && latestVersion != null && version < latestVersion;
  }

  async function loadWorkspaceFrame(loadId: number, version: number | null, missedReset: boolean) {
    showLoadingFrame();

    if (workspaceHostMode !== 'cross-origin') {
      // The container is served from the same URL for both the public and
      // non-public workspace pages, since its base URL is fixed at launch.
      // Avoid unnecessarily reassigning the src attribute, which causes the
      // iframe to reload.
      const workspaceFrameSrc = new URL(
        `/pl/workspace/${workspaceId}/container/`,
        window.location.href,
      ).href;
      if (workspaceFrame.src !== workspaceFrameSrc || missedReset) {
        navigateWorkspaceFrame(workspaceFrameSrc, version ?? null);
      }
      showWorkspaceFrame();
      return;
    }

    if (!trpcCsrfToken || !workspaceId) throw new Error('Missing workspace authorization data');

    const trpcClient = createWorkspaceTrpcClient({
      csrfToken: trpcCsrfToken,
      publicQuestionEndpoint,
      workspaceId,
    });
    const authorizationResponse = await trpcClient.authorization.issue.mutate();
    if (loadId !== workspaceFrameLoadId || previousState !== 'running') return;

    const bootstrapUrl = new URL(authorizationResponse.bootstrapUrl);
    sandboxOrigin = new URL(authorizationResponse.sandboxOrigin).origin;
    if (bootstrapUrl.origin !== sandboxOrigin) {
      throw new Error('Invalid workspace bootstrap URL');
    }

    const form = document.createElement('form');
    form.action = bootstrapUrl.href;
    form.method = 'POST';
    form.target = workspaceFrame.name;
    form.hidden = true;

    const tokenInput = document.createElement('input');
    tokenInput.name = 'token';
    tokenInput.type = 'hidden';
    tokenInput.value = authorizationResponse.token;
    form.append(tokenInput);

    document.body.append(form);
    requestedVersion = version;
    form.submit();
    form.remove();
    showWorkspaceFrame();
  }

  function loadWorkspaceFrameOrShowError(missedReset = false) {
    const loadId = ++workspaceFrameLoadId;
    void loadWorkspaceFrame(loadId, latestVersion, missedReset).catch((error: unknown) => {
      if (loadId !== workspaceFrameLoadId || previousState !== 'running') return;

      setMessage(error instanceof Error ? error.message : 'Unable to load workspace');
      showFailedFrame();
    });
  }

  function setState(state: string, version: number | undefined) {
    // Resetting a workspace gives it a new version with a new home directory. If this
    // page was offline during the reset, the editor in the iframe is still showing the
    // old version, and edits made in it may never be saved to the new one.
    //
    // Rebooting keeps the same version. The editor is deliberately left alone in that
    // case, since it may have unsaved edits that it can save once it reconnects.
    const missedReset =
      version != null &&
      [latestVersion, requestedVersion, loadedVersion].some((v) => v != null && v !== version);
    if (version != null) latestVersion = version;

    // Simplify the state machine by ignoring duplicate states.
    if (state === previousState && !missedReset) return;

    if (state !== 'running') workspaceFrameLoadId++;

    if (state === 'running') {
      if (workspaceHostMode === 'cross-origin' && sandboxOrigin != null && !missedReset) {
        showWorkspaceFrame();
      } else {
        loadWorkspaceFrameOrShowError(missedReset);
      }
    } else if (missedReset) {
      sandboxOrigin = null;
      navigateWorkspaceFrame('about:blank', null);
      showLoadingFrame();
    }
    if (state === 'stopped') {
      sandboxOrigin = null;
      navigateWorkspaceFrame('about:blank', null);
      if (previousState === 'running') {
        showStoppedFrame();
      } else if (previousState === 'launching') {
        // When the workspace is first created, it will be in the `uninitialized`
        // state. It then transitions to the `stopped` state, and then immediately
        // to `launching`.
        //
        // We don't want to consider the initial transition to `stopped` as a
        // failure, so we specifically only consider transitions from `launching`.
        showFailedFrame();
      }
    }
    stateBadge.textContent = state;

    previousState = state;
  }

  socket.on('change:state', (msg) => {
    if (isOutdated(msg.version)) return;
    setState(msg.state, msg.version);
    setMessage(msg.message);
  });

  socket.on('change:message', (msg) => {
    setMessage(msg.message);
  });

  // Whenever we establish or reestablish a connection, join the workspace room.
  socket.on('connect', () => {
    socket.emit('joinWorkspace', (msg: any) => {
      if (msg.errorMessage) {
        setMessage('Error joining workspace: ' + msg.errorMessage);
      } else if (!isOutdated(msg.version)) {
        setState(msg.state, msg.version);
      }
    });
  });

  // Only start the workspace when the page is first loaded, not on reconnects.
  socket.emit('startWorkspace');

  let lastVisibleTime = Date.now();
  setInterval(() => {
    if (document.visibilityState === 'visible') {
      lastVisibleTime = Date.now();
    }

    // Only send a heartbeat if this page was recently visible.
    if (Date.now() < lastVisibleTime + visibilityTimeoutSec * 1000) {
      socket.emit('heartbeat');
    }
  }, heartbeatIntervalSec * 1000);

  document.addEventListener('visibilitychange', () => {
    // Every time we switch to or from this page, record that it was visible.
    // This is needed to capture the visibility when we switch to this page
    // and then quickly switch away again.
    lastVisibleTime = Date.now();
  });

  reloadButton.addEventListener('click', () => {
    location.reload();
  });

  reconnectButton.addEventListener('click', () => loadWorkspaceFrameOrShowError());

  window.addEventListener('message', (event) => {
    if (
      workspaceHostMode !== 'cross-origin' ||
      sandboxOrigin == null ||
      event.origin !== sandboxOrigin ||
      event.source !== workspaceFrame.contentWindow ||
      event.data == null ||
      typeof event.data !== 'object' ||
      !('type' in event.data) ||
      event.data.type !== WORKSPACE_SANDBOX_AUTHORIZATION_EXPIRED_MESSAGE
    ) {
      return;
    }

    showAuthorizationExpiredFrame();
  });
});
