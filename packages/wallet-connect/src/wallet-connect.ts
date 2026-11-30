import { bytesToHex, hexToBytes, randomBytes } from "@noble/hashes/utils.js";
import { simpleTimeout } from "applesauce-core";
import { EncryptionMethod } from "applesauce-core/helpers";
import { EventSigner } from "applesauce-core";
import { finalizeEvent, getPublicKey, NostrEvent, verifyEvent } from "applesauce-core/helpers";
import { getCachedConversationKey, nip04, nip44 } from "applesauce-core/helpers/encryption";
import {
  BehaviorSubject,
  combineLatest,
  defer,
  filter,
  firstValueFrom,
  from,
  fromEvent,
  identity,
  ignoreElements,
  interval,
  lastValueFrom,
  map,
  merge,
  mergeMap,
  Observable,
  of,
  repeat,
  ReplaySubject,
  retry,
  share,
  Subscription,
  switchMap,
  take,
  takeUntil,
  tap,
  timer,
  toArray,
} from "rxjs";

import { WalletRequestFactory } from "./factories/index.js";
import { createWalletError } from "./helpers/error.js";
import {
  createWalletAuthURI,
  createWalletConnectURI,
  getPreferredEncryption,
  getWalletRequestEncryption,
  getWalletResponseRequestId,
  getWalletSupport,
  isValidWalletNotification,
  isValidWalletResponse,
  NotificationType,
  parseWalletConnectURI,
  supportsMethod,
  supportsNotifications,
  supportsNotificationType,
  unlockWalletNotification,
  unlockWalletResponse,
  WALLET_INFO_KIND,
  WALLET_LEGACY_NOTIFICATION_KIND,
  WALLET_NOTIFICATION_KIND,
  WALLET_RESPONSE_KIND,
  WalletAuthURI,
  WalletConnectEncryptionMethod,
  WalletConnectURI,
  WalletNotification,
  WalletNotificationEvent,
  WalletResponseEvent,
  WalletSupport,
} from "./helpers/index.js";
import {
  CommonWalletMethods,
  GetBalanceMethod,
  GetInfoMethod,
  ListTransactionsMethod,
  LookupInvoiceMethod,
  MakeInvoiceMethod,
  MultiPayInvoiceMethod,
  MultiPayKeysendMethod,
  PayInvoiceMethod,
  PayKeysendMethod,
  Transaction,
  TWalletMethod,
} from "./helpers/methods.js";
import {
  getConnectionMethods,
  NostrConnectionMethodsOptions,
  NostrPool,
  NostrPublishMethod,
  NostrSubscriptionMethod,
} from "./interop.js";

/** Node's 32-bit signed timer limit (~24.8 days); setTimeout delays beyond this overflow and clamp to ~1ms. */
const MAX_TIMER_DELAY = 2_147_483_647;

export type SerializedWalletConnect = WalletConnectURI;

export type WalletConnectOptions = NostrConnectionMethodsOptions & {
  /** The secret to use for the connection */
  secret: Uint8Array;
  /** The relays to use for the connection */
  relays: string[];
  /** The service pubkey to use for the connection (optional) */
  service?: string;
  /** Default timeout for RPC requests in milliseconds */
  timeout?: number;
  /** Whether to accept the relay hint from the wallet service */
  acceptRelayHint?: boolean;
  /** The state of a pending nostr+walletauth connection (used for restoring a client waiting for the service) */
  authState?: string;
  /** A synchronous method that verifies event hashes and signatures, defaulting to WalletConnect.verifyEvent */
  verifyEvent?: typeof verifyEvent;
};

export type WaitForPaidInvoice = MakeInvoiceMethod["response"]["result"] | LookupInvoiceMethod["request"]["params"];

export type WaitForPaidOptions = {
  /** Polling interval in milliseconds when payment_received notifications are not supported */
  pollInterval?: number;
};

/** Gets the relays a wallet service recommends in its info event, preferring NWC-08 relay tags over the legacy p tag hint */
function getServiceRelayHints(event: NostrEvent): string[] {
  const relays = event.tags.filter((t) => t[0] === "relay" && t[1]).map((t) => t[1]);
  if (relays.length > 0) return relays;

  const legacyRelay = event.tags.find((t) => t[0] === "p" && t[2])?.[2];
  return legacyRelay ? [legacyRelay] : [];
}

