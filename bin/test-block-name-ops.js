"use strict";

process.env.BTCEXP_COIN = "NMC";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const pug = require("pug");
const nameApi = require("../app/api/nameApi.js");

const routerPath = path.join(__dirname, "../routes/baseRouter.js");
const routerSource = fs.readFileSync(routerPath, "utf8");
const blockHash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const nameTx = {
	txid: "name-tx",
	blockhash: blockHash,
	blocktime: 1700000000,
	vin: [{coinbase: "", sequence: 0}],
	vout: [{
		scriptPubKey: {
			nameOp: {
				op: "name_update",
				name: "d/example",
				name_encoding: "utf8",
				value: "{\"ip\":\"192.0.2.1\"}",
				value_encoding: "utf8",
			},
		},
	}],
};
const plainTx = {
	txid: "plain-tx",
	vin: [{coinbase: "", sequence: 0}],
	vout: [{scriptPubKey: {}}],
};

const config = {
	demoSite: false,
	site: {blockTxPageSize: 20},
};
const appGlobal = {
	prunedBlockchain: false,
	specialBlocks: {},
};
const utils = {
	perfLogNewItem: () => ({perfId: "test", perfResults: {}}),
	timePromise: async (label, callback) => await callback(),
	awaitPromises: async promises => await Promise.all(promises),
	asHash: value => value,
	ellipsizeMiddle: value => value,
	logError: (label, error) => ({label, message: error.message}),
};

function loadBlockHandler(route, nextRoute, coreApi) {
	const routeStart = routerSource.indexOf(`router.get("${route}", asyncHandler(`);
	assert.notEqual(routeStart, -1, `route ${route} must exist`);
	const handlerStart = routerSource.indexOf("async (req, res, next) =>", routeStart);
	const nextRouteStart = routerSource.indexOf(`router.get("${nextRoute}"`, handlerStart);
	const handlerEnd = routerSource.lastIndexOf("}));", nextRouteStart);
	assert.ok(handlerStart > routeStart && handlerEnd > handlerStart);
	const handlerSource = routerSource.slice(handlerStart, handlerEnd + 1);

	// Execute the production route body with only its external dependencies
	// replaced. No express application, node, or network access is required.
	const factory = new Function(
		"coreApi", "nameApi", "config", "utils", "global", "coinConfig", "debugLog",
		`return (${handlerSource});`
	);
	return factory(coreApi, nameApi, config, utils, appGlobal, {name: "Namecoin"}, () => {});
}

function blockResult() {
	return {
		getblock: {hash: blockHash, height: 123, nTx: 2},
		transactions: [plainTx, nameTx],
		txInputsByTransaction: {},
	};
}

async function exerciseRoute(kind) {
	const calls = [];
	const coreApi = {
		getBlockByHeight: async height => {
			calls.push(["height", height]);
			return {hash: blockHash, height};
		},
		getBlockByHashWithTransactions: async (hash, limit, offset) => {
			calls.push(["transactions", hash, limit, offset]);
			return blockResult();
		},
		getBlockStats: async hash => {
			calls.push(["stats", hash]);
			return {};
		},
	};
	const byHeight = kind === "height";
	const handler = loadBlockHandler(
		byHeight ? "/block-height/:blockHeight" : "/block/:blockHash",
		byHeight ? "/block/:blockHash" : "/predicted-blocks",
		coreApi
	);
	let renderedView = null;
	let nextCalled = false;
	const req = {
		params: byHeight ? {blockHeight: "123"} : {blockHash},
		query: {},
	};
	const res = {
		locals: {pageErrors: []},
		render: view => {
			renderedView = view;
		},
	};

	await handler(req, res, () => {
		nextCalled = true;
	});

	assert.equal(renderedView, "block");
	assert.equal(nextCalled, true);
	assert.deepEqual(res.locals.pageErrors, []);
	assert.equal(res.locals.userMessageMarkdown, undefined);
	assert.ok(
		res.locals.nameOpsByTxid,
		`${kind} route must expose decoded name operations to block.pug`
	);
	assert.deepEqual(Object.keys(res.locals.nameOpsByTxid), ["name-tx"]);
	assert.equal(res.locals.nameOpsByTxid["plain-tx"], undefined);
	const row = res.locals.nameOpsByTxid["name-tx"][0];
	assert.equal(row.op, "name_update");
	assert.equal(row.name, "d/example");
	assert.equal(row.vout, 0);
	assert.equal(row.namespace.namespace, "d");
	assert.equal(row.valueRender.kind, "json");
	assert.match(row.valueRender.display, /192\.0\.2\.1/);
	assert.ok(calls.some(call => call[0] === "transactions" && call[1] === blockHash));
	if (byHeight) {
		assert.deepEqual(calls.find(call => call[0] === "height"), ["height", 123]);
	} else {
		assert.equal(calls.some(call => call[0] === "height"), false);
	}

	return row;
}

(async () => {
	const heightRow = await exerciseRoute("height");
	const hashRow = await exerciseRoute("hash");
	assert.deepEqual(hashRow, heightRow);
	console.log("PASS: both block routes collect and decode visible name operations");

	const blockTemplatePath = path.join(__dirname, "../views/block.pug");
	const blockTemplate = fs.readFileSync(blockTemplatePath, "utf8");
	assert.match(
		blockTemplate,
		/\+txList\([^\n]*nameOpsByTxid:\s*nameOpsByTxid/,
		"block.pug must pass the route's map through txList options"
	);
	pug.compileFile(blockTemplatePath);
	console.log("PASS: block template hands name operations to the shared transaction list");

	const mixinPath = path.join(__dirname, "../views/includes/name-op-mixins.pug");
	const html = pug.render("include name-op-mixins.pug\n+nameOpRowCompact(row)", {
		filename: mixinPath,
		basedir: path.dirname(mixinPath),
		row: heightRow,
		utils: {nameUrl: name => "./name/" + name},
	});
	assert.match(html, /name_update/);
	assert.match(html, /d\/example/);
	assert.match(html, /192\.0\.2\.1/);
	assert.match(html, /href="\.\/name\/d\/example"/);
	console.log("PASS: the collected block row renders its badge, name link, and decoded value");
})().then(() => {
	process.exit(0);
}).catch(error => {
	console.error(error);
	process.exit(1);
});
