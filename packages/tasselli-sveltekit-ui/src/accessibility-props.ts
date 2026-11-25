// The props of `<AccessibilityPanel>`, apart from `props.ts`: they name types of the presentation package, which only the
// accessibility panel needs (an optional peer), so no other component's declarations may import it.
import type { AccessibilityOverrides, AccessibilityOwner, AccessibilityStorage, AccountPreferences } from '@fabricatorsltd/tasselli-sveltekit-presentation/accessibility';
import type { PreferencesApplier } from './preferences.js';

export interface AccessibilityPanelProps {
  /** The product's account store (the port of `/accessibility`). With `owner` the preferences are saved to the account; without them they stay on the device. */
  account?: AccountPreferences | undefined;
  /** The signed-in person. Account values are kept and read back for this owner only. Create a new panel (`{#key}`) when it changes. */
  owner?: AccessibilityOwner | undefined;
  /** Applies the preferences live: the started `AccessibilityApplier` of the page. Without one the panel only edits and stores. */
  applier?: PreferencesApplier | undefined;
  /** The device store. Default: `createAccessibilityStorage(localStorage)` where `localStorage` works. */
  storage?: AccessibilityStorage | undefined;
  /** The preferences the server rendered, shown until the account or the device answers. */
  initial?: AccessibilityOverrides | undefined;
  /** The debounce of an account save in milliseconds. Default 600. */
  delay?: number;
  /** Called with the preferences after every change the person made and after the first read. */
  onChange?: (overrides: AccessibilityOverrides) => void;
  /** Called when the account says the session ended: the product leaves the signed-in state. */
  onUnauthenticated?: () => void;
  /** The level of the group headings, 2 to 5. Default 2. */
  headingLevel?: 2 | 3 | 4 | 5;
  class?: string;
}