export class WalletConnect<Methods extends TWalletMethod = CommonWalletMethods> {
  /** A fallback method to use for subscriptionMethod if none is passed in when creating the client */
  static subscriptionMethod: NostrSubscriptionMethod | undefined = undefined;
  /** A fallback method to use for publishMethod if none is passed in when creating the client */
  static publishMethod: NostrPublishMethod | undefined = undefined;
  /** A fallback pool to use if none is pass in when creating the signer */
  static pool: NostrPool | undefined = undefined;
  /** The default event verifier for new instances */
  static verifyEvent: typeof verifyEvent = verifyEvent;

  /** A synchronous method that verifies wallet info, response, and notification events */
  verifyEvent: typeof verifyEvent;

  /** A method that is called when an event needs to be published */
  protected publishMethod: NostrPublishMethod;
  /** The active nostr subscription method */
  protected subscriptionMethod: NostrSubscriptionMethod;

  /** The local client signer */
  public readonly secret: Uint8Array;
  protected readonly signer: EventSigner;

  /** The relays to use for the connection */
  protected relays$ = new BehaviorSubject<string[]>([]);
  public get relays(): string[] {
    return this.relays$.value;
  }

  /** Whether to accept the relay hint from the wallet service */
  public acceptRelayHint: boolean;

  /** The random state the wallet service must echo in its info event for nostr+walletauth connections */
  public authState?: string;

  /** The wallet service public key ( unset if waiting for service ) */
  public service$ = new BehaviorSubject<string | undefined>(undefined);
  public get service(): string | undefined {
    return this.service$.value;
  }

  /** The wallet connect URI for this connection, or undefined if the service pubkey is not yet known */
  public get connectURI(): string | undefined {
    if (!this.service) return undefined;
    return createWalletConnectURI({ service: this.service, relays: this.relays, secret: bytesToHex(this.secret) });
  }

  /** Default timeout for requests */
  defaultTimeout: number;

  /** Observable for wallet info updates */
  support$: Observable<WalletSupport | null>;

  /** The preferred encryption method for the wallet */
  encryption$: Observable<WalletConnectEncryptionMethod>;

  /** Shared observable for all wallet response events and notifications */
  protected events$: Observable<NostrEvent>;

  /** Shared observable for all wallet notifications */
  notifications$: Observable<WalletNotification>;

  /** An internal observable for listening for the wallet service to connect */
  protected waitForService$: Observable<string>;

