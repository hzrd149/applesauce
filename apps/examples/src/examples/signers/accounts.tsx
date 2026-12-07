/**
 * Sign in with every applesauce signer, remember accounts, and switch between them like a real web app
 * @tags signers, accounts, management, nip-07, nip-46, nip-49, nip-06, passkey, login
 * @related signers/password, signers/bunker, signers/nbunksec
 */
import { wordlist as english } from "@scure/bip39/wordlists/english.js";
import { AccountManager, type IAccount } from "applesauce-accounts";
import {
  AmberClipboardAccount,
  ExtensionAccount,
  NostrConnectAccount,
  PasskeyAccount,
  PasswordAccount,
  PrivateKeyAccount,
  ReadonlyAccount,
  registerCommonAccountTypes,
  SerialPortAccount,
} from "applesauce-accounts/accounts";
import { SeedWordsAccount } from "applesauce-accounts/accounts/seed-words-account";
import "applesauce-common/casts";
import {
  getRelayDiscoveryNetworkType,
  getRelayDiscoveryRequirements,
  getRelayDiscoveryRTT,
  getRelayDiscoverySupportedNIPs,
  getRelayDiscoveryURL,
  RELAY_DISCOVERY_KIND,
} from "applesauce-common/helpers";
import { castUser, EventStore, mapEventsToStore } from "applesauce-core";
import {
  generateSecretKey,
  getDisplayName,
  getURLHostname,
  isSafeRelayURL,
  normalizeURL,
  normalizeToPubkey,
  type NostrEvent,
  unixNow,
} from "applesauce-core/helpers";
import { parseNIP05Address } from "applesauce-core/helpers/dns-identity";
import { createEventLoaderForStore, DnsIdentityLoader } from "applesauce-loaders/loaders";
import { IdentityStatus } from "applesauce-loaders/helpers";
import { use$ } from "applesauce-react/hooks";
import { RelayPool } from "applesauce-relay";
import {
  AmberClipboardSigner,
  ExtensionSigner,
  NostrConnectSigner,
  PasskeySigner,
  PasswordSigner,
  PrivateKeySigner,
  SerialPortSigner,
} from "applesauce-signers";
import jsQR from "jsqr";
import { ArrowLeft, Camera, Lock, Plus, X } from "lucide-react";
import { useCallback, useState } from "react";
import {
  auditTime,
  catchError,
  combineLatest,
  concat,
  defer,
  endWith,
  filter,
  from,
  ignoreElements,
  map,
  mergeMap,
  Observable,
  of,
  startWith,
  switchMap,
  take,
  throwError,
  throwIfEmpty,
  timeout,
} from "rxjs";

import JsonBlock from "../../components/json-block";
import QRCode from "../../components/qr-code";
import { verifyEvent } from "../../extra/verifier";
import { lookupRelays$, NIP66_RELAYS, relayMonitor$ } from "../../settings";

const FALLBACK_RELAYS = ["wss://relay.ditto.pub/", "wss://relay.primal.net/", "wss://relay.damus.io/"];
// The NIP-46 request and response kind
const NOSTR_CONNECT_KIND = 24133;

// Shown in the relay select to open the custom relay field
const CUSTOM_RELAY = "custom";

// Used until the monitor's reports load, or when it has none
const FALLBACK_PAIRING_RELAYS = ["wss://bucket.coracle.social/", "wss://offchain.pub/", "wss://relay.nip46.com/"];

// Requirements that stop an anonymous remote signer from using a relay
const BLOCKING_REQUIREMENTS = ["auth", "payment", "pow", "writes"];

// Monitors publish about once an hour, older reports may describe relays that have since gone offline
const REPORT_WINDOW = 3 * 60 * 60;
const ACCOUNTS_KEY = "signers-accounts";
const ACTIVE_KEY = "signers-active";

const eventStore = new EventStore({ verifyEvent });
const pool = new RelayPool();
createEventLoaderForStore(eventStore, pool, { lookupRelays: lookupRelays$, extraRelays: FALLBACK_RELAYS });
const dnsIdentities = new DnsIdentityLoader();

// Restored NIP-46 accounts talk to their remote signer through this pool
NostrConnectSigner.pool = pool;

const manager = new AccountManager();
registerCommonAccountTypes(manager);
manager.registerType(PasskeyAccount);
manager.registerType(AmberClipboardAccount);
manager.registerType(SerialPortAccount);
manager.registerType(SeedWordsAccount);

// Keep nsec, seed word, and guest accounts in memory only
manager.persistPlaintextKeys = false;

manager.fromJSON(JSON.parse(localStorage.getItem(ACCOUNTS_KEY) || "[]"), true);
const savedActive = localStorage.getItem(ACTIVE_KEY);
if (savedActive && manager.getAccount(savedActive)) manager.setActive(savedActive);

manager.accounts$.subscribe(() => localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(manager.toJSON(true))));
manager.active$.subscribe((account) => {
  if (account) localStorage.setItem(ACTIVE_KEY, account.id);
  else localStorage.removeItem(ACTIVE_KEY);
});

type MethodId =
  "extension" | "remote" | "passkey" | "amber" | "serial" | "password" | "nsec" | "seed" | "readonly" | "guest";

