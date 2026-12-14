// Local mode fetches cover art from the user's own machine, so a URL (or a
// redirect) naming localhost, a cloud metadata address or the LAN would reach
// services a Worker never could. This refuses hosts that resolve to any
// non-public address.
import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";

const nonPublic = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8], // "this network"
	["10.0.0.0", 8], // private
	["100.64.0.0", 10], // carrier-grade NAT, including Tailscale
	["127.0.0.0", 8], // loopback
	["169.254.0.0", 16], // link-local, including cloud metadata
	["172.16.0.0", 12], // private
	["192.0.0.0", 24], // IETF protocol assignments
	["192.0.2.0", 24], // documentation
	["192.88.99.0", 24], // 6to4 relay anycast
	["192.168.0.0", 16], // private
	["198.18.0.0", 15], // benchmarking
	["198.51.100.0", 24], // documentation
	["203.0.113.0", 24], // documentation
	["224.0.0.0", 3], // multicast, reserved and broadcast
] as const) {
	nonPublic.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
	["::", 96], // unspecified, loopback and IPv4-compatible
	["64:ff9b:1::", 48], // local-use NAT64
	["100::", 64], // discard
	["2001:db8::", 32], // documentation
	["2002::", 16], // 6to4, which can embed a private IPv4 address
	["fc00::", 7], // unique local
	["fe80::", 10], // link-local
	["fec0::", 10], // site-local
	["ff00::", 8], // multicast
] as const) {
	nonPublic.addSubnet(network, prefix, "ipv6");
}
// BlockList checks IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) against the
// IPv4 rules, so they need no rule of their own.

/**
 * Rejects unless every address `hostname` resolves to is public. IP literals
 * resolve to themselves. The fetch that follows resolves again, so this
 * stops plain URLs and redirects, not a DNS server that answers differently
 * the second time.
 */
export async function assertPublicHost(hostname: string): Promise<void> {
	// URL.hostname keeps the brackets around an IPv6 literal.
	const host = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
	let addresses: { address: string; family: number }[];
	try {
		addresses = await lookup(host, { all: true, verbatim: true });
	} catch {
		throw new Error(`Could not resolve the host ${hostname}.`);
	}
	if (
		addresses.length === 0 ||
		addresses.some(({ address, family }) =>
			nonPublic.check(address, family === 6 ? "ipv6" : "ipv4"),
		)
	) {
		throw new Error(
			`${hostname} is a private, loopback or reserved address, which this local server won't fetch.`,
		);
	}
}