  constructor(options: WalletConnectOptions) {
    this.secret = options.secret;
    this.relays$.next(options.relays);
    this.acceptRelayHint = options.acceptRelayHint ?? true;
    this.authState = options.authState;
    this.service$.next(options.service);
    this.defaultTimeout = options.timeout || 30000; // 30 second default timeout
    this.verifyEvent = options.verifyEvent ?? WalletConnect.verifyEvent;

    // Create a signer for the factory
    this.signer = {
      getPublicKey: async () => getPublicKey(this.secret),
      signEvent: async (draft) => finalizeEvent(draft, this.secret),
      nip04: {
        encrypt: async (pubkey, plaintext) => nip04.encrypt(this.secret, pubkey, plaintext),
        decrypt: async (pubkey, ciphertext) => nip04.decrypt(this.secret, pubkey, ciphertext),
      },
      nip44: {
        encrypt: async (pubkey, plaintext) => nip44.encrypt(plaintext, getCachedConversationKey(this.secret, pubkey)),
        decrypt: async (pubkey, ciphertext) => nip44.decrypt(ciphertext, getCachedConversationKey(this.secret, pubkey)),
      },
    };

    // Get the subscription and publish methods
    const { subscriptionMethod, publishMethod } = getConnectionMethods(options, WalletConnect);

    // Use arrow functions so "this" isn't bound to the signer
    this.subscriptionMethod = (relays, filters) => subscriptionMethod(relays, filters);
    this.publishMethod = (relays, event) => publishMethod(relays, event);

    // Create shared observable for all wallet events
    this.events$ = combineLatest([this.service$, this.relays$]).pipe(
      switchMap(([service, relays]) => {
        const client = getPublicKey(this.secret);

        // If the service is not known yet, subscribe to a wallet info event tagging the client
        if (!service)
          return from(this.subscriptionMethod(relays, [{ kinds: [WALLET_INFO_KIND], "#p": [client] }])).pipe(
            // Keep the connection open indefinitely
            repeat(),
            // Retry on connection failure
            retry(),
            // Ignore strings (support for applesauce-relay)
            filter((event) => typeof event !== "string"),
          );

        return from(
          this.subscriptionMethod(relays, [
            // Subscribe to response events
            {
              kinds: [WALLET_RESPONSE_KIND, WALLET_NOTIFICATION_KIND, WALLET_LEGACY_NOTIFICATION_KIND],
              "#p": [client],
              authors: [service],
            },
            // Subscribe to wallet info events
            { kinds: [WALLET_INFO_KIND], authors: [service] },
          ]),
        ).pipe(
          // Keep the connection open indefinitely
          repeat(),
          // Retry on connection failure
          retry(),
          // Ignore strings (support for applesauce-relay)
          filter((event) => typeof event !== "string"),
          // Only include events from the wallet service
          filter((event) => event.pubkey === service),
        );
      }),
      // Only create a single subscription to the relays
      share({
        resetOnRefCountZero: () => timer(60000), // Keep subscription open for 1 minute after last unsubscribe
      }),
    );

    this.support$ = this.events$.pipe(
      filter((event) => event.kind === WALLET_INFO_KIND),
      // Ignore unauthenticated info events seen while waiting for the service
      filter((event) => event.pubkey === this.service),
      map((event) => getWalletSupport(event)),
      share({
        connector: () => new ReplaySubject<WalletSupport | null>(1),
        resetOnRefCountZero: () => timer(60000), // Keep info observable around for 1 minute after last unsubscribe
      }),
    );

    this.encryption$ = this.support$.pipe(map((info) => (info ? getPreferredEncryption(info) : "nip04")));

    this.notifications$ = this.events$.pipe(
      filter((event) => isValidWalletNotification(event)),
      mergeMap((event) => this.handleNotificationEvent(event)),
    );

    this.waitForService$ = defer(() =>
      // If service is already set, return it
      this.service$.value
        ? of(this.service$.value)
        : // Otherwise listen for new wallet info events
          this.events$.pipe(
            // Only listen for wallet info events
            filter((event) => event.kind === WALLET_INFO_KIND),
            // Anyone can publish an info event tagging the client, so only adopt an authenticated one
            filter((event) => this.isAuthorizedServiceInfo(event)),
            // Set the service to the pubkey of the wallet info event
            tap((event) => {
              // Set the service to the pubkey of the wallet info event
              this.service$.next(event.pubkey);

              // Switch to the relays recommended by the service if they are set
              if (this.acceptRelayHint) {
                const relays = getServiceRelayHints(event);
                if (relays.length > 0) this.relays$.next(relays);
              }
            }),
            // Get the service pubkey from the event
            map((event) => event.pubkey),
            // Complete after the first value
            take(1),
          ),
    ).pipe(
      // Only create a single subscription to avoid multiple side effects
      share(),
    );
  }

  /** Process response events and return WalletResponse or throw error */
  protected async handleResponseEvent<Method extends Methods>(
    event: WalletResponseEvent,
    encryption?: EncryptionMethod,
  ): Promise<Method["response"]> {
    if (!this.verifyEvent(event)) throw new Error("Invalid response event signature");

    const requestId = getWalletResponseRequestId(event);
    if (!requestId) throw new Error("Response missing request ID");

    const response = await unlockWalletResponse<Method>(event, this.signer, encryption);
    if (!response) throw new Error("Failed to decrypt or parse response");

    return response;
  }

