import { type ReactNode, useState } from 'react';
import { Modal, Tab, Tabs } from 'react-bootstrap';

import { formatDate } from '@prairielearn/formatter';

interface ConnectedAgent {
  id: string;
  name: string;
  host: string | null;
  permissions: string[];
  created_at: Date;
  expires_at: Date;
}

export interface AgentConnections {
  serverUrl: string;
  agents: ConnectedAgent[];
  timezone: string;
}

const SERVER_NAME = 'prairielearn';

function CopyButton({ text, label }: { text: string; label: string }) {
  return (
    <button
      type="button"
      className="btn btn-sm btn-outline-secondary flex-shrink-0 js-copy-button"
      data-clipboard-text={text}
      aria-label={label}
    >
      <i className="bi bi-clipboard" aria-hidden="true" />
    </button>
  );
}

function Command({ text, label }: { text: string; label: string }) {
  return (
    <div className="d-flex align-items-center gap-2 border rounded bg-body-tertiary px-2 py-1 mt-1">
      <code className="flex-grow-1 text-body text-break user-select-all">{text}</code>
      <CopyButton text={text} label={`Copy ${label.toLowerCase()}`} />
    </div>
  );
}

function setupSteps(serverUrl: string): { key: string; title: string; steps: ReactNode[] }[] {
  return [
    {
      key: 'claude-code',
      title: 'Claude Code',
      steps: [
        <>
          In a terminal, run:
          <Command
            text={`claude mcp add --scope user --transport http ${SERVER_NAME} ${serverUrl}`}
            label="Command to add PrairieLearn to Claude Code"
          />
        </>,
        <>
          Sign in (or run <code>/mcp</code> inside Claude Code):
          <Command
            text={`claude mcp login ${SERVER_NAME}`}
            label="Command to sign in to PrairieLearn from Claude Code"
          />
        </>,
        <>Approve the connection in your browser.</>,
      ],
    },
    {
      key: 'codex',
      title: 'Codex',
      steps: [
        <>
          In a terminal, run:
          <Command
            text={`codex mcp add ${SERVER_NAME} --url ${serverUrl}`}
            label="Command to add PrairieLearn to Codex"
          />
        </>,
        <>
          Approve the connection in your browser. If it does not open automatically, run{' '}
          <code>codex mcp login {SERVER_NAME}</code>.
        </>,
      ],
    },
    {
      key: 'vs-code',
      title: 'VS Code',
      steps: [
        <>
          Open the Command Palette and run <strong>MCP: Add Server</strong>.
        </>,
        <>
          Choose <strong>HTTP</strong>, enter this server address, and name it{' '}
          <code>{SERVER_NAME}</code>:
          <Command text={serverUrl} label="Server address" />
        </>,
        <>
          Choose <strong>Global</strong> (all workspaces) or <strong>Workspace</strong> (current
          folder only).
        </>,
        <>Approve the connection in your browser when prompted.</>,
      ],
    },
    {
      key: 'other',
      title: 'Other',
      steps: [
        <>
          Add a remote MCP server (Streamable HTTP) using this server address:
          <Command text={serverUrl} label="Server address" />
        </>,
        <>
          Sign in when your agent prompts you. No API key or token is needed, and the agent must
          support MCP OAuth with Client ID Metadata Documents.
        </>,
        <>Approve the connection in your browser.</>,
      ],
    },
  ];
}

function ConnectAgentModal({
  show,
  serverUrl,
  onClose,
}: {
  show: boolean;
  serverUrl: string;
  onClose: () => void;
}) {
  const agentSetups = setupSteps(serverUrl);

  return (
    <Modal show={show} size="lg" onHide={onClose}>
      <Modal.Header closeButton>
        <Modal.Title>Connect an AI agent</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <Tabs defaultActiveKey={agentSetups[0].key} className="mb-3">
          {agentSetups.map(({ key, title, steps }) => (
            <Tab key={key} eventKey={key} title={title}>
              <ol className="mb-0 d-flex flex-column gap-2">
                {steps.map((step, index) => (
                  // oxlint-disable-next-line react/no-array-index-key -- The steps are a fixed list.
                  <li key={index}>{step}</li>
                ))}
              </ol>
            </Tab>
          ))}
        </Tabs>
      </Modal.Body>
      <Modal.Footer>
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          Close
        </button>
      </Modal.Footer>
    </Modal>
  );
}

function DisconnectAgentModal({
  agent,
  csrfToken,
  onClose,
}: {
  agent: ConnectedAgent | null;
  csrfToken: string;
  onClose: () => void;
}) {
  return (
    <Modal show={agent !== null} onHide={onClose}>
      <Modal.Header closeButton>
        <Modal.Title>Disconnect agent</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <form method="POST" id="disconnect-agent-form">
          <input type="hidden" name="__action" value="agent_disconnect" />
          <input type="hidden" name="__csrf_token" value={csrfToken} />
          <input type="hidden" name="oauth_grant_id" value={agent?.id ?? ''} />
          <p className="mb-0">
            <strong>{agent?.name}</strong>
            {agent?.host ? ` (${agent.host})` : ''} will lose access to PrairieLearn immediately. To
            use it again, you will need to reconnect it.
          </p>
        </form>
      </Modal.Body>
      <Modal.Footer>
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="btn btn-danger" form="disconnect-agent-form">
          Disconnect
        </button>
      </Modal.Footer>
    </Modal>
  );
}

export function AgentConnectionsCard({
  agentConnections: { serverUrl, agents, timezone },
  csrfToken,
}: {
  agentConnections: AgentConnections;
  csrfToken: string;
}) {
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [agentToDisconnect, setAgentToDisconnect] = useState<ConnectedAgent | null>(null);

  return (
    <>
      <div className="card mb-4">
        <div className="card-header bg-primary text-white d-flex align-items-center">
          <h2>AI agents</h2>
          <button
            type="button"
            className="btn btn-light btn-sm ms-auto"
            aria-label="Connect agent"
            onClick={() => setShowConnectModal(true)}
          >
            <i className="bi bi-plus-lg me-1" aria-hidden="true" />
            <span className="d-none d-sm-inline">Connect agent</span>
          </button>
        </div>
        <ul className="list-group list-group-flush">
          {agents.length === 0 && (
            <li className="list-group-item">
              <span className="text-muted">You don't currently have any connected agents.</span>
            </li>
          )}
          {agents.map((agent) => (
            <li key={agent.id} className="list-group-item d-flex align-items-center gap-3">
              <div className="d-flex flex-column">
                <div>
                  <strong>{agent.name}</strong>
                  {agent.host && <span className="text-muted"> ({agent.host})</span>}
                </div>
                <span className="small">{agent.permissions.join('; ')}</span>
                <span className="text-muted small">
                  Connected {formatDate(agent.created_at, timezone)} &middot; Expires{' '}
                  {formatDate(agent.expires_at, timezone)} (or after 30 days unused)
                </span>
              </div>
              <button
                type="button"
                className="btn btn-outline-danger btn-sm ms-auto"
                onClick={() => setAgentToDisconnect(agent)}
              >
                Disconnect
              </button>
            </li>
          ))}
        </ul>
        <div className="card-footer small">
          Connect AI agents such as Claude Code or Codex to PrairieLearn using MCP.
        </div>
      </div>

      <ConnectAgentModal
        show={showConnectModal}
        serverUrl={serverUrl}
        onClose={() => setShowConnectModal(false)}
      />

      <DisconnectAgentModal
        agent={agentToDisconnect}
        csrfToken={csrfToken}
        onClose={() => setAgentToDisconnect(null)}
      />
    </>
  );
}
