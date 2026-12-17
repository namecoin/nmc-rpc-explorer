"use strict";

const debug = require("debug");
const debugLog = debug("btcexp:router");

const express = require('express');
const csrfApi = require('csurf');
const router = express.Router();
const util = require('util');
const moment = require('moment');
const qrcode = require('qrcode');
const bitcoinjs = require('bitcoinjs-lib');
const bip32 = require('bip32');
const bs58check = require('bs58check');
const { bech32, bech32m } = require("bech32");
const sha256 = require("crypto-js/sha256");
const hexEnc = require("crypto-js/enc-hex");
const Decimal = require("decimal.js");
const semver = require("semver");
const markdown = require("markdown-it")();
const asyncHandler = require("express-async-handler");

const utils = require('./../app/utils.js');
const coins = require("./../app/coins.js");
const config = require("./../app/config.js");
const coreApi = require("./../app/api/coreApi.js");
const addressApi = require("./../app/api/addressApi.js");
const rpcApi = require("./../app/api/rpcApi.js");
const nameApi = require("./../app/api/nameApi.js");
const btcQuotes = require("./../app/coins/btcQuotes.js");

const forceCsrf = csrfApi({ ignoreMethods: [] });

let noTxIndexMsg = "\n\nYour node does not have **txindex** enabled. Without it, you can only lookup wallet, mempool, and recently confirmed transactions by their **txid**. Searching for non-wallet transactions that were confirmed more than "+config.noTxIndexSearchDepth+" blocks ago is only possible if the confirmed block height is available.";

router.get("/", asyncHandler(async (req, res, next) => {
	try {
		if (req.session.host == null || req.session.host.trim() == "") {
			if (req.cookies['rpc-host']) {
				res.locals.host = req.cookies['rpc-host'];
			}

			if (req.cookies['rpc-port']) {
				res.locals.port = req.cookies['rpc-port'];
			}

			if (req.cookies['rpc-username']) {
				res.locals.username = req.cookies['rpc-username'];
			}

			res.render("connect");
			res.end();

			return;
		}

		const { perfId, perfResults } = utils.perfLogNewItem({action:"homepage"});
		res.locals.perfId = perfId;

		res.locals.homepage = true;
		
		// don't need timestamp on homepage "blocks-list", this flag disables
		res.locals.hideTimestampColumn = true;


		// variables used by blocks-list.pug
		res.locals.offset = 0;
		res.locals.sort = "desc";

		let feeConfTargets = [1, 6, 144, 1008];
		res.locals.feeConfTargets = feeConfTargets;


		let promises = [];

		promises.push(utils.timePromise("homepage.getMempoolInfo", async () => {
			res.locals.mempoolInfo = await coreApi.getMempoolInfo();
		}, perfResults));

		promises.push(utils.timePromise("homepage.getMiningInfo", async () => {
			res.locals.miningInfo = await coreApi.getMiningInfo();
		}, perfResults));

		promises.push(utils.timePromise("homepage.getSmartFeeEstimates", async () => {
			const rawSmartFeeEstimates = await coreApi.getSmartFeeEstimates("CONSERVATIVE", feeConfTargets);

			let smartFeeEstimates = {};

			for (let i = 0; i < feeConfTargets.length; i++) {
				let rawSmartFeeEstimate = rawSmartFeeEstimates[i];

				if (rawSmartFeeEstimate.errors) {
					smartFeeEstimates[feeConfTargets[i]] = "?";

				} else {
					smartFeeEstimates[feeConfTargets[i]] = parseInt(new Decimal(rawSmartFeeEstimate.feerate).times(coinConfig.baseCurrencyUnit.multiplier).dividedBy(1000));
				}
			}

			res.locals.smartFeeEstimates = smartFeeEstimates;
		}, perfResults));

		promises.push(utils.timePromise("homepage.getNetworkHashrate", async () => {
			res.locals.hashrate7d = await coreApi.getNetworkHashrate(1008);
		}, perfResults));

		promises.push(utils.timePromise("homepage.getNetworkHashrate", async () => {
			res.locals.hashrate30d = await coreApi.getNetworkHashrate(4320);
		}, perfResults));



		const getblockchaininfo = await utils.timePromise("homepage.getBlockchainInfo", async () => {
			return await coreApi.getBlockchainInfo();
		}, perfResults);


		res.locals.getblockchaininfo = getblockchaininfo;

		res.locals.difficultyPeriod = parseInt(Math.floor(getblockchaininfo.blocks / coinConfig.difficultyAdjustmentBlockCount));
			

		let blockHeights = [];
		if (getblockchaininfo.blocks) {
			// +1 to page size here so we have the next block to calculate T.T.M.
			for (let i = 0; i < (config.site.homepage.recentBlocksCount + 1); i++) {
				blockHeights.push(getblockchaininfo.blocks - i);
			}
		} else if (global.activeBlockchain == "regtest") {
			// hack: default regtest node returns getblockchaininfo.blocks=0, despite
			// having a genesis block; hack this to display the genesis block
			blockHeights.push(0);
		}

		promises.push(utils.timePromise("homepage.getBlocksStatsByHeight", async () => {
			const rawblockstats = await coreApi.getBlocksStatsByHeight(blockHeights);

			if (rawblockstats && rawblockstats.length > 0 && rawblockstats[0] != null) {
				res.locals.blockstatsByHeight = {};

				for (let i = 0; i < rawblockstats.length; i++) {
					let blockstats = rawblockstats[i];

					res.locals.blockstatsByHeight[blockstats.height] = blockstats;
				}
			}
		}, perfResults));

		promises.push(utils.timePromise("homepage.getBlockHeaderByHeight", async () => {
			let h = coinConfig.difficultyAdjustmentBlockCount * res.locals.difficultyPeriod;
			res.locals.difficultyPeriodFirstBlockHeader = await coreApi.getBlockHeaderByHeight(h);
		}, perfResults));

		promises.push(utils.timePromise("homepage.getBlocksByHeight", async () => {
			const latestBlocks = await coreApi.getBlocksByHeight(blockHeights);
			
			res.locals.latestBlocks = latestBlocks;
			res.locals.blocksUntilDifficultyAdjustment = ((res.locals.difficultyPeriod + 1) * coinConfig.difficultyAdjustmentBlockCount) - latestBlocks[0].height;
		}));

		
		let targetBlocksPerDay = 24 * 60 * 60 / global.coinConfig.targetBlockTimeSeconds;
		res.locals.targetBlocksPerDay = targetBlocksPerDay;

		if (false && getblockchaininfo.chain !== 'regtest') {
			/*promises.push(new Promise(async (resolve, reject) => {
				res.locals.txStats = await utils.timePromise("homepage.getTxStats", coreApi.getTxStats(targetBlocksPerDay / 4, -targetBlocksPerDay, "latest"));
				
				resolve();
			}));*/

			let chainTxStatsIntervals = [ [targetBlocksPerDay, "24 hours"], [7 * targetBlocksPerDay, "7 days"], [30 * targetBlocksPerDay, "30 days"] ]
				.filter(dat => dat[0] <= getblockchaininfo.blocks);

			res.locals.chainTxStats = {};
			for (let i = 0; i < chainTxStatsIntervals.length; i++) {
				promises.push(utils.timePromise(`homepage.getChainTxStats.${chainTxStatsIntervals[i][0]}`, async () => {
					res.locals.chainTxStats[chainTxStatsIntervals[i][0]] = await coreApi.getChainTxStats(chainTxStatsIntervals[i][0]);
				}, perfResults));
			}

			chainTxStatsIntervals.push([-1, "All time"]);
			res.locals.chainTxStatsIntervals = chainTxStatsIntervals;

			promises.push(utils.timePromise("homepage.getChainTxStats.allTime", async () => {
				res.locals.chainTxStats[-1] = await coreApi.getChainTxStats(getblockchaininfo.blocks - 1);
			}, perfResults));
		}

		/*promises.push(utils.timePromise("homepage.getblocktemplate", async () => {
			let nextBlockEstimate = await utils.timePromise("homepage.getNextBlockEstimate", async () => {
				return await coreApi.getNextBlockEstimate();
			}, perfResults);


			res.locals.nextBlockTemplate = nextBlockEstimate.blockTemplate;
			res.locals.nextBlockFeeRateGroups = nextBlockEstimate.feeRateGroups;

			res.locals.nextBlockMinFeeRate = nextBlockEstimate.minFeeRate;
			res.locals.nextBlockMaxFeeRate = nextBlockEstimate.maxFeeRate;
			res.locals.nextBlockMinFeeTxid = nextBlockEstimate.minFeeTxid;
			res.locals.nextBlockMaxFeeTxid = nextBlockEstimate.maxFeeTxid;

			res.locals.nextBlockTotalFees = nextBlockEstimate.totalFees;
		
		}, perfResults));*/


		await utils.awaitPromises(promises);



		let eraStartBlockHeader = res.locals.difficultyPeriodFirstBlockHeader;
		let currentBlock = res.locals.latestBlocks[0];

		res.locals.difficultyAdjustmentData = utils.difficultyAdjustmentEstimates(eraStartBlockHeader, currentBlock);

		res.locals.nextHalvingData = utils.nextHalvingEstimates(
			res.locals.difficultyPeriodFirstBlockHeader,
			res.locals.latestBlocks[0],
			res.locals.difficultyAdjustmentData);



		res.locals.perfResults = perfResults;


		await utils.timePromise("homepage.render", async () => {
			res.render("index");
		}, perfResults);

		next();

	} catch (err) {
		utils.logError("238023hw87gddd", err);
					
		res.locals.userMessage = "Error building page: " + err;

		await utils.timePromise("homepage.render", async () => {
			res.render("index");
		});

		next();
	}
}));

router.get("/node-details", asyncHandler(async (req, res, next) => {
	try {
		const { perfId, perfResults } = utils.perfLogNewItem({action:"node-details"});
		res.locals.perfId = perfId;

		const promises = [];

		promises.push(utils.timePromise("node-details.getBlockchainInfo", async () => {
			res.locals.getblockchaininfo = await coreApi.getBlockchainInfo();
		}, perfResults));

		promises.push(utils.timePromise("node-details.getDeploymentInfo", async () => {
			res.locals.getdeploymentinfo = await coreApi.getDeploymentInfo();
		}, perfResults));

		promises.push(utils.timePromise("node-details.getNetworkInfo", async () => {
			res.locals.getnetworkinfo = await coreApi.getNetworkInfo();
		}, perfResults));

		promises.push(utils.timePromise("node-details.getUptimeSeconds", async () => {
			res.locals.uptimeSeconds = await coreApi.getUptimeSeconds();
		}, perfResults));

		promises.push(utils.timePromise("node-details.getNetTotals", async () => {
			res.locals.getnettotals = await coreApi.getNetTotals();
		}, perfResults));


		await utils.awaitPromises(promises);


		res.locals.perfResults = perfResults;

		await utils.timePromise("node-details.render", async () => {
			res.render("node-details");
		}, perfResults);
		
		next();

	} catch (err) {
		utils.logError("32978efegdde", err);
					
		res.locals.userMessage = "Error building page: " + err;

		await utils.timePromise("node-details.render", async () => {
			res.render("node-details");
		});

		next();
	}
}));

router.get("/mempool-summary", asyncHandler(async (req, res, next) => {
	try {
		res.locals.satoshiPerByteBucketMaxima = coinConfig.feeSatoshiPerByteBucketMaxima;

		await utils.timePromise("mempool-summary/render", async () => {
			res.render("mempool-summary");
		});

		next();

	} catch (err) {
		utils.logError("390824yw7e332", err);
					
		res.locals.userMessage = "Error building page: " + err;

		res.render("mempool-summary");

		next();
	}
}));

router.get("/peers", asyncHandler(async (req, res, next) => {
	try {
		const { perfId, perfResults } = utils.perfLogNewItem({action:"peers"});
		res.locals.perfId = perfId;

		const promises = [];

		promises.push(utils.timePromise("peers.getPeerSummary", async () => {
			res.locals.peerSummary = await coreApi.getPeerSummary();
		}, perfResults));

		
		await utils.awaitPromises(promises);

		let peerSummary = res.locals.peerSummary;

		let peerIps = [];
		for (let i = 0; i < peerSummary.getpeerinfo.length; i++) {
			let ipWithPort = peerSummary.getpeerinfo[i].addr;
			if (ipWithPort.lastIndexOf(":") >= 0) {
				let ip = ipWithPort.substring(0, ipWithPort.lastIndexOf(":"));
				if (ip.trim().length > 0) {
					peerIps.push(ip.trim());
				}
			}
		}

		if (peerIps.length > 0) {
			res.locals.peerIpSummary = await utils.timePromise("peers.geoLocateIpAddresses", async () => {
				return await utils.geoLocateIpAddresses(peerIps)
			}, perfResults);
			
			res.locals.mapBoxComApiAccessKey = config.credentials.mapBoxComApiAccessKey;
		}


		await utils.timePromise("peers.render", async () => {
			res.render("peers");
		}, perfResults);

		next();

	} catch (err) {
		utils.logError("394rhweghe", err);
					
		res.locals.userMessage = "Error: " + err;

		await utils.timePromise("peers.render", async () => {
			res.render("peers");
		});

		next();
	}
}));

router.post("/connect", function(req, res, next) {
	let host = req.body.host;
	let port = req.body.port;
	let username = req.body.username;
	let password = req.body.password;

	res.cookie('rpc-host', host);
	res.cookie('rpc-port', port);
	res.cookie('rpc-username', username);

	req.session.host = host;
	req.session.port = port;
	req.session.username = username;

	let newClient = new bitcoinCore({
		host: host,
		port: port,
		username: username,
		password: password,
		timeout: 30000
	});

	debugLog("created new rpc client: " + newClient);

	global.rpcClient = newClient;

	req.session.userMessage = "<span class='font-weight-bold'>Connected via RPC</span>: " + username + " @ " + host + ":" + port;
	req.session.userMessageType = "success";

	res.redirect("/");
});

