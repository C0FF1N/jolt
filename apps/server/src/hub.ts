import { Context } from "@/context";
import { BrowserMcpError } from "@/errors";
import type { ExtensionLink, ProfileId } from "@/transport/link";

/** Most browser profiles one session drives at once (sanity bound, not a design limit). */
export const MAX_PROFILES = 10;
const WANT_WINDOW_MS = 120_000;

/**
 * Every Chrome profile runs its own Jolt extension, and each can link to this one server. The hub
 * keeps one Context per profile (its own link, action queue and snapshot state), so different
 * profiles work in parallel while actions inside one profile stay strictly ordered.
 */
export class Hub {
  readonly activity: string[] = [];
  private readonly contexts = new Map<string, Context>();
  /** Links that have not said hello yet (or never will: extensions older than profiles). */
  private readonly pending = new Set<ExtensionLink>();
  /** Stand-in until the first browser links; it then becomes that profile, so a waiting call wakes. */
  private readonly first: Context;
  private lastAttached: Context | undefined;
  private lastWantedAt = 0;
  /** This session as the popup lists it, e.g. "my-project :9472 · K7QX". */
  identity = "";

  constructor(private readonly version = "") {
    this.first = this.make();
  }

  private make(failure?: BrowserMcpError): Context {
    const c = new Context(this.activity, failure);
    c.hub = this;
    c.identity = this.identity;
    c.serverVersion = this.version;
    c.tag = () => (this.contexts.size > 1 ? c.profile.name : "");
    return c;
  }

  setIdentity(identity: string): void {
    this.identity = identity;
    for (const c of [this.first, ...this.contexts.values()]) c.identity = identity;
  }

  /** Every profile that has linked this session, connected or not, in link order. */
  get profiles(): Context[] {
    return [...this.contexts.values()];
  }

  hasWs(): boolean {
    return this.profiles.some((c) => c.hasWs());
  }

  /** An AI call needed a tab (or a profile that is not linked) recently: lets the popup point at us. */
  get wantsTab(): boolean {
    return this.first.wantsTab || this.profiles.some((c) => c.wantsTab) || Date.now() - this.lastWantedAt < WANT_WINDOW_MS;
  }

  addPending(link: ExtensionLink): void {
    this.pending.add(link);
  }

  /**
   * Route a link to its profile's context; the same profile reconnecting replaces its old link.
   * Returns undefined (and closes the link) when MAX_PROFILES other profiles are all connected.
   */
  attach(link: ExtensionLink, profile: ProfileId | undefined): Context | undefined {
    this.pending.delete(link);
    const id = profile?.id ?? "default";
    let ctx = this.contexts.get(id);
    if (!ctx) {
      if (this.contexts.size >= MAX_PROFILES) {
        const stale = this.profiles.find((c) => !c.hasWs() && c !== this.first);
        if (stale) this.contexts.delete(stale.profile.id);
        else {
          link.close(new BrowserMcpError("BLOCKED", `At most ${MAX_PROFILES} browser profiles at once.`));
          return undefined;
        }
      }
      ctx = this.profiles.includes(this.first) ? this.make() : this.first;
      this.contexts.set(id, ctx);
    }
    const name = profile?.name.trim();
    ctx.profile = { id, name: name || (id === "default" ? "default" : `Profile ${id.slice(0, 4)}`) };
    ctx.attach(link);
    this.lastAttached = ctx;
    this.lastWantedAt = 0;
    return ctx;
  }

  /**
   * The context a tool call should use. `profile` (name or id) picks one; without it the only
   * connected profile is used. Several connected and none named is an error, never a guess: acting
   * in the wrong account is worse than asking. Errors surface only when the tool touches the browser.
   */
  pick(profile?: string): Context {
    const all = this.profiles;
    const want = profile?.trim().toLowerCase();
    if (want) {
      const byId = all.find((c) => c.profile.id.toLowerCase() === want);
      if (byId) return byId;
      const byName = all.filter((c) => c.profile.name.toLowerCase() === want);
      if (byName.length === 1) return byName[0];
      this.lastWantedAt = Date.now();
      return this.make(
        byName.length > 1
          ? new BrowserMcpError(
              "INVALID_ARGUMENT",
              `Several connected profiles are named "${profile}".${this.listText()}`,
              undefined,
              "Pass the profile id instead, or give each profile its own name in its Jolt popup (Advanced).",
            )
          : new BrowserMcpError(
              "NO_CONNECTION",
              `No browser profile "${profile}" is linked to this session.${this.listText()}`,
              undefined,
              `In that Chrome profile, open the Jolt popup, set its Profile name, pick "${this.identity}" and press Connect.`,
            ),
      );
    }
    // Profiles still in play: connected, or dropped and expected back. Counting the dropped ones means a
    // brief drop of B and C never silently routes an unnamed call to A.
    const live = all.filter((c) => !c.leftOnPurpose);
    if (live.length === 1) return live[0];
    if (live.length > 1) {
      return this.make(
        new BrowserMcpError(
          "INVALID_ARGUMENT",
          `${live.length} browser profiles are linked to this session, so the call must say which one.${this.listText()}`,
          undefined,
          'Add profile: "<name>" to the tool call (browser_profiles lists them).',
        ),
      );
    }
    // Nothing linked yet: adopt an extension that never introduced itself (older Jolt or Browser MCP).
    for (const link of [...this.pending]) {
      if (!link.isOpen) this.pending.delete(link);
      else return this.attach(link, undefined) ?? this.first;
    }
    return this.lastAttached ?? this.first;
  }

  private listText(): string {
    const open = this.profiles.filter((c) => c.hasWs());
    if (open.length === 0) return " No profile is connected right now.";
    return ` Connected: ${open.map((c) => `"${c.profile.name}" (id ${c.profile.id})`).join(", ")}.`;
  }

  /** Push the same kind of frame to every connected extension, payload built per profile. */
  notifyAll(type: string, payload: (ctx: Context) => unknown): void {
    for (const c of this.profiles) c.notifyExtension(type, payload(c));
  }

  async close(): Promise<void> {
    for (const link of this.pending) link.close(new BrowserMcpError("DISCONNECTED", "The MCP server is shutting down."));
    this.pending.clear();
    await Promise.all([this.first, ...this.contexts.values()].map((c) => c.close()));
  }
}