type Method = {
  id: MethodId;
  label: string;
  note: string;
  /** Checked on every render so late-injected extensions show up */
  supported: () => boolean;
  unsupported?: string;
  /** Accounts made by this method are not saved between reloads */
  memoryOnly?: boolean;
};

const METHODS: Method[] = [
  {
    id: "extension",
    label: "Browser extension",
    note: "Alby, nos2x, Keys.band and other NIP-07 extensions",
    supported: () => ExtensionSigner.SUPPORTED,
    unsupported: "No NIP-07 extension found in this browser",
  },
  {
    id: "remote",
    label: "Remote signer",
    note: "Pair with Amber, Primal, nsec.app over NIP-46",
    supported: () => true,
  },
  {
    id: "passkey",
    label: "Passkey",
    note: "A key derived from a passkey, nothing is stored",
    supported: () => PasskeySigner.SUPPORTED,
    unsupported: "This browser does not support passkeys",
  },
  {
    id: "amber",
    label: "Amber",
    note: "Sign each request in the Amber app on this phone",
    supported: () => Boolean(AmberClipboardSigner.SUPPORTED),
    unsupported: "Amber only works in Android browsers",
  },
  {
    id: "serial",
    label: "Signing device",
    note: "A USB nostr-signing-device",
    supported: () => SerialPortSigner.SUPPORTED,
    unsupported: "Serial devices need a Chromium browser",
  },
  { id: "password", label: "Password", note: "A key encrypted with a password (NIP-49)", supported: () => true },
  { id: "nsec", label: "Private key", note: "Paste an nsec", supported: () => true, memoryOnly: true },
  {
    id: "seed",
    label: "Seed words",
    note: "Derive a key from a NIP-06 mnemonic",
    supported: () => true,
    memoryOnly: true,
  },
  { id: "readonly", label: "Read-only", note: "Browse as an npub or NIP-05 address", supported: () => true },
  { id: "guest", label: "Guest", note: "A throwaway key for this visit", supported: () => true, memoryOnly: true },
];

const ACCOUNT_LABELS: Record<string, string> = {
  extension: "Extension",
  "nostr-connect": "Remote signer",
  passkey: "Passkey",
  "amber-clipboard": "Amber",
  "serial-port": "Device",
  ncryptsec: "Password",
  nsec: "Private key",
  "seed-words": "Seed words",
  readonly: "Read-only",
};

/**
 * Forgets an account, first sending a NIP-46 logout so the remote signer drops the session.
 * A logged out session cannot be reused and its client key must be deleted, so remote accounts are always removed
 */
async function forgetAccount(account: IAccount) {
  if (account instanceof NostrConnectAccount) await account.signer.logout({ timeout: 5_000 });
  manager.removeAccount(account);
}

/** Signs out of the active account, remote signer sessions are ended and forgotten, others stay remembered */
async function signOut(account: IAccount) {
  if (account instanceof NostrConnectAccount) await forgetAccount(account);
  else manager.clearActive();
}

/** Adds an account, replacing a saved one with the same type and pubkey, and makes it active */
function signIn(account: IAccount) {
  const existing = manager.accounts.find((saved) => saved.type === account.type && saved.pubkey === account.pubkey);
  if (existing) {
    // Pairing again creates a new session, so end the old one on the remote signer
    if (existing instanceof NostrConnectAccount && existing.signer !== account.signer) void existing.signer.logout();
    manager.removeAccount(existing);
  }

  manager.addAccount(account);
  manager.setActive(account);
}

// How long a relay gets to deliver the test event before it is considered unusable for pairing
const RELAY_CHECK_TIMEOUT = 6_000;

type PairingState =
  { status: "checking" } | { status: "failed"; error: string } | { status: "ready"; uri: string; error?: string };

/** Checks a relay delivers NIP-46 events by publishing one to a throwaway key and waiting for it to come back */
function checkPairingRelay$(url: string): Observable<never> {
  return defer(async () => {
    const probe = new PrivateKeySigner();
    const pubkey = await probe.getPublicKey();
    const event = await probe.signEvent({
      kind: NOSTR_CONNECT_KIND,
      content: "relay check",
      tags: [["p", pubkey]],
      created_at: unixNow(),
    });

    return { pubkey, event };
  }).pipe(
    switchMap(({ pubkey, event }) => {
      const relay = pool.relay(url);

      return relay.subscription({ kinds: [NOSTR_CONNECT_KIND], "#p": [pubkey] }, { reconnect: false }).pipe(
        // Publish once the relay is listening, and turn a rejection such as auth-required into the error
        mergeMap((message) => {
          if (message !== "EOSE") return of(message);

          return from(relay.publish(event)).pipe(
            map((response) => {
              if (!response.ok) throw new Error(response.message || "rejected the test event");
              return null;
            }),
          );
        }),
        filter((message) => message !== null && message.id === event.id),
        take(1),
        // The subscription completes instead of erroring when the connection closes, which is still a failure
        throwIfEmpty(() => new Error("closed the connection before delivering a test event")),
      );
    }),
    timeout({
      first: RELAY_CHECK_TIMEOUT,
      with: () => throwError(() => new Error("did not deliver a test event in time")),
    }),
    ignoreElements(),
  );
}