  /** Handle notification events */
  protected async handleNotificationEvent(event: WalletNotificationEvent): Promise<WalletNotification> {
    if (!this.verifyEvent(event)) throw new Error("Invalid notification event signature");

    const notification = await unlockWalletNotification(event, this.signer);
    if (!notification) throw new Error("Failed to decrypt or parse notification");

    return notification;
  }

  /** Generic call method with generic type */
  genericCall<Method extends TWalletMethod>(
    method: Method["method"],
    params: Method["request"]["params"],
    options: { timeout?: number } = {},
  ): Observable<Method["response"] | Method["error"]> {
    if (!this.service) throw new Error("WalletConnect is not connected to a service");

    const timeout = options.timeout || this.defaultTimeout;

    // Keep negotiation in the stream so timing out also releases its subscription.
    return this.encryption$.pipe(
      // Use the first negotiation result, then release the negotiation subscription
      take(1),
      // Create and sign the request event once the encryption method is known
      switchMap((encryption) =>
        defer(() => WalletRequestFactory.create(this.service!, { method, params }, encryption).as(this.signer).sign()),
      ),
      // Then switch to the request observable
      switchMap((requestEvent) => {
        const encryption = getWalletRequestEncryption(requestEvent) === "nip44_v2" ? "nip44" : "nip04";

        // Create an observable that publishes the request event when subscribed to
        const request$ = defer(() => from(this.publishMethod(this.relays, requestEvent))).pipe(ignoreElements());

        // Create an observable that listens for response events
        const responses$ = this.events$.pipe(
          filter(isValidWalletResponse),
          filter((response) => getWalletResponseRequestId(response) === requestEvent.id),
          mergeMap((response) => this.handleResponseEvent(response, encryption)),
        );

        return merge(request$, responses$);
      }),
      // Bound negotiation and request creation until the first response; promises already running cannot be cancelled.
      simpleTimeout(timeout, "WalletConnect request timed out"),
    );
  }

  /** Request method with generic type */
  async genericRequest<Method extends TWalletMethod>(
    method: Method["method"],
    params: Method["request"]["params"],
    options: { timeout?: number } = {},
  ): Promise<Method["response"]["result"]> {
    const result = await firstValueFrom(this.genericCall<Method>(method, params, options));
    if (result.result_type !== method) throw new Error(`Unexpected response type: ${result.result_type}`);
    if (result.error) throw createWalletError(result.error.type, result.error.message);
    return result.result;
  }

  /** Call a method and return an observable of results */
  call<K extends Methods["method"]>(
    method: K,
    params: Extract<Methods, { method: K }>["request"]["params"],
    options: { timeout?: number } = {},
  ): Observable<Extract<Methods, { method: K }>["response"] | Extract<Methods, { method: K }>["error"]> {
    return this.genericCall(method, params, options);
  }

  /** Typed request method, returns the result or throws and error */
  async request<K extends Methods["method"]>(
    method: K,
    params: Extract<Methods, { method: K }>["request"]["params"],
    options: { timeout?: number } = {},
  ): Promise<Extract<Methods, { method: K }>["response"]["result"]> {
    return this.genericRequest<Extract<Methods, { method: K }>>(method as any, params, options);
  }

  /**
   * Listen for a type of notification
   * @returns a method to unsubscribe the listener
   */
  notification<T extends WalletNotification>(
    type: T["notification_type"],
    listener: (notification: T["notification"]) => any,
  ): Subscription {
    return this.notifications$.subscribe((notification) => {
      if (notification.notification_type === type) listener(notification.notification);
    });
  }

  /** Gets the nostr+walletauth URI for the connection and generates the state the wallet service must echo */
  getAuthURI(parts?: Omit<WalletAuthURI<Methods>, "client" | "relays" | "state">): string {
    this.authState ??= bytesToHex(randomBytes(16));

    return createWalletAuthURI<Methods>({
      ...parts,
      client: getPublicKey(this.secret),
      relays: this.relays,
      state: this.authState,
    });
  }

  /** Checks if a wallet info event is signed and carries the state from the nostr+walletauth URI */
  protected isAuthorizedServiceInfo(event: NostrEvent): boolean {
    if (!this.verifyEvent(event)) return false;

    // Without a known state the URI was created elsewhere, so only the signature can be checked
    if (this.authState === undefined) return true;

    return event.tags.some((t) => t[0] === "state" && t[1] === this.authState);
  }

