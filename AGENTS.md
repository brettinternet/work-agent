@AGENTS.local.md

# Agents

## Tooling

- Install pinned tools, dependencies, and Git hooks with `task init`.
- Use project `task` targets instead of reconstructing commands. Invoke managed tools via `mise exec <tool> -- <command>`.
- Use the smallest verification loop that covers the change:
    - Before committing: stage intended files and run `task check:staged`
    - TypeScript, JSON, or shell scripts: `task check:scripts`
    - YAML or Markdown docs: `task check:format`
    - Type checking: `task typecheck`
    - Configuration documents: `task check:config`
    - Tests: `task test`
    - Full local and CI gate: `task ci`
- Format with `task fix`.

## Git and GitHub

- Work in the current checkout unless the user explicitly requests a branch or worktree.
- Use `gh` for GitHub operations.
- Do not push or open a pull request without explicit instruction.
- Never commit private hostnames, local paths, or machine-specific system details to git.

## Scope

- Keep the Slack transport independent from agent backend implementations.
- Do not broaden filesystem or shell permissions without an explicit requirement.
