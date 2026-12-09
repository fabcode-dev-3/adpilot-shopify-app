# Phase 3 test triage (generated 2026-12-04)

Run: `npm test` equivalent (node --test, TAP), Windows 11, Node 26.13.0.

| | Count |
|---|---|
| Tests run | 3311 |
| Pass | 3110 |
| Fail — **also fail in the SaaS itself on this machine** (Windows `\` paths / CRLF in source-scanning tests; same code) | 23 |
| Fail — **read a file that a later phase ports** (route, page, component, worker handler, OAuth route) | 178 |
| Fail — anything else | 0 |

SaaS baseline: its own suite run on a scratchpad copy of its source (no `.env`, its folder untouched): 4056 tests, 4014 pass, 42 fail (the 23 below plus 19 in test files this app does not port).

## A. Failing here AND in the SaaS baseline (pre-existing, not caused by the port)

- `lib/ai/model.test.ts` — NO GENERATION PATH CAN BYPASS THE RESOLVER — one file builds the request
- `lib/assistant/actions/flow.test.ts` — ONE assistant module value-imports the Meta action services; nothing imports a Google mutation or launch
- `lib/creative/meta-policy-fix.test.ts` — the route attaches fixes AFTER the status is derived, from the same facts
- `lib/google-ads/credential-boundary.test.ts` — ONLY the credential boundary decrypts a stored credential
- `lib/google-ads/credential-boundary.test.ts` — the OAuth transport module logs nothing at all
- `lib/google-ads/credential-boundary.test.ts` — the response-body scanner actually finds bodies, so the test above is not vacuous
- `lib/google-ads/credential-boundary.test.ts` — the allow-list projection is the ONLY thing routes hand a connection to
- `lib/google-ads/launch-safety.test.ts` — the launch path logs NOTHING — not a plan, not a response, not an error
- `lib/google-ads/stats/entity-reads.test.ts` — READ ONLY: the entity reads import no mutate, and only the assistant's intel/sources.ts reaches them
- `lib/google-merchant/detection.test.ts` — only lib/google-merchant/api.ts builds a Merchant API request
- `lib/meta-ads/asset-compatibility.test.ts` — MISSING OAUTH PERMISSION is a CONNECTION problem, blocked before any asset or Meta call
- `lib/meta-ads/boundary.test.ts` — ONLY lib/meta-ads/credentials.ts DECRYPTS A META CREDENTIAL
- `lib/meta-ads/boundary.test.ts` — THE META OAUTH TRANSPORT LOGS NOTHING AT ALL
- `lib/meta-ads/boundary.test.ts` — the credential boundary and the Graph transport log nothing
- `lib/meta-ads/boundary.test.ts` — every Meta route hands a connection over through the ALLOW-LIST projection
- `lib/meta-ads/boundary.test.ts` — EVERY GRAPH REQUEST GOES THROUGH THE METERED TRANSPORT
- `lib/meta-ads/boundary.test.ts` — the Graph transport RATE-LIMITS, METERS AND RESOLVES THE CREDENTIAL
- `lib/meta-ads/boundary.test.ts` — `appsecret_proof` IS SENT ON EVERY AUTHENTICATED GRAPH CALL
- `lib/meta-ads/boundary.test.ts` — THERE IS NO GENERIC GRAPH ESCAPE HATCH
- `lib/meta-ads/boundary.test.ts` — THE CALLBACK PATH IS THIS PROJECT'S OWN, AND IT IS ENFORCED
- `lib/meta-ads/boundary.test.ts` — every Meta route authorizes through assertWorkspaceAccess
- `lib/meta-ads/launch-readiness.test.ts` — READINESS UPLOADS NOTHING: the dry-run branch returns before the real upload exists
- `lib/meta-ads/oauth-scopes-alignment.test.ts` — THE OLD GRANT is insufficient everywhere it is judged — connect, verify and launch

## B. Deferred: the test reads source that is not ported yet

Each becomes runnable when the named file exists (most read `app/api/workspaces/[id]/…`, which Phases 5–9 port to `app/api/…` — each test's path is updated in the phase that ports its file).

### Needs a decision (SaaS spec document) — 1

| Test file | Test | Missing source |
|---|---|---|
| `lib/db/repo/assistant-stream.test.ts` | POLICY BASIS (spec §3.5): TRANSIENT means never stored; per-ad metrics are TRANSIENT; ad-group metrics are unlisted; keyword metrics PERSIST | `ADPILOT_SAAS_BUILD_SPEC.md` |

### Phase 4 (worker, handlers, cron) — 7

| Test file | Test | Missing source |
|---|---|---|
| `lib/creative/image-grounding.test.ts` | THE GENERATOR HANDS THE PHOTO TO THE TRANSPORT | `lib/queue/handlers/creative-generate.ts` |
| `lib/google-ads/launch-retry.test.ts` | the worker logs which refusal or platform stage stopped a launch, as codes only | `lib/queue/handlers/campaign-launch.ts` |
| `lib/google-ads/launch-safety.test.ts` | THE LAUNCH PATH BUILDS NO REQUEST OF ITS OWN | `lib/queue/handlers/campaign-launch.ts` |
| `lib/meta-ads/asset-compatibility.test.ts` | the worker treats an asset refusal as terminal — not a platform/permission retry | `lib/queue/handlers/meta-campaign-launch.ts` |
| `lib/meta-ads/launch-safety.test.ts` | (whole file — top-level read) | `lib/queue/handlers/meta-campaign-launch.ts` |
| `lib/queue/retention.test.ts` | AI ASSISTANT: the sweep asks the POLICY TABLE for both cutoffs, and deletion stays immediate | `lib/queue/handlers/retention-sweep.ts` |
| `lib/queue/retention.test.ts` | EVERY `present` AGE-SWEEP RULE HAS AN EXECUTABLE SWEEP TODAY | `lib/queue/handlers/retention-sweep.ts` |

### Phases 5–9 (routes, pages, Polaris components) — 166

> **Label corrected after Phase 5 (2026-12-04).** This group was headed "Phase 5", but it covers every later
> UI/route phase: store knowledge and products (Phase 5), settings and OAuth (6), Google flows (7), Meta flows (8)
> and the assistant (9). The rows are unchanged; the Phase 5 addendum at the end says which ones Phase 5 cleared.

| Test file | Test | Missing source |
|---|---|---|
| `lib/ai/model.test.ts` | EVERY RECORDED MODEL IS THE ONE THAT ACTUALLY RAN | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/creative/generate/route.ts` |
| `lib/assistant/context.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/assistant` |
| `lib/assistant/page/snapshot.test.ts` | the capture reads only <main>, never the secret-like inputs, and never throws | `components/assistant/capture-page.ts` |
| `lib/assistant/page/snapshot.test.ts` | the drawer sends the page only when the user allows it, read at the moment of sending | `components/assistant/AssistantDrawer.tsx` |
| `lib/assistant/page/snapshot.test.ts` | the server treats the page as untrusted: scrubbed again, never stored, never offered to an action request | `app/api/workspaces/[id]/assistant/conversations/[conversationId]/messages/route.ts` |
| `lib/assistant/suggest.test.ts` | it is wired to the knowledge route and the drawer, and writes nothing | `app/api/workspaces/[id]/assistant/knowledge/route.ts` |
| `lib/campaigns/existing-metrics.test.ts` | the route reads metrics as a second call so a failure keeps the list | `app/api/workspaces/[id]/campaigns/discover/route.ts` |
| `lib/campaigns/existing-metrics.test.ts` | the panel says 'no data', never a zero, for a campaign without a row | `components/campaigns/ExistingCampaignsPanel.tsx` |
| `lib/campaigns/existing-metrics.test.ts` | the detail route checks the Meta campaign belongs to the connected account BEFORE reading insights | `app/api/workspaces/[id]/campaigns/discover/detail/route.ts` |
| `lib/campaigns/existing-metrics.test.ts` | the detail component loads on a click and never on mount | `components/campaigns/ExistingCampaignDetail.tsx` |
| `lib/campaigns/existing-report.test.ts` | nothing is stored: the report builders and route write nothing | `app/api/workspaces/[id]/campaigns/discover/report/route.ts` |
| `lib/campaigns/existing-report.test.ts` | the report route authorizes first, is POST-only, and requires an objective for Google | `app/api/workspaces/[id]/campaigns/discover/report/route.ts` |
| `lib/campaigns/existing-report.test.ts` | the report UI fetches on a click, never on mount, and says an objective is the user's answer | `components/campaigns/ExistingCampaignReport.tsx` |
| `lib/campaigns/external-controls.test.ts` | the control route needs confirm:true, authorizes first, and has no GET | `app/api/workspaces/[id]/campaigns/discover/control/route.ts` |
| `lib/campaigns/external-controls.test.ts` | the controls UI uses a two-press confirm and updates a row only from the server's reply | `components/campaigns/ExistingCampaignControls.tsx` |
| `lib/campaigns/external-structure.test.ts` | structure: audit action registered, nothing stored, route needs confirm and is POST-only, UI takes two presses, page mounts it | `app/api/workspaces/[id]/campaigns/discover/structure/route.ts` |
| `lib/copy/approval-notice.test.ts` | the page shows it only while the campaign is editable and links to the extensions | `app/(dashboard)/workspaces/[id]/pipelines/[pipelineId]/ad-copy/page.tsx` |
| `lib/copy/policy-fanout.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/pipelines/[pipelineId]/copy/policy-review/route.ts` |
| `lib/copy/policy-fix.test.ts` | wiring: the suggest routes write nothing, apply goes through the existing copy PUT, and extensions get no fix button | `app/api/workspaces/[id]/pipelines/[pipelineId]/copy/policy-fix/route.ts` |
| `lib/copy/policy-fix.test.ts` | applying a fix does not trigger any re-review of the other lines | `components/campaigns/IssueFixControl.tsx` |
| `lib/creative/boundary.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]` |
| `lib/creative/generation-status.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/creative/variants/route.ts` |
| `lib/creative/image-grounding.test.ts` | THE ROUTE CONDITIONS ON THE CARD'S CHOSEN PHOTO, then the product's first | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-images/generate/route.ts` |
| `lib/creative/image-grounding.test.ts` | THE ROUTE SENDS THE PHOTO AND THE AD COPY TO THE JOB, and records the real model | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-images/generate/route.ts` |
| `lib/creative/meta-policy.test.ts` | NOTHING IN THE REVIEW LAYER REWRITES A MERCHANT'S COPY | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/policy-review/route.ts` |
| `lib/creative/offering-fit.test.ts` | the route, the job and the per-card route all carry the protection | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/creative/generate/route.ts` |
| `lib/creative/offering-fit.test.ts` | THE POLICY REVIEW IS UNCHANGED — the gate lives in generation only | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/policy-review/route.ts` |
| `lib/creative/store-grounding.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/creative/generate/route.ts` |
| `lib/db/repo/ad-group-copy.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/pipelines/[pipelineId]/ad-groups/[adGroupId]/copy/route.ts` |
| `lib/db/repo/assistant-guide-and-list.test.ts` | a running keyword upload or analysis can be cancelled, after the merchant confirms | `components/campaigns/keywords/KeywordResearchPanel.tsx` |
| `lib/db/repo/google-campaign-controls.test.ts` | the route authorizes first, takes a strict body, and the screen drops the disabled button | `app/api/workspaces/[id]/campaigns/[campaignId]/control/route.ts` |
| `lib/db/repo/meta-pipeline-edit.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/route.ts` |
| `lib/db/repo/meta-recommendations.test.ts` | THE DECISION ROUTE applies nothing to Meta, and authorizes before it reads | `app/api/workspaces/[id]/meta-campaigns/[campaignId]/recommendations/[recommendationId]/route.ts` |
| `lib/db/repo/meta-recommendations.test.ts` | THE PAGE reads the saved analysis only — it never runs the analysis or the model | `app/(dashboard)/workspaces/[id]/meta-campaigns/[campaignId]/stats/page.tsx` |
| `lib/db/repo/meta-relaunch.test.ts` | the route authorizes first and creates nothing on Meta; the screens offer it | `app/api/workspaces/[id]/meta-campaigns/[campaignId]/relaunch/route.ts` |
| `lib/db/repo/product-photo-selection.test.ts` | the upload route and the launch share ONE type list, unchanged for uploads | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-images/upload/route.ts` |
| `lib/db/repo/product-photo-selection.test.ts` | THE ROUTE copies the photo in BEFORE saving the choice, and returns the reason on failure | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-images/product-photo/route.ts` |
| `lib/db/repo/product-photo-selection.test.ts` | THE SCREEN offers 'Use this product photo' and shows 'Selected' — no Approve step | `components/campaigns/adimages/AdImagesWorkspace.tsx` |
| `lib/db/repo/removed-build-edit.test.ts` | THE ROUTE UNLOCKS ON `removed` AND ON NOTHING ELSE | `app/api/workspaces/[id]/pipelines/[pipelineId]/route.ts` |
| `lib/db/repo/team-attribution.test.ts` | every actor site uses the signed-in user first, and the owner only as an unreachable type fallback | `app/api/workspaces/[id]/pipelines/[pipelineId]/launch/route.ts` |
| `lib/google-ads/account-campaigns.test.ts` | the discover route is a tenant-scoped, read-only POST that stores nothing | `app/api/workspaces/[id]/campaigns/discover/route.ts` |
| `lib/google-ads/account-campaigns.test.ts` | the panel reads each CONNECTED platform once on open, guarded against a double run, and keeps a Refresh | `components/campaigns/ExistingCampaignsPanel.tsx` |
| `lib/google-ads/app-campaign.test.ts` | choosing App promotion under Search saves an App campaign, with the app and no landing page | `components/campaigns/CreateCampaignWizard.tsx` |
| `lib/google-ads/app-refusal.test.ts` | a draft App campaign's app can be changed, parsed by the create form's own rule | `app/api/workspaces/[id]/pipelines/[pipelineId]/route.ts` |
| `lib/google-ads/external-ads.test.ts` | structure: audit action registered, nothing stored, route needs confirm and refuses Meta, UI shows old and new before the second press | `app/api/workspaces/[id]/campaigns/discover/ads/route.ts` |
| `lib/google-ads/external-keywords.test.ts` | structure: audit action registered, nothing stored, route needs confirm and refuses Meta | `app/api/workspaces/[id]/campaigns/discover/keywords/route.ts` |
| `lib/google-ads/external-keywords.test.ts` | the UI takes two presses, fetches on a click, warns before a permanent remove, and re-reads after a change | `components/campaigns/ExistingCampaignKeywords.tsx` |
| `lib/google-ads/external-negatives.test.ts` | the route needs confirm:true for add and remove, authorizes first, refuses Meta, and is POST-only | `app/api/workspaces/[id]/campaigns/discover/negatives/route.ts` |
| `lib/google-ads/external-negatives.test.ts` | the UI takes two presses, fetches on a click, and re-reads the list after a change | `components/campaigns/ExistingCampaignNegatives.tsx` |
| `lib/google-ads/fix-suggestions.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/pipelines/[pipelineId]/launch/fix/route.ts` |
| `lib/google-ads/group-readiness.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/pipelines/[pipelineId]/review/route.ts` |
| `lib/google-ads/launch-retry.test.ts` | the launch route retries with a fresh key and replaces the finished job; the modal offers the retry | `app/api/workspaces/[id]/pipelines/[pipelineId]/launch/route.ts` |
| `lib/google-ads/launch-safety.test.ts` | EVERY campaign route resolves through assertWorkspaceAccess | `app/api/workspaces/[id]/pipelines/route.ts` |
| `lib/google-ads/launch-safety.test.ts` | the create route enforces the SAME availability gate the picker renders | `app/api/workspaces/[id]/pipelines/route.ts` |
| `lib/google-ads/local-campaign.test.ts` | Local store visits is an objective under Search, not a card; the draft is saved as `local` | `components/campaigns/CreateCampaignWizard.tsx` |
| `lib/google-ads/local-images.test.ts` | every image route authorizes FIRST, and every change refuses a launched campaign | `app/api/workspaces/[id]/pipelines/[pipelineId]/images/route.ts` |
| `lib/google-ads/local-images.test.ts` | the content route reads the key from this workspace's row, never from the request | `app/api/workspaces/[id]/pipelines/[pipelineId]/images/[imageId]/content/route.ts` |
| `lib/google-ads/local-images.test.ts` | the AI route refuses a logo and stores nothing | `app/api/workspaces/[id]/pipelines/[pipelineId]/images/generate/route.ts` |
| `lib/google-ads/local-images.test.ts` | an image blocker in the review opens the Images step | `components/campaigns/LaunchReviewModal.tsx` |
| `lib/google-ads/next-step.test.ts` | the banner is wired into the campaign page and the launch anchor exists | `app/(dashboard)/workspaces/[id]/pipelines/[pipelineId]/page.tsx` |
| `lib/google-ads/next-step.test.ts` | the feed label step is finished on the spot, not by sending the person to another screen | `app/(dashboard)/workspaces/[id]/pipelines/[pipelineId]/page.tsx` |
| `lib/google-ads/next-step.test.ts` | every place that asks for the feed label also says where to find it, in numbered steps | `components/campaigns/FeedLabelHelp.tsx` |
| `lib/google-ads/objectives.test.ts` | the wizard shows the upcoming Google objectives as DISABLED options | `components/campaigns/CreateCampaignWizard.tsx` |
| `lib/google-ads/reauthenticate.test.ts` | Settings offers Re-authenticate (same account), Switch Google account (chooser) and a confirmed Remove | `components/pages/Workspace/GoogleConnectionPanel.tsx` |
| `lib/google-ads/refusal-codes.test.ts` | the launch check tells 'Google refused' from 'the check did not finish' | `app/api/workspaces/[id]/pipelines/[pipelineId]/launch/route.ts` |
| `lib/google-ads/refusal-codes.test.ts` | Ask the assistant closes the dialog it sits in, through the dialog's own cancel path | `components/ui/AskAssistantButton.tsx` |
| `lib/google-ads/refusal-codes.test.ts` | the launch check returns the fixes and the modal shows them under 'What you can change' | `app/api/workspaces/[id]/pipelines/[pipelineId]/launch/route.ts` |
| `lib/google-ads/relaunch-safety.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/pipelines/[pipelineId]/relaunch/route.ts` |
| `lib/google-ads/search-request.test.ts` | AN UNVERIFIED READ CLEARS THE CONFIRMATION RATHER THAN INVENTING ONE | `app/api/workspaces/[id]/campaigns/[campaignId]/reconcile/route.ts` |
| `lib/google-ads/search-request.test.ts` | a CONFIRMED status still records the instant it was confirmed (D1) | `app/api/workspaces/[id]/campaigns/[campaignId]/reconcile/route.ts` |
| `lib/google-ads/search-request.test.ts` | the route returns why a read could not complete, so Refresh is not silent | `app/api/workspaces/[id]/campaigns/[campaignId]/reconcile/route.ts` |
| `lib/google-ads/shopping-refusal.test.ts` | a Shopping campaign with no feed label is refused up front, naming where to set it | `components/campaigns/BuildRowActions.tsx` |
| `lib/google-ads/shopping-refusal.test.ts` | the classification carries the locations, and the launch check passes them to the screen | `app/api/workspaces/[id]/pipelines/[pipelineId]/launch/route.ts` |
| `lib/google-ads/shopping-refusal.test.ts` | a new Shopping campaign asks for the feed label at creation, and suggests the market's country code | `components/campaigns/CreateCampaignWizard.tsx` |
| `lib/google-ads/youtube-campaign.test.ts` | YouTube is an objective under Search, not a card; the draft is saved as `youtube`, the form says it bids for clicks | `components/campaigns/CreateCampaignWizard.tsx` |
| `lib/google-merchant/detection.test.ts` | the settings page never runs detection (a settings page never spends) | `app/(dashboard)/workspaces/[id]/settings/page.tsx` |
| `lib/google-merchant/detection.test.ts` | changing the Ads customer clears the Merchant Center chosen for the previous one | `app/api/workspaces/[id]/connections/google/accounts/route.ts` |
| `lib/google-merchant/detection.test.ts` | a detected selection is re-verified on the server, never trusted from the client | `app/api/workspaces/[id]/connections/google/merchant/route.ts` |
| `lib/google-merchant/detection.test.ts` | the manual-entry placeholder is not a realistic-looking id | `components/pages/Workspace/GoogleConnectionPanel.tsx` |
| `lib/keywords/ad-group-payload.test.ts` | (whole file — top-level read) | `components/campaigns/keywords/KeywordsWorkspace.tsx` |
| `lib/keywords/analysis-timeout.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/pipelines/[pipelineId]/keywords/analyze/route.ts` |
| `lib/keywords/dataforseo.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/pipelines/[pipelineId]/keywords/manual/route.ts` |
| `lib/keywords/manual-enrichment.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/pipelines/[pipelineId]/keywords/manual/route.ts` |
| `lib/keywords/negative-context.test.ts` | THE GATE RUNS BEFORE THE MODEL CALL, so an empty campaign spends nothing | `app/api/workspaces/[id]/pipelines/[pipelineId]/negatives/generate/route.ts` |
| `lib/keywords/negative-context.test.ts` | NO PART OF THIS FEATURE MUTATES GOOGLE ADS | `app/api/workspaces/[id]/pipelines/[pipelineId]/negatives/generate/route.ts` |
| `lib/keywords/negative-context.test.ts` | the generate route WRITES NOTHING — approval is a separate request | `app/api/workspaces/[id]/pipelines/[pipelineId]/negatives/generate/route.ts` |
| `lib/keywords/negative-context.test.ts` | the panel reaches only this pipeline's own negative routes | `components/campaigns/NegativeKeywordsPanel.tsx` |
| `lib/launch-progress.test.ts` | the screens render the progress, and the component decides nothing | `components/campaigns/preview/MetaLaunchReviewModal.tsx` |
| `lib/meta-ads/ad-images-wiring.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-images/generate/route.ts` |
| `lib/meta-ads/ad-plan.test.ts` | NOTHING IN THE AD LAYER TOUCHES THE GRAPH TRANSPORT | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/route.ts` |
| `lib/meta-ads/ad-plan.test.ts` | THE AD IS WRITTEN THROUGH `setMetaCreative`, not a second writer | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/route.ts` |
| `lib/meta-ads/ad-plan.test.ts` | the ad GET spends nothing — no Graph call, no model call | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/route.ts` |
| `lib/meta-ads/ad-plan.test.ts` | the ad route authorizes before it reads, and scopes every read | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/route.ts` |
| `lib/meta-ads/ad-plan.test.ts` | A LAUNCHED AD REFUSES THE EDIT, with somewhere to do it instead | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/route.ts` |
| `lib/meta-ads/ad-plan.test.ts` | the editor re-derives no verdict of its own | `components/campaigns/ad/AdWorkspace.tsx` |
| `lib/meta-ads/ad-plan.test.ts` | THE EDITOR ADDS NO SECOND GENERATOR — it enqueues Step 6d's job | `components/campaigns/ad/AdWorkspace.tsx` |
| `lib/meta-ads/ad-save-generate.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/route.ts` |
| `lib/meta-ads/ad-set-plan.test.ts` | NOTHING IN THE AD SET LAYER TOUCHES THE GRAPH TRANSPORT | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-set/route.ts` |
| `lib/meta-ads/ad-set-plan.test.ts` | the ad set GET spends nothing — no Graph call, no model call | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-set/route.ts` |
| `lib/meta-ads/ad-set-plan.test.ts` | the ad set route authorizes before it reads, and scopes by workspace | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-set/route.ts` |
| `lib/meta-ads/ad-set-plan.test.ts` | A LAUNCHED AD SET REFUSES THE EDIT, with somewhere to do it instead | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-set/route.ts` |
| `lib/meta-ads/ad-set-suggestion.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-set/suggest/route.ts` |
| `lib/meta-ads/ad-state.test.ts` | (whole file — top-level read) | `app/(dashboard)/workspaces/[id]/meta-pipelines/[metaPipelineId]/review/page.tsx` |
| `lib/meta-ads/asset-compatibility.test.ts` | the select route refuses an incompatible pair BEFORE saving it, and audits why | `app/api/workspaces/[id]/connections/meta/select/route.ts` |
| `lib/meta-ads/asset-compatibility.test.ts` | the compatibility route only answers for an account THIS credential manages, and is workspace-authorized | `app/api/workspaces/[id]/connections/meta/compatibility/route.ts` |
| `lib/meta-ads/asset-compatibility.test.ts` | the picker renders the server's verdicts and never judges a pair itself | `components/pages/Workspace/MetaAccountPicker.tsx` |
| `lib/meta-ads/boundary.test.ts` | THE META CONNECTION FLOW IS EXPOSED — no 'not available' placeholder left | `components/pages/Workspace/WorkspaceSettings.tsx` |
| `lib/meta-ads/boundary.test.ts` | THE PANEL RENDERS THE STATE MACHINE'S OWN SENTENCES, AND DECIDES NOTHING | `components/pages/Workspace/MetaConnectionPanel.tsx` |
| `lib/meta-ads/boundary.test.ts` | EVERY CONTROL CALLS AN EXISTING META ROUTE — the UI adds no new endpoint | `components/pages/Workspace/MetaConnectionPanel.tsx` |
| `lib/meta-ads/boundary.test.ts` | THE UI TOUCHES NO OAUTH INTERNALS AND NO REDIRECT URI | `components/pages/Workspace/MetaConnectionPanel.tsx` |
| `lib/meta-ads/boundary.test.ts` | THE PICKER DOES NOT FETCH ON MOUNT — no effect, no page-load spend | `components/pages/Workspace/MetaAccountPicker.tsx` |
| `lib/meta-ads/boundary.test.ts` | the picker refuses to save half a selection, and says why visibly | `components/pages/Workspace/MetaAccountPicker.tsx` |
| `lib/meta-ads/boundary.test.ts` | A FAILED READ IS NOT A FINDING, in the UI too | `components/pages/Workspace/MetaAccountPicker.tsx` |
| `lib/meta-ads/boundary.test.ts` | THE DISCONNECT WARNING IS SHOWN BEFORE THE ACTION, and it is honest | `components/pages/Workspace/MetaConnectionPanel.tsx` |
| `lib/meta-ads/boundary.test.ts` | D1 IN THE UI: NOTHING HERE PAUSES, RESUMES OR LAUNCHES ANYTHING | `components/pages/Workspace/MetaConnectionPanel.tsx` |
| `lib/meta-ads/boundary.test.ts` | META STAYS INDEPENDENT OF GOOGLE IN THE UI | `components/pages/Workspace/MetaConnectionPanel.tsx` |
| `lib/meta-ads/boundary.test.ts` | no credential material can reach the connection UI | `components/pages/Workspace/MetaConnectionPanel.tsx` |
| `lib/meta-ads/boundary.test.ts` | the picker page reads only the STORED connection — no Graph call on page load | `app/(dashboard)/workspaces/[id]/connections/meta/page.tsx` |
| `lib/meta-ads/budget-controls.test.ts` | the budget route authorizes first; no recommendation, optimizer or status change is reachable from it | `app/api/workspaces/[id]/meta-campaigns/[campaignId]/budget/route.ts` |
| `lib/meta-ads/campaign-controls.test.ts` | the route authorizes first and uses only the controls; no budget, targeting or creative change exists here | `app/api/workspaces/[id]/meta-campaigns/[campaignId]/status/route.ts` |
| `lib/meta-ads/external-targeting.test.ts` | structure: audit action registered, nothing stored, one Graph door, route needs confirm and refuses Google, UI shows now vs after | `app/api/workspaces/[id]/campaigns/discover/targeting/route.ts` |
| `lib/meta-ads/launch-permission-preflight.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/launch/route.ts` |
| `lib/meta-ads/launch-review.test.ts` | (whole file — top-level read) | `components/campaigns/preview/MetaLaunchReviewModal.tsx` |
| `lib/meta-ads/launch-state.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/launch/route.ts` |
| `lib/meta-ads/meta-stats.test.ts` | A PAGE LOAD READS THE DATABASE ONLY; only the POST refreshes from Meta | `app/(dashboard)/workspaces/[id]/meta-campaigns/[campaignId]/stats/page.tsx` |
| `lib/meta-ads/meta-stats.test.ts` | the campaign list links Meta rows to the Meta stats page | `components/campaigns/launched-rows.ts` |
| `lib/meta-ads/meta-stats.test.ts` | no currency or timezone is hard-coded in the Meta stats layer | `components/campaigns/meta-stats/MetaStatsSections.tsx` |
| `lib/meta-ads/oauth-scopes-alignment.test.ts` | CHECK CONNECTION says it cannot add a permission — Reconnect is the fix | `components/pages/Workspace/MetaConnectionPanel.tsx` |
| `lib/meta-ads/pixel.test.ts` | POST re-reads the ad account's Pixels BEFORE storing — a client id is never trusted | `app/api/workspaces/[id]/connections/meta/pixels/route.ts` |
| `lib/meta-ads/pixel.test.ts` | ONE load button — 'Load Meta assets' — and no separate Pixel or account load | `components/pages/Workspace/MetaAccountPicker.tsx` |
| `lib/meta-ads/pixel.test.ts` | the click loads accounts + Pages, then the known account's Pixels — never on mount | `components/pages/Workspace/MetaAccountPicker.tsx` |
| `lib/meta-ads/pixel.test.ts` | the three selections are shown, and the Pixel is optional for Traffic, required for Sales | `components/pages/Workspace/MetaAccountPicker.tsx` |
| `lib/meta-ads/pixel.test.ts` | the allowance sentence appears ONCE | `components/pages/Workspace/MetaAccountPicker.tsx` |
| `lib/meta-ads/pixel.test.ts` | ONE Save: the ad account and Page first, then the Pixel against the SAVED account | `components/pages/Workspace/MetaAccountPicker.tsx` |
| `lib/meta-ads/pixel.test.ts` | GET ?adAccountId= reads Pixels only for an account THIS credential manages | `app/api/workspaces/[id]/connections/meta/pixels/route.ts` |
| `lib/meta-ads/preview-launch-wiring.test.ts` | (whole file — top-level read) | `app/(dashboard)/workspaces/[id]/meta-pipelines/[metaPipelineId]/preview/page.tsx` |
| `lib/meta-ads/recommendation-apply.test.ts` | THE ROUTE: apply goes through applyMetaRecommendation; approving a budget recommendation is refused | `app/api/workspaces/[id]/meta-campaigns/[campaignId]/recommendations/[recommendationId]/route.ts` |
| `lib/queue/worker-health.test.ts` | the Google and Meta launch screens both show it, from one shared message | `components/campaigns/LaunchReviewModal.tsx` |
| `lib/queue/worker-health.test.ts` | Meta and Shopify ask in a modal before disconnecting, like Google | `components/pages/Workspace/MetaConnectionPanel.tsx` |
| `lib/shopify/boundary.test.ts` | THE SYNC ROUTE ENQUEUES; IT DOES NOT WALK THE CATALOGUE | `app/api/workspaces/[id]/connections/shopify/sync/route.ts` |
| `lib/shopify/boundary.test.ts` | the run id IS the job key, so a double-pressed Sync is one job | `app/api/workspaces/[id]/connections/shopify/sync/route.ts` |
| `lib/shopify/boundary.test.ts` | the GET spends nothing — a page load never calls a provider | `app/api/workspaces/[id]/connections/shopify/sync/route.ts` |
| `lib/shopify/boundary.test.ts` | both sync verbs authorize before they read anything | `app/api/workspaces/[id]/connections/shopify/sync/route.ts` |
| `lib/shopify/boundary.test.ts` | THE PANEL RENDERS THE SERVER'S SYNC VERDICT — it does not re-derive one | `components/pages/Workspace/ShopifyConnectionPanel.tsx` |
| `lib/shopify/boundary.test.ts` | A SYNC IN FLIGHT DISABLES THE SYNC BUTTON | `components/pages/Workspace/ShopifyConnectionPanel.tsx` |
| `lib/shopify/boundary.test.ts` | the panel polls, and stops when the server says to | `components/pages/Workspace/ShopifyConnectionPanel.tsx` |
| `lib/shopify/boundary.test.ts` | the panel calls only the existing Shopify routes | `components/pages/Workspace/ShopifyConnectionPanel.tsx` |
| `lib/shopify/boundary.test.ts` | THE SELECTION REFERENCES OUR ROW ID, NEVER SHOPIFY'S | `components/campaigns/ad/AdSubjectPanel.tsx` |
| `lib/shopify/boundary.test.ts` | THE PRODUCT REFERENCE IS RE-CHECKED AGAINST THIS WORKSPACE | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/route.ts` |
| `lib/shopify/boundary.test.ts` | AN OMITTED SUBJECT LEAVES THE STORED ONE ALONE | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/route.ts` |
| `lib/shopify/boundary.test.ts` | the subject is saved through the ad's OWN PUT — not a second writer | `components/campaigns/ad/AdWorkspace.tsx` |
| `lib/shopify/boundary.test.ts` | THE PICKER DOES NOT FETCH ON MOUNT | `components/campaigns/ad/AdSubjectPanel.tsx` |
| `lib/shopify/boundary.test.ts` | the products route is FREE and workspace-scoped | `app/api/workspaces/[id]/shopify/products/route.ts` |
| `lib/shopify/boundary.test.ts` | the products route exposes no credential and no internal bookkeeping | `app/api/workspaces/[id]/shopify/products/route.ts` |
| `lib/shopify/boundary.test.ts` | A CHOSEN PRODUCT'S FACTS ADD TO THE STORE'S, never replace them | `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/creative/generate/route.ts` |
| `lib/shopify/boundary.test.ts` | PHASE 3 BUILDS NO IMAGE GENERATION AND NO CAROUSEL | `components/campaigns/ad/AdSubjectPanel.tsx` |
| `lib/shopify/boundary.test.ts` | THE SHOPIFY UI IS EXACTLY THE THREE FILES THIS PHASE TOUCHES | `(route/component scan: Expected values to be strictly deep-equal:)` |
| `lib/store/boundary.test.ts` | (whole file — top-level read) | `app/api/workspaces/[id]/store` |
| `lib/ui/first-campaign.test.ts` | it is on the business page and says nothing is charged until the campaign is turned on | `app/(dashboard)/workspaces/[id]/page.tsx` |
| `lib/ui/first-campaign.test.ts` | saving an edit can never blank a saved feed label the list did not know about | `components/campaigns/BuildRowActions.tsx` |
| `lib/ui/glossary.test.ts` | the info tip is a button that opens on press, not hover, and is wired into the screens | `components/ui/InfoTip.tsx` |
| `lib/ui/glossary.test.ts` | the info card is portaled, so it is never a <p>/<div> inside a <p> | `components/ui/InfoTip.tsx` |
| `lib/ui/glossary.test.ts` | the campaign type boxes carry the info icon right after the name, never a button inside a button | `components/campaigns/CreateCampaignWizard.tsx` |
| `lib/workspace/objective-hint.test.ts` | THE WIZARD CANNOT SEE `businessKind` AT ALL | `components/campaigns/CreateCampaignWizard.tsx` |
| `lib/workspace/objective-hint.test.ts` | the recommendation is a LABEL beside the option, never a `disabled` | `components/campaigns/CreateCampaignWizard.tsx` |
| `lib/workspace/objective-hint.test.ts` | the objective is plain state after the first render — nothing re-applies it | `components/campaigns/CreateCampaignWizard.tsx` |

### Phase 6 (Google/Meta OAuth, S7) — 4

| Test file | Test | Missing source |
|---|---|---|
| `lib/google-ads/reauthenticate.test.ts` | the start route accepts chooseAccount only as a boolean and records it, without a state or nonce | `app/api/workspaces/[id]/connections/google/start/route.ts` |
| `lib/meta-ads/oauth-scopes-alignment.test.ts` | THE START ROUTE sends and records the one list — no override anywhere | `app/api/workspaces/[id]/connections/meta/start/route.ts` |
| `lib/meta-ads/oauth-scopes-alignment.test.ts` | THE CALLBACK judges the grant against the same list, read from Meta, never assumed | `app/api/oauth/meta/callback/route.ts` |
| `lib/oauth/app-origin.test.ts` | (whole file — top-level read) | `app/api/oauth/meta/callback/route.ts` |

## C. Dropped or not carried over, with the reason

### Whole SaaS test files not in this app (33 of the SaaS's 248)

| SaaS test file | Why |
|---|---|
| `lib/auth/password-reset.test.ts`, `lib/db/repo/password-reset.test.ts` | **Dropped.** No password login or reset here (S13, Rule 2). |
| `lib/db/repo/team-access.test.ts`, `lib/team/invite-token.test.ts` | **Dropped.** No teams or invites; Shopify staff permissions decide access (S6). |
| `lib/workspace/create-once.test.ts` | **Dropped.** No "create a business"; install creates the one Workspace. Its replacement is the "concurrent first opens create one workspace" test in `lib/db/tenant-core.test.ts`. |
| `lib/oauth/state.test.ts` | **Deferred to Phase 6.** `lib/oauth/state.ts` is rewritten for S7 (shop + staff `sub` + launch ticket). |
| `lib/queue/{cron-auth,execute,fan-out,guard,retry,tenancy,worker}.test.ts` | **Deferred to Phase 4.** They test the worker, enqueue, guard and cron modules, which Phase 4 ports. |
| `components/**` (20 files) | **Deferred to Phases 5–9** (originally labelled Phase 5). The SaaS components are rebuilt with Polaris; their tests are ported or adapted with them. |

### Tests removed or changed inside ported files

| File | Change | Why |
|---|---|---|
| `lib/db/repo/shopify-connection.test.ts` | "`shopDomain` is NOT unique" **replaced by its inverse** ("`shopDomain` IS unique") | One store is exactly one installation (Rule 2). The SaaS let a workspace point at any store. |
| `lib/db/repo/shopify-connection.test.ts` | The 5 "disconnect" tests **re-pointed** at `destroyShopifyCredentials` (uninstall) and now also check the refresh token | There is no merchant disconnect; uninstalling is the disconnect (S4/S5). The assertions are kept. |
| `lib/db/repo/shopify-connection.test.ts`, `shopify-product-sync.test.ts` | Setup uses `storeExchangedTokens` + `encryptTokenSet` | Expiring offline tokens (S4) replace the single non-expiring token. |
| `lib/shopify/boundary.test.ts` | **13 dropped:** START validates the shop first; every workspace-scoped Shopify route auth-checks first; callback re-checks ownership; callback verifies Shopify's HMAC first; callback verifies our state; nonce claimed before exchange; shop bound to flow; exchange uses the stored shop; redirect URI byte-check; exchange failure shape (`lib/shopify/oauth.ts`); disconnect does not claim to uninstall; disconnect has no spend warning; disconnect cancels in-flight consents. **Plus** the panel test "DISCONNECT IS CONFIRMED FIRST". | The code-grant start/callback/disconnect routes and `lib/shopify/oauth.ts` do not exist (S4). The same properties are covered behaviourally by `lib/shopify-auth/*.test.ts` and `lib/db/tenant-core.test.ts`. |
| `lib/shopify/boundary.test.ts` | **Re-pointed, not dropped:** the app-secret reader (now `app-config.ts` plus the webhook route's HMAC key); logging (now also `lib/shopify-auth/`); the route logging test (now the webhook route); the token-wrapper callers (`encryptTokenSet`: credentials + install); the token endpoint through `shopAdminUrl`; ids not trusted from the request (webhook route, webhooks, install); audit details carry no secret (webhooks, install, credentials); the token-endpoint failure carries only kind and status; the repository tenant filter (one documented ids-only fan-out exception for the Phase 4 refresh keeper); the transport meters before the credential (the marker is now `sendAdminRequest(ctx`). **New:** the webhook handler's first statement is the HMAC check; `app/uninstalled` destroys credentials after marking the install. | Same properties, new files. |
| `lib/assistant/context.test.ts` | "a page path naming ANOTHER workspace is refused" → "a path outside the app, or one merely sharing its prefix (`/apps`, `/app-2`), is refused" | Pages live under `/app` with no workspace id (S3), so a path cannot name another workspace. |
| `lib/assistant/resolve-context.test.ts` | "a page path in another workspace refuses the request" → "a page path outside the app refuses the request" | Same reason (S3). |
| 19 test files | Page-path fixtures `/workspaces/{id}/…` → `/app/…`; `app-origin` expected URL updated | S3 URL shape. |

---

## Phase 4 addendum (2026-12-04)

Run: same command, after Phase 4. **3,437 tests, 3,231 pass, 206 fail. Every failure is accounted for:**

| | Phase 3 | Phase 4 |
|---|---|---|
| Fail in the SaaS too (Windows `\` paths / CRLF) | 23 | **34** (+11, see below) |
| Read source a later phase ports | 178 | **172** |
| — Phase 4 (worker, handlers) | 7 | **0** |
| — Phases 5–9 (routes, pages, components; originally labelled Phase 5) | 166 | **167** (`meta-ads/launch-safety` moved here: its handler now exists, and it next reads Phase 5 routes) |
| — Phase 6 (OAuth) | 4 | 4 |
| — needs a decision (`ADPILOT_SAAS_BUILD_SPEC.md`) | 1 | 1 |
| Anything else | 0 | **0** |

- **The 6 Phase 4 deferrals now pass** (`image-grounding`, `launch-retry`, `google-ads/launch-safety`
  "builds no request", `asset-compatibility` "asset refusal is terminal", `retention` ×2).
- **+11 Windows-baseline:** `lib/queue/tenancy.test.ts` became runnable in Phase 4. Exactly the same 11 tests fail
  in the SaaS's own run on this machine (one enqueue door, bullmq/ioredis imports, envelope import, handler token
  boundary, metered Google transport, cron counts, cron bearer check, shared BullMQ prefix, colon-free queue names,
  bounded finished jobs). **Because they guard Phase 4 properties, they were also run on a scratchpad copy with LF
  line endings and `/` paths: all 29 tenancy tests pass there.**
- **Queue tests adapted in Phase 4** (in addition to the `workspace.hard_delete` → `shop.redact` rename in
  `claims`, `payload`, `retry`, `keys`):
  - `guard.test.ts` rewritten for the installation guard (uninstalled/reinstalled/25-day backstop; the window is
    read from the stored row, not the payload). The 3 SaaS ownership tests (`owner_changed`, current owner, cron
    skips ownership) became one test: the staff id is provenance only.
  - `execute.test.ts`: "a job queued by a user who lost the workspace is refused" → "a job for a store that has
    since uninstalled is refused" + "a different staff member's job still runs".
  - `retention.test.ts`: the `workspaces (soft-deleted)` 7-day row → `workspaces (uninstalled)` 25 days; the
    OAuth-flow (Phase 6) and password-reset (not ported) sweep expectations removed.
  - `tenancy.test.ts`: "every cron route is in proxy.ts's PUBLIC_PATHS" → "the proxy cannot intercept a cron route"
    (this app's proxy only sets the CSP and never redirects or answers); the cron reads `listInstalledWorkspaceIds`.
- **New tests:** `lib/queue/heartbeat.test.ts` (5), and 5 in `lib/db/tenant-core.test.ts` (queued `shop/redact`
  + duplicate delivery, inline fallback when the queue is down, the `shop.redact` handler end to end with the
  guard, the backstop enumeration, the refresh-token keeper handler's success / transient / terminal paths).

## After Phase 4: the three Phase 3 decisions carried out (2026-12-04, user approval)

- **`npm run db:sync-indexes` run.**
  - `db:verify` resolved `adpilot_shopify`. The script confirmed the live connection on `adpilot_shopify`
    before its first operation.
  - Indexes were synced on all 42 collections there. Only index definitions changed; no document was written.
  - **The SaaS database (`adpilot_saas`) was never opened, and nothing in `../adpilot-saas` was changed.**
- **`ADPILOT_SAAS_BUILD_SPEC.md` copied into the repo root** as a reference.
  - It is byte-identical to the SaaS copy (`cmp`).
  - It was scanned before copying: no secrets, credentials, emails or credentialed URLs.
  - **The test that read it was dropped**: `lib/db/repo/assistant-stream.test.ts`, "POLICY BASIS (spec §3.5)".
    Its code-only assertion (the two non-persisted live reads) is kept as a small test of its own.
- **Source-scanning tests made path- and line-ending-agnostic.**
  - New helper `lib/testing/source-scan.ts`: `repoRel(root, full)` gives `/` paths and `readSourceText(path)`
    gives LF text.
  - 14 test files now use it instead of `path.slice(ROOT.length + 1)` / `relative(...)` / `readFileSync(..., "utf8")`.
    No assertion was changed (each file was diffed against the SaaS original).
  - **Found while doing this:** two Meta tests (`asset-compatibility` "MISSING OAUTH PERMISSION",
    `oauth-scopes-alignment` "THE OLD GRANT") were **date time-bombs**, not Windows issues. Their fixture token
    expired on 2026-11-23 and they used the real clock. They now pass a fixed `now` (2026-09-24, the fixture's own
    moment). The same tests fail in the SaaS for the same reason.
  - **Not fixed, needs a decision:** `google-ads/launch-safety` "the launch path logs NOTHING" contradicts
    `google-ads/launch-retry` "the worker logs which refusal or platform stage stopped a launch, as codes only".
    The handler logs codes only, and the later test was written for that. This fails on every OS, in the SaaS
    too. The logging was left as is.
- **Verified (actually run):**
  - `typecheck` ✔, `lint` ✔.
  - **Tests: 3,438 run, 3,257 pass, 181 fail.**
    - 180 read routes, pages or components that Phases 5 and 6 port. That includes 8 of the former
      Windows-baseline tests, which now get past the path problem and stop at a later-phase file.
    - 1 is the launch-safety / launch-retry contradiction.
    - **0 fail because of Windows paths, CRLF or the clock**: the 34 Windows-baseline failures are down to the
      9 just described, and 25 now pass.

## Phase 5 addendum (2026-12-04): store catalogue and store knowledge

**Tests re-pointed to the ported paths (the assertions keep their meaning):**

- `lib/shopify/boundary.test.ts`
  - The sync route is now `app/api/shopify/sync/route.ts` and the products route is `app/api/shopify/products/route.ts`.
  - "both sync verbs authorize before they read anything": the helper is now `requireWorkspace(request)` (session,
    then workspace), and it must appear in both verbs before the first read.
  - The panel tests now read `components/settings/ShopifyProductsPanel.tsx` (the Polaris rebuild). The status,
    polling and disable-while-syncing assertions are unchanged.
  - "the panel calls only the existing Shopify routes": now `["sync"]`, because S4 removed start and disconnect.
  - "THE SHOPIFY UI IS EXACTLY THE … FILES": the filter also matches `/api/shopify`, and the expected list names the
    new panel. It still fails until Phase 8 ports `components/campaigns/ad/*`.
- `lib/store/boundary.test.ts`
  - The routes are now `app/api/store/**`, and the panel URL must start with `/api/store`.
  - **Authorization:** each store route must call `requireWorkspace(request)` as the first statement of its handler.
    That replaces the old check that `currentUserId()` came before `assertWorkspaceAccess()`.
  - **Crawl URL:** it must come from `storeWebsiteUrl(workspace)` (S8), not `workspace.websiteUrl`.
  - The business-kind write is now `updateWorkspaceBusinessKind(` (it replaces `updateWorkspaceForOwner`; there is no
    owner, S3).
  - The settings page allowed to read the business type is now `app/app/settings/page.tsx`.
- `lib/google-merchant/detection.test.ts`: "the settings page never runs detection" now reads `app/app/settings/page.tsx`.
- `lib/queue/worker-health.test.ts`: Shopify is removed from "ask in a modal before disconnecting". There is no
  disconnect, because uninstalling is the disconnect (S4/S5). Google and Meta stay in the test (Phase 6).
- `lib/db/tenant-core.test.ts` "first open installs": the install now also audits `connection.sync_requested`
  (refused in the test, which has no Redis).
- `lib/queue/guard.test.ts`: `shopify.product_refresh` is added to "an UNINSTALLED store refuses every ordinary job type".

**New tests:**

- `lib/db/phase5-products.test.ts` (19 tests, in-memory mongod, fake Shopify):
  - **First import:** it is queued once per install, reopening the app is a duplicate, a down queue is audited once,
    and nothing is queued once any outcome is stored.
  - **Settings view:** it tracks the first-import run.
  - **Webhook refresh (`refreshOneProduct`):** it keeps the row's `_id` and does not rewrite `syncBatchId`. A product
    Shopify no longer has is removed. Unusable or mismatched nodes are skipped. A bad GID is refused before any
    request. A reply missing the `product` key is a failure, not a deletion.
  - **The race:** a product refreshed by a webhook during a sync survives that sync's cleanup.
    - Mutation-checked: removing the run-start argument makes this test fail.
    - A row refreshed before the run started is still cleaned up.
  - **Webhooks:**
    - `products/update` queues one job per event id. With no queue, `products/create` refreshes inline.
    - `products/delete` removes only that shop's row.
    - A forged HMAC gets 401 and changes nothing. An unknown or uninstalled shop, or an unreadable body, is a 200
      no-op.
  - **Pure helpers and the payload parser.**
  - **The full-sync lock** (added after the live run found concurrent syncs deleting each other's rows):
    - five concurrent claims yield exactly one winner, and a stale lock is free again;
    - a second sync gets `claim_held` (retried, not terminal) and touches nothing.

**Phase 5 count:** 3,497 tests run, 3,327 pass, 170 fail.

- The 170 are 145 individual tests plus 25 file-level entries that only wrap them.
- **All 145 read a route, page or component that Phases 6–9 port:**
  - Phase 6: 21, plus 5 scans that find no Google or Meta route yet.
  - Phase 7: 75.
  - Phase 8: 36, plus "THE SHOPIFY UI IS EXACTLY THE … FILES".
  - Phase 9: 7.
- **0 fail on Phase 5 code.**

## Phase 6 addendum (2026-12-07)

- New: `lib/db/phase6-oauth.test.ts` (19 tests, in-memory mongod; no Google, Meta or Shopify contacted). It covers
  the signed state's shop binding, the 60-second single-use launch ticket, the hashed nonce cookie, every refusal of
  the callback gate in its order, and the callback-outcome banner.
- The Phase 6 deferrals above (`reauthenticate`, `oauth-scopes-alignment`, `app-origin`) and the 21 + 5 Phase 6
  scans now find their sources and pass.

**Phase 6 count:** 3,519 tests run, 3,386 pass, 133 fail.

- Every failure reads a route, page or component that Phases 7–9 port: `components/campaigns/**`,
  `app/api/workspaces/[id]/{pipelines,campaigns,meta-pipelines,meta-campaigns,assistant}/**`, the SaaS dashboard
  pages under `app/(dashboard)/**`, `components/assistant/**`, `components/ui/{InfoTip,AskAssistantButton}.tsx`.
- **0 fail on Phase 0–6 code.**

## Phase 7 addendum (2026-12-07)

- Every test that read a SaaS Google-flow path was re-pointed to `app/api/...` / `app/app/...`; assertions on SaaS-only
  markup or auth calls were adapted to the Polaris / `requireWorkspace` equivalent with a `// Phase 7:` comment. No
  assertion was deleted. Highlights:
  - `launch-safety`: the per-route auth loop accepts `requireWorkspace(request)` (it verifies the session, then calls
    `assertWorkspaceAccess` — the same single chain).
  - `team-attribution`: the Google launch/relaunch/control routes now assert `auth.session.staffUserId` as the actor
    and no `ownerId`.
  - `fix-suggestions`: the order check now runs inside the POST handler (stricter than the SaaS, whose check passed on
    the import line).
  - `glossary`: InfoTip → `components/polaris/GlossaryTip.tsx`; the wired-in scan looks for `<GlossaryTip term=`.
  - `store/boundary`, `creative/boundary`: directory walks re-pointed to `app/api/pipelines` / `app/api`.
  - `phase6-oauth`: `liveHref` now returns the wizard and build pages; a Phase 8 Meta page is still null.
- Ported SaaS component tests: `create-wizard`, `ad-preview-url`, `keywords/helpers`, `negatives-collapse`,
  `adcopy/ad-copy-ui`, `launch-review-modal`, `campaign-filter`, `launched-rows`, `stack-tables` (Polaris tables; the
  globals.css and MetaStatsSections parts dropped/deferred), `campaign-detail-page` (Google parts). New:
  `lib/google-ads/local-crop-focus.test.ts` (7, fake fetch).

**Phase 7 count:** 3,730 tests run, 3,665 pass, 65 fail.

- All but one read a Phase 8 Meta source or a Phase 9 assistant source.
- The one other is the inherited SaaS contradiction "A CLEARED CAMPAIGN IS LAUNCHABLE" (`launch-review-modal.test.ts`):
  the SaaS code fails it too. Not changed.
- **0 fail on Phase 0–7 code otherwise.**

## Phase 8 addendum (2026-12-09)

- Every test reading a SaaS Meta path (`meta-pipelines/**`, `meta-campaigns/**`, `creative-assets/**`, the Meta
  dashboard pages) was re-pointed; auth-order checks now require `requireWorkspace(request)` before the first row or
  body read (`// Phase 8:` comments). No assertion was deleted.
- Ported SaaS component tests: `meta/meta-flow-ux` (new), `ad/{ad-format-ux,ad-policy-ux,product-media-ux}`,
  `adimages/{ad-images-ui,bulk-photos}`; `stack-tables` regained `MetaStatsSections`.
- Lead fixes: `ad-images-wiring` reads through `readSourceText` (CRLF) and refuses only VALUE imports of the models
  (D16); `phase6-oauth` expects Meta pages live and the Phase 9 assistant page not.

**Phase 8 count:** 4,039 tests run, 4,033 pass, 6 fail.

- Five read Phase 9 assistant sources (`app/api/workspaces/[id]/assistant/**`, `components/assistant`,
  `components/ui/AskAssistantButton.tsx`).
- One is the inherited SaaS contradiction "A CLEARED CAMPAIGN IS LAUNCHABLE" (unchanged).
- **0 fail on Phase 0–8 code otherwise.**

## Phase 9 addendum (2026-12-09)

- Re-pointed to `app/api/assistant/**` / `components/assistant/**`: `lib/assistant/{context,suggest}.test.ts`,
  `lib/assistant/actions/flow.test.ts` (the auth test now requires `requireWorkspace(request)` as the first await and the
  early return as the first statement — stricter than the SaaS check, which skipped over `ctx.params`).
- Ported: `lib/assistant/page/snapshot.test.ts` (capture root `s-page`; snapshot captured at the press and sent only while
  the toggle is on; hand-off taken once; the server still scrubs it and never stores it) and
  `components/ui/ask-assistant.test.ts`.
- `lib/google-ads/refusal-codes.test.ts` "Ask the assistant closes the dialog it sits in": now asserts the button saves
  the hand-off and navigates, never closes a modal itself, and that `useAdminModal`'s unmount cleanup hides a modal that
  is still showing exactly once.

**Phase 9 count:** 4,053 tests run, 4,052 pass, 1 fail.

- The one failure is the inherited SaaS contradiction "A CLEARED CAMPAIGN IS LAUNCHABLE" (`launch-review-modal.test.ts`).
- **0 other failures: every test deferred from Phases 3–8 now finds its source and passes.**