  /** Wait for the wallet service to connect */
  async waitForService(abortSignal?: AbortSignal): Promise<string> {
    if (this.service) return this.service;

    // fromEvent only observes future aborts.
    if (abortSignal?.aborted) throw abortSignal.reason ?? new Error("Aborted");

    return await firstValueFrom(
      this.waitForService$.pipe(
        // Listen for abort signal
        abortSignal ? takeUntil(fromEvent(abortSignal, "abort")) : identity,
      ),
    );
  }

  // Convenience methods that return promises for easy API usage

  /** Get the wallet support info */
  getSupport(): Promise<WalletSupport | null> {
    return firstValueFrom(this.support$);
  }

  /** Check if the wallet supports a method */
  async supportsMethod(method: string): Promise<boolean> {
    const support = await this.getSupport();
    return support ? supportsMethod(support, method) : false;
  }

  /** Check if the wallet supports notifications */
  async supportsNotifications(): Promise<boolean> {
    const support = await this.getSupport();
    return support ? supportsNotifications(support) : false;
  }

  /** Check if the wallet supports a notification type */
  async supportsNotificationType(type: NotificationType): Promise<boolean> {
    const support = await this.getSupport();
    return support ? supportsNotificationType(support, type) : false;
  }

  // Methods for common types

  /** Pay a lightning invoice */
  async payInvoice(invoice: string, amount?: number): Promise<PayInvoiceMethod["response"]["result"]> {
    return await this.genericRequest<PayInvoiceMethod>("pay_invoice", { invoice, amount });
  }

  /** Pay multiple lightning invoices */
  async payMultipleInvoices(
    invoices: Array<{ id?: string; invoice: string; amount?: number }>,
  ): Promise<MultiPayInvoiceMethod["response"]["result"][]> {
    return await lastValueFrom(
      this.genericCall<MultiPayInvoiceMethod>("multi_pay_invoice", { invoices })
        .pipe(
          map((response) => {
            if (response.result_type !== "multi_pay_invoice")
              throw new Error(`Unexpected response type: ${response.result_type}`);
            if (response.error) throw createWalletError(response.error.type, response.error.message);

            return response.result;
          }),
        )
        .pipe(toArray()),
    );
  }

  /** Send a keysend payment */
  async payKeysend(
    pubkey: string,
    amount: number,
    preimage?: string,
    tlv_records?: Array<{ type: number; value: string }>,
  ): Promise<PayKeysendMethod["response"]["result"]> {
    return await this.genericRequest<PayKeysendMethod>("pay_keysend", { pubkey, amount, preimage, tlv_records });
  }

  /** Send multiple keysend payments */
  async payMultipleKeysend(
    keysends: Array<{
      id?: string;
      pubkey: string;
      amount: number;
      preimage?: string;
      tlv_records?: Array<{ type: number; value: string }>;
    }>,
  ): Promise<MultiPayKeysendMethod["response"]["result"][]> {
    return lastValueFrom(
      this.genericCall<MultiPayKeysendMethod>("multi_pay_keysend", { keysends }).pipe(
        map((response) => {
          if (response.result_type !== "multi_pay_keysend")
            throw new Error(`Unexpected response type: ${response.result_type}`);
          if (response.error) throw createWalletError(response.error.type, response.error.message);

          return response.result;
        }),
        toArray(),
      ),
    );
  }

  /** Create a new invoice */
  async makeInvoice(
    amount: number,
    options?: Omit<MakeInvoiceMethod["request"]["params"], "amount">,
  ): Promise<MakeInvoiceMethod["response"]["result"]> {
    return await this.genericRequest<MakeInvoiceMethod>("make_invoice", { amount, ...options });
  }