router.get("/disconnect", function(req, res, next) {
	res.cookie('rpc-host', "");
	res.cookie('rpc-port', "");
	res.cookie('rpc-username', "");

	req.session.host = "";
	req.session.port = "";
	req.session.username = "";

	debugLog("destroyed rpc client.");

	global.rpcClient = null;

	req.session.userMessage = "Disconnected from node.";
	req.session.userMessageType = "success";

	res.redirect("/");
});

router.get("/changeSetting", function(req, res, next) {
	if (req.query.name) {
		if (!req.session.userSettings) {
			req.session.userSettings = Object.create(null);
		}

		if (typeof req.query.name !== "string" || typeof req.query.value !== "string") {
			res.redirect(req.headers.referer);

			return;
		}

		if (req.query.name == "userTzOffset") {
			if (parseFloat(req.query.value) == NaN) {
				res.redirect(req.headers.referer);

				return;
			}
		}

		req.session.userSettings[req.query.name.toString()] = req.query.value.toString();

		let userSettings = JSON.parse(req.cookies["user-settings"] || "{}");
		userSettings[req.query.name] = req.query.value;

		res.cookie("user-settings", JSON.stringify(userSettings));
	}

	res.redirect(req.headers.referer);
});

router.get("/session-data", function(req, res, next) {
	if (req.query.action && req.query.data) {
		let action = req.query.action;
		let data = req.query.data;

		if (action == "add-rpc-favorite") {
			if (!req.session.favoriteRpcCommands) {
				req.session.favoriteRpcCommands = [];
			}

			if (!req.session.favoriteRpcCommands.includes(data)) {
				req.session.favoriteRpcCommands.push(data);
			}

			req.session.favoriteRpcCommands.sort();
		}

		if (action == "remove-rpc-favorite") {
			if (!req.session.favoriteRpcCommands) {
				req.session.favoriteRpcCommands = [];
			}

			if (req.session.favoriteRpcCommands.includes(data)) {
				req.session.favoriteRpcCommands.splice(req.session.favoriteRpcCommands.indexOf(data), 1);
			}
		}
	}

	res.redirect(req.headers.referer);
});

router.get("/user-settings", asyncHandler(async (req, res, next) => {
	await utils.timePromise("user-settings.render", async () => {
		res.render("user-settings");
	});

	next();
}));

router.get("/blocks", asyncHandler(async (req, res, next) => {
	try {
		const { perfId, perfResults } = utils.perfLogNewItem({action:"blocks"});
		res.locals.perfId = perfId;

		let limit = config.site.browseBlocksPageSize;
		let offset = 0;
		let sort = "desc";

		if (req.query.limit) {
			limit = parseInt(req.query.limit);

			// Cap page size on demo/privacy sites: an uncapped limit turns
			// one HTTP request into thousands of getblock RPC calls, and the
			// request-count rate limiter sees it as a single request.
			if ((config.demoSite || config.privacyMode) && limit > config.site.browseBlocksPageSize) {
				limit = config.site.browseBlocksPageSize;
			}
		}

		if (req.query.offset) {
			offset = parseInt(req.query.offset);
		}

		if (req.query.sort) {
			sort = req.query.sort;
		}

		res.locals.limit = limit;
		res.locals.offset = offset;
		res.locals.sort = sort;
		res.locals.paginationBaseUrl = "./blocks";

		// if pruning is active, global.pruneHeight is used when displaying this page
		// global.pruneHeight is updated whenever we send a getblockchaininfo RPC to the node

		let getblockchaininfo = await utils.timePromise("blocks.geoLocateIpAddresses", coreApi.getBlockchainInfo, perfResults);

		res.locals.blockCount = getblockchaininfo.blocks;
		res.locals.blockOffset = offset;

		let blockHeights = [];
		if (sort == "desc") {
			for (let i = (getblockchaininfo.blocks - offset); i > (getblockchaininfo.blocks - offset - limit - 1); i--) {
				if (i >= 0) {
					blockHeights.push(i);
				}
			}
		} else {
			for (let i = offset - 1; i < (offset + limit); i++) {
				if (i >= 0) {
					blockHeights.push(i);
				}
			}
		}

		blockHeights = blockHeights.filter((h) => {
			return h >= 0 && h <= getblockchaininfo.blocks;
		});


		let promises = [];

		promises.push(utils.timePromise("blocks.getBlocksByHeight", async () => {
			res.locals.blocks = await coreApi.getBlocksByHeight(blockHeights);
		}, perfResults));

		
		promises.push(utils.timePromise("blocks.getBlocksByHeight", async () => {
			try {
				let rawblockstats = await coreApi.getBlocksStatsByHeight(blockHeights);

				if (rawblockstats != null && rawblockstats.length > 0 && rawblockstats[0] != null) {
					res.locals.blockstatsByHeight = {};

					for (let i = 0; i < rawblockstats.length; i++) {
						let blockstats = rawblockstats[i];

						res.locals.blockstatsByHeight[blockstats.height] = blockstats;
					}
				}
			} catch (err) {
				if (!global.prunedBlockchain) {
					throw err;

				} else {
					// failure may be due to pruning, let it pass
					// TODO: be more discerning here...consider throwing something
				}
			}
		}, perfResults));


		await utils.awaitPromises(promises);

		await utils.timePromise("blocks.render", async () => {
			res.render("blocks");
		}, perfResults);

		next();

	} catch (err) {
		res.locals.pageErrors.push(utils.logError("32974hrbfbvc", err));

		res.locals.userMessage = "Error: " + err;

		await utils.timePromise("blocks.render", async () => {
			res.render("blocks");
		});

		next();
	}
}));

router.get("/mining-summary", asyncHandler(async (req, res, next) => {
	try {
		let getblockchaininfo = await utils.timePromise("mining-summary.getBlockchainInfo", coreApi.getBlockchainInfo);

		res.locals.currentBlockHeight = getblockchaininfo.blocks;

		await utils.timePromise("mining-summary.render", async () => {
			res.render("mining-summary");
		});

		next();

	} catch (err) {
		res.locals.pageErrors.push(utils.logError("39342heuges", err));

		res.locals.userMessage = "Error: " + err;

		res.render("mining-summary");

		next();
	}
}));

router.get("/xyzpub/:extendedPubkey", asyncHandler(async (req, res, next) => {
	try {
		const extendedPubkey = req.params.extendedPubkey;
		res.locals.extendedPubkey = extendedPubkey;

		
		let limit = 20;
		if (req.query.limit) {
			limit = parseInt(req.query.limit);

			// Cap page size on demo/privacy sites (same DoS vector as /blocks).
			if ((config.demoSite || config.privacyMode) && limit > 100) {
				limit = 100;
			}
		}
		res.locals.limit = limit;

		let offset = 0;
		if (req.query.offset) {
			offset = parseInt(req.query.offset);
		}
		res.locals.offset = offset;

		
		res.locals.paginationBaseUrl = `./xyzpub/${extendedPubkey}`;

		res.locals.metaTitle = `Extended Public Key: ${utils.ellipsizeMiddle(extendedPubkey, 24)}`;


		res.locals.relatedKeys = [];

		const xpub_tpub = global.activeBlockchain == "main" ? "xpub" : "tpub";
		const ypub_upub = global.activeBlockchain == "main" ? "ypub" : "upub";
		const zpub_vpub = global.activeBlockchain == "main" ? "zpub" : "vpub";

		res.locals.pubkeyType = "Unknown";
		res.locals.bip32Path = "Unknown";
		res.locals.pubkeyTypeDesc = null;
		res.locals.keyType = extendedPubkey.substring(0, 4);

		// if xpub/ypub/zpub convert to address under path m/0/0
		if (extendedPubkey.match(/^(xpub|tpub).*$/)) {
			res.locals.pubkeyType = "P2PKH";
			res.locals.pubkeyTypeDesc = "Pay to Public Key Hash";
			res.locals.bip32Path = "m/44'/0'";

			
			let xpub = extendedPubkey;
			if (!extendedPubkey.startsWith(xpub_tpub)) {
				xpub = utils.xpubChangeVersionBytes(extendedPubkey, xpub_tpub);
			}

			res.locals.receiveAddresses = utils.bip32Addresses(extendedPubkey, "p2pkh", 0, limit, offset);
			res.locals.changeAddresses = utils.bip32Addresses(extendedPubkey, "p2pkh", 1, limit, offset);

			if (!extendedPubkey.startsWith(xpub_tpub)) {
				res.locals.relatedKeys.push({
					keyType: xpub_tpub,
					key: utils.xpubChangeVersionBytes(xpub, xpub_tpub),
					bip32Path: "m/44'/0'",
					outputType: "P2PKH",
					firstAddresses: utils.bip32Addresses(xpub, "p2pkh", 0, 3, 0)
				});
			}

			res.locals.relatedKeys.push({
				keyType: xpub_tpub,
				key: extendedPubkey,
				bip32Path: "m/44'/0'",
				outputType: "P2PKH",
				firstAddresses: utils.bip32Addresses(xpub, "p2pkh", 0, 3, 0)
			});

			res.locals.relatedKeys.push({
				keyType: ypub_upub,
				key: utils.xpubChangeVersionBytes(xpub, ypub_upub),
				bip32Path: "m/49'/0'",
				outputType: "P2WPKH in P2SH",
				firstAddresses: utils.bip32Addresses(xpub, "p2sh(p2wpkh)", 0, 3, 0)
			});

			res.locals.relatedKeys.push({
				keyType: zpub_vpub,
				key: utils.xpubChangeVersionBytes(xpub, zpub_vpub),
				bip32Path: "m/84'/0'",
				outputType: "P2WPKH",
				firstAddresses: utils.bip32Addresses(xpub, "p2wpkh", 0, 3, 0)
			});

		} else if (extendedPubkey.match(/^(ypub|upub).*$/)) {
			res.locals.pubkeyType = "P2WPKH in P2SH";
			res.locals.pubkeyTypeDesc = "Pay to Witness Public Key Hash (P2WPKH) wrapped inside Pay to Script Hash (P2SH), aka Wrapped Segwit";
			res.locals.bip32Path = "m/49'/0'";

			const xpub = utils.xpubChangeVersionBytes(extendedPubkey, xpub_tpub);

			res.locals.receiveAddresses = utils.bip32Addresses(xpub, "p2sh(p2wpkh)", 0, limit, offset);
			res.locals.changeAddresses = utils.bip32Addresses(xpub, "p2sh(p2wpkh)", 1, limit, offset);

			res.locals.relatedKeys.push({
				keyType: xpub_tpub,
				key: xpub,
				bip32Path: "m/44'/0'",
				outputType: "P2PKH",
				firstAddresses: utils.bip32Addresses(xpub, "p2pkh", 0, 3, 0)
			});

			res.locals.relatedKeys.push({
				keyType: ypub_upub,
				key: extendedPubkey,
				bip32Path: "m/49'/0'",
				outputType: "P2WPKH in P2SH",
				firstAddresses: utils.bip32Addresses(xpub, "p2sh(p2wpkh)", 0, 3, 0)
			});

			res.locals.relatedKeys.push({
				keyType: zpub_vpub,
				key: utils.xpubChangeVersionBytes(xpub, zpub_vpub),
				bip32Path: "m/84'/0'",
				outputType: "P2WPKH",
				firstAddresses: utils.bip32Addresses(xpub, "p2wpkh", 0, 3, 0)
			});

		} else if (extendedPubkey.match(/^(zpub|vpub).*$/)) {
			res.locals.pubkeyType = "P2WPKH";
			res.locals.pubkeyTypeDesc = "Pay to Witness Public Key Hash, aka Native Segwit";
			res.locals.bip32Path = "m/84'/0'";

			const xpub = utils.xpubChangeVersionBytes(extendedPubkey, xpub_tpub);

			res.locals.receiveAddresses = utils.bip32Addresses(xpub, "p2wpkh", 0, limit, offset);
			res.locals.changeAddresses = utils.bip32Addresses(xpub, "p2wpkh", 1, limit, offset);

			res.locals.relatedKeys.push({
				keyType: xpub_tpub,
				key: xpub,
				bip32Path: "m/44'/0'",
				outputType: "P2PKH",
				firstAddresses: utils.bip32Addresses(xpub, "p2pkh", 0, 3, 0)
			});

			res.locals.relatedKeys.push({
				keyType: ypub_upub,
				key: utils.xpubChangeVersionBytes(xpub, ypub_upub),
				bip32Path: "m/49'/0'",
				outputType: "P2WPKH in P2SH",
				firstAddresses: utils.bip32Addresses(xpub, "p2sh(p2wpkh)", 0, 3, 0)
			});

			res.locals.relatedKeys.push({
				keyType: zpub_vpub,
				key: extendedPubkey,
				bip32Path: "m/84'/0'",
				outputType: "P2WPKH",
				firstAddresses: utils.bip32Addresses(xpub, "p2wpkh", 0, 3, 0)
			});

		} else if (extendedPubkey.startsWith("Ypub")) {
			res.locals.pubkeyType = "Multi-Sig P2WSH in P2SH";
			res.locals.bip32Path = "-";

		} else if (extendedPubkey.startsWith("Zpub")) {
			res.locals.pubkeyType = "Multi-Sig P2WSH";
			res.locals.bip32Path = "-";
		}

		// Cumulate balanceSat of all addresses
		res.locals.balanceSat = 0;

		// Loop over the 2 types addresses (first receive and then change)
		let allAddresses = [res.locals.receiveAddresses, res.locals.changeAddresses];
		res.locals.receiveAddresses = [];
		res.locals.changeAddresses = [];
		for (let i = 0; i < allAddresses.length; i++) {
			// Duplicate addresses and change them to addressDetails objects with 3 properties (address, balanceSat, txCount)
			let addresses = [...allAddresses[i]];
			for (let j = 0; j < addresses.length; j++) {
				const address = addresses[j];
				const validateaddressResult = await coreApi.getAddress(address);

				// No need to paginate request => use a high limit value
				const addressDetailsResult = await addressApi.getAddressDetails(address, validateaddressResult.scriptPubKey, "desc", 100, 0);

				// In case of errors, we just skip this address result
				if (Array.isArray(addressDetailsResult.errors) && addressDetailsResult.errors.length == 0) {
					res.locals.balanceSat += addressDetailsResult.addressDetails.balanceSat;
					const addressDetails = { ...addressDetailsResult.addressDetails, address};
					if (i == 0)
						res.locals.receiveAddresses.push(addressDetails);
					else
						res.locals.changeAddresses.push(addressDetails);
				}
			}
		}

		await utils.timePromise("extended-public-key.render", async () => {
			res.render("extended-public-key");
		});

		next();

	} catch (err) {
		res.locals.pageErrors.push(utils.logError("23r08uyhe7ege", err));

		res.locals.userMessage = "Error: " + err;

		await utils.timePromise("extended-public-key.render", async () => {
			res.render("extended-public-key");
		});

		next();
	}
}));

