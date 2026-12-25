/**
 * Pure welcome-menu labels and choice parsing.
 *
 * The interactive loop lives in `extensions/index.ts`; this module contains
 * no pi imports and no I/O so the menu behavior can be tested without a UI.
 */

export type WelcomeProvider = "llama-swap" | "radiance";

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
  const name = provider === "llama-swap" ? "llama-swap" : "Radiance";
  return done ? `✅ ${name} — done` : `${name} — not set up`;
}

/** Options are rebuilt after every setup so completed providers get a tick. */
export function welcomeMenuOptions(done: ReadonlySet<WelcomeProvider>): string[] {
  return [
    welcomeProviderLabel("llama-swap", done.has("llama-swap")),
    welcomeProviderLabel("radiance", done.has("radiance")),
    WELCOME_COMING_SOON,
    WELCOME_SKIP,
  ];
}

/** Map a selector result back to an action. `undefined` means the dialog closed. */
export function parseWelcomeChoice(choice: string | undefined): WelcomeChoice {
  if (choice === undefined) return { type: "close" };
  if (choice === WELCOME_SKIP) return { type: "skip" };
  if (choice === WELCOME_COMING_SOON) return { type: "coming-soon" };
  if (choice === welcomeProviderLabel("llama-swap", true) ||
      choice === welcomeProviderLabel("llama-swap", false)) {
    return { type: "provider", provider: "llama-swap" };
  }
  if (choice === welcomeProviderLabel("radiance", true) ||
      choice === welcomeProviderLabel("radiance", false)) {
    return { type: "provider", provider: "radiance" };
  }
  return { type: "invalid" };
}