/** Starts a nostrconnect:// pairing on a relay, signs in when the remote signer answers, and closes on unsubscribe */
function startPairing$(relay: string) {
  return new Observable<PairingState>((subscriber) => {
    const signer = new NostrConnectSigner({ pool, relays: [relay] });
    const uri = signer.getNostrConnectURI({ name: "Applesauce examples" });
    const controller = new AbortController();
    let paired = false;

    subscriber.next({ status: "ready", uri });

    signer
      .waitForSigner(controller.signal)
      .then(() => signer.getPublicKey())
      .then((pubkey) => {
        paired = true;
        signIn(new NostrConnectAccount(pubkey, signer));
        subscriber.complete();
      })
      .catch((error) => {
        if (!controller.signal.aborted) subscriber.next({ status: "ready", uri, error: errorMessage(error) });
      });

    return () => {
      controller.abort();
      // The signed in account keeps using the signer after pairing
      if (!paired) void signer.close();
    };
  });
}

/** Checks the relay, then shows a pairing code on it, a failed check replaces the code with an error */
function pairing$(relay: string): Observable<PairingState> {
  return concat(checkPairingRelay$(relay), startPairing$(relay)).pipe(
    startWith<PairingState>({ status: "checking" }),
    // Errors become state since use$ would rethrow them into the UI
    catchError((error) => of<PairingState>({ status: "failed", error: errorMessage(error) })),
  );
}

/**
 * Parses a relay address typed by the user, adding wss:// when it is missing
 * @throws if the address is not a websocket URL with a real host
 */
function parseRelayURL(input: string): string {
  const address = /^wss?:\/\//.test(input) ? input : `wss://${input}`;
  if (!isSafeRelayURL(address)) throw new Error("Invalid relay address");

  return normalizeURL(address);
}

type RelaySuggestion = { url: string; rtt: number; nip46: boolean };

/** Ranks a monitor's reports into open clearnet relays, relays that list NIP-46 first, then by round trip time */
function rankSignerRelays(reports: NostrEvent[]): RelaySuggestion[] {
  const suggestions: RelaySuggestion[] = [];

  for (const report of reports) {
    const url = getRelayDiscoveryURL(report);
    const rttOpen = getRelayDiscoveryRTT(report, "open");
    const rttRead = getRelayDiscoveryRTT(report, "read");
    if (!url || rttOpen === undefined || rttRead === undefined) continue;

    if (getRelayDiscoveryNetworkType(report) !== "clearnet") continue;

    const blocked = getRelayDiscoveryRequirements(report).some((requirement) =>
      BLOCKING_REQUIREMENTS.includes(requirement),
    );
    if (blocked) continue;

    const nip46 = getRelayDiscoverySupportedNIPs(report).includes("46");
    suggestions.push({ url, rtt: rttOpen + rttRead, nip46 });
  }

  return suggestions.sort((a, b) => Number(b.nip46) - Number(a.nip46) || a.rtt - b.rtt).slice(0, 15);
}

type SignerRelaysState = { relays: RelaySuggestion[]; loading: boolean; error?: string };

/** Loads the preferred monitor's recent NIP-66 reports from relay.nostr.watch and suggests pairing relays */
const signerRelays$ = relayMonitor$.pipe(
  switchMap((monitor) =>
    defer(() => {
      const filter = { kinds: [RELAY_DISCOVERY_KIND], authors: [monitor], since: unixNow() - REPORT_WINDOW };

      // A failed request becomes a message, the defaults stay usable and the UI never sees the error
      const load = pool.request(NIP66_RELAYS, filter).pipe(
        mapEventsToStore(eventStore),
        ignoreElements(),
        endWith({ loading: false }),
        // The pool keeps retrying an unreachable relay, so give up waiting instead of loading forever
        timeout({ first: 20_000, with: () => throwError(() => new Error("relay.nostr.watch did not answer")) }),
        catchError((error) => of({ loading: false, error: `Monitor reports unavailable: ${errorMessage(error)}` })),
        startWith({ loading: true }),
      );
      const relays = eventStore.timeline(filter).pipe(auditTime(200), map(rankSignerRelays), startWith([]));

      return combineLatest([relays, load]).pipe(map(([relays, status]): SignerRelaysState => ({ relays, ...status })));
    }),
  ),
);

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** Runs an async sign-in action with busy and error state */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, []);

  return { busy, error, run };
}

function ErrorLine({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div className="text-error text-sm" role="alert">
      {error}
    </div>
  );
}

function onEnter(action: () => void) {
  return (event: React.KeyboardEvent) => {
    if (event.key === "Enter") action();
  };
}

function Avatar({ pubkey }: { pubkey: string }) {
  const profile = use$(() => castUser(pubkey, eventStore).profile$, [pubkey]);
  return (
    <img
      src={profile?.picture || `https://robohash.org/${pubkey}.png`}
      alt=""
      className="w-10 h-10 rounded-full shrink-0 object-cover bg-base-200"
    />
  );
}

function DisplayName({ pubkey }: { pubkey: string }) {
  const user = castUser(pubkey, eventStore);
  const profile = use$(() => user.profile$, [pubkey]);
  return <span className="font-semibold truncate">{getDisplayName(profile, user.npub.slice(0, 12))}</span>;
}

