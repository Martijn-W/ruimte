# Git

Worktrees and an agent's merge are in the root `CLAUDE.md`; `apps/server/README.md` ("Git", "Worktrees") has the requests. The panel is `apps/client/src/git/GitPanel.tsx`, the conflict overlay `apps/client/src/conflicts`.

- A project folder holds one or more checkouts: its repository, initialized submodules, repositories one level down, and the checkouts outside it a person added for its agents, marked `outside` (`repos.ts`, `projects/added-folders.ts`).
- A worktree gets the submodules its checkout initialized, cloned from them over the local file protocol only (`worktree-submodules.ts`). An agent's `worktree` in a project of several repositories makes a worktree set (`worktree-sets.ts`): one folder with a worktree of each repository on one branch, kept under `$RUIMTE_HOME/worktrees/sets`. A child's new branch starts from the checkout its parent works in.
- The panel has no active repository. One message commits every repository with something staged; nothing staged with several repositories changed commits nothing. Everything else in the panel covers every repository at once, except what names one repository (merge, rebase, stash, a branch), which sits on its row and its own branch-menu level. A folder with one repository keeps the single-repository panel, chip and actions menu included.
- A conflict is worked out in the app, never through markers in a file. `git.conflict` hands over the three index versions, and a resolution is written over the digest it was read at, so a file that moved since refuses.
- `git.status` reports a stopped operation (`operation`), which reopens the overlay anywhere. Finishing or aborting, a worktree merge included, is `git.operation`.

## Product rules

Decisions the code cannot show. Do not reverse one without asking Bas.

- A pull only fast-forwards until a person says how a branch that moved on both sides comes together.
- A machine's text model (`textModel` in `endpoint.json`, `short-text/model.ts`) writes commit messages, conflict proposals and chat titles. It is picked and checked like the editor model, and it wins over a request's provider hint. An explicit pick never falls back to another CLI: a pick that cannot write refuses the request, and a title keeps its derived name. Under Automatic (no pick) each caller chooses its own CLI.
- An agent CLI may propose a resolution, one stretch at a time or over every file at once. A proposal is an edit in the overlay: nothing is written, staged or committed on an agent's word alone.
- Hooks and signing stay on in every merge (December 7, 2026). Below Full access an agent's `worktree_merge` that would run any hook (a runnable file for an event of the commands it runs, or a hook git's configuration names for one) merges nothing and raises a card in its chat naming each hook (`merge-proposals.ts`, `merge-hooks.ts`); the tool answers at once. A confirm comes from any client the machine let in, as a chat's approval does. It reads the hooks again: a changed digest of their contents and commands makes the card stale and refuses, otherwise the merge runs as in Full access and wakes the chat once with how it ended. A decline wakes it once; a stale or expired card wakes nothing. In Full access, or with no hook to run, the merge runs at once.
