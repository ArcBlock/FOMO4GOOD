import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { arcHome } from "./runtime.mjs";
const require = createRequire(
	resolve(arcHome, "runtimes/cloudflare/package.json"),
);
const { Miniflare } = require("miniflare");
const { applyMigrations, collectMigrations } = await import(
	resolve(arcHome, "runtimes/cloudflare/scripts/apply-d1-migrations.mjs")
);
const worker = {
	name: "fomo-provider",
	modules: [{ type: "ESModule", path: resolve("dist/worker/index.mjs") }],
	compatibilityDate: "2026-09-15",
	compatibilityFlags: ["nodejs_compat"],
	durableObjects: { FOMO_CAMPAIGN: "FomoCampaign" },
	d1Databases: { FOMO_INDEX: "fomo-test" },
	r2Buckets: { FOMO_OBJECTS: "fomo-test" },
	bindings: {
		FOMO_MODE: "practice",
		FOMO_ORIGIN: "http://localhost:4931",
		FOMO_OWNER_DID: "did:abt:fomo-worker-test",
		FOMO_INSTANCE_DID: "did:abt:fomo-campaign-test",
	},
};
const host = {
	name: "test-host",
	modules: [{ type: "ESModule", path: resolve("dist/worker/test-host.mjs") }],
	compatibilityDate: "2026-09-15",
	compatibilityFlags: ["nodejs_compat"],
	serviceBindings: { FOMO_PROVIDER: "fomo-provider" },
};
const gateway = {
	name: "gateway",
	modules: [{ type: "ESModule", path: resolve("dist/worker/gateway.mjs") }],
	compatibilityDate: "2026-09-15",
	compatibilityFlags: ["nodejs_compat"],
	bindings: {
		FOMO_ORIGIN: "https://game.test",
	},
	serviceBindings: {
		FOMO_PROVIDER: "fomo-provider",
	},
	ratelimits: { FOMO_RATE_LIMITER: { simple: { limit: 30, period: 60 } } },
};
const mf = new Miniflare({ workers: [host, worker, gateway] });
try {
	await mf.ready;
	await applyMigrations(
		await mf.getD1Database("FOMO_INDEX", "fomo-provider"),
		await collectMigrations({ owner: "did-space" }),
	);
	const call = async (method, path, args) => {
		const response = await mf.dispatchFetch("https://internal/afs/" + method, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ path, args }),
		});
		const result = await response.json();
		assert.equal(response.status, 200, JSON.stringify(result));
		assert.notEqual(result.success, false, JSON.stringify(result));
		return result;
	};
	const token = "a".repeat(64),
		input = {
			amount: "5",
			team: "dogs",
			name: "Worker test",
			requestId: crypto.randomUUID(),
		};
	assert.equal(
		(await call("exec", "/practice/.actions/session", { token })).data.balance,
		"1000",
	);
	assert.equal(
		(await call("exec", "/practice/.actions/donate", { token, input })).data
			.wallet.balance,
		"995",
	);
	assert.equal(
		(await call("exec", "/practice/.actions/donate", { token, input })).data
			.wallet.balance,
		"995",
	);
	const practice = (await call("read", "/practice")).data.content;
	assert.equal(practice.community, "5");
	assert.equal(practice.currency, "FUSD");
	assert.equal(practice.wallet, null);
	assert.equal((await call("read", "/real")).data.content.community, "0");
	await mf.setOptions({
		workers: [
			host,
			{ ...worker, bindings: { ...worker.bindings, TEST_RESTART: "2" } },
			gateway,
		],
	}); // Recreate isolates while retaining Miniflare storage.
	assert.equal(
		(await call("exec", "/practice/.actions/session", { token })).data.balance,
		"995",
	);
	const denied = await mf.dispatchFetch("https://internal/afs/read", {
		method: "POST",
		body: JSON.stringify({ path: "/campaign/ledger.json" }),
	});
	assert.equal(denied.status, 400);
	assert.equal((await denied.json()).transportRejected, true);
	const edge = await mf.getWorker("gateway");
	const post = (path, body, cookie = "", origin = "https://game.test") =>
		edge.fetch("https://game.test" + path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: origin,
				Cookie: cookie,
				"CF-Connecting-IP": "192.0.2.1",
			},
			body: JSON.stringify(body),
		});
	assert.equal(
		(await post("/arc/api/practice/session", {}, "", "https://evil.test")).status,
		403,
	);
	const session = await post("/arc/api/practice/session", {});
	assert.equal(session.status, 200);
	const cookie = session.headers.get("set-cookie").split(";")[0];
	assert.ok(session.headers.get("set-cookie").includes("HttpOnly"));
	assert.ok(session.headers.get("set-cookie").includes("Secure"));
	const gatewayInput = {
		...input,
		requestId: crypto.randomUUID(),
		token: "b".repeat(64),
	};
	const donated = await post("/arc/api/practice/donate", gatewayInput, cookie);
	assert.equal((await donated.json()).wallet.balance, "995");
	const state = await edge.fetch("https://game.test/arc/api/practice/state", {
		headers: { Cookie: cookie },
	});
	assert.equal((await state.json()).wallet.balance, "995");
	assert.equal(
		(await post("/arc/api/fomo/intents", { amount: "1", team: "dogs" }, cookie))
			.status,
		409,
	);
	assert.equal((await edge.fetch("https://game.test/afs/read")).status, 404);
	// Pages belong to ARC's native site, never to the API gateway.
	for (const path of ["/", "/rules/", "/practice/rules/", "/arc/practice/rules", "/en/practice/rules/"])
		assert.equal((await edge.fetch(`https://game.test${path}`)).status, 404);


	// Multiple cookie identities share a campaign deadline, never a wallet.
	const readPlayer = async (identity) => (await edge.fetch("https://game.test/arc/api/practice/state", { headers: { Cookie: identity } })).json();
	const beforeJoin = await readPlayer(cookie);
	const secondSession = await post("/arc/api/practice/session", {});
	const secondCookie = secondSession.headers.get("set-cookie").split(";")[0];
	const playerB = await secondSession.json();
	assert.equal(playerB.balance, "1000");
	assert.notEqual(secondCookie, cookie);
	assert.equal((await readPlayer(secondCookie)).round.endsAt, beforeJoin.round.endsAt);
	await new Promise(resolve => setTimeout(resolve, 30));
	const secondInput = { amount: "2", team: "trees", name: "Second player", requestId: crypto.randomUUID() };
	assert.equal((await post("/arc/api/practice/donate", secondInput, secondCookie)).status, 200);
	const reset = await readPlayer(cookie);
	assert.ok(reset.round.endsAt > beforeJoin.round.endsAt);
	assert.ok(reset.round.endsAt - reset.now <= 600000 && reset.round.endsAt - reset.now > 590000);
	assert.equal(reset.round.team, "trees");
	assert.equal(reset.wallet.balance, "995");
	assert.equal((await readPlayer(secondCookie)).wallet.balance, "998");
	assert.equal((await post("/arc/api/practice/donate", secondInput, secondCookie)).status, 200);
	assert.equal((await readPlayer(cookie)).round.endsAt, reset.round.endsAt);
	await Promise.all([
		post("/arc/api/practice/donate", { amount: "3", team: "water", requestId: crypto.randomUUID() }, cookie),
		post("/arc/api/practice/donate", { amount: "4", team: "internet", requestId: crypto.randomUUID() }, secondCookie),
	]);
	const finalA = await readPlayer(cookie), finalB = await readPlayer(secondCookie);
	assert.equal(finalA.round.endsAt, finalB.round.endsAt);
	assert.equal(finalA.wallet.balance, "992");
	assert.equal(finalB.wallet.balance, "994");
	assert.equal(Number(finalA.community) - Number(beforeJoin.community), 9);
	console.log("Multiple sessions: shared reset deadline, isolated balances, idempotent retries and concurrent donations passed.");

	console.log(
		"Gateway: service binding, origin/cookie identity, real-payment closure and API-only routing passed.",
	);
	console.log(
		"Workers runtime: DID Space persistence, retry dedup, restart, real/practice isolation and private-ledger denial passed.",
	);

	// Ended mainnet campaign stops polling RPC and does not arm the 2s watcher alarm loop.
	let endedRpcCalls = 0;
	const endedRpcServer = http.createServer((_req, res) => {
		endedRpcCalls++;
		res.writeHead(500);
		res.end("RPC should not be called after campaign end");
	});
	await new Promise((r) => endedRpcServer.listen(0, "127.0.0.1", r));
	const endedRpcPort = endedRpcServer.address().port;
	const endedMf = new Miniflare({
		workers: [
			{ ...host, serviceBindings: { FOMO_PROVIDER: "fomo-ended" } },
			{
				...worker,
				name: "fomo-ended",
				bindings: {
					FOMO_MODE: "mainnet",
					FOMO_ACCEPT_REAL: "1",
					FOMO_ORIGIN: "https://fomo4good.com",
					FOMO_OWNER_DID: "did:abt:fomo-worker-ended-test",
					FOMO_INSTANCE_DID: "did:abt:fomo-campaign-ended-test",
					FOMO_RECIPIENT: "0x985F6a6B60a0fFeaEC463EB7D912502e539F06eA",
					FOMO_RPC_URL: `http://127.0.0.1:${endedRpcPort}`,
					FOMO_CHAIN_ID: "5042",
					FOMO_START_BLOCK: "21255986",
					FOMO_STARTS_AT: "2026-09-16T00:00:00.000Z",
					FOMO_ENDS_AT: "2026-10-16T00:00:00.000Z",
				},
			},
		],
	});
	try {
		await endedMf.ready;
		await applyMigrations(
			await endedMf.getD1Database("FOMO_INDEX", "fomo-ended"),
			await collectMigrations({ owner: "did-space" }),
		);
		const readEnded = await endedMf.dispatchFetch("https://internal/afs/read", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ path: "/real" }),
		});
		assert.equal(readEnded.status, 200);
		const endedReal = (await readEnded.json()).data.content;
		assert.equal(endedReal.campaign.ended, true);
		assert.equal(endedReal.campaign.accepting, false);
		assert.equal(endedReal.watcher.stale, false);
		assert.equal(endedReal.watcher.error, undefined);
		// Wait past the 2s alarm interval to verify no background alarm fires RPC calls.
		await new Promise((r) => setTimeout(r, 2500));
		assert.equal(endedRpcCalls, 0);
		console.log("Ended campaign worker: 0 RPC calls and no 2s alarm loop after FOMO_ENDS_AT.");
	} finally {
		await endedMf.dispose();
		await new Promise((r) => endedRpcServer.close(r));
	}
} finally {
	await mf.dispose();
}