function AccountRow({ account, active }: { account: IAccount; active: boolean }) {
  const { busy, run } = useAction();

  return (
    <div
      className={`flex items-center gap-3 px-3 py-2 border-b border-base-300 cursor-pointer ${active ? "bg-base-200" : "hover:bg-base-200/50"}`}
      onClick={() => manager.setActive(account)}
      title={account.pubkey}
    >
      <Avatar pubkey={account.pubkey} />
      <div className="flex flex-col min-w-0 flex-1">
        <DisplayName pubkey={account.pubkey} />
        <span className="text-sm text-base-content/60">{ACCOUNT_LABELS[account.type] ?? account.type}</span>
      </div>
      <button
        className="btn btn-ghost btn-square"
        title="Forget"
        disabled={busy}
        onClick={(event) => {
          event.stopPropagation();
          run(() => forgetAccount(account));
        }}
      >
        {busy ? <span className="loading loading-spinner" /> : <X className="w-4 h-4" />}
      </button>
    </div>
  );
}

function ExtensionView() {
  const { busy, error, run } = useAction();

  return (
    <div className="space-y-3">
      <button
        className="btn btn-primary"
        disabled={busy}
        onClick={() => run(async () => signIn(await ExtensionAccount.fromExtension()))}
      >
        {busy ? "Waiting for the extension…" : "Connect extension"}
      </button>
      <ErrorLine error={error} />
    </div>
  );
}

/** Reads QR codes from the back camera until it finds a bunker:// URI */
function BunkerScanner({ onScan }: { onScan: (uri: string) => void }) {
  const [error, setError] = useState<string | null>(null);

  const startCamera = useCallback(
    (video: HTMLVideoElement | null) => {
      if (!video) return;

      let stream: MediaStream | undefined;
      let frame = 0;
      let stopped = false;
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { willReadFrequently: true })!;

      const scan = () => {
        if (stopped) return;

        if (video.readyState === video.HAVE_ENOUGH_DATA) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          context.drawImage(video, 0, 0);

          const image = context.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(image.data, image.width, image.height);
          if (code?.data.startsWith("bunker://")) return onScan(code.data);
        }

        frame = requestAnimationFrame(scan);
      };

      navigator.mediaDevices
        .getUserMedia({ video: { facingMode: { ideal: "environment" } } })
        .then((media) => {
          stream = media;
          if (stopped) return media.getTracks().forEach((track) => track.stop());

          video.srcObject = media;
          return video.play().then(scan);
        })
        .catch((err) => setError(errorMessage(err)));

      return () => {
        stopped = true;
        cancelAnimationFrame(frame);
        stream?.getTracks().forEach((track) => track.stop());
      };
    },
    [onScan],
  );

  return (
    <div className="space-y-2">
      <video ref={startCamera} className="w-full max-w-sm border border-base-300" muted playsInline />
      <ErrorLine error={error} />
    </div>
  );
}