router.get("/block-stats", asyncHandler(async (req, res, next) => {
	if (semver.lt(global.btcNodeSemver, rpcApi.minRpcVersions.getblockstats)) {
		res.locals.rpcApiUnsupportedError = {rpc:"getblockstats", version:rpcApi.minRpcVersions.getblockstats};
	}

	try {
		const getblockchaininfo = await coreApi.getBlockchainInfo();
		res.locals.currentBlockHeight = getblockchaininfo.blocks;

		await utils.timePromise("block-stats.render", async () => {
			res.render("block-stats");
		});

		next();

	} catch(err) {
		res.locals.userMessage = "Error: " + err;

		await utils.timePromise("block-stats.render", async () => {
			res.render("block-stats");
		});

		next();
	};
}));

router.get("/mining-template", asyncHandler(async (req, res, next) => {
	// url changed
	res.redirect(301, "./next-block");
}));

router.get("/next-block", asyncHandler(async (req, res, next) => {
	const blockTemplate = await coreApi.getBlockTemplate();

	// Decorate the next-block transaction list with any pending name operations.
	// `getblocktemplate` returns stripped txs (no `vout[].scriptPubKey.nameOp`),
	// so we ask Namecoin Core for `name_pending` once and intersect by txid.
	// O(name-ops-in-mempool), not O(mempool size).
	let pendingNameOps = [];
	let pendingNameOpsError = null;
	try {
		const pending = await nameApi.namePending();
		if (Array.isArray(pending)) pendingNameOps = pending;
	} catch (err) {
		pendingNameOpsError = err.message || String(err);
	}

	const nameOpsByTxid = {};
	const nextBlockTxidSet = new Set(blockTemplate.transactions.map(t => t.txid));
	for (const p of pendingNameOps) {
		if (!p || !p.op || !p.txid) continue;
		if (!nextBlockTxidSet.has(p.txid)) continue;
		const valueRender = nameApi.renderNameValue(p.value, p.value_encoding);
		const row = {
			op: p.op,
			txid: p.txid,
			vout: typeof p.vout === "number" ? p.vout : null,
			name: p.name || null,
			name_encoding: p.name_encoding || null,
			namespace: p.name ? nameApi.splitNamespace(p.name) : null,
			value: p.value || null,
			value_encoding: p.value_encoding || null,
			valueRender,
			hash: p.hash || null,
			rand: p.rand || null,
		};
		if (!nameOpsByTxid[p.txid]) nameOpsByTxid[p.txid] = [];
		nameOpsByTxid[p.txid].push(row);
	}
	res.locals.nameOpsByTxid = nameOpsByTxid;
	res.locals.nameOpsTotal = Object.values(nameOpsByTxid).reduce((n, arr) => n + arr.length, 0);
	res.locals.nameOpsError = pendingNameOpsError;

	res.locals.minFeeRate = 1000000;
	res.locals.maxFeeRate = -1;
	res.locals.medianFeeRate = -1;

	const parentTxIndexes = new Set();
	blockTemplate.transactions.forEach(tx => {
		if (tx.depends && tx.depends.length > 0) {
			tx.depends.forEach(index => {
				parentTxIndexes.add(index);
			});
		}
	});

	let txIndex = 1;
	let feeRates = [];
	blockTemplate.transactions.forEach(tx => {
		let feeRate = tx.fee / tx.weight * 4;

		if (tx.depends && tx.depends.length > 0) {
			let totalFee = tx.fee;
			let totalWeight = tx.weight;

			tx.depends.forEach(index => {
				totalFee += blockTemplate.transactions[index - 1].fee;
				totalWeight += blockTemplate.transactions[index - 1].weight;
			});

			tx.avgFeeRate = totalFee / totalWeight * 4;
		}

		// txs that are ancestors should not be included in min/max
		// calculations since their native fee rate is different than
		// their effective fee rate (which takes descendant fee rates
		// into account)
		if (!parentTxIndexes.has(txIndex) && (!tx.depends || tx.depends.length == 0)) {
			feeRates.push(feeRate);

			if (feeRate > res.locals.maxFeeRate) {
				res.locals.maxFeeRate = feeRate;
			}

			if (feeRate < res.locals.minFeeRate) {
				res.locals.minFeeRate = feeRate;
			}
		}

		txIndex++;
	});

	if (feeRates.length > 0) {
		res.locals.medianFeeRate = feeRates[Math.floor(feeRates.length / 2)];
	}

	res.locals.blockTemplate = blockTemplate;

	
	await utils.timePromise("next-block.render", async () => {
		res.render("next-block");
	});

	next();
}));

router.get("/search", function(req, res, next) {
	res.render("search");

	next();
});

router.post("/search", function(req, res, next) {
	if (!req.body.query) {
		req.session.userMessage = "Enter a block height, block hash, or transaction id.";

		res.redirect("./");

		return;
	}

	let query = req.body.query.toLowerCase().trim();
	let rawCaseQuery = req.body.query.trim();

	req.session.query = req.body.query;

	// Namecoin name lookup: <namespace>/<label> (e.g. d/testls, id/m).
	// Use utils.nameUrl so the namespace separator stays a literal `/` in
	// the redirect path: Apache (a common reverse proxy) rejects encoded
	// slashes (%2F) with 404 by default (AllowEncodedSlashes Off).
	if (config.coin == "NMC" && /^[a-z0-9_]+\/[\x20-\x7e]{1,250}$/.test(rawCaseQuery)) {
		return res.redirect(utils.nameUrl(rawCaseQuery));
	}

	// xpub/ypub/zpub -> redirect: /xyzpub/XXX
	if (rawCaseQuery.match(/^(xpub|ypub|zpub|Ypub|Zpub).*$/)) {
		res.redirect(`./xyzpub/${rawCaseQuery}`);
		
		return;
	}

	// tpub/upub/vpub -> redirect: /xyzpub/XXX
	if (rawCaseQuery.match(/^(tpub|upub|vpub|Upub|Vpub).*$/)) {
		res.redirect(`./xyzpub/${rawCaseQuery}`);
		
		return;
	}
	
	
	// Support txid@height lookups
	if (/^[a-f0-9]{64}@\d+$/.test(query)) {
		return res.redirect("./tx/" + query);
	}

	let parseAddressData = utils.tryParseAddress(rawCaseQuery);

	if (false) {
		if (parseAddressData.errors) {
			parseAddressData.errors.forEach(err => {
				utils.logError("19238rfehdusd", err, {address:query});
			});
		}
	}

	if (parseAddressData.parsedAddress) {
		res.redirect("./address/" + rawCaseQuery);

	} else if (query.length == 64) {
		coreApi.getRawTransaction(query).then(function(tx) {
			res.redirect("./tx/" + query);

		}).catch(function(err) {
			coreApi.getBlockByHash(query).then(function(blockByHash) {
				res.redirect("./block/" + query);

			}).catch(function(err) {
				req.session.userMessage = "No results found for query: " + query;

				if (!global.txindexAvailable) {
					req.session.userMessage += noTxIndexMsg;
				}
				
				res.redirect("./");
			});
		});

	} else if (!isNaN(query)) {
		coreApi.getBlockByHeight(parseInt(query)).then(function(blockByHeight) {
			res.redirect("./block-height/" + query);
			
		}).catch(function(err) {
			req.session.userMessage = "No results found for query: " + query;

			res.redirect("./");
		});
	} else {
		req.session.userMessage = "No results found for query: " + rawCaseQuery;

		res.redirect("./");
	}
});

