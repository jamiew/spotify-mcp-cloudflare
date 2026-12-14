import { isIP } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { SpotifyClient } from "../spotify";
import { assertPublicHost } from "./public-host";

// Names resolve from this table; IP literals resolve to themselves, as real DNS does.
const DNS: Record<string, string[]> = {
	"images.example.com": ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"],
	"sneaky.example.com": ["93.184.215.14", "10.0.0.5"],
	localhost: ["127.0.0.1", "::1"],
};
vi.mock("node:dns/promises", () => ({
	lookup: async (host: string) => {
		const family = isIP(host);
		if (family) return [{ address: host, family }];
		const addresses = DNS[host];
		if (!addresses)
			throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
		return addresses.map((address) => ({ address, family: isIP(address) }));
	},
}));

const jpeg = () =>
	new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
		headers: { "Content-Type": "image/jpeg" },
	});
const redirectTo = (location: string) =>
	new Response(null, { status: 302, headers: { Location: location } });

/** A local-mode client whose network is `routes`, keyed by full URL. */
function localClient(routes: Record<string, () => Response>) {
	const fetched: string[] = [];
	const fetchImpl: typeof fetch = async (input) => {
		const url = String(input);
		fetched.push(url);
		return routes[url]?.() ?? new Response(null, { status: 404 });
	};
	const client = new SpotifyClient({
		tokenProvider: {
			getAccessToken: async () => "tok",
			refreshAccessToken: async () => "tok",
		},
		fetchImpl,
		checkExternalHost: assertPublicHost,
	});
	return { client, fetched };
}

describe("assertPublicHost", () => {
	it.each([
		"127.0.0.1",
		"169.254.169.254",
		"10.1.2.3",
		"172.20.0.1",
		"192.168.1.1",
		"100.100.100.100",
		"0.0.0.0",
		"[::1]",
		"[::ffff:127.0.0.1]",
		"[fd00::1]",
		"[fe80::1]",
		"localhost",
		"sneaky.example.com",
	])("refuses %s", async (host) => {
		await expect(assertPublicHost(host)).rejects.toThrow("private, loopback or reserved");
	});

	it("accepts a host whose every address is public", async () => {
		await expect(assertPublicHost("images.example.com")).resolves.toBeUndefined();
		await expect(assertPublicHost("[2606:4700::1111]")).resolves.toBeUndefined();
	});

	it("refuses a host that doesn't resolve", async () => {
		await expect(assertPublicHost("nowhere.invalid")).rejects.toThrow("Could not resolve");
	});
});

describe("local fetchExternal", () => {
	it("fetches a public https JPEG", async () => {
		const { client, fetched } = localClient({ "https://images.example.com/c.jpg": jpeg });
		const { response } = await client.fetchExternal("https://images.example.com/c.jpg");
		expect(response.headers.get("Content-Type")).toBe("image/jpeg");
		expect(fetched).toEqual(["https://images.example.com/c.jpg"]);
	});

	it.each([
		"https://127.0.0.1/c.jpg",
		"https://169.254.169.254/latest/meta-data/",
		"https://[::1]:8443/c.jpg",
		"https://localhost/c.jpg",
	])("never requests %s", async (url) => {
		const { client, fetched } = localClient({ [url]: jpeg });
		await expect(client.fetchExternal(url)).rejects.toThrow("private, loopback or reserved");
		expect(fetched).toEqual([]);
	});

	it.each([
		"https://127.0.0.1/c.jpg",
		"https://169.254.169.254/latest/meta-data/",
		"https://192.168.1.1/admin",
		"https://sneaky.example.com/c.jpg",
	])("refuses a redirect to %s", async (target) => {
		const { client, fetched } = localClient({
			"https://images.example.com/c.jpg": () => redirectTo(target),
			[target]: jpeg,
		});
		await expect(client.fetchExternal("https://images.example.com/c.jpg")).rejects.toThrow(
			"private, loopback or reserved",
		);
		expect(fetched).toEqual(["https://images.example.com/c.jpg"]);
	});

	it("refuses a redirect to plain http", async () => {
		const { client, fetched } = localClient({
			"https://images.example.com/c.jpg": () => redirectTo("http://images.example.com/c.jpg"),
			"http://images.example.com/c.jpg": jpeg,
		});
		await expect(client.fetchExternal("https://images.example.com/c.jpg")).rejects.toThrow(
			"non-https",
		);
		expect(fetched).toEqual(["https://images.example.com/c.jpg"]);
	});

	it("follows a redirect between public hosts", async () => {
		const { client, fetched } = localClient({
			"https://images.example.com/c.jpg": () => redirectTo("https://[2606:4700::1111]/c.jpg"),
			"https://[2606:4700::1111]/c.jpg": jpeg,
		});
		const { response } = await client.fetchExternal("https://images.example.com/c.jpg");
		expect(response.ok).toBe(true);
		expect(fetched).toHaveLength(2);
	});
});
