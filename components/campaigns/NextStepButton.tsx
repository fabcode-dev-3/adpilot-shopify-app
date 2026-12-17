"use client";

// The Next-step button. A link to `#launch` on the page the merchant is already on does
// nothing inside the admin iframe: App Bridge treats `href` as a navigation to the same
// URL and never scrolls to the anchor. So a step whose href is a same-page anchor
// (`/app/...#id`, only ever used for the build page's own sections) scrolls to that
// element on click, with no `href`; every other step is an ordinary link to the screen
// that owns it. The choice depends on the href alone, so server and browser agree.
export function NextStepButton({ href, children }: { href: string; children: string }) {
  const at = href.indexOf("#");
  if (at === -1) {
    return (
      <s-button variant="primary" href={href} icon="arrow-right">
        {children}
      </s-button>
    );
  }
  const id = href.slice(at + 1);
  return (
    <s-button
      variant="primary"
      icon="arrow-right"
      onClick={() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" })}
    >
      {children}
    </s-button>
  );
}
