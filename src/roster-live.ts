/**
 * The live wire: the marshal daemon's roster, watched so a nickname appears the moment an agent goes
 * live and disappears when it does not.
 *
 * Best-effort by design — a search aid must never keep a session from starting, and a missing
 * nickname costs a label, not a search. Every failure path (no @myko/core, no daemon, no marshal)
 * resolves to `undefined` and leaves the roster empty.
 *
 * The roster lives only behind the daemon's websocket (ws://…/myko): the hook port has no route for
 * it and the filesystem holds nicknames keyed by marshal's own uuid, not by liveness. So this is a
 * client, not a read.
 */
import type { RosterEntry } from "./roster.ts";
// Type-only: erased at runtime, so this does NOT pull in @myko/core's directory import.
import type { ConnectionStatus } from "@myko/core";

type MykoCore = typeof import("@myko/core");

/** The daemon's Session row (marshal's generated type). `clientId` is the liveness signal. */
interface RosterSession {
  id: string;
  clientId?: string | null;
}

/** The daemon's SessionNickname row: `id` is the session the handle belongs to. */
interface RosterNickname {
  id: string;
  nickname: string;
}

interface Subscription<T> {
  subscribe(next: (value: T) => void): { unsubscribe(): void };
}

interface QueryEnvelope {
  queryId: string;
  queryItemType: string;
  query: Record<string, unknown>;
}

/**
 * The slice of MykoClient this wire uses. The generated `Query`/`QueryResult` generics fight a
 * structural view, so the client is cast once — the same cast marshal-pi makes — and everything
 * below is typed plainly.
 */
interface RosterClient {
  setAddress(address: string): void;
  disconnect(): void;
  readonly connectionStatus$: Subscription<ConnectionStatus>;
  watchQuery(query: QueryEnvelope): Subscription<unknown[]>;
}

/** A running wire. `stop()` releases the watches and the socket; without it a node process lingers. */
export interface RosterWire {
  stop(): void;
}

/**
 * @myko/core re-exports from a DIRECTORY (`./generated`), which plain node ESM refuses
 * (ERR_UNSUPPORTED_DIR_IMPORT) and jiti — pi's own loader — resolves. Under pi the direct import
 * wins; under a plain node harness the jiti fallback runs, so both exercise the same wire.
 */
async function loadMykoCore(): Promise<MykoCore | undefined> {
  try {
    return await import("@myko/core");
  } catch {
    try {
      const { createJiti } = await import("jiti");
      return (await createJiti(import.meta.url).import("@myko/core")) as MykoCore;
    } catch {
      return undefined;
    }
  }
}

/**
 * The daemon address marshal-pi uses: MARSHAL_DAEMON_ADDRESS, else MYKO_ADDRESS, else localhost,
 * with the /myko websocket path appended (marshal-pi's withMykoPath, which only appends when the
 * address carries no path of its own).
 */
export function rosterAddress(env: NodeJS.ProcessEnv = process.env): string {
  const address = env.MARSHAL_DAEMON_ADDRESS?.trim() || env.MYKO_ADDRESS?.trim() || "ws://localhost:6155";
  try {
    const url = new URL(address);
    if (url.pathname === "" || url.pathname === "/") url.pathname = "/myko";
    return url.toString().replace(/\/$/, "");
  } catch {
    return /\/myko\/?$/.test(address) ? address : `${address.replace(/\/+$/, "")}/myko`;
  }
}

/**
 * Watch the daemon's roster into `roster`, which is REPLACED IN PLACE (cleared and refilled) so a
 * holder's reference stays live across updates. Resolves once the client is built — the roster
 * itself fills when the connection comes up, which may be after this resolves.
 */
export async function connectRoster(
  roster: Map<string, RosterEntry>,
  address = rosterAddress(),
): Promise<RosterWire | undefined> {
  const core = await loadMykoCore();
  if (!core) return undefined;

  const client = new core.MykoClient() as unknown as RosterClient;
  client.setAddress(address);

  let sessionRows: RosterSession[] = [];
  let nicknameRows: RosterNickname[] = [];
  let watches: { unsubscribe(): void }[] = [];
  let subscribed = false;

  const publish = (): void => {
    const nicknames = new Map(nicknameRows.map((n) => [n.id, n.nickname]));
    roster.clear();
    for (const session of sessionRows) {
      const nickname = nicknames.get(session.id);
      // `clientId` is the daemon's liveness signal: absent means this session's client is gone, so
      // a durable roster entry stops being a LIVE agent and its nickname stops being joined.
      if (nickname && session.clientId) roster.set(session.id, { nickname, sessionId: session.id });
    }
  };

  const status = client.connectionStatus$.subscribe((status) => {
    if (status !== core.ConnectionStatus.Connected || subscribed) return;
    subscribed = true;
    watches = [
      client
        .watchQuery({ queryId: "GetAllSessions", queryItemType: "Session", query: {} })
        .subscribe((items) => {
          sessionRows = items as RosterSession[];
          publish();
        }),
      client
        .watchQuery({ queryId: "GetAllSessionNicknames", queryItemType: "SessionNickname", query: {} })
        .subscribe((items) => {
          nicknameRows = items as RosterNickname[];
          publish();
        }),
    ];
  });

  return {
    stop(): void {
      for (const watch of watches) watch.unsubscribe();
      status.unsubscribe();
      client.disconnect();
    },
  };
}