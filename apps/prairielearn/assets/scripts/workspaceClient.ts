import { io } from 'socket.io-client';

import { onDocumentReady } from '@prairielearn/browser-utils';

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
  const workspaceFrame = document.getElementById('workspace') as HTMLIFrameElement;
  const stateBadge = document.getElementById('state') as HTMLSpanElement;
  const messageBadge = document.getElementById('message') as HTMLSpanElement;
  const failedMessage = document.getElementById('failed-message')!;
  const reloadButton = document.getElementById('reload') as HTMLButtonElement;

  const showLoadingFrame = () => {
    loadingFrame.style.setProperty('display', 'flex', 'important');
    stoppedFrame.style.setProperty('display', 'none', 'important');
    failedFrame.style.setProperty('display', 'none', 'important');
    workspaceFrame.style.setProperty('display', 'none', 'important');
  };

  const showStoppedFrame = () => {
    loadingFrame.style.setProperty('display', 'none', 'important');
    stoppedFrame.style.setProperty('display', 'flex', 'important');
    failedFrame.style.setProperty('display', 'none', 'important');
    workspaceFrame.style.setProperty('display', 'none', 'important');
  };

  const showFailedFrame = () => {
    loadingFrame.style.setProperty('display', 'none', 'important');
    stoppedFrame.style.setProperty('display', 'none', 'important');
    failedFrame.style.setProperty('display', 'flex', 'important');
    workspaceFrame.style.setProperty('display', 'none', 'important');
  };

  const showWorkspaceFrame = () => {
    loadingFrame.style.setProperty('display', 'none', 'important');
    stoppedFrame.style.setProperty('display', 'none', 'important');
    failedFrame.style.setProperty('display', 'none', 'important');
    workspaceFrame.style.setProperty('display', 'flex', 'important');
  };

  function setMessage(message: string) {
    messageBadge.textContent = message;
    failedMessage.textContent = message;
    stateBadge.classList.toggle('badge-prepend', !!message);
  }

  let previousState: null | string = null;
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

  function setState(state: string, version: number | undefined) {
    if (version != null) latestVersion = version;

    // Resetting a workspace gives it a new version with a new home directory. If this
    // page was offline during the reset, the editor in the iframe is still showing the
    // old version, and edits made in it may never be saved to the new one.
    //
    // Rebooting keeps the same version. The editor is deliberately left alone in that
    // case, since it may have unsaved edits that it can save once it reconnects.
    const missedReset =
      version != null && [requestedVersion, loadedVersion].some((v) => v != null && v !== version);

    // Simplify the state machine by ignoring duplicate states.
    if (state === previousState && !missedReset) return;

    if (state === 'running') {
      showWorkspaceFrame();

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
    } else if (state === 'stopped') {
      // We used to unload the editor by setting the iframe's src to about:blank (#2832).
      // If the user chose "Stay" in the editor's beforeunload prompt, the hidden editor
      // kept polling the stopped workspace. Detaching the iframe unloads it without a
      // prompt. Clear src before reattaching it so the browser won't reload the editor.
      const parent = workspaceFrame.parentElement!;
      workspaceFrame.remove();
      workspaceFrame.removeAttribute('src');
      requestedVersion = null;
      loadedVersion = null;
      parent.append(workspaceFrame);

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
      } else {
        showLoadingFrame();
      }
    } else if (missedReset) {
      navigateWorkspaceFrame('about:blank', null);
      showLoadingFrame();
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
});
