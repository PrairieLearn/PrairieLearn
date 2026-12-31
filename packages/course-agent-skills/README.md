# Course agent skills

Agent Skills (`agentskills.io`) shared between the PrairieLearn MCP server (`@prairielearn/course-agent-skills`, exporting `SKILLS_DIR`) and the course agent Cloudflare Worker, which bundles the skills at build time and unpacks them into `/etc/codex/skills` when a sandbox starts.