  /** Wait for an invoice to be paid, or reject when it expires */
  async waitForPaid(invoice: WaitForPaidInvoice, options: WaitForPaidOptions = {}): Promise<Transaction> {
    const transaction: Transaction =
      "state" in invoice ? invoice : await this.lookupInvoice(invoice.payment_hash, invoice.invoice);

    if (transaction.state === "settled") return Promise.resolve(transaction);
    if (!transaction.payment_hash) return Promise.reject(new Error("Invoice is missing payment hash"));

    const expiresAt = transaction.expires_at ? transaction.expires_at * 1000 : undefined;
    const now = Date.now();
    if (expiresAt && expiresAt <= now) return Promise.reject(new Error("Invoice expired"));

    const supportsNotifications = await this.supportsNotificationType("payment_received");
    if (!supportsNotifications) {
      return await firstValueFrom(
        interval(options.pollInterval ?? 5000).pipe(
          switchMap(() => this.lookupInvoice(transaction.payment_hash, transaction.invoice)),
          mergeMap((result) => {
            if (result.state === "settled") return of(result);
            if (result.state === "expired") throw new Error("Invoice expired");
            return [];
          }),
          // Skip the timeout operator entirely when there's no expiry — an Infinity delay
          // would clamp to ~1ms, causing an immediate spurious TimeoutError.
          expiresAt ? simpleTimeout(expiresAt - now) : identity,
        ),
      );
    }

    return new Promise((resolve, reject) => {
      const subscription = this.notification("payment_received", (payment) => {
        if (payment.payment_hash !== transaction.payment_hash) return;

        cleanup();
        resolve(payment);
      });

      // Clamp the delay to the 32-bit timer limit; invoices expiring further out than
      // ~24.8 days will reject at the cap instead of at the true expiry (accepted tradeoff,
      // since this callback rejects rather than re-arming and so cannot hot-loop).
      const timeout = expiresAt
        ? setTimeout(
            () => {
              cleanup();
              reject(new Error("Invoice expired"));
            },
            Math.min(expiresAt - now, MAX_TIMER_DELAY),
          )
        : undefined;

      function cleanup() {
        subscription.unsubscribe();
        if (timeout) clearTimeout(timeout);
      }
    });
  }

  /** Look up an invoice by payment hash or invoice string */
  async lookupInvoice(payment_hash?: string, invoice?: string): Promise<LookupInvoiceMethod["response"]["result"]> {
    return await this.genericRequest<LookupInvoiceMethod>("lookup_invoice", { payment_hash, invoice });
  }

  /** List transactions */
  async listTransactions(params?: {
    from?: number;
    until?: number;
    limit?: number;
    offset?: number;
    unpaid?: boolean;
    type?: "incoming" | "outgoing";
  }): Promise<ListTransactionsMethod["response"]["result"]> {
    return await this.genericRequest<ListTransactionsMethod>("list_transactions", params || {});
  }

  /** Get wallet balance */
  async getBalance(): Promise<GetBalanceMethod["response"]["result"]> {
    return await this.genericRequest<GetBalanceMethod>("get_balance", {});
  }

  /** Get wallet info */
  async getInfo(): Promise<GetInfoMethod["response"]["result"]> {
    return await this.genericRequest<GetInfoMethod>("get_info", {});
  }

  /** Serialize the WalletConnect instance */
  toJSON(): SerializedWalletConnect {
    if (!this.service) throw new Error("WalletConnect is not connected to a service");

    return {
      secret: bytesToHex(this.secret),
      service: this.service,
      relays: this.relays,
    };
  }

  /** Create a new WalletConnect instance from a serialized object */
  static fromJSON(
    json: SerializedWalletConnect,
    options?: Omit<WalletConnectOptions, "secret" | "relays" | "service">,
  ): WalletConnect {
    return new WalletConnect({
      ...options,
      secret: hexToBytes(json.secret),
      service: json.service,
      relays: json.relays,
    });
  }

  /** Create a new WalletConnect instance from a connection string */
  static fromConnectURI<Methods extends TWalletMethod = CommonWalletMethods>(
    connectionString: string,
    options?: Omit<WalletConnectOptions, "secret" | "relays" | "service">,
  ): WalletConnect<Methods> {
    const { secret, service, relays } = parseWalletConnectURI(connectionString);

    return new WalletConnect({
      ...options,
      secret: hexToBytes(secret),
      service,
      relays,
    });
  }
}