function RemoteView() {
  const [relay, setRelay] = useState(FALLBACK_PAIRING_RELAYS[0]);
  const [customRelays, setCustomRelays] = useState<string[]>([]);
  const [editingRelay, setEditingRelay] = useState(false);
  const [relayInput, setRelayInput] = useState("");
  const [relayInputError, setRelayInputError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const signerRelays = use$(signerRelays$);
  const [bunkerUri, setBunkerUri] = useState("");
  const [scanning, setScanning] = useState(false);
  const { busy, error, run } = useAction();
  const pairing = use$(() => pairing$(relay), [relay, attempt]);

  const chooseRelay = (value: string) => {
    setEditingRelay(value === CUSTOM_RELAY);
    if (value !== CUSTOM_RELAY) setRelay(value);
  };

  const applyCustomRelay = () => {
    try {
      const url = parseRelayURL(relayInput.trim());
      if (!customRelays.includes(url)) setCustomRelays([...customRelays, url]);
      setRelay(url);
      setEditingRelay(false);
      setRelayInput("");
      setRelayInputError(null);
    } catch {
      setRelayInputError("That is not a relay address, try relay.example.com");
    }
  };

  const connect = useCallback(
    (uri: string) =>
      run(async () => {
        const signer = await NostrConnectSigner.fromBunkerURI(uri.trim(), { pool });
        signIn(new NostrConnectAccount(await signer.getPublicKey(), signer));
      }),
    [run],
  );

  const onScan = useCallback(
    (uri: string) => {
      setScanning(false);
      setBunkerUri(uri);
      connect(uri);
    },
    [connect],
  );

  return (
    <div className="flex flex-wrap gap-8">
      <div className="w-60 shrink-0 space-y-2">
        <h3 className="font-semibold">Scan with your signer app</h3>
        {pairing?.status === "ready" ? (
          <a href={pairing.uri} title="Open in your signer app">
            <QRCode value={pairing.uri} size={240} className="border border-base-300 bg-white" />
          </a>
        ) : pairing?.status === "failed" ? (
          <div className="w-60 h-60 flex flex-col items-center justify-center gap-3 p-4 border border-error text-center">
            <span className="font-semibold">{getURLHostname(relay)} can't be used for pairing</span>
            <span className="text-sm text-error break-words">{pairing.error}</span>
            <span className="text-sm text-base-content/60">Pick or enter another relay</span>
            <button className="btn" onClick={() => setAttempt(attempt + 1)}>
              Try again
            </button>
          </div>
        ) : (
          <div className="w-60 h-60 flex flex-col items-center justify-center gap-2 border border-base-300">
            <span className="loading loading-spinner" />
            <span className="text-sm text-base-content/60">Checking {getURLHostname(relay)}…</span>
          </div>
        )}
        <select
          className="select w-full"
          value={editingRelay ? CUSTOM_RELAY : relay}
          onChange={(event) => chooseRelay(event.target.value)}
          title="The relay your signer answers on, suggested from your relay monitor's NIP-66 reports"
        >
          <optgroup label="Defaults">
            {FALLBACK_PAIRING_RELAYS.map((url) => (
              <option key={url} value={url}>
                {getURLHostname(url)}
              </option>
            ))}
          </optgroup>
          {customRelays.length > 0 && (
            <optgroup label="Your relays">
              {customRelays.map((url) => (
                <option key={url} value={url}>
                  {getURLHostname(url)}
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label={signerRelays?.loading ? "Loading monitor reports…" : "From your relay monitor"}>
            {signerRelays?.relays
              ?.filter((suggestion) => !FALLBACK_PAIRING_RELAYS.includes(suggestion.url))
              .map((suggestion) => (
                <option key={suggestion.url} value={suggestion.url}>
                  {getURLHostname(suggestion.url)} · {suggestion.rtt} ms{suggestion.nip46 ? " · NIP-46" : ""}
                </option>
              ))}
          </optgroup>
          <option value={CUSTOM_RELAY}>Enter another relay…</option>
        </select>
        {editingRelay && (
          <div className="join w-full">
            <input
              className="input join-item flex-1 min-w-0"
              placeholder="relay.example.com"
              autoFocus
              value={relayInput}
              onChange={(event) => setRelayInput(event.target.value)}
              onKeyDown={onEnter(applyCustomRelay)}
            />
            <button className="btn join-item" disabled={!relayInput.trim()} onClick={applyCustomRelay}>
              Use
            </button>
          </div>
        )}
        <ErrorLine error={relayInputError} />
        {pairing?.status === "ready" && <ErrorLine error={pairing.error ?? null} />}
        <ErrorLine error={signerRelays?.error ?? null} />
      </div>

      <div className="space-y-2 min-w-72 flex-1 max-w-md">
        <h3 className="font-semibold">Or use a bunker code</h3>
        <div className="join w-full">
          <input
            className="input join-item flex-1"
            placeholder="bunker://…"
            value={bunkerUri}
            onChange={(event) => setBunkerUri(event.target.value)}
            onKeyDown={onEnter(() => connect(bunkerUri))}
          />
          <button
            className="btn btn-primary join-item"
            disabled={busy || !bunkerUri}
            onClick={() => connect(bunkerUri)}
          >
            Connect
          </button>
        </div>
        <button className="btn" onClick={() => setScanning(!scanning)} disabled={busy}>
          <Camera className="w-4 h-4" />
          {scanning ? "Stop camera" : "Scan a bunker code"}
        </button>
        {scanning && <BunkerScanner onScan={onScan} />}
        {busy && <div className="text-sm">Waiting for the signer to accept…</div>}
        <ErrorLine error={error} />
      </div>
    </div>
  );
}

function PasskeyView() {
  const [name, setName] = useState("");
  const { busy, error, run } = useAction();

  const create = () =>
    run(async () => {
      const signer = await PasskeySigner.create(name, { rp: { name: "Applesauce examples" } });
      signIn(await PasskeyAccount.fromSigner(signer));
    });

  return (
    <div className="space-y-4 max-w-md">
      <button
        className="btn btn-primary w-full"
        disabled={busy}
        onClick={() => run(async () => signIn(await PasskeyAccount.fromSigner(await PasskeySigner.fromPasskey())))}
      >
        Use an existing passkey
      </button>
      <div className="join w-full">
        <input
          className="input join-item flex-1"
          placeholder="Name for a new passkey"
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={onEnter(create)}
        />
        <button className="btn join-item" disabled={busy || !name} onClick={create}>
          Create
        </button>
      </div>
      <ErrorLine error={error} />
    </div>
  );
}

function AmberView() {
  const { busy, error, run } = useAction();

  const connect = () =>
    run(async () => {
      const signer = new AmberClipboardSigner();
      signIn(new AmberClipboardAccount(await signer.getPublicKey(), signer));
    });

  return (
    <div className="space-y-3">
      <button className="btn btn-primary" disabled={busy} onClick={connect}>
        {busy ? "Waiting for Amber…" : "Open Amber"}
      </button>
      <ErrorLine error={error} />
    </div>
  );
}

function SerialView() {
  const { busy, error, run } = useAction();

  const connect = () =>
    run(async () => {
      const signer = new SerialPortSigner();
      signIn(new SerialPortAccount(await signer.getPublicKey(), signer));
    });

  return (
    <div className="space-y-3">
      <button className="btn btn-primary" disabled={busy} onClick={connect}>
        {busy ? "Waiting for the device…" : "Choose device"}
      </button>
      <ErrorLine error={error} />
    </div>
  );
}

function PasswordView() {
  const [ncryptsec, setNcryptsec] = useState("");
  const [password, setPassword] = useState("");
  const { busy, error, run } = useAction();

  const submit = () =>
    run(async () => {
      if (password.length < 8) throw new Error("Use at least 8 characters");

      const signer = ncryptsec
        ? await PasswordSigner.fromNcryptsec(ncryptsec.trim(), password)
        : await PasswordSigner.fromPrivateKey(generateSecretKey(), password);
      signIn(new PasswordAccount(await signer.getPublicKey(), signer));
    });

  return (
    <div className="space-y-3 max-w-md">
      <input
        className="input w-full"
        placeholder="ncryptsec1… (leave empty for a new key)"
        value={ncryptsec}
        onChange={(event) => setNcryptsec(event.target.value)}
      />
      <input
        className="input w-full"
        type="password"
        placeholder="Password"
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        onKeyDown={onEnter(submit)}
      />
      <button className="btn btn-primary" disabled={busy || !password} onClick={submit}>
        {ncryptsec ? "Unlock key" : "Create key"}
      </button>
      <ErrorLine error={error} />
    </div>
  );
}

function PrivateKeyView() {
  const [nsec, setNsec] = useState("");
  const { busy, error, run } = useAction();
  const submit = () => run(async () => signIn(PrivateKeyAccount.fromKey(nsec.trim())));

  return (
    <div className="space-y-3 max-w-md">
      <input
        className="input w-full"
        type="password"
        placeholder="nsec1…"
        value={nsec}
        onChange={(event) => setNsec(event.target.value)}
        onKeyDown={onEnter(submit)}
      />
      <button className="btn btn-primary" disabled={busy || !nsec} onClick={submit}>
        Sign in
      </button>
      <ErrorLine error={error} />
    </div>
  );
}

function SeedWordsView() {
  const [words, setWords] = useState("");
  const [index, setIndex] = useState(0);
  const { busy, error, run } = useAction();

  const submit = () =>
    run(async () => {
      const mnemonic = words.trim().toLowerCase().split(/\s+/).join(" ");
      signIn(SeedWordsAccount.fromWords(mnemonic, { account: index, wordlist: english }));
    });

  return (
    <div className="space-y-3 max-w-md">
      <textarea
        className="textarea w-full"
        rows={3}
        placeholder="twelve or twenty-four words"
        value={words}
        onChange={(event) => setWords(event.target.value)}
      />
      <label className="flex items-center gap-2" title="NIP-06 account index">
        Account
        <input
          className="input w-24"
          type="number"
          min={0}
          value={index}
          onChange={(event) => setIndex(Number(event.target.value))}
        />
      </label>
      <button className="btn btn-primary" disabled={busy || !words} onClick={submit}>
        Sign in
      </button>
      <ErrorLine error={error} />
    </div>
  );
}

/** Resolves an npub, nprofile, hex key, or NIP-05 address to a pubkey */
async function resolvePubkey(input: string) {
  const pubkey = normalizeToPubkey(input);
  if (pubkey) return pubkey;

  const address = parseNIP05Address(input);
  if (!address) throw new Error("Enter an npub, nprofile, hex key, or NIP-05 address");

  const identity = await dnsIdentities.loadIdentity(address.name, address.domain);
  if (identity.status !== IdentityStatus.Found) throw new Error(`${input} was not found`);
  return identity.pubkey;
}

function ReadonlyView() {
  const [input, setInput] = useState("");
  const { busy, error, run } = useAction();
  const submit = () => run(async () => signIn(ReadonlyAccount.fromPubkey(await resolvePubkey(input.trim()))));

  return (
    <div className="space-y-3 max-w-md">
      <input
        className="input w-full"
        placeholder="npub1… or name@domain.com"
        value={input}
        onChange={(event) => setInput(event.target.value)}
        onKeyDown={onEnter(submit)}
      />
      <button className="btn btn-primary" disabled={busy || !input} onClick={submit}>
        Look around
      </button>
      <ErrorLine error={error} />
    </div>
  );
}

function GuestView() {
  return (
    <button className="btn btn-primary" onClick={() => signIn(PrivateKeyAccount.generateNew())}>
      Start as a guest
    </button>
  );
}

const VIEWS: Record<MethodId, () => React.JSX.Element> = {
  extension: ExtensionView,
  remote: RemoteView,
  passkey: PasskeyView,
  amber: AmberView,
  serial: SerialView,
  password: PasswordView,
  nsec: PrivateKeyView,
  seed: SeedWordsView,
  readonly: ReadonlyView,
  guest: GuestView,
};

function MethodRow({ method, onChoose }: { method: Method; onChoose: (id: MethodId) => void }) {
  const supported = method.supported();

  return (
    <button
      className="flex items-center gap-3 w-full text-left px-4 py-3 border-b border-base-300 hover:bg-base-200 disabled:opacity-50 disabled:hover:bg-transparent"
      disabled={!supported}
      title={supported ? undefined : method.unsupported}
      onClick={() => onChoose(method.id)}
    >
      <div className="flex flex-col flex-1 min-w-0">
        <span className="font-semibold">{method.label}</span>
        <span className="text-sm text-base-content/60 truncate">{method.note}</span>
      </div>
      {method.memoryOnly && (
        <span className="badge badge-ghost" title="Signs in for this visit only, the key is never saved">
          Not remembered
        </span>
      )}
    </button>
  );
}

/** Lists ways to sign in, ready ones first, then shows the chosen method */
function SignInPanel() {
  const [chosen, setChosen] = useState<MethodId | null>(null);
  const [, recheck] = useState(0);

  if (chosen) {
    const method = METHODS.find((m) => m.id === chosen)!;
    const View = VIEWS[chosen];

    return (
      <div className="p-4 space-y-4">
        <button className="btn btn-ghost" onClick={() => setChosen(null)}>
          <ArrowLeft className="w-4 h-4" /> All sign-in options
        </button>
        <h2 className="text-lg font-semibold">{method.label}</h2>
        <View />
      </div>
    );
  }

  const ready = METHODS.filter((method) => method.supported());
  const others = METHODS.filter((method) => !method.supported());

  return (
    <div>
      {ready.map((method) => (
        <MethodRow key={method.id} method={method} onChoose={setChosen} />
      ))}
      {others.length > 0 && (
        <>
          <div className="flex items-center justify-between px-4 pt-6 pb-2">
            <h3 className="font-semibold text-base-content/60">Other sign-in options</h3>
            <button className="btn btn-ghost" onClick={() => recheck((n) => n + 1)}>
              Check again
            </button>
          </div>
          {others.map((method) => (
            <MethodRow key={method.id} method={method} onChoose={setChosen} />
          ))}
        </>
      )}
    </div>
  );
}

/** Returns signer specific details worth showing for an account */
function getSignerDetails(account: IAccount): [string, string][] {
  if (account instanceof NostrConnectAccount) {
    return [
      ["Remote signer", account.signer.remote ?? "Not connected"],
      ["Relays", account.signer.relays.join(", ")],
    ];
  }
  if (account instanceof PasskeyAccount) {
    return [
      ["Passkey id", account.signer.credentialId],
      ["Key", account.unlocked ? "Derived for this visit" : "Locked until the passkey is used"],
    ];
  }
  if (account instanceof PasswordAccount) {
    return [["Key", account.unlocked ? "Decrypted for this visit" : "Locked"]];
  }
  return [];
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-4 px-4 py-2 border-b border-base-300">
      <span className="w-32 shrink-0 text-base-content/60">{label}</span>
      <span className="font-mono text-sm break-all">{value}</span>
    </div>
  );
}

/** Unlocks a password account restored from storage */
function UnlockPassword({ account, onUnlock }: { account: PasswordAccount; onUnlock: () => void }) {
  const [password, setPassword] = useState("");
  const { busy, error, run } = useAction();

  const unlock = () =>
    run(async () => {
      await account.unlock(password);
      onUnlock();
    });

  return (
    <div className="space-y-2">
      <div className="join">
        <input
          className="input join-item"
          type="password"
          placeholder="Password to unlock"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          onKeyDown={onEnter(unlock)}
        />
        <button className="btn btn-primary join-item" disabled={busy || !password} onClick={unlock}>
          <Lock className="w-4 h-4" /> Unlock
        </button>
      </div>
      <ErrorLine error={error} />
    </div>
  );
}

/** Returns a random sentence so each encryption test uses fresh text */
function randomText() {
  const words = [
    "apple",
    "sauce",
    "relay",
    "nostr",
    "signer",
    "key",
    "note",
    "zap",
    "event",
    "pubkey",
    "secret",
    "orange",
  ];
  const pick = () => words[Math.floor(Math.random() * words.length)];
  return Array.from({ length: 6 }, pick).join(" ") + ` ${crypto.randomUUID().slice(0, 8)}`;
}

/** Signs notes and encrypts or decrypts text to the account's own pubkey */
function SignActions({ account }: { account: IAccount }) {
  const [message, setMessage] = useState("Hello from applesauce");
  const [cipher, setCipher] = useState<"nip44" | "nip04">(account.nip44 ? "nip44" : "nip04");
  const [ciphertext, setCiphertext] = useState("");
  const [result, setResult] = useState<unknown>(null);
  const { busy, error, run } = useAction();

  const methods = cipher === "nip44" ? account.nip44 : account.nip04;

  const signNote = () =>
    run(async () => {
      setResult(await manager.signer.signEvent({ kind: 1, content: message, tags: [], created_at: unixNow() }));
    });

  const encrypt = () =>
    run(async () => {
      setCiphertext(await manager.signer[cipher]!.encrypt(account.pubkey, message));
      setResult(null);
    });

  const decrypt = () =>
    run(async () => {
      const plaintext = await manager.signer[cipher]!.decrypt(account.pubkey, ciphertext);
      setResult({ plaintext, matches: plaintext === message });
    });

  return (
    <div className="space-y-3 max-w-2xl">
      <textarea
        className="textarea w-full"
        rows={2}
        value={message}
        onChange={(event) => setMessage(event.target.value)}
      />
      <div className="flex flex-wrap gap-2">
        <button className="btn" onClick={() => setMessage(randomText())}>
          Random text
        </button>
        <button className="btn btn-primary" disabled={busy || !message} onClick={signNote}>
          Sign as a note
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-2">
        <div className="join">
          <button
            className={`btn join-item ${cipher === "nip44" ? "btn-active" : ""}`}
            disabled={!account.nip44}
            onClick={() => setCipher("nip44")}
          >
            NIP-44
          </button>
          <button
            className={`btn join-item ${cipher === "nip04" ? "btn-active" : ""}`}
            disabled={!account.nip04}
            onClick={() => setCipher("nip04")}
          >
            NIP-04
          </button>
        </div>
        <button className="btn" disabled={busy || !message || !methods} onClick={encrypt}>
          Encrypt to self
        </button>
        <button className="btn" disabled={busy || !ciphertext || !methods} onClick={decrypt}>
          Decrypt
        </button>
      </div>
      <textarea
        className="textarea w-full font-mono"
        rows={3}
        placeholder="Ciphertext, encrypt the text above or paste one sent to this account"
        value={ciphertext}
        onChange={(event) => setCiphertext(event.target.value)}
      />

      <ErrorLine error={error} />
      {result !== null && <JsonBlock value={result} />}
    </div>
  );
}

/** Shows the active account's profile, signer details, and signing actions */
function AccountDetails({ account }: { account: IAccount }) {
  const user = castUser(account.pubkey, eventStore);
  const profile = use$(() => user.profile$, [account.pubkey]);
  const [, setUnlocked] = useState(0);
  const session = useAction();
  const remote = account instanceof NostrConnectAccount;

  const AccountType = account.constructor as { plaintextKey?: boolean };
  const remembered = !AccountType.plaintextKey;
  const locked = account instanceof PasswordAccount && !account.unlocked;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-4 p-4 border-b border-base-300">
        <img
          src={profile?.picture || `https://robohash.org/${account.pubkey}.png`}
          alt=""
          className="w-16 h-16 rounded-full object-cover bg-base-200"
        />
        <div className="flex flex-col min-w-0 flex-1">
          <span className="text-lg font-semibold truncate">{getDisplayName(profile, user.npub.slice(0, 12))}</span>
          {profile?.dnsIdentity && <span className="text-base-content/60 truncate">{profile.dnsIdentity}</span>}
          <div className="flex gap-2 pt-1">
            <span className="badge badge-ghost">{ACCOUNT_LABELS[account.type] ?? account.type}</span>
            <span
              className={`badge ${remembered ? "badge-ghost" : "badge-warning"}`}
              title={remembered ? "Saved in this browser" : "The key is never saved, it is gone after a reload"}
            >
              {remembered ? "Remembered" : "This visit only"}
            </span>
          </div>
        </div>
        <button
          className="btn"
          disabled={session.busy}
          title={remote ? "Sends a logout request to the remote signer and forgets this session" : undefined}
          onClick={() => session.run(() => signOut(account))}
        >
          {session.busy ? "Logging out…" : "Sign out"}
        </button>
        <button
          className="btn btn-error btn-outline"
          disabled={session.busy}
          onClick={() => session.run(() => forgetAccount(account))}
        >
          Forget
        </button>
        <ErrorLine error={session.error} />
      </div>

      <DetailRow label="npub" value={user.npub} />
      <DetailRow label="Pubkey" value={account.pubkey} />
      <DetailRow
        label="Encryption"
        value={[account.nip04 && "NIP-04", account.nip44 && "NIP-44"].filter(Boolean).join(", ") || "None"}
      />
      {getSignerDetails(account).map(([label, value]) => (
        <DetailRow key={label} label={label} value={value} />
      ))}

      <div className="p-4 space-y-3">
        <h3 className="font-semibold">Sign with this account</h3>
        {account instanceof ReadonlyAccount ? (
          <div className="text-base-content/60">Read-only accounts cannot sign</div>
        ) : locked ? (
          <UnlockPassword account={account} onUnlock={() => setUnlocked((n) => n + 1)} />
        ) : (
          <SignActions account={account} />
        )}
      </div>
    </div>
  );
}

export default function AccountsExample() {
  const accounts = use$(manager.accounts$);
  const active = use$(manager.active$);

  // The active account id when "Add account" was clicked, signing in to any account changes it and closes the panel
  const [addingFrom, setAddingFrom] = useState<string | null>(null);
  const adding = addingFrom !== null && addingFrom === active?.id;
  const showSignIn = !active || adding;

  return (
    <div className="flex min-h-0 grow">
      <aside className="w-72 shrink-0 border-e border-base-300 flex flex-col">
        <div className="px-3 py-2 border-b border-base-300">
          <h2 className="font-semibold">Remembered</h2>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {accounts.map((account) => (
            <AccountRow key={account.id} account={account} active={account.id === active?.id} />
          ))}
          <div className="p-3">
            <button
              className="btn btn-primary w-full"
              disabled={showSignIn}
              onClick={() => setAddingFrom(active?.id ?? null)}
            >
              <Plus className="w-4 h-4" /> Add account
            </button>
          </div>
        </div>
      </aside>

      <main className="min-w-0 flex-1 overflow-y-auto">
        {showSignIn ? (
          <>
            {adding && (
              <div className="flex items-center justify-between px-4 py-2 border-b border-base-300">
                <h2 className="font-semibold">Add an account</h2>
                <button className="btn btn-ghost btn-square" title="Cancel" onClick={() => setAddingFrom(null)}>
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}
            <SignInPanel />
          </>
        ) : (
          <AccountDetails key={active.id} account={active} />
        )}
      </main>
    </div>
  );
}
