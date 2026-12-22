# Course agent skills

Scout and the PrairieLearn MCP server share the skills in `skills/`. The MCP server reads the files directly from this directory (`SKILLS_DIR`) and serves them to connected agents. Scout’s Worker bundles the files at build time and installs them in each sandbox at startup.

When writing a skill, describe what the agent should look up and let each environment tell it where to look. For example, ask the agent to check an element’s documentation. Avoid hardcoding Scout’s local docs path because MCP clients may have access only to the public website.
