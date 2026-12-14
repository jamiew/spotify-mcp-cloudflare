// Typed Spotify Web API client: transparent 401 refresh-and-retry, bounded 429
// backoff, per-attempt deadlines, Zod-validated responses, and per-endpoint-family
// fallback between the restricted (Feb 2026) and legacy API regimes.

import type { z } from "zod";

const API_BASE_URL = "https://api.spotify.com/v1";
const MAX_RATE_LIMIT_RETRIES = 2;
/** Longer Retry-After values go back to the caller instead of being waited out. */
const MAX_RETRY_AFTER_SECONDS = 5;
/** Deadline for one upstream attempt, headers and body together. */
const DEFAULT_TIMEOUT_MS = 15_000;
/** Redirects an external fetch (cover art) may follow before giving up. */
const MAX_EXTERNAL_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class SpotifyApiError extends Error {
	constructor(
		message: string,
		public status: number,
		public reason?: string,
	) {
		super(message);
		this.name = "SpotifyApiError";
	}
}

/** Authorization is gone for good (refresh failed or double 401). */
export class SpotifyAuthError extends Error {
	constructor() {
		super("Spotify authorization has lapsed. Reconnect this MCP server to Spotify.");
		this.name = "SpotifyAuthError";
	}
}

export class RateLimitedError extends Error {
	constructor(
		public retryAfterSeconds?: number,
		public quotaExceeded = false,
	) {
		super(
			quotaExceeded
				? "Spotify's API quota for this developer account is exhausted. Stop retrying; all its Development Mode apps share this quota."
				: retryAfterSeconds !== undefined
					? `Spotify is rate limiting. Retry after ${retryAfterSeconds} seconds.`
					: "Spotify is rate limiting right now. Wait a moment and try again.",
		);
		this.name = "RateLimitedError";
	}
}

export class ResponseShapeError extends Error {
	constructor(path: string, detail: string) {
		super(`Spotify returned an unexpected shape for ${path}: ${detail}`);
		this.name = "ResponseShapeError";
	}
}

export function isPremiumRequiredError(error: unknown): boolean {
	return (
		error instanceof SpotifyApiError &&
		error.status === 403 &&
		(error.reason ?? "").toUpperCase().includes("PREMIUM")
	);
}

export function isNoActiveDeviceError(error: unknown): boolean {
	return (
		error instanceof SpotifyApiError &&
		error.status === 404 &&
		(error.reason ?? "").toUpperCase().includes("NO_ACTIVE_DEVICE")
	);
}

export interface TokenProvider {
	/** Returns a currently valid access token, refreshing proactively near expiry. */
	getAccessToken(): Promise<string>;
	/** Forces a refresh (called after an unexpected 401). Returns the new token. */
	refreshAccessToken(): Promise<string>;
}

export interface RequestSpec {
	method?: "GET" | "POST" | "PUT" | "DELETE";
	query?: Record<string, string | number | boolean | undefined>;
	body?: unknown;
	/** Sends this verbatim instead of JSON. The playlist cover upload is image/jpeg. */
	raw?: { contentType: string; body: string };
}

export interface SpotifyClientOptions {
	tokenProvider: TokenProvider;
	fetchImpl?: typeof fetch;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/**
	 * Regime answers to share between clients. The regime belongs to the app,
	 * not the user, so a stateless server passes one set for every request.
	 */
	fallbackFamilies?: Set<string>;
	/** Cancels in-flight requests and retry waits, usually the MCP request's signal. */
	signal?: AbortSignal;
	timeoutMs?: number;
	/**
	 * Vets every host an external fetch reaches, redirects included, and
	 * rejects to refuse it. Local mode refuses private and loopback networks;
	 * a Worker can't reach those, so it passes none.
	 */
	checkExternalHost?: (hostname: string) => Promise<void>;
}