router.get("/block-height/:blockHeight", asyncHandler(async (req, res, next) => {
	try {
		const { perfId, perfResults } = utils.perfLogNewItem({action:"block-height"});
		res.locals.perfId = perfId;

		let blockHeight = parseInt(req.params.blockHeight);

		res.locals.blockHeight = blockHeight;

		res.locals.result = {};

		let limit = config.site.blockTxPageSize;
		let offset = 0;

		res.locals.maxTxOutputDisplayCount = 15;

		if (req.query.limit) {
			limit = parseInt(req.query.limit);

			// for demo sites, limit page sizes
			if (config.demoSite && limit > config.site.blockTxPageSize) {
				limit = config.site.blockTxPageSize;

				res.locals.userMessage = "Transaction page size limited to " + config.site.blockTxPageSize + ". If this is your site, you can change or disable this limit in the site config.";
			}
		}

		if (req.query.offset) {
			offset = parseInt(req.query.offset);
		}

		res.locals.limit = limit;
		res.locals.offset = offset;
		res.locals.paginationBaseUrl = "./block-height/" + blockHeight;


		const result = await utils.timePromise("block-height.getBlockByHeight", async () => {
			return await coreApi.getBlockByHeight(blockHeight);
		}, perfResults);

		res.locals.result.getblockbyheight = result;

		let promises = [];

		promises.push(utils.timePromise("block-height.getBlockByHashWithTransactions", async () => {
			const blockWithTransactions = await coreApi.getBlockByHashWithTransactions(result.hash, limit, offset);

			res.locals.result.getblock = blockWithTransactions.getblock;
			res.locals.result.transactions = blockWithTransactions.transactions;
			res.locals.result.txInputsByTransaction = blockWithTransactions.txInputsByTransaction;
		}, perfResults));

		promises.push(utils.timePromise("block-height.getBlockStats", async () => {
			try {
				const blockStats = await coreApi.getBlockStats(result.hash);
				
				res.locals.result.blockstats = blockStats;

			} catch (err) {
				if (global.prunedBlockchain) {
					// unavailable, likely due to pruning
					debugLog('Failed loading block stats', err);
					res.locals.result.blockstats = null;

				} else {
					throw err;
				}
			}
		}, perfResults));

		await utils.awaitPromises(promises);

		// Verbose block transactions already carry name operations on their
		// outputs. Reuse the shared txList decoration without another RPC call.
		res.locals.nameOpsByTxid = nameApi.collectNameOpsByTxid(res.locals.result.transactions);


		// Guard: getBlockByHashWithTransactions can fail (e.g. an inner getrawtransaction
		// rejected and awaitPromises swallowed the rejection above). Without this guard
		// the next line dereferences res.locals.result.getblock.hash on undefined and
		// the whole /block-height/<n> route ends up rendering as `Block: Error` with the
		// generic 'Cannot read properties of undefined (reading \'hash\')' page.
		// The block.pug template already handles result.getblock being missing, so we
		// just need to skip the specialBlocks lookup and pick a sensible meta title.
		const __getblockForMeta = res.locals.result.getblock;

		if (__getblockForMeta && global.specialBlocks && global.specialBlocks[__getblockForMeta.hash]) {
			let funInfo = global.specialBlocks[__getblockForMeta.hash];

			res.locals.metaTitle = funInfo.summary;

			if (funInfo.alertBodyHtml) {
				res.locals.metaDesc = funInfo.alertBodyHtml.replace(/<\/?("[^"]*"|'[^']*'|[^>])*(>|$)/g, "");

			} else {
				res.locals.metaDesc = "";
			}
		} else {
			res.locals.metaTitle = `${coinConfig.name} Block #${blockHeight.toLocaleString()}`;
			res.locals.metaDesc = "";
		}
		

		await utils.timePromise("block-height.render", async () => {
			res.render("block");
		}, perfResults);

		next();

	} catch (err) {
		res.locals.userMessageMarkdown = `Failed loading block: height=**${req.params.blockHeight}**`;

		res.locals.pageErrors.push(utils.logError("389wer07eghdd", err));

		await utils.timePromise("block-height.render", async () => {
			res.render("block");
		});

		next();
	}
}));

router.get("/block/:blockHash", asyncHandler(async (req, res, next) => {
	try {
		const { perfId, perfResults } = utils.perfLogNewItem({action:"block"});
		res.locals.perfId = perfId;

		let blockHash = utils.asHash(req.params.blockHash);

		res.locals.blockHash = blockHash;

		res.locals.result = {};

		let limit = config.site.blockTxPageSize;
		let offset = 0;

		res.locals.maxTxOutputDisplayCount = 15;

		if (req.query.limit) {
			limit = parseInt(req.query.limit);

			// for demo sites, limit page sizes
			if (config.demoSite && limit > config.site.blockTxPageSize) {
				limit = config.site.blockTxPageSize;

				res.locals.userMessage = "Transaction page size limited to " + config.site.blockTxPageSize + ". If this is your site, you can change or disable this limit in the site config.";
			}
		}

		if (req.query.offset) {
			offset = parseInt(req.query.offset);
		}

		res.locals.limit = limit;
		res.locals.offset = offset;
		res.locals.paginationBaseUrl = "./block/" + blockHash;

		let promises = [];

		promises.push(utils.timePromise("block.getBlockByHashWithTransactions", async () => {
			const blockWithTransactions = await coreApi.getBlockByHashWithTransactions(blockHash, limit, offset);

			res.locals.result.getblock = blockWithTransactions.getblock;
			res.locals.result.transactions = blockWithTransactions.transactions;
			res.locals.result.txInputsByTransaction = blockWithTransactions.txInputsByTransaction;
		}, perfResults));

		promises.push(utils.timePromise("block.getBlockStats", async () => {
			try {
				const blockStats = await coreApi.getBlockStats(blockHash);
				
				res.locals.result.blockstats = blockStats;

			} catch (err) {
				if (global.prunedBlockchain) {
					// unavailable, likely due to pruning
					debugLog('Failed loading block stats, likely due to pruning', err);

				} else {
					throw err;
				}
			}
		}, perfResults));

		await utils.awaitPromises(promises);

		// Keep hash and height block URLs consistent with the other tx lists.
		res.locals.nameOpsByTxid = nameApi.collectNameOpsByTxid(res.locals.result.transactions);


		// Mirror of the guard in /block-height/:blockHeight: if getBlockByHashWithTransactions
		// silently rejected, res.locals.result.getblock is undefined and dereferencing .hash
		// here would crash the whole route. block.pug already handles a missing getblock.
		const __getblockForMeta = res.locals.result.getblock;

		if (__getblockForMeta && global.specialBlocks && global.specialBlocks[__getblockForMeta.hash]) {
			let funInfo = global.specialBlocks[__getblockForMeta.hash];

			res.locals.metaTitle = funInfo.summary;

			if (funInfo.alertBodyHtml) {
				res.locals.metaDesc = funInfo.alertBodyHtml.replace(/<\/?("[^"]*"|'[^']*'|[^>])*(>|$)/g, "");

			} else {
				res.locals.metaDesc = "";
			}

		} else if (__getblockForMeta) {
			res.locals.metaTitle = `${coinConfig.name} Block ${utils.ellipsizeMiddle(__getblockForMeta.hash, 16)}`;
			res.locals.metaDesc = "";

		} else {
			res.locals.metaTitle = `${coinConfig.name} Block ${utils.ellipsizeMiddle(blockHash, 16)}`;
			res.locals.metaDesc = "";
		}

		
		await utils.timePromise("block.render", async () => {
			res.render("block");
		}, perfResults);

		next();

	} catch (err) {
		res.locals.userMessageMarkdown = `Failed to load block: **${blockHash}**`;

		res.locals.pageErrors.push(utils.logError("32824yhr2973t3d", err));

		await utils.timePromise("block.render", async () => {
			res.render("block");
		});

		next();
	}
}));

router.get("/predicted-blocks", asyncHandler(async (req, res, next) => {
	try {
		res.locals.satoshiPerByteBucketMaxima = coinConfig.feeSatoshiPerByteBucketMaxima;

		res.render("predicted-blocks");

		next();

	} catch (err) {
		utils.logError("2083ryw0efghsu", err);
					
		res.locals.userMessage = "Error building page: " + err;

		res.render("predicted-blocks");

		next();
	}
}));

router.get("/predicted-blocks-old", asyncHandler(async (req, res, next) => {
	try {
		const mempoolTxids = await utils.timePromise("predicted-blocks.getAllMempoolTxids", coreApi.getAllMempoolTxids());
		let mempoolTxSummaries = await coreApi.getMempoolTxSummaries(mempoolTxids, Math.random().toString(36).substr(2, 5), (x) => {});

		const blockTemplate = {weight: 0, totalFees: new Decimal(0), vB: 0, txCount:0, txids: []};
		const blocks = [];
		
		mempoolTxSummaries.sort((a, b) => {
			let aFeeRate = (a.f + a.af) / (a.w + a.asz * 4);
			let bFeeRate = (b.f + b.af) / (b.w + b.asz * 4);

			if (aFeeRate > bFeeRate) {
				return -1;

			} else if (aFeeRate < bFeeRate) {
				return 1;

			} else {
				return a.key.localeCompare(b.key);
			}
		});

		res.locals.topTxs = mempoolTxSummaries.slice(0, 20);

		let currentBlock = Object.assign({}, blockTemplate);

		for (let i = 0; i < mempoolTxSummaries.length; i++) {
			const tx = mempoolTxSummaries[i];

			tx.frw = tx.f / tx.w;
			tx.fr = tx.f / tx.sz;

			if ((currentBlock.weight + tx.w) > coinConfig.maxBlockWeight) {
				// this tx doesn't fit in the current block we're building
				// so let's finish this one up and add it to the list
				currentBlock.avgFee = currentBlock.totalFees.dividedBy(currentBlock.txCount);
				currentBlock.avgFeeRate = currentBlock.totalFees.dividedBy(currentBlock.vB);

				blocks.push(currentBlock);

				// ...and start a new block
				currentBlock = Object.assign({}, blockTemplate);
				console.log(JSON.stringify(currentBlock));
			}

			currentBlock.txCount++;
			currentBlock.weight += tx.w;
			currentBlock.totalFees = currentBlock.totalFees.plus(new Decimal(tx.f));
			currentBlock.vB += tx.sz;
			//currentBlock.txids.push(tx.key);
		}

		res.locals.projectedBlocks = blocks;

		res.render("predicted-blocks");

		next();

	} catch (err) {
		res.locals.pageErrors.push(utils.logError("234efuewgew", err));

		res.render("predicted-blocks");

		next();
	}
}));

router.get("/block-analysis/:blockHashOrHeight", function(req, res, next) {
	let blockHashOrHeight = utils.asHashOrHeight(req.params.blockHashOrHeight);

	let goWithBlockHash = function(blockHash) {
		res.locals.blockHash = blockHash;

		res.locals.result = {};

		let txResults = [];

		let promises = [];

		res.locals.result = {};

		coreApi.getBlockByHash(blockHash).then(function(block) {
			res.locals.block = block;
			res.locals.result.getblock = block;

			res.render("block-analysis");

			next();

		}).catch(function(err) {
			res.locals.pageErrors.push(utils.logError("943h84ehedr", err));

			res.render("block-analysis");

			next();
		});
	};

	if (!isNaN(blockHashOrHeight)) {
		coreApi.getBlockByHeight(parseInt(blockHashOrHeight)).then(function(blockByHeight) {
			goWithBlockHash(blockByHeight.hash);
		});
	} else {
		goWithBlockHash(blockHashOrHeight);
	}
});

router.get("/block-analysis", function(req, res, next) {
	res.render("block-analysis-search");

	next();
});

router.get("/tx/:transactionId@:blockHeight", asyncHandler(async (req, res, next) => {
	req.query.blockHeight = req.params.blockHeight;
	req.url = "/tx/" + req.params.transactionId;

	next();
}));


router.get("/tx/:transactionId", asyncHandler(async (req, res, next) => {
	try {
		const { perfId, perfResults } = utils.perfLogNewItem({action:"transaction"});
		res.locals.perfId = perfId;

		let txid = utils.asHash(req.params.transactionId);

		let output = -1;
		if (req.query.output) {
			output = parseInt(req.query.output);
		}

		res.locals.txid = txid;
		res.locals.output = output;

		res.locals.maxTxOutputDisplayCount = 40;

		const promises = [];

		if (req.query.blockHeight) {
			res.locals.blockHeight = parseInt(req.query.blockHeight);
		}

		res.locals.result = {};

		let txInputLimit = (res.locals.crawlerBot) ? 3 : -1;

		let txPromise = req.query.blockHeight ? 
				async () => {
					const block = await coreApi.getBlockByHeight(parseInt(req.query.blockHeight));
					res.locals.block = block;
					return await coreApi.getRawTransactionsWithInputs([txid], txInputLimit, block.hash);
				}
				:
				async () => {
					return await coreApi.getRawTransactionsWithInputs([txid], txInputLimit);
				};

		const rawTxResult = await utils.timePromise("tx.getRawTransactionsWithInputs", txPromise, perfResults);

		let tx = rawTxResult.transactions[0];

		res.locals.tx = tx;
		res.locals.isCoinbaseTx = tx.vin[0].coinbase;


		res.locals.result.getrawtransaction = tx;
		res.locals.result.txInputs = rawTxResult.txInputsByTransaction[txid] || {};


		promises.push(utils.timePromise("tx.getTxUtxos", async () => {
			res.locals.utxos = await coreApi.getTxUtxos(tx);
		}, perfResults));

		if (tx.confirmations == null) {
			promises.push(utils.timePromise("tx.getMempoolTxDetails", async () => {
				res.locals.mempoolDetails = await coreApi.getMempoolTxDetails(txid, true);

			}, perfResults));
			
		} else {
			promises.push(utils.timePromise("tx.getblockheader", async () => {
				let rpcResult = await rpcApi.getRpcDataWithParams({method:'getblockheader', parameters:[tx.blockhash]});
				res.locals.result.getblock = rpcResult;
			}, perfResults));
		}

		await utils.awaitPromises(promises);

		if (global.specialTransactions && global.specialTransactions[txid]) {
			let funInfo = global.specialTransactions[txid];

			res.locals.metaTitle = funInfo.summary;

			if (funInfo.alertBodyHtml) {
				res.locals.metaDesc = funInfo.alertBodyHtml.replace(/<\/?("[^"]*"|'[^']*'|[^>])*(>|$)/g, "");

			} else {
				res.locals.metaDesc = "";
			}
		} else {
			res.locals.metaTitle = `${coinConfig.name} Transaction ${utils.ellipsizeMiddle(txid, 16)}`;
			res.locals.metaDesc = "";
		}

		res.locals.perfResults = perfResults;
		
		await utils.timePromise("tx.render", async () => {
			res.render("transaction");
		}, perfResults);

		next();

	} catch (err) {
		if (global.prunedBlockchain && res.locals.blockHeight && res.locals.blockHeight < global.pruneHeight) {
			// Failure to load tx here is expected and a full description of the situation is given to the user
			// in the UI. No need to also show an error userMessage here.

		} else if (!global.txindexAvailable) {
			res.locals.noTxIndexMsg = noTxIndexMsg;

			// As above, failure to load the tx is expected here and good user feedback is given in the UI.
			// No need for error userMessage.

		} else {
			res.locals.userMessageMarkdown = `Failed to load transaction: txid=**${txid}**`;
		}

		

		utils.logError("1237y4ewssgt", err);

		await utils.timePromise("tx.render", async () => {
			res.render("transaction");
		});

		next();
	}
}));

router.get("/address/:address", asyncHandler(async (req, res, next) => {
	let address = utils.asAddress(req.params.address);

	try {
		const { perfId, perfResults } = utils.perfLogNewItem({action:"address"});
		res.locals.perfId = perfId;

		let limit = config.site.addressTxPageSize;
		let offset = 0;
		let sort = "desc";

		res.locals.maxTxOutputDisplayCount = config.site.addressPage.txOutputMaxDefaultDisplay;

		
		if (req.query.limit) {
			limit = parseInt(req.query.limit);

			// for demo sites, limit page sizes
			if (config.demoSite && limit > config.site.addressTxPageSize) {
				limit = config.site.addressTxPageSize;

				res.locals.userMessage = "Transaction page size limited to " + config.site.addressTxPageSize + ". If this is your site, you can change or disable this limit in the site config.";
			}
		}

		if (req.query.offset) {
			offset = parseInt(req.query.offset);
		}

		if (req.query.sort) {
			sort = req.query.sort;
		}


		res.locals.metaTitle = `${coinConfig.name} Address ${address}`;

		res.locals.address = address;
		res.locals.limit = limit;
		res.locals.offset = offset;
		res.locals.sort = sort;
		res.locals.paginationBaseUrl = `./address/${address}?sort=${sort}`;
		res.locals.transactions = [];
		res.locals.addressApiSupport = addressApi.getCurrentAddressApiFeatureSupport();

		// Namecoin: name-op decorations for the tx list. Initialized empty so
		// the view can reference them unconditionally; filled below once the
		// verbose txs are loaded (skipped entirely for crawler bots, which
		// never load transactions).
		res.locals.nameOpsByTxid = {};
		res.locals.nameOpsTotal = 0;
		
		res.locals.result = {};

		let parseAddressData = utils.tryParseAddress(address);

		if (parseAddressData.parsedAddress) {
			//console.log("address.parse: " + JSON.stringify(parseAddressData));

			res.locals.addressObj = parseAddressData.parsedAddress;
			res.locals.addressEncoding = parseAddressData.encoding;

		} else if (parseAddressData.errors) {
			parseAddressData.errors.forEach(err => {
				res.locals.pageErrors.push(utils.logError("ParseAddressError", err));
			});
		}


		if (global.miningPoolsConfigs) {
			for (let i = 0; i < global.miningPoolsConfigs.length; i++) {
				// Not every pool config carries `payout_addresses` — e.g. the
				// Namecoin merge-mined config ships only `coinbase_tags`
				// (pool attribution rides on the BTC parent coinbase, not on
				// an NMC payout address). Guard the indexed access so a
				// missing map doesn't 500 the address page.
				const payouts = global.miningPoolsConfigs[i].payout_addresses;
				if (payouts && payouts[address]) {
					res.locals.payoutAddressForMiner = payouts[address];
				}
			}
		}



		const validateaddressResult = await coreApi.getAddress(address);
		res.locals.result.validateaddress = validateaddressResult;

		let promises = [];

		if (!res.locals.crawlerBot) {
			let addrScripthash = hexEnc.stringify(sha256(hexEnc.parse(validateaddressResult.scriptPubKey)));
			addrScripthash = addrScripthash.match(/.{2}/g).reverse().join("");

			res.locals.electrumScripthash = addrScripthash;

			promises.push(utils.timePromise("address.getAddressDetails", async () => {
				const addressDetailsResult = await addressApi.getAddressDetails(address, validateaddressResult.scriptPubKey, sort, limit, offset);
				let addressDetails = addressDetailsResult.addressDetails;

				if (addressDetailsResult.errors) {
					res.locals.addressDetailsErrors = addressDetailsResult.errors;
				}

				if (addressDetails) {
					res.locals.addressDetails = addressDetails;

					if (addressDetails.balanceSat == 0) {
						// make sure zero balances pass the falsey check in the UI
						addressDetails.balanceSat = "0";
					}

					if (addressDetails.txCount == 0) {
						// make sure txCount=0 pass the falsey check in the UI
						addressDetails.txCount = "0";
					}

					if (addressDetails.txids) {
						let txids = addressDetails.txids;

						// if the active addressApi gives us blockHeightsByTxid, it saves us work, so try to use it
						let blockHeightsByTxid = {};
						if (addressDetails.blockHeightsByTxid) {
							blockHeightsByTxid = addressDetails.blockHeightsByTxid;
						}

						res.locals.txids = txids;

						const rawTxResult = await (global.txindexAvailable
							? coreApi.getRawTransactionsWithInputs(txids, 5)
							: coreApi.getRawTransactionsByHeights(txids, blockHeightsByTxid)
								.then(transactions => ({ transactions, txInputsByTransaction: {} }))
						);
						
						res.locals.transactions = rawTxResult.transactions;
						res.locals.txInputsByTransaction = rawTxResult.txInputsByTransaction;

						
						// for coinbase txs, we need the block height in order to calculate subsidy to display
						let coinbaseTxs = [];
						for (let i = 0; i < rawTxResult.transactions.length; i++) {
							let tx = rawTxResult.transactions[i];

							for (let j = 0; j < tx.vin.length; j++) {
								if (tx.vin[j].coinbase) {
									// addressApi sometimes has blockHeightByTxid already available, otherwise we need to query for it
									if (!blockHeightsByTxid[tx.txid]) {
										coinbaseTxs.push(tx);
									}
								}
							}
						}


						let coinbaseTxBlockHashes = [];
						let blockHashesByTxid = {};
						coinbaseTxs.forEach(function(tx) {
							coinbaseTxBlockHashes.push(tx.blockhash);
							blockHashesByTxid[tx.txid] = tx.blockhash;
						});

						let blockHeightsPromises = [];
						if (coinbaseTxs.length > 0) {
							// we need to query some blockHeights by hash for some coinbase txs
							blockHeightsPromises.push(utils.timePromise("address.getBlocksByHash", async () => {
								const blocksByHashResult = await coreApi.getBlocksByHash(coinbaseTxBlockHashes);
								for (let txid in blockHashesByTxid) {
									if (blockHashesByTxid.hasOwnProperty(txid)) {
										blockHeightsByTxid[txid] = blocksByHashResult[blockHashesByTxid[txid]].height;
									}
								}
							}, perfResults));
						}

						await utils.awaitPromises(blockHeightsPromises);

						let addrGainsByTx = {};
						let addrLossesByTx = {};

						res.locals.addrGainsByTx = addrGainsByTx;
						res.locals.addrLossesByTx = addrLossesByTx;

						let handledTxids = [];

						for (let i = 0; i < rawTxResult.transactions.length; i++) {
							let tx = rawTxResult.transactions[i];
							let txInputs = rawTxResult.txInputsByTransaction[tx.txid] || {};
							
							if (handledTxids.includes(tx.txid)) {
								continue;
							}

							handledTxids.push(tx.txid);

							for (let j = 0; j < tx.vout.length; j++) {
								if (tx.vout[j].value > 0 && tx.vout[j].scriptPubKey) {
									if (utils.getVoutAddresses(tx.vout[j]).includes(address)) {
										if (addrGainsByTx[tx.txid] == null) {
											addrGainsByTx[tx.txid] = new Decimal(0);
										}

										addrGainsByTx[tx.txid] = addrGainsByTx[tx.txid].plus(new Decimal(tx.vout[j].value));
									}
								}
							}

							for (let j = 0; j < tx.vin.length; j++) {
								let txInput = txInputs[j];
								let vinJ = tx.vin[j];

								if (txInput != null) {
									if (txInput && txInput.scriptPubKey) {
										if (utils.getVoutAddresses(txInput).includes(address)) {
											if (addrLossesByTx[tx.txid] == null) {
												addrLossesByTx[tx.txid] = new Decimal(0);
											}

											addrLossesByTx[tx.txid] = addrLossesByTx[tx.txid].plus(new Decimal(txInput.value));
										}
									}
								}
							}

							//debugLog("tx: " + JSON.stringify(tx));
							//debugLog("txInputs: " + JSON.stringify(txInputs));
						}

						res.locals.blockHeightsByTxid = blockHeightsByTxid;

						// Namecoin: decorate any tx in the visible page that carries a
						// name operation, so the address tx list shows the same inline
						// badge + expanded name-op panel as mempool-transactions and
						// next-block. Verbose txs carry the data on
						// `vout[].scriptPubKey.nameOp` already -- just collect it.
						// Without this, e.g. an address whose only tx is a name_new
						// commitment showed no trace of name activity on /address/<a>.
						try {
							const ops = nameApi.collectNameOps(res.locals.transactions || []);
							for (const op of ops) {
								const row = {
									op: op.op,
									txid: op.txid,
									vout: typeof op.vout === "number" ? op.vout : null,
									name: op.name || null,
									name_encoding: op.name_encoding || null,
									namespace: op.name ? nameApi.splitNamespace(op.name) : null,
									value: op.value || null,
									value_encoding: op.value_encoding || null,
									valueRender: nameApi.renderNameValue(op.value, op.value_encoding),
									hash: op.hash || null,
									rand: op.rand || null,
								};
								if (!res.locals.nameOpsByTxid[op.txid]) res.locals.nameOpsByTxid[op.txid] = [];
								res.locals.nameOpsByTxid[op.txid].push(row);
							}
						} catch (e) {
							utils.logError("addressTxNameOps01", e);
						}
						res.locals.nameOpsTotal = Object.values(res.locals.nameOpsByTxid).reduce((n, arr) => n + arr.length, 0);
					}
				}
			}, perfResults));

			promises.push(utils.timePromise("address.getBlockchainInfo", async () => {
				res.locals.getblockchaininfo = await coreApi.getBlockchainInfo();
			}, perfResults));
		}

		promises.push(utils.timePromise("address.qrcode.toDataURL", async () => {
			try {
				const url = await qrcode.toDataURL(address);

				res.locals.addressQrCodeUrl = url;
				
			} catch(err) {
				res.locals.pageErrors.push(utils.logError("93ygfew0ygf2gf2", err));
			}
		}, perfResults));

		await utils.awaitPromises(promises);
		
		await utils.timePromise("address.render", async () => {
			res.render("address");
		}, perfResults);

		next();

	} catch (e) {
		res.locals.pageErrors.push(utils.logError("2108hs0gsdfe", e, {address:address}));

		res.locals.userMessageMarkdown = `Failed to load address: **${address}**`;

		await utils.timePromise("address.render", async () => {
			res.render("address");
		});

		next();
	}
}));

router.get("/next-halving", asyncHandler(async (req, res, next) => {
	try {
		const { perfId, perfResults } = utils.perfLogNewItem({action:"next-halving"});
		res.locals.perfId = perfId;

		const getblockchaininfo = await utils.timePromise("homepage.getBlockchainInfo", async () => {
			return await coreApi.getBlockchainInfo();
		}, perfResults);

		let promises = [];

		res.locals.getblockchaininfo = getblockchaininfo;
		res.locals.difficultyPeriod = parseInt(Math.floor(getblockchaininfo.blocks / coinConfig.difficultyAdjustmentBlockCount));

		let blockHeights = [];
		if (getblockchaininfo.blocks) {
			for (let i = 0; i < 1; i++) {
				blockHeights.push(getblockchaininfo.blocks - i);
			}
		} else if (global.activeBlockchain == "regtest") {
			// hack: default regtest node returns getblockchaininfo.blocks=0, despite
			// having a genesis block; hack this to display the genesis block
			blockHeights.push(0);
		}

		promises.push(utils.timePromise("homepage.getBlockHeaderByHeight", async () => {
			let h = coinConfig.difficultyAdjustmentBlockCount * res.locals.difficultyPeriod;
			res.locals.difficultyPeriodFirstBlockHeader = await coreApi.getBlockHeaderByHeight(h);
		}, perfResults));

		promises.push(utils.timePromise("homepage.getBlocksByHeight", async () => {
			const latestBlocks = await coreApi.getBlocksByHeight(blockHeights);
			
			res.locals.latestBlocks = latestBlocks;
		}));

		await utils.awaitPromises(promises);


		let nextHalvingData = utils.nextHalvingEstimates(res.locals.difficultyPeriodFirstBlockHeader, res.locals.latestBlocks[0]);

		res.locals.nextHalvingData = nextHalvingData;

		await utils.timePromise("next-halving.render", async () => {
			res.render("next-halving");
		}, perfResults);

		next();

	} catch (e) {
		res.locals.pageErrors.push(utils.logError("013923hege3", e));

		await utils.timePromise("next-halving.render", async () => {
			res.render("next-halving");
		});

		next();
	}
}));

// RPC Terminal / Browser execute arbitrary JSON-RPC against the backing
// node. On a Namecoin node with hot wallets this includes name_new /
// name_firstupdate / name_update / sendrawtransaction, so these routes
// must NEVER be reachable without authentication. Demo mode is not a
// reason to open them up: demo mode only hides *costs*, it must not
// disable *auth*. Hard-disable on demo/privacy sites; otherwise
// require an authenticated session.
const rpcToolsDisabled = (config.demoSite || config.privacyMode);

router.get("/rpc-terminal", function(req, res, next) {
	if (rpcToolsDisabled) {
		res.status(403).send("RPC Terminal / Browser are disabled on this site.");

		next();

		return;
	}

	if (!req.authenticated) {
		res.status(401).send("RPC Terminal / Browser require authentication. Set an authentication password via the 'BTCEXP_BASIC_AUTH_PASSWORD' environment variable (see .env-sample file for more info).");

		next();

		return;
	}

	res.render("rpc-terminal");

	next();
});

router.post("/rpc-terminal", asyncHandler(async (req, res, next) => {
	if (rpcToolsDisabled) {
		res.status(403).send("RPC Terminal / Browser are disabled on this site.");

		next();

		return;
	}

	if (!req.authenticated) {
		res.status(401).send("RPC Terminal / Browser require authentication. Set an authentication password via the 'BTCEXP_BASIC_AUTH_PASSWORD' environment variable (see .env-sample file for more info).");

		next();

		return;
	}

	let params = req.body.cmd.trim().split(/\s+/);
	let cmd = params.shift();
	let parsedParams = [];

	params.forEach((param, i) => {
		try {
			parsedParams.push(JSON.parse(param));

		} catch (e) {
			// add as string
			parsedParams.push(param);
		}
	});

	if (config.rpcBlacklist.includes(cmd.toLowerCase())) {
		res.write("Sorry, that RPC command is blacklisted. If this is your server, you may allow this command by removing it from the 'rpcBlacklist' setting in config.js.", function() {
			res.end();
		});

		next();

		return;
	}

	try {
		const rpcResult = await rpcApi.getRpcDataWithParams({method:cmd, parameters:parsedParams});
		const result = rpcResult;
		
		if (result) {
			debugLog("Result[1]: " + JSON.stringify(result, null, 4));

			res.write(JSON.stringify(result, null, 4), function() {
				res.end();
			});

		} else {
			res.write(JSON.stringify({"Error":"No response from node"}, null, 4), function() {
				res.end();
			});
		}
	} catch (err) {
		debugLog(JSON.stringify(err, null, 4));

		res.write(JSON.stringify(err, null, 4), function() {
			res.end();
		});
	}

	next();
}));

router.get("/rpc-browser", asyncHandler(async (req, res, next) => {
	if (rpcToolsDisabled) {
		res.status(403).send("RPC Terminal / Browser are disabled on this site.");

		next();

		return;
	}

	if (!req.authenticated) {
		res.status(401).send("RPC Terminal / Browser require authentication. Set an authentication password via the 'BTCEXP_BASIC_AUTH_PASSWORD' environment variable (see .env-sample file for more info).");

		next();

		return;
	}

	let method = "unknown";
	let argValues = [];

	try {
		const helpContent = await coreApi.getHelp();
		res.locals.gethelp = helpContent;


		if (req.query.method) {
			method = req.query.method;

			if (!req.session.recentRpcCommands) {
				req.session.recentRpcCommands = [];
			}

			if (!req.session.recentRpcCommands.includes(method)) {
				req.session.recentRpcCommands.unshift(method);
				
				while (req.session.recentRpcCommands.length > 5) {
					req.session.recentRpcCommands.pop();
				}
			}

			res.locals.method = req.query.method;

			const methodHelp = await coreApi.getRpcMethodHelp(req.query.method.trim());
			res.locals.methodhelp = methodHelp;

			if (req.query.execute) {
				let argDetails = methodHelp.args;
				
				if (req.query.args) {
					debugLog("ARGS: " + JSON.stringify(req.query.args));

					for (let i = 0; i < req.query.args.length; i++) {
						let argProperties = argDetails[i].properties;
						debugLog(`ARG_PROPS[${i}]: ` + JSON.stringify(argProperties));

						for (let j = 0; j < argProperties.length; j++) {
							if (argProperties[j] === "numeric") {
								if (req.query.args[i] == null || req.query.args[i] == "") {
									argValues.push(null);

								} else {
									argValues.push(parseInt(req.query.args[i]));
								}

								break;

							} else if (argProperties[j] === "boolean") {
								if (req.query.args[i]) {
									argValues.push(req.query.args[i] == "true");
								}

								break;

							} else if (argProperties[j] === "string") {
								if (req.query.args[i]) {
									argValues.push(req.query.args[i].replace(/[\r]/g, ''));
								}

								break;

							} else if (argProperties[j] === "numeric or string" || argProperties[j] === "string or numeric") {
								if (req.query.args[i]) {
									let stringVal = req.query.args[i].replace(/[\r]/g, '');
									let numberVal = parseInt(stringVal);

									if (numberVal.toString() == numberVal) {
										argValues.push(numberVal);

									} else {
										argValues.push(stringVal);
									}
								}

								break;

							} else if (argProperties[j] === "array" || argProperties[j] === "json array") {
								if (req.query.args[i]) {
									argValues.push(JSON.parse(req.query.args[i]));
								}
								
								break;

							} else if (argProperties[j] === "json object") {
								if (req.query.args[i]) {
									argValues.push(JSON.parse(req.query.args[i]));
								}
								
								break;

							} else {
								debugLog(`Unknown argument property: ${argProperties[j]}`);
							}
						}
					}
				}

				res.locals.argValues = argValues;

				if (config.rpcBlacklist.includes(req.query.method.toLowerCase())) {
					res.locals.methodResult = "Sorry, that RPC command is blacklisted. If this is your server, you may allow this command by removing it from the 'rpcBlacklist' setting in config.js.";

					res.render("rpc-browser");

					next();

					return;
				}

				//let csrfPromise = 

				await new Promise((resolve, reject) => {
					forceCsrf(req, res, async (err) => {
						if (err) {
							reject(err);

						} else {
							resolve();
						}
					});
				});

				debugLog("Executing RPC '" + req.query.method + "' with params: " + JSON.stringify(argValues));

				try {
					const startTimeNanos = utils.startTimeNanos();
					const rpcResult = await rpcApi.getRpcDataWithParams({method:req.query.method, parameters:argValues});
					const result = rpcResult;
					const dtMillis = utils.dtMillis(startTimeNanos);

					res.locals.executionMillis = dtMillis;

					debugLog("RPC Response: result=" + JSON.stringify(result));

					if (result) {
						res.locals.methodResult = result;

					} else {
						res.locals.methodResult = {"Error":"No response from node."};
					}

					//res.render("rpc-browser");

					//next();

				} catch (err) {
					res.locals.pageErrors.push(utils.logError("23roewuhfdghe", err, {method:req.query.method, params:argValues}));

					res.locals.methodResult = {error:("" + err)};

					//res.render("rpc-browser");

					//next();
				}

				/*forceCsrf(req, res, async (err) => {
					if (err) {
						return next(err);
					}

					
				});*/
			}
		}
	} catch (err) {
		res.locals.pageErrors.push(utils.logError("23ewyf0weee", err, {method:method, params:argValues}));
		
		res.locals.userMessage = "Error loading help content: " + err;
	}

	res.render("rpc-browser");

	next();
}));

router.get("/terminal", function(req, res, next) {
	res.render("terminal");

	next();
});

router.post("/terminal", function(req, res, next) {
	let params = req.body.cmd.trim().split(/\s+/);
	let cmd = params.shift();
	let paramsStr = req.body.cmd.trim().substring(cmd.length).trim();

	if (cmd == "parsescript") {
		const nbs = require('node-bitcoin-script');
		let parsedScript = nbs.parseRawScript(paramsStr, "hex");

		res.write(JSON.stringify({"parsed":parsedScript}, null, 4), function() {
			res.end();
		});

		next();

	} else {
		res.write(JSON.stringify({"Error":"Unknown command"}, null, 4), function() {
			res.end();
		});

		next();
	}
});

router.get("/mempool-transactions", asyncHandler(async (req, res, next) => {
	try {
		let limit = config.site.browseMempoolTransactionsPageSize;
		let offset = 0;
		let sort = "desc";

		if (req.query.limit) {
			limit = parseInt(req.query.limit);
		}

		if (req.query.offset) {
			offset = parseInt(req.query.offset);
		}

		if (req.query.sort) {
			sort = req.query.sort;
		}

		res.locals.limit = limit;
		res.locals.offset = offset;
		res.locals.sort = sort;
		res.locals.paginationBaseUrl = "./mempool-transactions";

		const perfResults = {};

		const mempoolData = await utils.timePromise("mempool-tx.getMempoolTxids", async () => {
			return await coreApi.getMempoolTxids(limit, offset)
		}, perfResults);

		const txids = mempoolData.txids;
		res.locals.txCount = mempoolData.txCount;

		
		const promises = [];

		promises.push(utils.timePromise("mempool-tx.getRawTransactionsWithInputs", async () => {
			const transactionData = await coreApi.getRawTransactionsWithInputs(txids, config.slowDeviceMode ? 3 : 5);

			res.locals.transactions = transactionData.transactions;
			res.locals.txInputsByTransaction = transactionData.txInputsByTransaction;
		}, perfResults));

		res.locals.mempoolDetailsByTxid = {};

		txids.forEach(txid => {
			promises.push(utils.timePromise("mempool-tx.getRawTransactionsWithInputs", async () => {
				const mempoolTxidDetails = await coreApi.getMempoolTxDetails(txid, false);

				res.locals.mempoolDetailsByTxid[txid] = mempoolTxidDetails;
			}, perfResults));
		});


		await utils.awaitPromises(promises);

		// Decorate any tx in the visible page that carries a name operation.
		// `getRawTransactionsWithInputs` returns verbose txs, so the name-op
		// data lives on `vout[].scriptPubKey.nameOp` already — just collect it.
		res.locals.nameOpsByTxid = {};
		try {
			const ops = nameApi.collectNameOps(res.locals.transactions || []);
			for (const op of ops) {
				const row = {
					op: op.op,
					txid: op.txid,
					vout: typeof op.vout === "number" ? op.vout : null,
					name: op.name || null,
					name_encoding: op.name_encoding || null,
					namespace: op.name ? nameApi.splitNamespace(op.name) : null,
					value: op.value || null,
					value_encoding: op.value_encoding || null,
					valueRender: nameApi.renderNameValue(op.value, op.value_encoding),
					hash: op.hash || null,
					rand: op.rand || null,
				};
				if (!res.locals.nameOpsByTxid[op.txid]) res.locals.nameOpsByTxid[op.txid] = [];
				res.locals.nameOpsByTxid[op.txid].push(row);
			}
		} catch (e) {
			utils.logError("mempoolTxNameOps01", e);
		}
		res.locals.nameOpsTotal = Object.values(res.locals.nameOpsByTxid).reduce((n, arr) => n + arr.length, 0);


		await utils.timePromise("mempool-transactions.render", async () => {
			res.render("mempool-transactions");
		});

		next();

	} catch (err) {
		utils.logError("3297gfsdyde3q", err);
					
		res.locals.userMessage = "Error building page: " + err;

		await utils.timePromise("mempool-transactions.render", async () => {
			res.render("mempool-transactions");
		});

		next();
	}
}));

router.get("/tx-stats", asyncHandler(async (req, res, next) => {
	const promises = [];
	const perfResults = {};

	res.locals.getblockchaininfo = await coreApi.getBlockchainInfo();
	let tipHeight = res.locals.getblockchaininfo.blocks;

	// Surface the cached UTXO set summary on this page so the new
	// Names/Currency sections can show NMC supply alongside tx counts.
	// Reads from the existing 15-min file cache; harmless when missing.
	try {
		res.locals.utxoSetSummary = global.utxoSetSummary || await coreApi.getUtxoSetSummary(true, true);
	} catch (_e) {
		res.locals.utxoSetSummary = null;
	}

	// only re-calculate tx-stats every X blocks since it's data heavy
	let heightInterval = 6;
	let height = heightInterval * Math.floor(tipHeight / heightInterval);

	promises.push(utils.timePromise("tx-stats.getTxStats-all", async () => {
		const statsAll = await coreApi.getTxStats(250, 0, height);

		res.locals.txStats = statsAll;
	}, perfResults));

	promises.push(utils.timePromise("tx-stats.getTxStats-day", async () => {
		const statsDay = await coreApi.getTxStats(144, height - 144, height);
		
		res.locals.txStatsDay = statsDay;
	}, perfResults));

	promises.push(utils.timePromise("tx-stats.getTxStats-week", async () => {
		const statsWeek = await coreApi.getTxStats(200, height - 144 * 7, height);

		res.locals.txStatsWeek = statsWeek;
	}, perfResults));

	promises.push(utils.timePromise("tx-stats.getTxStats-month", async () => {
		const statsMonth = await coreApi.getTxStats(250, height - 144 * 30, height);

		res.locals.txStatsMonth = statsMonth;
	}, perfResults));

	promises.push(utils.timePromise("tx-stats.getTxStats-year", async () => {
		const statsYear = await coreApi.getTxStats(250, height - 144 * 365, height);

		res.locals.txStatsYear = statsYear;
	}, perfResults));


	await utils.awaitPromises(promises);

	res.render("tx-stats");

	next();
}));

router.get("/difficulty-history", function(req, res, next) {
	coreApi.getBlockchainInfo().then(function(getblockchaininfo) {
		res.locals.blockCount = getblockchaininfo.blocks;

		res.render("difficulty-history");

		next();

	}).catch(function(err) {
		res.locals.userMessage = "Error: " + err;

		res.render("difficulty-history");

		next();
	});
});

router.get("/utxo-set", function(req, res, next) {
	// nmc-3.6.59: the filter-tile count-mode toggle lives in the AJAX
	// snippet; forward the query param so the shell page passes it through
	// to /snippet/utxo-set (see views/utxo-set.pug).
	res.locals.filterCountMode = (req.query.countMode == "txs") ? "txs" : "names";
	res.render("utxo-set");

	next();
});

router.get("/about", function(req, res, next) {
	res.render("about");

	next();
});

router.get("/tools", function(req, res, next) {
	res.render("tools");

	next();
});

router.get("/broadcast", function(req, res, next) {
	res.render("broadcast");

	next();
});

router.get("/changelog", function(req, res, next) {
	res.locals.changelogHtml = markdown.render(global.changelogMarkdown);

	res.render("changelog");

	next();
});

// User-facing page listing files stored on the Namecoin chain as chunked
// `nft/*` name updates, with the reconstruction howto in a collapsible
// section underneath. Linked from the Tools card / Tools menu.
router.get("/nft", function(req, res, next) {
	res.locals.nftFiles = [
		{
			name: "nft/bitcoin-0.1.0.rar",
			url: "./name/nft/bitcoin-0.1.0.rar",
			size: 2132686,
			kind: "RAR archive data, v4, os: Win32",
			md5: "91e2dfa2af043eabbb38964cbf368500",
			desc: "Bitcoin v0.1.0 source + Win32 binary (bitcoin.exe, libeay32.dll, src/*). Spans 4,108 name_history rows across heights 653,037 \u2192 807,419: 6 JSON-meta rows plus 4,102 binary chunks (4,101 \u00d7 520\u202fB + 1 \u00d7 166\u202fB tail = 2,132,686 bytes).",
		},
	];

	const src = global.nftFilesDocMarkdown || "# NFT Files\n\nDocumentation not loaded.";
	res.locals.nftFilesDocHtml = markdown.render(src);

	res.render("nft");

	next();
});

// Operator/user-facing doc explaining the two methods the explorer uses to
// build name history on /name/<n> (name_history RPC vs chain-walk
// reconstruction). Linked from a "learn more" hint on the /name/<n> page.
router.get("/docs/name-history", function(req, res, next) {
	const src = global.nameHistoryDocMarkdown || "# Name history\n\nDocumentation not loaded.";
	res.locals.docTitle = "Name history";
	res.locals.docHtml = markdown.render(src);
	res.render("doc");

	next();
});

router.get("/fun", function(req, res, next) {
	let viewType = "new-first";
	if (req.query.viewType) {
		viewType = req.query.viewType;
	}

	let listNewFirst = coins[config.coin].historicalData;
	
	listNewFirst.sort(function(a, b) {
		if (a.date > b.date) {
			return -1;

		} else if (a.date < b.date) {
			return 1;

		} else {
			let x = a.type.localeCompare(b.type);

			if (x == 0) {
				if (a.type == "blockheight") {
					return b.blockHeight - a.blockHeight;

				} else {
					return x;
				}
			}

			return x;
		}
	});

	let listOldFirst = [...listNewFirst];
	listOldFirst.reverse();

	let listByYear = {};
	let itemYears = [];

	listNewFirst.forEach(item => {
		let itemYear = item.date.substring(0, 4);

		if (!itemYears.includes(itemYear)) {
			itemYears.push(itemYear);
			listByYear[itemYear] = [];
		}

		listByYear[itemYear].push(item);
	});

	let listByMonth = {};
	let itemMonths = [];

	listNewFirst.forEach(item => {
		let itemMonth = item.date.substring(5, 7);

		if (!itemMonths.includes(itemMonth)) {
			itemMonths.push(itemMonth);
			listByMonth[itemMonth] = [];
		}

		listByMonth[itemMonth].push(item);
	});

	itemMonths.sort();

	res.locals.viewType = viewType;
	res.locals.listNewFirst = listNewFirst;
	res.locals.listOldFirst = listOldFirst;
	res.locals.listByYear = listByYear;
	res.locals.itemYears = itemYears;
	res.locals.listByMonth = listByMonth;
	res.locals.itemMonths = itemMonths;
	
	res.render("fun");

	next();
});

router.get("/quotes", function(req, res, next) {
	let viewType = "new-first";
	if (req.query.viewType) {
		viewType = req.query.viewType;
	}

	let listNewFirst = btcQuotes.items;
	for (let i = 0; i < listNewFirst.length; i++) {
		listNewFirst[i].quoteIndex = i;
	}
	listNewFirst = listNewFirst.filter(x => { return !x.duplicateIndex; });
	
	listNewFirst.sort(function(a, b) {
		let dateCompare = b.date.localeCompare(a.date);

		if (dateCompare != 0) {
			return dateCompare;
		}

		let speakerCompare = a.speaker.localeCompare(b.speaker);

		if (speakerCompare != 0) {
			return speakerCompare;
		}

		return a.text.localeCompare(b.text);
	});

	let listOldFirst = [...listNewFirst];
	listOldFirst.reverse();

	let listByYear = {};
	let itemYears = [];

	listNewFirst.forEach(item => {
		let itemYear = item.date.substring(0, 4);

		if (!itemYears.includes(itemYear)) {
			itemYears.push(itemYear);
			listByYear[itemYear] = [];
		}

		listByYear[itemYear].push(item);
	});

	let listByMonth = {};
	let itemMonths = [];

	listNewFirst.forEach(item => {
		let itemMonth = item.date.substring(5, 7);

		if (!itemMonths.includes(itemMonth)) {
			itemMonths.push(itemMonth);
			listByMonth[itemMonth] = [];
		}

		listByMonth[itemMonth].push(item);
	});

	itemMonths.sort();

	res.locals.viewType = viewType;
	res.locals.listNewFirst = listNewFirst;
	res.locals.listOldFirst = listOldFirst;
	res.locals.listByYear = listByYear;
	res.locals.itemYears = itemYears;
	res.locals.listByMonth = listByMonth;
	res.locals.itemMonths = itemMonths;

	res.render("quotes");

	next();
});

router.get("/holidays", function(req, res, next) {
	res.locals.btcHolidays = global.btcHolidays;

	res.render("holidays");

	next();
});

router.get("/quote/:quoteIndex", function(req, res, next) {
	res.locals.quoteIndex = parseInt(req.params.quoteIndex);
	res.locals.btcQuotes = btcQuotes.items;

	if (btcQuotes.items[res.locals.quoteIndex].duplicateIndex) {
		let duplicateIndex = btcQuotes.items[res.locals.quoteIndex].duplicateIndex;

		res.redirect(`${config.baseUrl}quote/${duplicateIndex}`);

		return;
	}

	res.render("quote");

	next();
});

router.get("/bitcoin-whitepaper", function(req, res, next) {
	res.render("bitcoin-whitepaper");

	next();
});

router.get("/bitcoin.pdf", function(req, res, next) {
	// ref: https://bitcoin.stackexchange.com/questions/35959/how-is-the-whitepaper-decoded-from-the-blockchain-tx-with-1000x-m-of-n-multisi
	const whitepaperTxid = "54e48e5f5c656b26c3bca14a8c95aa583d07ebe84dde3b7dd4a78f4e4186e713";

	// get all outputs except the last 2 using `gettxout`
	Promise.all([...Array(946).keys()].map(vout => coreApi.getTxOut(whitepaperTxid, vout)))
	.then(function (vouts) {
		// concatenate all multisig pubkeys
		let pdfData = vouts.map((out, n) => {
			let parts = out.scriptPubKey.asm.split(" ")
			// the last output is a 1-of-1
			return n == 945 ? parts[1] : parts.slice(1,4).join('')
		}).join('')

		// strip size and checksum from start and null bytes at the end
		pdfData = pdfData.slice(16).slice(0, -16);

		const hexArray = utils.arrayFromHexString(pdfData);
		res.contentType("application/pdf");
		res.send(Buffer.alloc(hexArray.length, hexArray, "hex"));
	}).catch(function(err) {
		res.locals.userMessageMarkdown = `Failed to load transaction outputs: txid=**${whitepaperTxid}**`;

		res.locals.pageErrors.push(utils.logError("432907twhgeyedg", err));

		res.render("transaction");

		next();
	});
});

// ---------------------------------------------------------------------------
// Namecoin name routes (only useful when running against a Namecoin node).
//
// We register them unconditionally so the routes work in any environment,
// but the views only link here when config.coin === "NMC".
// ---------------------------------------------------------------------------

// JSON snippet used by the homepage tile when running in NMC mode.
//
// Fast path: serve the cached payload populated by refreshRecentNameOps()
// in app.js (refreshed every 30s off the request path). The cache is
// already shaped to the response schema, so we can just hand it back.
//
// Slow path: only on first boot before refreshRecentNameOps() has
// completed (or when a `?nocache=1` query forces it), fall through to the
// per-request fan-out below.
router.get("/snippet/recent-name-ops", asyncHandler(async (req, res, next) => {
	if (req.query.nocache !== "1" && global.recentNameOps) {
		res.json(global.recentNameOps);
		return;
	}
	try {
		const tipInfo = await coreApi.getBlockchainInfo();
		const windowSize = Math.min(parseInt(req.query.blocks || "6", 10) || 6, 24);
		const limit = Math.min(parseInt(req.query.limit || "15", 10) || 15, 50);

		const heights = [];
		for (let i = 0; i < windowSize; i++) heights.push(tipInfo.blocks - i);

		const blocks = await coreApi.getBlocksByHeight(heights);
		const txids = [];
		// `block.tx[i]` is a string on Bitcoin / NMC verbosity-1, but on Namecoin
		// rpcApi.getBlockByHash uses `getblock <hash> 2` to also pull auxpow
		// and that returns full tx objects with a `.txid` field. Normalise so
		// the downstream `getRawTransactions(txids)` doesn't end up serialising
		// `[object Object]` into the JSON-RPC params.
		const toTxid = (entry) => (typeof entry === "string" ? entry : entry && entry.txid);
		for (const b of blocks) {
			if (!b || !Array.isArray(b.tx)) continue;
			// skip coinbase (first tx) — never carries name ops
			for (let i = 1; i < b.tx.length && txids.length < 400; i++) {
				const txid = toTxid(b.tx[i]);
				if (txid) txids.push(txid);
			}
		}

		const rawTxs = await coreApi.getRawTransactions(txids);
		const opsAll = nameApi.collectNameOps(rawTxs);
		const opsTotal = opsAll.length;
		const ops = opsAll.slice(0, limit);

		// Best-effort: also surface pending name ops in the mempool. Falls
		// through to an empty array if the node lacks `name_pending`.
		// We track the FULL pending count (and the raw mempool size) so the
		// homepage caption can report "all of the mempool transactions of the
		// node" while only emitting `limit` rows for rendering.
		let pendingAll = [];
		let pending = [];
		let pendingTotal = 0;
		try {
			const raw = await nameApi.namePending();
			if (Array.isArray(raw)) {
				pendingAll = raw;
				pendingTotal = raw.length;
				pending = raw.slice(0, limit);
			}
		} catch (_e) {
			pending = [];
			pendingTotal = 0;
		}

		// Total mempool transactions reported by the node — superset of
		// `pendingTotal` (which is just the name-op subset). Falls back to
		// null if `getmempoolinfo` is unavailable.
		let mempoolTxCount = null;
		try {
			const mp = await coreApi.getMempoolInfo();
			if (mp && typeof mp.size === "number") mempoolTxCount = mp.size;
		} catch (_e) {
			mempoolTxCount = null;
		}

		res.json({
			ops: ops.map((op) => ({
				txid: op.txid,
				vout: op.vout,
				op: op.op,
				name: op.name,
				valuePreview: op.value
					? String(op.value).slice(0, 80)
					: null,
			})),
			pending: pending.map((p) => ({
				txid: p.txid,
				vout: p.vout,
				op: p.op,
				name: p.name || null,
				valuePreview: p.value ? String(p.value).slice(0, 80) : null,
			})),
			opsTotal,
			pendingTotal,
			mempoolTxCount,
			window: windowSize,
			tip: tipInfo.blocks,
		});
	} catch (err) {
		utils.logError("recentNameOps01", err);
		res.status(500).json({ error: err.message || String(err) });
	}
}));

// Full name-op aware mempool view.
//
// Walks the entire mempool via `name_pending` (Namecoin Core's mempool-scan
// RPC for name ops) and groups by operation kind. We intentionally do NOT
// fall back to fetching every mempool tx and inspecting vouts — `name_pending`
// is O(name-ops-in-mempool) instead of O(mempool size), which matters under
// load.
//
// We also try to enrich each pending op with whether the name is currently
// registered (so name_update vs name_firstupdate makes sense in the UI), but
// we cap that enrichment so a giant flood of pending ops can't melt RPC.
router.get("/mempool-name-ops", asyncHandler(async (req, res, next) => {
	try {
		const { perfId, perfResults } = utils.perfLogNewItem({ action: "mempool-name-ops" });
		res.locals.perfId = perfId;

		let pending = [];
		let rpcError = null;
		try {
			pending = await utils.timePromise("mempool-name-ops.namePending", async () => {
				return await nameApi.namePending();
			}, perfResults);
			if (!Array.isArray(pending)) pending = [];
		} catch (err) {
			rpcError = err.message || String(err);
			pending = [];
		}

		// Bucket and sort: name_firstupdate first (most interesting — they
		// reveal what was committed), then name_update, then name_new.
		const buckets = { name_firstupdate: [], name_update: [], name_new: [] };
		const rows = [];
		for (const p of pending) {
			if (!p || !p.op) continue;
			const valueRender = nameApi.renderNameValue(p.value, p.value_encoding);
			let imports = [];
			let identities = null;
			if (valueRender.kind === "json" && valueRender.parsed) {
				imports = nameApi.collectAllImports(valueRender.parsed);
				identities = nameApi.parseNostrIdentities(valueRender.parsed, p.name || null);
			}
			const row = {
				op: p.op,
				txid: p.txid,
				vout: typeof p.vout === "number" ? p.vout : null,
				name: p.name || null,
				name_encoding: p.name_encoding || null,
				namespace: p.name ? nameApi.splitNamespace(p.name) : null,
				value: p.value || null,
				value_encoding: p.value_encoding || null,
				valueRender,
				imports,
				identities,
				hash: p.hash || null,
				rand: p.rand || null,
			};
			rows.push(row);
			if (buckets[p.op]) buckets[p.op].push(row);
		}

		// Mark known/new for non-name_new ops, capped at 25 RPC fetches so
		// a flood of pending ops can't blow up the page.
		const lookups = [];
		for (const row of rows) {
			if (row.op === "name_new" || !row.name) continue;
			if (lookups.length >= 25) break;
			lookups.push(row);
		}
		await Promise.all(lookups.map(async (row) => {
			try {
				const existing = await nameApi.nameShow(row.name);
				row.priorHeight = existing && existing.height;
				row.priorTxid = existing && existing.txid;
				row.priorExpired = existing && existing.expired;
			} catch (_e) {
				row.priorHeight = null;
				row.priorTxid = null;
			}
		}));

		res.locals.pendingTotal = rows.length;
		res.locals.pendingByOp = buckets;
		res.locals.pendingRpcError = rpcError;
		res.locals.perfResults = perfResults;

		res.render("mempool-name-ops");
		next();
	} catch (err) {
		utils.logError("mempoolNameOps01", err);
		res.locals.userMessageMarkdown = `Failed to load mempool name ops: ${err.message || err}`;
		res.locals.pendingByOp = { name_firstupdate: [], name_update: [], name_new: [] };
		res.locals.pendingTotal = 0;
		res.render("mempool-name-ops");
		next();
	}
}));

// Names matching one of the value-shape filters surfaced on /utxo-set
// (json / onion / tls / ip / nostr / i2p). Reads from the cached list that
// the background `getNamesSummary()` walk populates — NOT live RPC, so the
// page renders instantly. The match lists are uncapped, so every filter
// page shows the complete set of matching names.
// nmc-3.6.61: every rendered name row gains its transaction counts from
// the persistent name-tx index (3.6.59): txs (36k) over the trailing
// 36,000 blocks and txs (all time) over the whole indexed region, counted
// in ONE batched call per rendered page of names (never per-row). With
// counts available the match list renders as a paginated table (the
// counting only ever touches the rendered page); without the index the
// page falls back to the pre-3.6.61 flat link grid, unchanged. A new
// ?scope=alltime variant serves the 3.6.58 all-time (active + expired)
// match lists with the same treatment.
router.get("/names/filter/:filter", asyncHandler(async (req, res, next) => {
	const filter = String(req.params.filter || "").toLowerCase();
	res.locals.filter = filter;
	res.locals.filterLabel = nameApi.FILTER_LABELS[filter] || filter;
	res.locals.filterDescription = nameApi.FILTER_DESCRIPTIONS[filter] || null;
	res.locals.knownFilters = nameApi.FILTER_KEYS;
	res.locals.namesSummary = global.namesSummary || null;
	res.locals.namesSummaryPending = !!global.namesSummaryPending;

	// nmc-3.6.61: active names (default, from the 30-min name_scan walk)
	// vs all-time (active + expired, from the 3.6.58 all-time pass,
	// refreshed every ~36,000 blocks; uncapped per filter since 3.6.64).
	res.locals.filterScope = (req.query.scope == "alltime") ? "alltime" : "active";
	res.locals.filterAllTimeReady = !!(global.namesSummary && global.namesSummary.filterListsAllTime);
	res.locals.filterAllTimeHeight = (global.namesSummary && global.namesSummary.filterAllTimeHeight != null) ? global.namesSummary.filterAllTimeHeight : null;

	if (!nameApi.FILTER_KEYS.includes(filter)) {
		res.status(404);
		res.locals.userMessageMarkdown = `Unknown filter: \`${filter}\`. Known filters: ${nameApi.FILTER_KEYS.join(", ")}.`;
		res.locals.matchedNames = [];
		res.locals.matchedCount = 0;
		res.locals.truncated = false;
		res.render("names-filter");
		return next();
	}

	let matchedNames = [];
	let matchedCount = 0;
	let truncated = false;
	if (global.namesSummary && global.namesSummary.filterLists && global.namesSummary.filterCounts) {
		if (res.locals.filterScope == "alltime" && global.namesSummary.filterListsAllTime) {
			matchedNames = global.namesSummary.filterListsAllTime[filter] || [];
			matchedCount = (global.namesSummary.filterCountsAllTime || {})[filter] || 0;
		} else {
			matchedNames = global.namesSummary.filterLists[filter] || [];
			matchedCount = global.namesSummary.filterCounts[filter] || 0;
		}
		truncated = matchedCount > matchedNames.length;
	}
	res.locals.matchedNames = matchedNames;
	res.locals.matchedCount = matchedCount;
	res.locals.truncated = truncated;

	// nmc-3.6.61: per-name tx counts for the rendered page of the match
	// list. One batched countNameOpsForFilterPage call per request. Since
	// nmc-3.6.62 there is no pagination: the single page covers the whole
	// match list, so the one counting call covers every matched name (O(n)
	// map lookups, no log scans). The windowCoveragePct decoration mirrors
	// the /utxo-set snippet route (3.6.59/3.6.60). The template falls back
	// to the legacy flat grid whenever nameTxPage stays null (index
	// disabled, still loading, or no matches).
	const nameTxIndex = require("./../app/api/nameTxIndex.js");
	const txIdxStatus = nameTxIndex.indexStatus();
	if (txIdxStatus.loaded && txIdxStatus.tipIndexed >= 0) {
		const ws = txIdxStatus.windowStart;
		const lo = Math.max(txIdxStatus.backfillDone == null ? txIdxStatus.tipIndexed + 1 : txIdxStatus.backfillDone, ws);
		txIdxStatus.windowCoveragePct = Math.min(100, Math.round(100 * (txIdxStatus.tipIndexed - lo + 1) / (txIdxStatus.tipIndexed - ws + 1)));
	} else {
		txIdxStatus.windowCoveragePct = 0;
	}
	res.locals.nameTxIndexStatus = txIdxStatus;
	res.locals.nameTxPage = null;
	if (txIdxStatus.enabled && txIdxStatus.loaded && matchedNames.length > 0) {
		// nmc-3.6.62: pagination removed at user request; one page renders
		// the whole match list. limit/offset query params are ignored.
		res.locals.nameTxPage = nameTxIndex.countNameOpsForFilterPage(matchedNames, 0, matchedNames.length);
	}
	res.render("names-filter");
	next();
}));

router.get("/names", asyncHandler(async (req, res, next) => {
	try {
		const start = req.query.start || "";
		// Default to 10 rows (compact landing view); users click the quick-
		// expand links below the table or type a higher number in the form
		// to fetch up to 200 at a time.
		const count = Math.min(parseInt(req.query.count || "10", 10) || 10, 200);

		const rows = await nameApi.nameScan(start, count);

		res.locals.nameRows = (rows || []).map((row) => ({
			name: row.name,
			valueRender: nameApi.renderNameValue(row.value, row.value_encoding),
			height: row.height,
			expires_in: row.expires_in,
			expired: row.expired,
			namespace: nameApi.splitNamespace(row.name),
		}));
		res.locals.nameStart = start;
		res.locals.nameCount = count;

		// Decorate the background-walk lists (expiringSoon / recentlyExpired /
		// recent firstupdates / oldest actives) with `valueRender` + namespace
		// for per-row previews. Done here in the request path so the in-memory
		// summary objects stay compact (raw value + encoding only); the JSON
		// parse runs once per render. Single shared `decorateNameRows` helper
		// in nameApi.
		if (global.namesSummary && Array.isArray(global.namesSummary.expiringSoon)) {
			res.locals.expiringSoonDecorated = nameApi.decorateNameRows(global.namesSummary.expiringSoon);
		}
		if (global.namesSummary && Array.isArray(global.namesSummary.recentlyExpired)) {
			res.locals.recentlyExpiredDecorated = nameApi.decorateNameRows(global.namesSummary.recentlyExpired);
		}
		if (global.recentFirstUpdates && Array.isArray(global.recentFirstUpdates.items)) {
			res.locals.recentFirstUpdatesDecorated = nameApi.decorateNameRows(global.recentFirstUpdates.items);
		}
		if (global.oldestActiveNames && Array.isArray(global.oldestActiveNames.items)) {
			res.locals.oldestActiveNamesDecorated = nameApi.decorateNameRows(global.oldestActiveNames.items);
		}

		res.render("names");
	} catch (err) {
		utils.logError("namesIndex01", err);
		res.locals.userMessageMarkdown = `Failed to scan names: ${err.message || err}`;
		res.render("names");
	}

	next();
}));

router.get(/^\/name\/(.+)$/, asyncHandler(async (req, res, next) => {
	try {
		const rawName = decodeURIComponent(req.params[0]);
		res.locals.nameQuery = rawName;

		const nameInfo = await nameApi.nameShow(rawName);
		if (!nameInfo) {
			// Defensive: nameShow should either return an object or throw.
			// If somehow we resolve with undefined/null, surface a clear
			// failure instead of crashing the template with
			// `Cannot read properties of undefined (reading 'value')`.
			throw new Error(`name_show returned no record for ${rawName}`);
		}
		res.locals.nameInfo = nameInfo;
		res.locals.namespace = nameApi.splitNamespace(rawName);
		res.locals.namespaceLabel = nameApi.namespaceLabel(res.locals.namespace.namespace);
		res.locals.valueRender = nameApi.renderNameValue(
			nameInfo.value,
			nameInfo.value_encoding
		);

		// Detect ifa-0001 §"import" references nested anywhere in the value,
		// plus NameID / Nostr identities (single-identity form on id/, plus
		// the multi-identity nostr.names mapping commonly found on d/ records).
		if (res.locals.valueRender.kind === "json" && res.locals.valueRender.parsed) {
			res.locals.imports = nameApi.collectAllImports(res.locals.valueRender.parsed);
			res.locals.identities = nameApi.parseNostrIdentities(
				res.locals.valueRender.parsed,
				rawName
			);
			res.locals.idFields = nameApi.parseNameIdFields(res.locals.valueRender.parsed);
		} else {
			res.locals.imports = [];
			res.locals.identities = { single: null, names: [], relays: {} };
			res.locals.idFields = [];
		}

		// Resolve ROOT-LEVEL ifa-0001 imports into the effective value a
		// resolver (ncdns et al.) would actually serve: imported records
		// provide defaults, this name's own items override. Only computed
		// when a root-level `import` exists; map-level imports are detected
		// by collectAllImports above and merely noted by the view. One
		// name_show per imported name (memoized within the request), all
		// failures degrade to disclosed warnings rather than page errors.
		res.locals.importResolution = null;
		if (res.locals.valueRender.kind === "json" && res.locals.valueRender.parsed) {
			const rootImports = nameApi.parseImports(res.locals.valueRender.parsed);
			if (rootImports.imports.length) {
				try {
					res.locals.importResolution = await nameApi.resolveNameImports(
						res.locals.valueRender.parsed,
						{ name: rawName }
					);
				} catch (e) {
					res.locals.importResolution = {
						effective: null,
						imports: [],
						warnings: [`import resolution failed: ${e.message || e}`],
						malformed: false,
						mapLevelImports: false,
					};
				}
			}
		}

		// Pending mempool ops referencing THIS name (best-effort; harmless if
		// `name_pending` rejects the per-name argument on older nodes).
		try {
			const pending = await nameApi.namePending(rawName);
			res.locals.pendingForName = Array.isArray(pending) ? pending : [];
		} catch (_e) {
			res.locals.pendingForName = [];
		}

		// name_history is the cheap path — it requires `-namehistory` on the
		// upstream node, which is OFF by default and rare in the wild. When
		// it's enabled we just pass the result through. Otherwise we walk the
		// chain of name UTXOs ourselves via `reconstructNameHistory`, which
		// gives the same {op, value, height, txid} shape from any node that
		// has `-txindex` (much more commonly enabled).
		res.locals.nameHistory = null;
		res.locals.nameHistorySource = null;
		res.locals.nameHistoryWarnings = [];
		try {
			const hist = await nameApi.nameHistory(rawName);
			if (Array.isArray(hist) && hist.length) {
				res.locals.nameHistory = hist;
				res.locals.nameHistorySource = "name_history";
			}
		} catch (_e) {
			// Most likely "-namehistory is not enabled". Fall through to chain walk.
		}
		if (!res.locals.nameHistory) {
			try {
				const recon = await nameApi.reconstructNameHistory(rawName, { coreApi });
				if (recon && Array.isArray(recon.entries) && recon.entries.length) {
					res.locals.nameHistory = recon.entries;
					res.locals.nameHistorySource = "reconstructed";
					res.locals.nameHistoryWarnings = recon.warnings || [];
				}
			} catch (e) {
				res.locals.nameHistoryWarnings = [`reconstruction failed: ${e.message || e}`];
			}
		}

		// Enrich each history entry with `blocktime` (unix secs) so the view
		// can render a human date column. `name_history` RPC doesn't return a
		// timestamp, only `height`; the chain-walk reconstruction already
		// fills `blocktime` from the raw tx, so this loop only does extra
		// work on the name_history path. Headers are 15-min cached in
		// `coreApi.getBlockHeaderByHeight`, so this is cheap on repeat hits.
		if (Array.isArray(res.locals.nameHistory) && res.locals.nameHistory.length) {
			await Promise.all(res.locals.nameHistory.map(async (entry) => {
				if (!entry || entry.blocktime || entry.height == null || entry.height < 0) return;
				try {
					const hdr = await coreApi.getBlockHeaderByHeight(entry.height);
					if (hdr && typeof hdr.time === "number") {
						entry.blocktime = hdr.time;
					}
				} catch (_e) { /* leave blocktime unset; view shows em-dash */ }
			}));
		}

		// Lifecycle expansion: take the (possibly partial) history and stitch
		// in the underlying `name_firstupdate` and `name_new` ops so the page
		// shows the complete CURRENT-CYCLE op chain. `name_history` RPC omits
		// both the firstupdate's op label AND the name_new entirely; the
		// chain-walk reconstruction stops at the firstupdate too. We resolve
		// both via tx-walking (one or two `getrawtransaction` calls each, all
		// 15-min cached). Failures (txindex disabled, pruned txs) are caught
		// inside the function and surface as `warnings` so the view can
		// disclose the gap.
		res.locals.nameLifecycle = null;
		if (Array.isArray(res.locals.nameHistory) && res.locals.nameHistory.length) {
			try {
				res.locals.nameLifecycle = await nameApi.expandNameLifecycle(rawName, res.locals.nameHistory, { coreApi });
				// Stamp ageBlocks once we have the tip height — used for the
				// "Cycle started ~X days ago" label in the view.
				try {
					const tipInfo = await coreApi.getBlockchainInfo();
					const tip = tipInfo && typeof tipInfo.blocks === "number" ? tipInfo.blocks : null;
					if (tip != null && res.locals.nameLifecycle && res.locals.nameLifecycle.cycleStartedAtFirstupdate != null) {
						res.locals.nameLifecycle.ageBlocks = tip - res.locals.nameLifecycle.cycleStartedAtFirstupdate;
						res.locals.nameLifecycle.tipHeight = tip;
					}
				} catch (_e) { /* leave ageBlocks null */ }
			} catch (e) {
				res.locals.nameLifecycle = { ops: [], cycleStartedAtNew: null, cycleStartedAtFirstupdate: null, ageBlocks: null, warnings: [`lifecycle expansion failed: ${e.message || e}`], elapsedMs: 0 };
			}
		}

		res.render("name");
	} catch (err) {
		// Build a rich diagnostic for the lookup-failed page so the user can
		// see exactly *how* we determined the name doesn't exist (or can't be
		// shown right now): the RPC call we made, the error code/message the
		// node returned, plus secondary checks for the mempool and any
		// near-prefix match in name_scan.
		const rawName = decodeURIComponent(req.params[0]);
		res.locals.nameQuery = rawName;
		res.locals.nameLookupError = err.message || String(err);

		const diagnosis = {
			query: rawName,
			primaryRpc: {
				method: err.rpcMethod || "name_show",
				params: err.rpcParameters || [rawName, { allowExpired: true }],
				code: typeof err.code === "number" ? err.code : null,
				message: err.message || String(err),
			},
			interpretation: null,
			nodeStatus: null,
			mempoolHit: null,
			prefixHits: [],
		};

		// Plain-English interpretation of the most common namecoind error
		// codes returned by `name_show`. The text shown to the user lives in
		// the view; here we just classify so the view can pick the right
		// explanation block and show actionable next steps.
		const msg = (err.message || "").toLowerCase();
		if (typeof err.code === "number" && err.code === -4 && msg.includes("never existed")) {
			diagnosis.interpretation = "never_existed";
		} else if (typeof err.code === "number" && err.code === -4 && msg.includes("expired")) {
			// With allowExpired:true on by default this branch should be rare
			// (it would mean the node refused even with the flag). Worth
			// surfacing distinctly anyway.
			diagnosis.interpretation = "expired";
		} else if (typeof err.code === "number" && err.code === -10) {
			diagnosis.interpretation = "node_syncing";
		} else if (typeof err.code === "number" && err.code === -8) {
			diagnosis.interpretation = "bad_param";
		} else {
			diagnosis.interpretation = "other";
		}

		// Secondary check 1: is the node actually able to answer right now?
		// Fast call (cached) so we don't pile latency on the error page.
		try {
			const info = await coreApi.getBlockchainInfo();
			if (info) {
				diagnosis.nodeStatus = {
					blocks: info.blocks,
					headers: info.headers,
					initialblockdownload: !!info.initialblockdownload,
					verificationprogress: info.verificationprogress,
				};
			}
		} catch (_e) { /* leave nodeStatus null */ }

		// Secondary check 2: is a `name_firstupdate` for this exact name
		// currently sitting in the mempool? If yes, the name is in flight —
		// the explorer would show it as soon as the firstupdate confirms.
		try {
			const pending = await nameApi.namePending(rawName);
			if (Array.isArray(pending) && pending.length) {
				diagnosis.mempoolHit = pending.map((p) => ({
					op: p.op || null,
					txid: p.txid || null,
					vout: typeof p.vout === "number" ? p.vout : null,
				}));
			}
		} catch (_e) { /* name_pending sometimes rejects the per-name arg on older nodes; harmless */ }

		// Secondary check 3: a tight `name_scan` window starting at the
		// query, returning up to 5 hits. Useful for typo/case mismatches
		// (e.g. someone typed `apple` and the actual name is `d/apple`).
		// We only run this when the primary error was "never_existed" so
		// the page doesn't get noisy on syncing/auth errors.
		if (diagnosis.interpretation === "never_existed") {
			try {
				const rows = await nameApi.nameScan(rawName, 5);
				if (Array.isArray(rows)) {
					diagnosis.prefixHits = rows
						.filter((r) => r && typeof r.name === "string" && r.name !== rawName)
						.slice(0, 5)
						.map((r) => ({
							name: r.name,
							height: r.height,
							expired: !!r.expired,
						}));
				}
			} catch (_e) { /* harmless */ }
		}

		res.locals.nameLookupDiagnosis = diagnosis;
		res.render("name");
	}

	next();
}));

module.exports = router;
