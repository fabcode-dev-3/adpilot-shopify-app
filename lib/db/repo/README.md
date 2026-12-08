# The repository layer

**This directory is the only permitted caller of `lib/db/models`.** A lint rule in
`eslint.config.mjs` enforces it (value imports of the models and of mongoose are refused
outside `lib/db/`; `eslint-rules/polaris-only.test.ts` proves it fires).

Ported from `../adpilot-saas/lib/db/repo/README.md`. Tenancy invariant 1 (`CLAUDE.md` §4):
no workspace-owned collection is ever queried without a `workspaceId` filter.

1. **Every function operating on a workspace-owned collection takes `workspaceId` as its
   first parameter** and puts it in the filter.
2. **Every function `await connectMongo()` first**, which runs the database-name guard
   (`adpilot_shopify` only).
3. `Workspace` is the exception, because it *is* the tenant boundary. Here it is keyed on
   the **verified shop domain** (from a session token or an HMAC-verified webhook), not on
   an owner id as in the SaaS. `lib/workspace/access.ts` is the bridge from a verified
   session to a workspace.
4. Every model with a `workspaceId` path must be removed by `lib/db/cascade.ts`.
   `cascade.test.ts` fails when a model is added without a cascade step.