/** Settles with `work`, or rejects as soon as `signal` aborts. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted();
	const aborted = Promise.withResolvers<never>();
	const onAbort = () => aborted.reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([work, aborted.promise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = () => {
		clearTimeout(timer);
		reject(signal?.reason);
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		resolve();
	}, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

// 400 is here because the restricted /me/library endpoints reject rather than
// 404 when the app is on the legacy regime.
const REGIME_MISS_STATUSES = [400, 404, 405, 410];

export class SpotifyClient {
	private readonly options: SpotifyClientOptions;
	private readonly tokenProvider: TokenProvider;
	private readonly fetchImpl: typeof fetch;
	private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** Endpoint families confirmed to need their fallback path. */
	private readonly fallbackFamilies: Set<string>;
	private readonly signal: AbortSignal | undefined;
	private readonly timeoutMs: number;

	constructor(options: SpotifyClientOptions) {
		this.tokenProvider = options.tokenProvider;
		// Bind: workers' native fetch throws "Illegal invocation" if called as a method.
		this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
		this.sleep = options.sleep ?? defaultSleep;
		this.fallbackFamilies = options.fallbackFamilies ?? new Set();
		this.signal = options.signal;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.options = { ...options, fallbackFamilies: this.fallbackFamilies };
	}

	/** The same client, cancelled by `signal`. Regime answers stay shared. */
	withSignal(signal: AbortSignal): SpotifyClient {
		return new SpotifyClient({ ...this.options, signal });
	}

	/**
	 * Fetches any https URL, such as cover art, under this client's
	 * cancellation and deadline. Redirects are followed by hand so each hop
	 * gets the same https and host checks as the first. Readers of the body
	 * should check the returned signal too.
	 */
	async fetchExternal(url: string): Promise<{ response: Response; signal: AbortSignal }> {
		const signal = this.attemptSignal();
		let target: URL;
		try {
			target = new URL(url);
		} catch {
			throw new Error("That is not a valid URL.");
		}
		for (let redirects = 0; ; redirects++) {
			if (target.protocol !== "https:") {
				throw new Error(
					redirects === 0
						? "The URL must use https."
						: "The URL redirected to a non-https address, which this server won't follow.",
				);
			}
			if (this.options.checkExternalHost) {
				await untilAborted(this.options.checkExternalHost(target.hostname), signal);
			}
			const response = await this.fetchImpl(target.href, { signal, redirect: "manual" });
			const location = response.headers.get("Location");
			if (!REDIRECT_STATUSES.has(response.status) || location === null) {
				return { response, signal };
			}
			await response.body?.cancel();
			if (redirects === MAX_EXTERNAL_REDIRECTS) {
				throw new Error(`The URL redirected more than ${MAX_EXTERNAL_REDIRECTS} times.`);
			}
			try {
				target = new URL(location, target);
			} catch {
				throw new Error("The URL redirected to an invalid address.");
			}
		}
	}

	private attemptSignal(): AbortSignal {
		const timeout = AbortSignal.timeout(this.timeoutMs);
		return this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
	}

	/**
	 * Waits for a token under this call's cancellation and deadline. Only the
	 * wait ends: the provider's work carries on, so a refresh that lands late
	 * still saves its rotated refresh token.
	 */
	private async token(get: () => Promise<string>): Promise<string> {
		const signal = this.attemptSignal();
		// Checked before get() so an aborted call never starts a refresh.
		signal.throwIfAborted();
		return untilAborted(get(), signal);
	}

	/** Request and Zod-parse a JSON response. Empty bodies parse as undefined. */
	async request<T>(path: string, schema: z.ZodType<T>, spec: RequestSpec = {}): Promise<T> {
		const response = await this.fetchOk(path, spec);
		const text = response.status === 204 ? "" : await response.text();
		let raw: unknown;
		try {
			raw = text.length === 0 ? undefined : JSON.parse(text);
		} catch {
			throw new ResponseShapeError(path, "response was not valid JSON");
		}
		const parsed = schema.safeParse(raw);
		if (!parsed.success) {
			const detail = parsed.error.issues
				.slice(0, 3)
				.map((i) => `${i.path.join(".")}: ${i.message}`)
				.join("; ");
			throw new ResponseShapeError(path, detail);
		}
		return parsed.data;
	}

	/**
	 * Request where the response body doesn't matter (mutations). Never parses
	 * it: player writes now answer 200 with an opaque plain-text token.
	 */
	async requestVoid(path: string, spec: RequestSpec = {}): Promise<void> {
		const response = await this.fetchOk(path, spec);
		await response.body?.cancel();
	}

	/**
	 * Tries the preferred request first (the restricted-regime shape, usually),
	 * falling back to the alternative when the status says the route isn't
	 * served, and remembering the answer for the session. Safe for mutations:
	 * those statuses mean the route wasn't served. Pass `fallbackOn` for routes
	 * Spotify withholds with a 403 instead, such as batch reads.
	 */
	async withFallback<T>(
		family: string,
		preferred: () => Promise<T>,
		fallback: () => Promise<T>,
		fallbackOn: number[] = REGIME_MISS_STATUSES,
	): Promise<T> {
		if (this.fallbackFamilies.has(family)) {
			return fallback();
		}
		try {
			return await preferred();
		} catch (error) {
			if (
				error instanceof SpotifyApiError &&
				fallbackOn.includes(error.status) &&
				// A 404 naming a playback problem is a real 404, not a regime miss.
				!isNoActiveDeviceError(error)
			) {
				// Only cache the family if the fallback works; a genuine not-found
				// fails both ways and caches nothing.
				const result = await fallback();
				this.fallbackFamilies.add(family);
				return result;
			}
			throw error;
		}
	}

	/** Sends the request, handling 401 refresh and 429 backoff; throws on any non-2xx. */
	private async fetchOk(path: string, spec: RequestSpec): Promise<Response> {
		const url = this.buildUrl(path, spec.query);
		let token = await this.token(() => this.tokenProvider.getAccessToken());
		let refreshed = false;
		let rateLimitRetries = 0;

		for (;;) {
			const response = await this.send(url, token, spec);

			if (response.status === 401) {
				if (refreshed) throw new SpotifyAuthError();
				refreshed = true;
				token = await this.token(() => this.tokenProvider.refreshAccessToken());
				continue;
			}

			if (response.status === 429) {
				// Since July 2026 quota is counted per developer account and a 429
				// carrying QUOTA_EXCEEDED cannot clear by waiting, so a retry only
				// burns the pool shared by every app on the account.
				if ((await this.extractReason(response))?.toUpperCase().includes("QUOTA_EXCEEDED")) {
					throw new RateLimitedError(this.retryAfterSeconds(response), true);
				}
				const waitSeconds = this.retryAfterSeconds(response) ?? 1;
				if (rateLimitRetries >= MAX_RATE_LIMIT_RETRIES || waitSeconds > MAX_RETRY_AFTER_SECONDS) {
					throw new RateLimitedError(waitSeconds);
				}
				rateLimitRetries += 1;
				await this.sleep(waitSeconds * 1000, this.signal);
				continue;
			}

			if (!response.ok) {
				throw new SpotifyApiError(
					`Spotify returned ${response.status} for ${spec.method ?? "GET"} ${path}`,
					response.status,
					await this.extractReason(response),
				);
			}

			return response;
		}
	}

	/** Walks offset pagination up to `total` items, `perRequest` at a time. */
	async paginate<T>(
		fetchPage: (limit: number, offset: number) => Promise<{ items: T[]; hasNext: boolean }>,
		{ total, perRequest }: { total: number; perRequest: number },
	): Promise<T[]> {
		const collected: T[] = [];
		let offset = 0;
		while (collected.length < total) {
			const limit = Math.min(perRequest, total - collected.length);
			const page = await fetchPage(limit, offset);
			collected.push(...page.items);
			if (page.items.length < limit || !page.hasNext) break;
			offset += page.items.length;
		}
		return collected.slice(0, total);
	}

	private buildUrl(
		path: string,
		query?: Record<string, string | number | boolean | undefined>,
	): string {
		const url = new URL(API_BASE_URL + path);
		if (query) {
			for (const [key, value] of Object.entries(query)) {
				if (value !== undefined) url.searchParams.set(key, String(value));
			}
		}
		return url.toString();
	}

	private async send(url: string, token: string, spec: RequestSpec): Promise<Response> {
		const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
		let body: string | undefined;
		if (spec.raw !== undefined) {
			headers["Content-Type"] = spec.raw.contentType;
			body = spec.raw.body;
		} else if (spec.body !== undefined) {
			headers["Content-Type"] = "application/json";
			body = JSON.stringify(spec.body);
		}
		return this.fetchImpl(url, {
			method: spec.method ?? "GET",
			headers,
			signal: this.attemptSignal(),
			...(body !== undefined ? { body } : {}),
		});
	}

	private retryAfterSeconds(response: Response): number | undefined {
		const header = response.headers.get("Retry-After");
		if (header === null) return undefined;
		const parsed = Number(header);
		return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
	}

	/** Pulls a machine-readable reason out of an error body. */
	private async extractReason(response: Response): Promise<string | undefined> {
		const text = await response.text().catch(() => "");
		if (text.length === 0) return undefined;
		try {
			const body: unknown = JSON.parse(text);
			if (typeof body === "object" && body !== null && "error" in body) {
				const err = body.error;
				if (typeof err === "object" && err !== null) {
					const reason = "reason" in err && typeof err.reason === "string" ? err.reason : undefined;
					const message =
						"message" in err && typeof err.message === "string" ? err.message : undefined;
					if (reason ?? message) return reason ?? message;
				}
				// OAuth-style bodies put a string in `error` and detail alongside it.
				if (typeof err === "string") {
					const description =
						"error_description" in body && typeof body.error_description === "string"
							? body.error_description
							: undefined;
					return description ? `${err}: ${description}` : err;
				}
			}
		} catch {
			// Not JSON: fall through to the raw body.
		}
		return text.slice(0, 200);
	}
}

