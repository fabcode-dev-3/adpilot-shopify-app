import { ErrorPanel } from "@/components/polaris/ErrorPanel";

// A page address that does not exist (a mistyped or outdated link, or a bookmark to something
// that was removed). Not an error in the app, so there is no "Try again" and no reference —
// just a clear way back.
export default function NotFound() {
  return (
    <ErrorPanel
      pageHeading="Page not found"
      heading="We could not find that page"
      steps={[
        "Check the address, or use the navigation on the left of the admin.",
        "If you followed a link or a bookmark, it may be out of date: open AutoAds AI from the Shopify admin instead.",
        "Press Go to the dashboard to start again.",
      ]}
    >
      The page you asked for does not exist in AutoAds AI, or it has moved.
    </ErrorPanel>
  );
}
