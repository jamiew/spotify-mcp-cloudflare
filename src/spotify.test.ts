import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fakeSpotify, type SeenRequest, staticTokens } from "./fake-spotify";
import {
	RateLimitedError,
	ResponseShapeError,
	SpotifyApiError,
	SpotifyAuthError,
	SpotifyClient,
	toId,
	toUri,
} from "./spotify";

function makeClient(
	routes: Record<string, (seen: SeenRequest) => Response | Promise<Response>>,
	overrides: Partial<ConstructorParameters<typeof SpotifyClient>[0]> = {},
) {
	const fake = fakeSpotify(routes);
	const client = new SpotifyClient({
		tokenProvider: staticTokens(),
		fetchImpl: fake.fetchImpl,
		sleep: async () => {},
		...overrides,
	});
	return { client, seen: fake.seen };
}

const nameSchema = z.object({ name: z.string() });

describe("SpotifyClient", () => {
	it("refreshes and retries once on 401", async () => {
		let calls = 0;
		const { client, seen } = makeClient({
			"GET /v1/thing": () => {
				calls += 1;
				return calls === 1
					? Response.json({ error: { status: 401 } }, { status: 401 })
					: Response.json({ name: "after-refresh" });
			},
		});
		const res = await client.request("/thing", nameSchema);
		expect(res.name).toBe("after-refresh");
		expect(seen.map((s) => s.token)).toEqual(["tok", "tok2"]);
	});

	it("throws SpotifyAuthError when the refreshed token also 401s", async () => {
		const { client } = makeClient({
			"GET /v1/thing": () => Response.json({ error: { status: 401 } }, { status: 401 }),
		});
		await expect(client.request("/thing", nameSchema)).rejects.toThrow(SpotifyAuthError);
	});

	it.each([2, 5])("waits the full %i seconds before retrying", async (seconds) => {
		const waits: number[] = [];
		let calls = 0;
		const { client } = makeClient(
			{
				"GET /v1/thing": () => {
					calls += 1;
					return calls === 1
						? Response.json({}, { status: 429, headers: { "Retry-After": String(seconds) } })
						: Response.json({ name: "ok" });
				},
			},
			{
				sleep: async (ms) => {
					waits.push(ms);
				},
			},
		);
		const res = await client.request("/thing", nameSchema);
		expect(res.name).toBe("ok");
		expect(waits).toEqual([seconds * 1000]);
	});

	it("surfaces a long Retry-After without issuing an early retry", async () => {
		const waits: number[] = [];
		const { client, seen } = makeClient(
			{
				"GET /v1/thing": () =>
					Response.json({}, { status: 429, headers: { "Retry-After": "120" } }),
			},
			{
				sleep: async (ms) => {
					waits.push(ms);
				},
			},
		);
		await expect(client.request("/thing", nameSchema)).rejects.toMatchObject({
			name: "RateLimitedError",
			retryAfterSeconds: 120,
			quotaExceeded: false,
		});
		expect(seen).toHaveLength(1);
		expect(waits).toEqual([]);
	});

	it("gives up with RateLimitedError after two 429 retries", async () => {
		const { client, seen } = makeClient({
			"GET /v1/thing": () => Response.json({}, { status: 429 }),
		});
		await expect(client.request("/thing", nameSchema)).rejects.toThrow(RateLimitedError);
		expect(seen.length).toBe(3);
	});

	it("never retries a 429 that says the quota is exhausted", async () => {
		const { client, seen } = makeClient({
			"GET /v1/thing": () =>
				Response.json(
					{ error: { status: 429, message: "Quota exceeded", reason: "QUOTA_EXCEEDED" } },
					{ status: 429 },
				),
		});
		await expect(client.request("/thing", nameSchema)).rejects.toThrow(/quota/);
		expect(seen.length).toBe(1);
	});

	it("throws SpotifyApiError with the extracted reason on other failures", async () => {
		const { client } = makeClient({
			"PUT /v1/me/player/play": () =>
				Response.json({ error: { status: 403, reason: "PREMIUM_REQUIRED" } }, { status: 403 }),
		});
		const err = await client
			.requestVoid("/me/player/play", { method: "PUT" })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SpotifyApiError);
		expect(err).toMatchObject({ status: 403, reason: "PREMIUM_REQUIRED" });
	});

	it("throws ResponseShapeError when the response fails the schema", async () => {
		const { client } = makeClient({
			"GET /v1/thing": () => Response.json({ name: 42 }),
		});
		await expect(client.request("/thing", nameSchema)).rejects.toThrow(ResponseShapeError);
	});

	it("ignores an opaque 200 body on writes but still rejects it on reads", async () => {
		const { client } = makeClient({
			"PUT /v1/me/player/play": () => new Response("ngoJ7b86deZ_AnI3vANoPbW1vVo", { status: 200 }),
			"GET /v1/thing": () => new Response("ngoJ7b86deZ_AnI3vANoPbW1vVo", { status: 200 }),
		});
		await expect(client.requestVoid("/me/player/play", { method: "PUT" })).resolves.toBeUndefined();
		await expect(client.request("/thing", nameSchema)).rejects.toThrow(ResponseShapeError);
	});

	it("parses 204-no-content as undefined for optional schemas", async () => {
		const { client } = makeClient({
			"GET /v1/me/player": () => new Response(null, { status: 204 }),
		});
		const res = await client.request("/me/player", nameSchema.optional());
		expect(res).toBeUndefined();
	});

	it("aborts an in-flight request when the caller's signal aborts", async () => {
		const cancel = new AbortController();
		const { client, seen } = makeClient({ "GET /v1/thing": () => new Promise<never>(() => {}) });
		const pending = client.withSignal(cancel.signal).request("/thing", nameSchema);
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		cancel.abort(new Error("cancelled by client"));
		await expect(pending).rejects.toThrow("cancelled by client");
		expect(seen[0]?.signal?.aborted).toBe(true);
	});

	it("aborts a pending Retry-After wait instead of retrying", async () => {
		const cancel = new AbortController();
		const { client, seen } = makeClient(
			{
				"GET /v1/thing": () => {
					// The next macrotask, after the client has read the 429 and started waiting.
					setTimeout(() => cancel.abort(new Error("cancelled by client")), 0);
					return Response.json({}, { status: 429, headers: { "Retry-After": "5" } });
				},
			},
			// The real sleep, deliberately: ignoring the signal would hold this test for 5 seconds.
			{ sleep: undefined },
		);
		const started = Date.now();
		await expect(client.withSignal(cancel.signal).request("/thing", nameSchema)).rejects.toThrow(
			"cancelled by client",
		);
		expect(Date.now() - started).toBeLessThan(2000);
		expect(seen).toHaveLength(1);
	});

	it("gives up on an attempt that outlives its deadline", async () => {
		const { client } = makeClient(
			{ "GET /v1/thing": () => new Promise<never>(() => {}) },
			{ timeoutMs: 20 },
		);
		await expect(client.request("/thing", nameSchema)).rejects.toMatchObject({
			name: "TimeoutError",
		});
	});

	describe("with a stalled token provider", () => {
		const stalled = {
			getAccessToken: () => new Promise<string>(() => {}),
			refreshAccessToken: () => new Promise<string>(() => {}),
		};

		it("releases the caller when its signal aborts", async () => {
			const cancel = new AbortController();
			const { client, seen } = makeClient({}, { tokenProvider: stalled });
			const pending = client.withSignal(cancel.signal).request("/thing", nameSchema);
			cancel.abort(new Error("cancelled by client"));
			await expect(pending).rejects.toThrow("cancelled by client");
			expect(seen).toEqual([]);
		});

		it("releases the caller at the deadline, refresh included", async () => {
			const { client } = makeClient(
				{ "GET /v1/thing": () => Response.json({}, { status: 401 }) },
				{
					tokenProvider: { ...stalled, getAccessToken: async () => "tok" },
					timeoutMs: 20,
				},
			);
			await expect(client.request("/thing", nameSchema)).rejects.toMatchObject({
				name: "TimeoutError",
			});
		});
	});

	describe("withFallback", () => {
		it("falls back to legacy on 404 and caches the family", async () => {
			const { client, seen } = makeClient({
				"GET /v1/new-style": () =>
					Response.json({ error: { status: 404, message: "Service not found" } }, { status: 404 }),
				"GET /v1/legacy": () => Response.json({ name: "legacy" }),
			});
			const call = () =>
				client.withFallback(
					"fam",
					() => client.request("/new-style", nameSchema),
					() => client.request("/legacy", nameSchema),
				);
			expect((await call()).name).toBe("legacy");
			expect((await call()).name).toBe("legacy");
			// first call tried both paths; second went straight to legacy
			expect(seen.map((s) => s.path)).toEqual(["/v1/new-style", "/v1/legacy", "/v1/legacy"]);
		});

		it("does not fall back on a NO_ACTIVE_DEVICE 404", async () => {
			const { client, seen } = makeClient({
				"POST /v1/me/player/next": () =>
					Response.json({ error: { status: 404, reason: "NO_ACTIVE_DEVICE" } }, { status: 404 }),
			});
			const err = await client
				.withFallback(
					"playback",
					() => client.requestVoid("/me/player/next", { method: "POST" }),
					() => client.requestVoid("/never-called", { method: "POST" }),
				)
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(SpotifyApiError);
			expect(seen.map((s) => s.path)).toEqual(["/v1/me/player/next"]);
		});

		it("does not cache legacy when the legacy call also fails", async () => {
			const { client, seen } = makeClient({});
			const call = () =>
				client.withFallback(
					"fam",
					() => client.request("/a", nameSchema),
					() => client.request("/b", nameSchema),
				);
			await expect(call()).rejects.toThrow(SpotifyApiError);
			await expect(call()).rejects.toThrow(SpotifyApiError);
			// second call still tries the restricted path first: nothing was cached
			expect(seen.map((s) => s.path)).toEqual(["/v1/a", "/v1/b", "/v1/a", "/v1/b"]);
		});
	});

	it("paginates until the requested total or a short page", async () => {
		const pages: Record<string, string[]> = {
			"0": ["a", "b"],
			"2": ["c", "d"],
			"4": ["e"],
		};
		const { client } = makeClient({
			"GET /v1/list": (req) =>
				Response.json({ items: pages[req.query.get("offset") ?? "0"] ?? [] }),
		});
		const listSchema = z.object({ items: z.array(z.string()) });
		const items = await client.paginate<string>(
			async (limit, offset) => {
				const page = await client.request("/list", listSchema, { query: { limit, offset } });
				return { items: page.items, hasNext: true };
			},
			{ total: 10, perRequest: 2 },
		);
		expect(items).toEqual(["a", "b", "c", "d", "e"]);
	});
});

describe("toUri / toId", () => {
	it("normalizes ids and uris both directions", () => {
		expect(toUri("track", "abc")).toBe("spotify:track:abc");
		expect(toUri("track", "spotify:track:abc")).toBe("spotify:track:abc");
		expect(toId("spotify:playlist:xyz")).toBe("xyz");
		expect(toId("xyz")).toBe("xyz");
	});

	it("accepts share links and legacy playlist uris", () => {
		expect(toUri("track", "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=abc")).toBe(
			"spotify:track:4uLU6hMCjMI75M1A2tKUQC",
		);
		expect(toUri("track", "https://open.spotify.com/intl-de/album/1A2B")).toBe(
			"spotify:album:1A2B",
		);
		expect(toId("https://open.spotify.com/playlist/37i9dQZF1DX")).toBe("37i9dQZF1DX");
		expect(toId("spotify:user:someone:playlist:xyz")).toBe("xyz");
		expect(toUri("track", "spotify:local:a:b:c:1")).toBe("spotify:local:1");
	});
});
