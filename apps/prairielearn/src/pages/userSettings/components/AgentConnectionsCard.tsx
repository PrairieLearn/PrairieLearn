import { type ReactNode, useState } from 'react';
import { Modal, Tab, Tabs } from 'react-bootstrap';

import { FriendlyDate } from '../../../components/FriendlyDate.js';

interface ConnectedAgent {
  id: string;
  name: string;
  host: string | null;
  permissions: { label: string; description: string }[];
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
      className="btn btn-sm btn-outline-secondary bg-body flex-shrink-0 js-copy-button"
      data-clipboard-text={text}
      aria-label={label}
    >
      <i className="bi bi-clipboard" aria-hidden="true" />
    </button>
  );
}

function Command({
  text,
  label,
  isShellCommand = true,
}: {
  text: string;
  label: string;
  isShellCommand?: boolean;
}) {
  return (
    <div className="d-flex align-items-center gap-2 rounded-2 border bg-body-tertiary ps-3 pe-2 py-2 mt-2">
      {isShellCommand && (
        <span
          className="font-monospace text-body-tertiary user-select-none flex-shrink-0"
          style={{ fontSize: '0.8125rem' }}
          aria-hidden="true"
        >
          $
        </span>
      )}
      <pre
        className="mb-0 flex-grow-1 min-w-0 overflow-x-auto"
        style={{ fontSize: '0.8125rem', lineHeight: 1.5 }}
      >
        <code className="user-select-all">{text}</code>
      </pre>
      <CopyButton text={text} label={`Copy ${label.toLowerCase()}`} />
    </div>
  );
}

interface SetupStep {
  label: ReactNode;
  command?: { text: string; label: string; isShellCommand?: boolean };
}

function setupSteps(serverUrl: string): { key: string; title: string; steps: SetupStep[] }[] {
  return [
    {
      key: 'claude-code',
      title: 'Claude Code',
      steps: [
        {
          label: 'Add PrairieLearn as an MCP server:',
          command: {
            text: `claude mcp add --scope user --transport http ${SERVER_NAME} ${serverUrl}`,
            label: 'Command to add PrairieLearn to Claude Code',
          },
        },
        {
          label: (
            <>
              Sign in from your terminal (or run <code>/mcp</code> inside Claude Code):
            </>
          ),
          command: {
            text: `claude mcp login ${SERVER_NAME}`,
            label: 'Command to sign in to PrairieLearn from Claude Code',
          },
        },
        { label: 'Approve the connection in your browser.' },
      ],
    },
    {
      key: 'codex',
      title: 'Codex',
      steps: [
        {
          label: 'Add PrairieLearn as an MCP server:',
          command: {
            text: `codex mcp add ${SERVER_NAME} --url ${serverUrl}`,
            label: 'Command to add PrairieLearn to Codex',
          },
        },
        {
          label: (
            <>
              Approve the connection in your browser. If it does not open automatically, run{' '}
              <code>codex mcp login {SERVER_NAME}</code>.
            </>
          ),
        },
      ],
    },
    {
      key: 'vs-code',
      title: 'VS Code',
      steps: [
        {
          label: (
            <>
              Open the Command Palette and run <strong>MCP: Add Server</strong>.
            </>
          ),
        },
        {
          label: (
            <>
              Choose <strong>HTTP</strong>, enter this server address, and name it{' '}
              <code>{SERVER_NAME}</code>:
            </>
          ),
          command: {
            text: serverUrl,
            label: 'Server address',
            isShellCommand: false,
          },
        },
        {
          label: (
            <>
              Choose <strong>Global</strong> (all workspaces) or <strong>Workspace</strong> (current
              folder only).
            </>
          ),
        },
        { label: 'Approve the connection in your browser when prompted.' },
      ],
    },
    {
      key: 'other',
      title: 'Other',
      steps: [
        {
          label: 'Add a remote MCP server (Streamable HTTP) using this server address:',
          command: {
            text: serverUrl,
            label: 'Server address',
            isShellCommand: false,
          },
        },
        {
          label:
            'Sign in when your agent prompts you. No API key or token is needed, and the agent must support MCP OAuth with Client ID Metadata Documents.',
        },
        { label: 'Approve the connection in your browser.' },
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
      <Modal.Header className="border-bottom-0 pb-0 align-items-start" closeButton>
        <div>
          <Modal.Title as="h2" className="h5 mb-1">
            Connect an AI agent
          </Modal.Title>
          <p className="text-muted small mb-0">
            Choose your agent to connect it to PrairieLearn using MCP.
          </p>
        </div>
      </Modal.Header>
      <Modal.Body className="pt-3">
        <Tabs
          defaultActiveKey={agentSetups[0].key}
          variant="underline"
          className="mb-4 border-bottom"
        >
          {agentSetups.map(({ key, title, steps }) => (
            <Tab key={key} eventKey={key} title={title}>
              <ol className="list-unstyled mb-0 d-flex flex-column gap-3">
                {steps.map(({ label, command }, index) => (
                  // oxlint-disable-next-line react/no-array-index-key -- The steps are a fixed list.
                  <li key={index} className="min-w-0">
                    <div className="d-flex align-items-start gap-2">
                      <span
                        className="rounded-circle bg-primary-subtle text-primary fw-semibold small d-inline-flex align-items-center justify-content-center flex-shrink-0"
                        style={{ width: '1.5rem', height: '1.5rem', marginTop: '1px' }}
                        aria-hidden="true"
                      >
                        {index + 1}
                      </span>
                      <div className="flex-grow-1 min-w-0">{label}</div>
                    </div>
                    {command && (
                      <Command
                        text={command.text}
                        label={command.label}
                        isShellCommand={command.isShellCommand}
                      />
                    )}
                  </li>
                ))}
              </ol>
            </Tab>
          ))}
        </Tabs>
      </Modal.Body>
      <Modal.Footer className="border-top-0 pt-0">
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
            <li className="list-group-item py-3">
              <span className="text-muted">You don't currently have any connected agents.</span>
            </li>
          )}
          {agents.map((agent) => (
            <li key={agent.id} className="list-group-item py-3 d-flex align-items-center gap-3">
              <div className="d-flex flex-column min-w-0">
                <div>
                  <strong>{agent.name}</strong>
                  {agent.host && <span className="text-muted"> ({agent.host})</span>}
                </div>
                {agent.permissions.length > 0 && (
                  <div className="d-flex flex-wrap gap-1 mt-1">
                    {agent.permissions.map((permission) => (
                      <span
                        key={permission.label}
                        className="badge rounded-pill text-bg-light border text-body-secondary fw-normal"
                        title={permission.description}
                      >
                        {permission.label}
                      </span>
                    ))}
                  </div>
                )}
                <span className="text-muted small mt-1">
                  Connected{' '}
                  <FriendlyDate
                    date={agent.created_at}
                    timezone={timezone}
                    options={{ dateOnly: true, includeTz: false }}
                  />{' '}
                  &middot; Expires{' '}
                  <FriendlyDate
                    date={agent.expires_at}
                    timezone={timezone}
                    options={{ dateOnly: true, includeTz: false }}
                  />
                </span>
              </div>
              <button
                type="button"
                className="btn btn-outline-danger btn-sm ms-auto flex-shrink-0"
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
