import type { SAppNavAttributes } from "@shopify/app-bridge-types";

// @shopify/app-bridge-types 0.7.5 declares its elements on the GLOBAL `JSX` namespace,
// which React 19's types no longer read (they use `React.JSX`). This re-declares the one
// App Bridge element the app uses on `React.JSX`, with App Bridge's own attribute type.
// Types only: nothing here renders or styles anything.
declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "s-app-nav": SAppNavAttributes;
    }
  }
}
