/**
 * Pure welcome-menu labels and choice parsing.
 *
 * The interactive loop lives in `extensions/index.ts`; this module contains
 * no pi imports and no I/O so the menu behavior can be tested without a UI.
 */

import { PROVIDER_KINDS, displayLabel } from "./providers.ts";
import type { InstanceKind } from "./types.ts";

export type WelcomeProvider = InstanceKind;

export const WELCOME_TITLE = "Welcome — choose a provider to set up";
export const WELCOME_SKIP = "Skip / close";
export const WELCOME_COMING_SOON = "More providers — coming soon";

export type WelcomeChoice =
  | { type: "provider"; provider: WelcomeProvider }
  | { type: "skip" }
  | { type: "coming-soon" }
  | { type: "close" }
  | { type: "invalid" };

/** A green tick means setup completed successfully in this welcome session. */
export function welcomeProviderLabel(provider: WelcomeProvider, done: boolean): string {
  const name = displayLabel(PROVIDER_KINDS[provider]);
  return done ? `✅ ${name} — done` : `${name} — not set up`;
}

/** Options are rebuilt after every setup so completed providers get a tick. */
export function welcomeMenuOptions(done: ReadonlySet<WelcomeProvider>): string[] {
  return [
    ...Object.values(PROVIDER_KINDS).map((descriptor) =>
      welcomeProviderLabel(descriptor.kind, done.has(descriptor.kind))),
    WELCOME_COMING_SOON,
    WELCOME_SKIP,
  ];
}

/** Map a selector result back to an action. `undefined` means the dialog closed. */
export function parseWelcomeChoice(choice: string | undefined): WelcomeChoice {
  if (choice === undefined) return { type: "close" };
  if (choice === WELCOME_SKIP) return { type: "skip" };
  if (choice === WELCOME_COMING_SOON) return { type: "coming-soon" };
  for (const descriptor of Object.values(PROVIDER_KINDS)) {
    if (choice === welcomeProviderLabel(descriptor.kind, true) ||
        choice === welcomeProviderLabel(descriptor.kind, false)) {
      return { type: "provider", provider: descriptor.kind };
    }
  }
  return { type: "invalid" };
}
