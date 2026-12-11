# Course agent skills

Agent Skills (`agentskills.io`) shared between the PrairieLearn MCP server (`@prairielearn/course-agent-skills`, exporting `SKILLS_DIR`), the course agent Cloudflare Worker (`@prairielearn/course-agent-skills/archive`, exporting `SKILLS_TAR_GZ_BASE64` unpacked into `/etc/codex/skills` when a sandbox starts), and the official ChatGPT/Codex and Claude Code plugin bundles.

## Building plugin bundles

Plugin manifests and documentation live under `plugins/` (`plugins/openai/` and `plugins/claude/`), and the shared icon lives at `assets/icon.png`. To assemble those files with `skills/` into `dist/plugins/`:

```sh
pnpm --filter @prairielearn/course-agent-skills build:plugins
```

Outputs are written under `dist/plugins/`:

- `dist/plugins/openai/` and `dist/plugins/prairielearn-openai-plugin.zip` — OpenAI Agent Plugins package (`plugin.json`, `mcp.json`, `assets/icon.png`, `skills/`) for ChatGPT and Codex.
- `dist/plugins/claude/` — Claude Code plugin directory (`.claude-plugin/plugin.json`, `.claude-plugin/icon.png`, `.mcp.json`, `skills/`, `README.md`, `LICENSE`). Validate locally with:

```sh
claude plugin validate --profile directory --strict packages/course-agent-skills/dist/plugins/claude
```