/**
 * Reads the kind and id out of a `spotify:` URI or an open.spotify.com share
 * URL. Legacy playlist URIs (`spotify:user:x:playlist:y`) and local-file URIs
 * carry extra segments; the id is always the last one.
 */
function parseRef(ref: string): { kind: string; id: string } | undefined {
	if (ref.startsWith("spotify:")) {
		const parts = ref.split(":");
		const kind = parts[1] === "user" && parts[3] === "playlist" ? "playlist" : parts[1];
		const id = parts[parts.length - 1];
		return kind && id ? { kind, id } : undefined;
	}
	const url = /^https?:\/\/open\.spotify\.com\/(?:intl-[a-z]+\/)?([a-z]+)\/([A-Za-z0-9]+)/.exec(
		ref,
	);
	const kind = url?.[1];
	const id = url?.[2];
	return kind && id ? { kind, id } : undefined;
}

/** Normalizes a bare ID, `spotify:` URI or share URL into a full Spotify URI. */
export function toUri(kind: string, ref: string): string {
	const parsed = parseRef(ref);
	return parsed ? `spotify:${parsed.kind}:${parsed.id}` : `spotify:${kind}:${ref}`;
}

/**
 * Normalizes something to play or queue as an item: a track or an episode.
 * A bare ID carries no kind and is taken as a track.
 */
export function toPlayableUri(ref: string): string {
	const kind = parseRef(ref)?.kind ?? "track";
	if (kind !== "track" && kind !== "episode") {
		throw new Error(
			`Only tracks and episodes play or queue as items, got ${kind}. Play an album, show, artist or playlist with context_uri.`,
		);
	}
	return toUri(kind, ref);
}

/** Strips a `spotify:kind:` prefix or share-URL wrapper, returning the bare ID. */
export function toId(ref: string): string {
	return parseRef(ref)?.id ?? ref;
}
