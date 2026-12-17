"use strict";

process.env.BTCEXP_COIN = "NMC";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const pug = require("pug");
const nameTxIndex = require("../app/api/nameTxIndex.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nmc-filter-times-"));
const paths = {
	statePath: path.join(tmp, "state.json"),
	opsLogPath: path.join(tmp, "ops.log"),
	timesPath: path.join(tmp, "times.json"),
};

function options(overrides = {}) {
	return Object.assign({}, paths, {
		batchSize: 4,
		batchDelayMs: 0,
		timestampBatchSize: 2,
		timestampSaveIntervalMs: 0,
		logger: () => {},
	}, overrides);
}

function block(height, time, ops) {
	return {
		height,
		time,
		tx: ops.map(([op, name], i) => ({
			txid: "tx" + height + "-" + i,
			vout: [{ scriptPubKey: { nameOp: { op, name } } }],
		})),
	};
}

async function run() {
	const fresh = nameTxIndex.createNameTxIndex(options());
	await fresh._loadOnly();
	await fresh.indexFetchedBlock(block(300, 3000, [["name_firstupdate", "d/alpha"]]));
	await fresh.indexFetchedBlock(block(200, 2000, [["name_update", "d/alpha"]]));
	await fresh.indexFetchedBlock(block(150, 1500, [["name_update", "d/alpha"]]));
	await fresh.indexFetchedBlock(block(120, 1200, [["name_firstupdate", "d/beta"]]));
	await fresh.indexFetchedBlock(block(100, 1000, [["name_firstupdate", "d/alpha"]]));

	const freshTimes = fresh.nameOperationTimestamps(["d/alpha", "d/beta", "d/missing"]);
	assert.deepEqual(freshTimes["d/alpha"], {
		firstFirstupdate: { height: 100, time: 1000 },
		lastFirstupdate: { height: 300, time: 3000 },
		lastUpdate: { height: 200, time: 2000 },
	});
	assert.deepEqual(freshTimes["d/beta"], {
		firstFirstupdate: { height: 120, time: 1200 },
		lastFirstupdate: { height: 120, time: 1200 },
		lastUpdate: null,
	});
	assert.deepEqual(freshTimes["d/missing"], { firstFirstupdate: null, lastFirstupdate: null, lastUpdate: null });
	const logged = fs.readFileSync(paths.opsLogPath, "utf8").trim().split("\n").map(JSON.parse);
	assert.equal(logged[0][4], 3000);
	console.log("PASS earliest/latest firstupdate, latest update, re-registration, and inline block times");

	fs.writeFileSync(paths.opsLogPath, [
		[200, 2, "d/legacy", "old-tx-2"],
		[150, 1, "d/legacy", "old-tx-4"],
		[120, 1, "d/only-first", "old-tx-3"],
		[100, 1, "d/legacy", "old-tx-1"],
	].map(JSON.stringify).join("\n") + "\n");
	fs.writeFileSync(paths.statePath, JSON.stringify({
		version: 1, backfillDone: 0, tipIndexed: 200, tipHash: null,
		totalOps: 4, namedOps: 4, complete: true, updatedAt: null,
	}));
	fs.rmSync(paths.timesPath, { force: true });
	const calls = [];
	const times = { 100: 1010, 120: 1210, 150: 1510, 200: 2010 };
	const legacy = nameTxIndex.createNameTxIndex(options({
		fetchBlockTimeByHeight: async h => { calls.push(h); return times[h]; },
	}));
	await legacy._loadOnly();
	assert.equal(legacy.nameOperationTimestamps(["d/legacy"])["d/legacy"].firstFirstupdate.time, null);
	assert.equal(legacy.nameOperationTimestamps(["d/legacy"])["d/legacy"].lastFirstupdate.time, null);
	await legacy._backfillBlockTimes();
	assert.deepEqual(calls.sort((a, b) => a - b), [100, 120, 150, 200]);
	assert.deepEqual(legacy.nameOperationTimestamps(["d/legacy"])["d/legacy"], {
		firstFirstupdate: { height: 100, time: 1010 },
		lastFirstupdate: { height: 150, time: 1510 },
		lastUpdate: { height: 200, time: 2010 },
	});
	assert.equal(legacy.indexStatus().timestamps.complete, true);
	assert.equal(fs.existsSync(paths.timesPath), true);
	console.log("PASS bounded legacy hydration and persistent time snapshot");

	const resumed = nameTxIndex.createNameTxIndex(options({
		fetchBlockTimeByHeight: async () => { throw new Error("snapshot miss"); },
	}));
	await resumed._loadOnly();
	assert.deepEqual(resumed.nameOperationTimestamps(["d/legacy"])["d/legacy"], {
		firstFirstupdate: { height: 100, time: 1010 },
		lastFirstupdate: { height: 150, time: 1510 },
		lastUpdate: { height: 200, time: 2010 },
	});
	await resumed._backfillBlockTimes();
	assert.equal(resumed.indexStatus().timestamps.total, 0);
	console.log("PASS restart reuses hydrated times without RPC");

	const originalCounts = nameTxIndex.countNameOpsByNames;
	const originalTimes = nameTxIndex.nameOperationTimestamps;
	try {
		nameTxIndex.countNameOpsByNames = names => ({
			window: Object.fromEntries(names.map(n => [n, 1])),
			allTime: Object.fromEntries(names.map(n => [n, 2])),
		});
		nameTxIndex.nameOperationTimestamps = names => Object.fromEntries(names.map(n => [n, {
			firstFirstupdate: { height: 100, time: 1000 },
			lastFirstupdate: { height: 300, time: 3000 },
			lastUpdate: null,
		}]));
		const page = nameTxIndex.countNameOpsForFilterPage(["d/one", "d/two"], 0, 2);
		assert.equal(page.timestamps["d/one"].firstFirstupdate.time, 1000);
		assert.equal(page.timestamps["d/one"].lastFirstupdate.time, 3000);
		assert.equal(page.timestamps["d/two"].lastUpdate, null);
	} finally {
		nameTxIndex.countNameOpsByNames = originalCounts;
		nameTxIndex.nameOperationTimestamps = originalTimes;
	}
	const filterTemplatePath = path.join(__dirname, "../views/includes/names-filter-txs.pug");
	pug.compileFile(filterTemplatePath);
	pug.compileFile(path.join(__dirname, "../views/names-filter.pug"));
	const filterSource = fs.readFileSync(filterTemplatePath, "utf8");
	assert.equal((filterSource.match(/\) last name_firstupdate\n/g) || []).length, 1);
	assert.equal(filterSource.includes("var __lastFirstupdate = __times.lastFirstupdate"), true);
	console.log("PASS filter-page batching, shared last-firstupdate column, and Pug compilation");
}

run().catch(error => {
	console.error(error);
	process.exitCode = 1;
}).finally(() => {
	fs.rmSync(tmp, { recursive: true, force: true });
	process.exit(process.exitCode || 0);
});
