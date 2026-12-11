"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { useRouter } from "next/navigation";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { useToast } from "@/components/polaris/useToast";
import { StoredImage } from "@/components/campaigns/adimages/StoredImage";
import { PREVIEW_PLACEMENTS } from "@/lib/meta-ads/ad-preview";
import type { AdPreview, PreviewCard } from "@/lib/meta-ads/ad-preview";
import type { AdState } from "@/lib/meta-ads/ad-state";
import {
  launchReadiness,
  withMetaCheck,
  withServerRefusal,
  type LaunchReview,
  type MetaLaunchCheck,
} from "@/lib/meta-ads/launch-review";
import type { ReadinessFinding } from "@/lib/meta-ads/launch-readiness";
import type { MetaLaunchState } from "@/lib/meta-ads/launch-state";
import {
  MetaLaunchReviewModal,
  type LaunchConnectionView,
  type LaunchImagesView,
  type LaunchPolicyView,
} from "./MetaLaunchReviewModal";

/** How long a launch is polled for before the screen stops asking and says so. */
export const LAUNCH_POLL_INTERVAL_MS = 3_000;
export const LAUNCH_POLL_MAX_ATTEMPTS = 100;

type LaunchView = Pick<MetaLaunchState, "state" | "failureCode" | "failureMessage" | "created" | "failedStep">;

// ─────────────────────────────────────────────────────────────────────────────
// WHAT THE AD WILL LOOK LIKE, AND THE ONE BUTTON THAT SENDS IT.
//
// ── THE PREVIEW COSTS NOTHING; THE CHECK COSTS ONE READ ──
//
// Everything drawn here came with the page, from stored state. The pre-launch
// CHECK is a metered validate-only call to Meta, so it is a press — never a page
// load (§3.6.5). Launching is a second, separate press.
//
// ── THIS COMPONENT DECIDES NOTHING ──
//
// Whether the ad may be previewed, what each card shows, and whether the launch
// is allowed are all the server's answers. It renders them.
//
// ── Phase 8 port (Polaris) ──
// Rebuilt from ../adpilot-saas/components/campaigns/preview/AdPreviewWorkspace.tsx. Props
// (minus `workspaceId`, S3), state, the poll, the check, the launch, the toast tracker and
// copy are the SaaS's. Changed only where the conversion forces it:
//   · the launch API is `/api/meta-pipelines/{id}/launch` (+ `/status`), and the tracker's
//     link is `/app/meta-pipelines/{id}`;
//   · THE MOCKUPS ARE A POLARIS LAYOUT (CLAUDE.md §9, no custom drawing): `s-box` +
//     `StoredImage`/`s-image` + `s-text` + `s-badge` + `s-avatar`, showing the same fields
//     and the same labels. The SaaS's overlays (text on a gradient over the picture, the
//     card number in a corner) become rows above/below the picture; the carousel's
//     scroll-snap strip is an `s-scroll-box` (`snapType="mandatory"`) of fixed-width cards;
//   · the placement selector's buttons → `s-press-button`; Card/Alert → s-section /
//     ProblemBanner; RocketIcon → `icon="rocket"`;
//   · the launch poll's interval body is a `useEffectEvent` (same 3 s interval, same
//     100-attempt bound, same stop conditions).
// ─────────────────────────────────────────────────────────────────────────────

type LaunchCheck = MetaLaunchCheck;

export function AdPreviewWorkspace({
  metaPipelineId,
  preview,
  review,
  adState,
  images,
  policy,
  connection,
  initialLaunch,
}: {
  metaPipelineId: string;
  preview: AdPreview;
  /** Blockers and warnings from STORED state — `buildLaunchReview`. */
  review: LaunchReview;
  /** What will be created, section by section — the Review step's own model. */
  adState: AdState;
  images: LaunchImagesView;
  policy: LaunchPolicyView;
  connection: LaunchConnectionView;
  /** The launch state at page load — `loadMetaLaunchState`, the server's rows. */
  initialLaunch: LaunchView;
}) {
  const router = useRouter();
  const toast = useToast();
  const base = `/api/meta-pipelines/${metaPipelineId}/launch`;

  const [placement, setPlacement] = useState(PREVIEW_PLACEMENTS[0].value);
  const [check, setCheck] = useState<LaunchCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // THE REAL LAUNCH STATE, from the server — never "the request was accepted".
  const [launchView, setLaunchView] = useState<LaunchView>(initialLaunch);
  const [pollStopped, setPollStopped] = useState(false);
  const [workerStalled, setWorkerStalled] = useState(
    () => (initialLaunch as { workerStalled?: boolean }).workerStalled === true,
  );
  const launched = launchView.state === "launched";

  const [reviewing, setReviewing] = useState(false);
  // The POST's own blockers, when a press came back 409 — see `withServerRefusal`.
  const [refused, setRefused] = useState<ReadinessFinding[] | null>(null);

  // THE ONE READINESS ANSWER: the server's stored-state result, Meta's answer
  // once it has spoken, and the POST's refusal if it gave one. The Launch
  // button reads `canLaunch` and nothing else.
  const merged = withServerRefusal(withMetaCheck(review, check), refused);
  const readiness = launchReadiness({ review: merged, check, launch: launchView.state });

  const active = PREVIEW_PLACEMENTS.find((entry) => entry.value === placement)!;

  async function runCheck() {
    setChecking(true);
    setError(null);
    try {
      const res = await fetch(base);
      const payload = (await res.json().catch(() => null)) as LaunchCheck | null;
      if (!payload) {
        setError("That check could not be run. Nothing has been created.");
        return;
      }
      setCheck(payload);
    } catch {
      setError("That check could not be run. Nothing has been created.");
    } finally {
      setChecking(false);
    }
  }

  async function launch() {
    setLaunching(true);
    setError(null);
    try {
      const res = await fetch(base, { method: "POST" });
      const payload = (await res.json().catch(() => null)) as
        | { error?: string; blockers?: ReadinessFinding[]; code?: string }
        | null;
      if (!res.ok && payload?.code === "already_launching") {
        // ANOTHER PRESS IS ALREADY RUNNING. Not an error: show it and follow it.
        setLaunchView({ state: "launching", failureCode: null, failureMessage: null, created: launchView.created, failedStep: null });
        return;
      }
      if (!res.ok) {
        // THE GATE REFUSED: its blockers become the modal's, with their Fixes,
        // and Launch disables — the screen never keeps saying Ready over a 409.
        if (payload?.blockers && payload.blockers.length > 0) {
          setRefused(payload.blockers);
        } else {
          setError(payload?.error ?? "The launch could not be started. Nothing was created.");
        }
        return;
      }
      // ACCEPTED, NOT LAUNCHED. The screen now shows Launching… and polls for
      // the real outcome.
      setLaunchView({ state: "launching", failureCode: null, failureMessage: null, created: launchView.created, failedStep: null });
      setPollStopped(false);
      // KEEP WATCHING AFTER YOU LEAVE. A launch can take a minute and people move on;
      // the shell-level tracker keeps asking the same free status route and says how
      // it ended wherever you are by then.
      toast.track({
        id: `launch:${metaPipelineId}`,
        intervalMs: 4_000,
        maxMs: 10 * 60_000,
        check: async () => {
          const status = await fetch(`${base}/status`).catch(() => null);
          const body = status?.ok ? ((await status.json().catch(() => null)) as { launch?: LaunchView } | null) : null;
          const state = body?.launch?.state;
          const href = `/app/meta-pipelines/${metaPipelineId}`;
          if (state === "launched") {
            return { state: "done", toast: { tone: "success", title: "Campaign launched (paused)", message: "Nothing spends until you resume it in Meta.", href } };
          }
          if (state && state !== "launching") {
            return { state: "done", toast: { tone: "danger", title: "The launch did not finish", message: body?.launch?.failureMessage ?? "Open the campaign for details.", href } };
          }
          return { state: "pending" };
        },
      });
      router.refresh();
    } catch {
      setError("The launch could not be started. Nothing was created.");
    } finally {
      setLaunching(false);
    }
  }

  /** One read of the free status route while a launch is in flight. */
  const pollLaunch = useEffectEvent(async (stop: () => void) => {
    const res = await fetch(`${base}/status`).catch(() => null);
    const payload = res?.ok
      ? ((await res.json().catch(() => null)) as { launch?: LaunchView & { workerStalled?: boolean } } | null)
      : null;
    setWorkerStalled(payload?.launch?.state === "launching" && payload.launch.workerStalled === true);
    if (payload?.launch && payload.launch.state === "launching") {
      // Still going: refresh which steps exist so the progress view moves.
      setLaunchView((current) =>
        current.created.length === payload.launch!.created.length ? current : payload.launch!,
      );
    }
    if (payload?.launch && payload.launch.state !== "launching") {
      stop();
      setLaunchView(payload.launch);
      router.refresh();
    }
  });

  // WHILE LAUNCHING, ASK THE SERVER WHERE IT IS — stored rows only, no spend —
  // until the launch reaches an outcome. Bounded, and cleared on unmount.
  useEffect(() => {
    if (launchView.state !== "launching") return;
    let attempts = 0;
    const timer = setInterval(() => {
      attempts += 1;
      if (attempts > LAUNCH_POLL_MAX_ATTEMPTS) {
        clearInterval(timer);
        setPollStopped(true);
        return;
      }
      void pollLaunch(() => clearInterval(timer));
    }, LAUNCH_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [launchView.state]);

  return (
    <s-stack gap="large">
      {error ? <ProblemBanner tone="critical" message={error} onDismiss={() => setError(null)} /> : null}

      {/* ── 1. THE AD ITSELF, FIRST ────────────────────────────────────────── */}
      <s-section>
        <s-stack gap="base" alignItems="center">
          <s-box inlineSize="100%" maxInlineSize="360px">
            {active.vertical ? (
              <VerticalMockup preview={preview} placement={active.value} />
            ) : (
              <FeedMockup preview={preview} placement={active.value} ratio={active.ratio} />
            )}
          </s-box>

          {/* ── 2. THE PLACEMENT / RATIO SELECTOR ───────────────────────── */}
          {/* TWO COLUMNS, NOT ONE ROW. Four labels such as "Instagram Feed 4:5" share one
              unbroken line each inside a button, and a quarter of 420px cannot hold them: they ran
              into each other. Stories and Reels are both 9:16, so the label cannot be shortened to
              the ratio; each button gets half the width instead. */}
          <s-box inlineSize="100%" maxInlineSize="420px">
            <s-grid gridTemplateColumns="repeat(2, minmax(0, 1fr))" gap="small-100">
              {PREVIEW_PLACEMENTS.map((entry) => (
                <s-press-button
                  key={entry.value}
                  pressed={entry.value === placement}
                  onClick={() => setPlacement(entry.value)}
                  inlineSize="fill"
                >
                  {entry.label} {entry.ratio}
                </s-press-button>
              ))}
            </s-grid>
          </s-box>

          {/* A STAND-IN IS LABELLED, never drawn as though it were the real
              asset for that shape — an unlabelled substitution is how somebody
              launches believing they have artwork they do not have. */}
          {preview.substituted.length > 0 ? (
            <s-text color="subdued">
              No picture made for {preview.substituted.join(", ")} — another shape is standing
              in here. Meta will still run the ad; it will be cropped to fit.
            </s-text>
          ) : null}
        </s-stack>
      </s-section>

      {/* ── 3. THE FINAL STEP: READINESS, AND THE REVIEW THAT LAUNCHES ─────
          The full review — what will be created, what blocks, what is worth
          knowing — is the modal. This card says where things stand and opens it. */}
      <s-section heading="Check and launch">
        <s-stack gap="small-200">
          <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="base" alignItems="center">
            <s-paragraph>
              Review exactly what will be created on Meta, validate it, then launch. Everything is
              created paused.
            </s-paragraph>
            <s-badge tone={badgeTone(readiness.tone)}>{readiness.label}</s-badge>
          </s-grid>
          {readiness.state === "launched" || readiness.state === "launching" ? null : (
            <s-text color="subdued">
              {merged.blockers.length} blocking · {merged.warnings.length} warning
              {merged.warnings.length === 1 ? "" : "s"}
            </s-text>
          )}
          <s-paragraph>{readiness.explanation}</s-paragraph>
          <s-box>
            <s-button variant="primary" icon="rocket" onClick={() => setReviewing(true)}>
              {launched ? "View what was launched" : "Launch campaign"}
            </s-button>
          </s-box>
        </s-stack>
      </s-section>

      <MetaLaunchReviewModal
        open={reviewing}
        onClose={() => setReviewing(false)}
        metaPipelineId={metaPipelineId}
        review={merged}
        readiness={readiness}
        launch={launchView}
        pollStopped={pollStopped}
        workerStalled={workerStalled}
        adState={adState}
        images={images}
        policy={policy}
        connection={connection}
        // The same mockup the page shows, at the placement the merchant picked.
        preview={
          active.vertical ? (
            <VerticalMockup preview={preview} placement={active.value} />
          ) : (
            <FeedMockup preview={preview} placement={active.value} ratio={active.ratio} />
          )
        }
        checking={checking}
        launching={launching}
        error={error}
        onValidate={() => void runCheck()}
        onLaunch={() => void launch()}
      />
    </s-stack>
  );
}

/** The SaaS badge tones, in Polaris's words ("danger" → critical, "outline" → neutral). */
function badgeTone(tone: string): "neutral" | "info" | "success" | "warning" | "critical" {
  switch (tone) {
    case "success":
      return "success";
    case "warning":
      return "warning";
    case "danger":
      return "critical";
    case "info":
      return "info";
    default:
      return "neutral";
  }
}

// ── the mockups ─────────────────────────────────────────────────────────────

/** The page's identity row: an initial, the Page's name, and "Sponsored". */
function PageIdentity({ preview }: { preview: AdPreview }) {
  return (
    <s-grid gridTemplateColumns="auto minmax(0, 1fr)" gap="small-200" alignItems="center">
      <s-avatar initials={(preview.pageName ?? "P").charAt(0).toUpperCase()} alt="" size="small" />
      <s-stack gap="none">
        <s-text type="strong">{preview.pageName ?? "Your Page"}</s-text>
        <s-text color="subdued">Sponsored</s-text>
      </s-stack>
    </s-grid>
  );
}

function FeedMockup({
  preview,
  placement,
  ratio,
}: {
  preview: AdPreview;
  placement: string;
  ratio: string;
}) {
  const card = preview.cards[0];
  const image = card?.images[placement];

  return (
    <s-box border="base" borderRadius="large" overflow="hidden" background="base">
      <s-box padding="small-200">
        <PageIdentity preview={preview} />
      </s-box>

      {preview.primaryText ? (
        <s-box paddingInline="small-200" paddingBlockEnd="small-200">
          <s-text>{preview.primaryText}</s-text>
        </s-box>
      ) : null}

      {preview.isCarousel && preview.cards.length > 0 ? (
        <CarouselStrip cards={preview.cards} placement={placement} cta={preview.callToAction} />
      ) : (
        <>
          <Picture
            url={image?.url ?? null}
            ratio={ratio}
            productPhoto={image?.productPhoto ?? false}
          />
          <s-box padding="small-200" background="subdued">
            <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="small-200" alignItems="center">
              <s-stack gap="none">
                <s-text color="subdued">{hostOf(preview.linkUrl)}</s-text>
                <s-text type="strong">{preview.headline || "No headline"}</s-text>
                {preview.description ? <s-text color="subdued">{preview.description}</s-text> : null}
              </s-stack>
              <s-badge>{ctaLabel(preview.callToAction)}</s-badge>
            </s-grid>
          </s-box>
        </>
      )}
    </s-box>
  );
}

/**
 * THE CAROUSEL, HORIZONTALLY SWIPEABLE.
 *
 * A snapping scroll box rather than a carousel library: it is one element, it works with
 * a trackpad, a touch drag and a keyboard, and it is what the swipe actually is on a
 * phone. The cards are the ad's own, in the order Meta will show them.
 */
function CarouselStrip({
  cards,
  placement,
  cta,
}: {
  cards: PreviewCard[];
  placement: string;
  cta: string;
}) {
  return (
    <s-stack gap="small-200">
      <s-scroll-box snapType="mandatory" paddingInline="small-200" accessibilityLabel="Carousel cards">
        <s-grid gridTemplateColumns={`repeat(${cards.length}, 168px)`} gap="small-200">
          {cards.map((card, index) => {
            const image = card.images[placement];
            return (
              <s-box
                key={`${card.productRef ?? "card"}:${index}`}
                inlineSize="168px"
                border="base"
                borderRadius="base"
                overflow="hidden"
                background="subdued"
              >
                <Picture url={image?.url ?? null} ratio="1:1" productPhoto={image?.productPhoto ?? false} />
                <s-box padding="small-200">
                  <s-stack gap="small-100">
                    <s-text color="subdued">
                      {index + 1}/{cards.length}
                    </s-text>
                    <s-text type="strong">{card.headline || "No headline"}</s-text>
                    {card.description ? <s-text color="subdued">{card.description}</s-text> : null}
                    <s-box>
                      <s-badge>{ctaLabel(cta)}</s-badge>
                    </s-box>
                  </s-stack>
                </s-box>
              </s-box>
            );
          })}
        </s-grid>
      </s-scroll-box>
      <s-box paddingInline="small-200" paddingBlockEnd="small-200">
        <s-text color="subdued">Swipe to see all {cards.length} products →</s-text>
      </s-box>
    </s-stack>
  );
}

function VerticalMockup({ preview, placement }: { preview: AdPreview; placement: string }) {
  const card = preview.cards[0];
  const image = card?.images[placement];

  return (
    <s-box border="base" borderRadius="large" overflow="hidden" background="base" maxInlineSize="260px">
      <s-box padding="small-200">
        <PageIdentity preview={preview} />
      </s-box>
      {image?.url ? (
        <StoredImage src={image.url} alt="" aspectRatio="9/16" />
      ) : (
        <s-box padding="large" background="strong">
          <s-text color="subdued">No 9:16 picture yet — this is the shape Stories and Reels run at.</s-text>
        </s-box>
      )}
      <s-box padding="small-200">
        <s-stack gap="small-200">
          {preview.primaryText ? <s-text>{preview.primaryText}</s-text> : null}
          <s-badge>{ctaLabel(preview.callToAction)}</s-badge>
        </s-stack>
      </s-box>
    </s-box>
  );
}

function Picture({
  url,
  ratio,
  productPhoto,
}: {
  url: string | null;
  ratio: string;
  productPhoto: boolean;
}) {
  const aspectRatio = ratio.replace(":", "/") as `${number}/${number}`;
  return (
    <s-box background="strong">
      {url ? (
        <s-stack gap="none">
          <StoredImage src={url} alt="" aspectRatio={aspectRatio} />
          {productPhoto ? (
            <s-box padding="small-100">
              <s-badge icon="check">Product photo</s-badge>
            </s-box>
          ) : null}
        </s-stack>
      ) : (
        <s-box padding="large">
          <s-text color="subdued">No picture</s-text>
        </s-box>
      )}
    </s-box>
  );
}

/** The merchant's own vocabulary for the button, from the shared list. */
const CTA_LABELS: Record<string, string> = {
  SHOP_NOW: "Shop Now",
  LEARN_MORE: "Learn More",
  CONTACT_US: "Contact Us",
  BOOK_NOW: "Book Now",
  GET_QUOTE: "Get Quote",
  DOWNLOAD: "Download",
  SIGN_UP: "Sign Up",
};

function ctaLabel(value: string): string {
  return (
    CTA_LABELS[value] ??
    value
      .toLowerCase()
      .split("_")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ")
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "").toUpperCase();
  } catch {
    return "";
  }
}
