import assert from "node:assert/strict";
import test from "node:test";
import { loadSource } from "./helpers/source.mjs";

function entity() {
	return class {
		static rows = new Map();
		static load(id) {
			return this.rows.get(id) ?? null;
		}
		constructor(id) {
			this.id = id;
		}
		save() {
			this.constructor.rows.set(this.id, this);
		}
	};
}

const address = id => ({ toHexString: () => id });
const amount = value => ({
	value,
	plus: other => amount(value + other.value),
	equals: other => value === other.value,
	gt: other => value > other.value,
	lt: other => value < other.value,
});

function fixture() {
	const schema = Object.fromEntries(
		[
			"Account",
			"SubAccount",
			"TotalSubAccountHistory",
			"DailySubAccountHistory",
			"TotalVirtualAccountHistory",
			"DailyVirtualAccountHistory",
			"DailySubAccountOwnerTrade",
			"TotalAccountOwnerHistory",
			"DailyAccountOwnerHistory",
			"VirtualAccount",
		].map(name => [name, entity()]),
	);
	const common = {
		"@graphprotocol/graph-ts": { BigInt: { zero: () => amount(0), fromI32: amount }, Bytes: { empty: () => [] } },
		"@graphprotocol/graph-ts/chain/ethereum": {},
		"../../../generated/schema": schema,
		"../../common/BaseHandler": {},
		"./constants": {},
		"./time": { startOfDay: day => new Date(day * 86400000), getDayNumber: day => day },
	};
	for (let i = 0; i <= 6; i++) common["../../common/contract_utils_0_8_" + i] = {};
	const builders = loadSource("perps/analytics/utils/builders.ts", common);
	const sub = { id: "sub", address: address("sub"), owner: address("original") };
	const va = { id: "va", address: address("va") };
	return { schema, sub, va, builders, common };
}

test("a new subaccount and virtual account day uses the parent profile, even with old lifetime data", () => {
	const { sub, va, builders } = fixture();
	const first = builders.getDailySubAccountHistoryForTimestamp(1, sub);
	const firstVA = builders.getDailyVirtualAccountHistoryForTimestamp(1, va, sub);
	sub.owner = address("buyer");
	const next = builders.getDailySubAccountHistoryForTimestamp(2, sub);
	const nextVA = builders.getDailyVirtualAccountHistoryForTimestamp(2, va, sub);
	assert.equal(next.owner.toHexString(), "buyer");
	assert.equal(nextVA.owner.toHexString(), "buyer");
	assert.equal(first.owner.toHexString(), "original");
	assert.equal(firstVA.owner.toHexString(), "original");
});

test("a transfer updates existing lifetime labels without moving the day's earlier trades or creating totals", () => {
	const { sub, va, builders, schema, common } = fixture();
	const first = builders.getDailySubAccountHistoryForTimestamp(1, sub);
	const total = builders.getTotalSubAccountHistory(1, sub);
	const totalVA = builders.getTotalVirtualAccountHistory(1, va, sub);
	total.platformFeePaid = amount(11);
	const owner = address("buyer");
	for (const id of ["sub", "va", "untouched"]) {
		const account = new schema.Account(id);
		Object.assign(account, { owner, subAccount: "sub", virtualAccount: id === "sub" ? null : id });
		account.save();
	}
	class Transferred {
		handleAccount() {
			this.transferredAccountAddresses = ["sub", "va", "untouched"].map(address);
		}
	}
	const { SubAccountOwnershipTransferredHandler } = loadSource("perps/analytics/handlers/accountLayer/SubAccountOwnershipTransferredHandler.ts", {
		...common,
		"../../../../generated/schema": schema,
		"../../../common/BaseHandler": { AccountLayerVersion: { v_2: 1 } },
		"../../../common/handlers/accountLayer/SubAccountOwnershipTransferredHandler": { SubAccountOwnershipTransferredHandler: Transferred },
		"../../utils/affiliateExpressWithdrawComponents": { syncAffiliateExpressWithdrawAccountMembership() {} },
		"../../utils/builders": builders,
	});
	new SubAccountOwnershipTransferredHandler().handle({ params: { account: sub.address }, block: { timestamp: 2, number: 5 } }, 3);
	assert.equal(total.owner, owner);
	assert.equal(totalVA.owner, owner);
	assert.equal(total.platformFeePaid.value, 11);
	assert.equal(first.owner.toHexString(), "original");
	assert.equal(schema.TotalVirtualAccountHistory.rows.size, 1);
});

test("trading is split in event order, even when control returns to an earlier owner", () => {
	const { sub, builders, schema } = fixture();
	const history = builders.getDailySubAccountHistoryForTimestamp(1, sub);
	for (const [owner, volume, fee] of [
		["original", 500, 2],
		["buyer", 80, 1],
		["original", 25, 0],
		["buyer", 0, 3],
		["idle", 0, 0],
	]) {
		builders.recordOwnerTrading(history, address(owner), amount(volume), amount(fee));
	}
	const next = builders.getDailySubAccountHistoryForTimestamp(2, sub);
	builders.recordOwnerTrading(next, sub.owner, amount(10), amount(2));
	assert.deepEqual(
		[...schema.DailySubAccountOwnerTrade.rows.values()].map(row => [
			row.history,
			row.owner.toHexString(),
			row.volume.value,
			row.platformFeePaid.value,
		]),
		[
			[history.id, "original", 525, 2],
			[history.id, "buyer", 80, 4],
			[next.id, "original", 10, 2],
		],
	);
});

test("failed child enumeration cannot credit a stale parent until the hierarchy resolves", () => {
	const { builders, schema, common } = fixture();
	const sub = new schema.SubAccount("sub");
	sub.owner = address("original");
	sub.address = address("sub");
	sub.save();
	class Transferred {
		handleAccount(event) {
			this.transferredAccountAddresses = event.resolved ? [event.params.account] : [];
		}
	}
	const { SubAccountOwnershipTransferredHandler } = loadSource("perps/analytics/handlers/accountLayer/SubAccountOwnershipTransferredHandler.ts", {
		...common,
		"../../../../generated/schema": schema,
		"../../../common/BaseHandler": { AccountLayerVersion: { v_2: 1 } },
		"../../../common/handlers/accountLayer/SubAccountOwnershipTransferredHandler": { SubAccountOwnershipTransferredHandler: Transferred },
		"../../utils/affiliateExpressWithdrawComponents": { syncAffiliateExpressWithdrawAccountMembership() {} },
		"../../utils/builders": builders,
	});
	const handler = new SubAccountOwnershipTransferredHandler();
	const event = { params: { account: sub.address }, block: { timestamp: 2, number: 5 } };
	handler.handle(event, 1);
	assert.equal(sub.ownershipUnresolved, true);
	assert.equal(sub.owner.toHexString(), "original");
	handler.handle({ ...event, resolved: true }, 1);
	assert.equal(sub.ownershipUnresolved, false);
});

// Run the actual history updates. The global and per-user counters are unrelated
// to the ownership split and start at zero for every call in this fixture.
function trading() {
	const { builders, schema, common, sub, va } = fixture();
	const counters = () => new Proxy({ save() {} }, { get: (row, key) => row[key] ?? amount(0) });
	const helpers = loadSource("perps/analytics/utils/historyHelpers.ts", {
		...common,
		"./builders": {
			...builders,
			getDailyHistoryForTimestamp: counters,
			getTotalHistory: counters,
			getAlreadyCreatedConfiguration: () => ({}),
			getDailyUserHistoryForTimestamp: counters,
			getTotalUserHistory: counters,
		},
		"./feeCollectorHelper": { getSymmioShare: () => amount(0) },
	});
	sub.source = address("source");
	sub.coreSource = null;
	schema.SubAccount.rows.set(sub.id, sub);
	schema.VirtualAccount.rows.set(va.id, va);
	const account = { subAccount: sub.id, virtualAccount: va.id };
	const update = () => new helpers.UpdateHistoriesParams(1, account, null, { block: { timestamp: 1 } });
	return { schema, sub, va, account, helpers, update };
}

test("virtual and direct trades each roll into the subaccount and the right wallet exactly once", () => {
	const { sub, account, helpers, update, schema } = trading();
	helpers.updateHistories(update().deposit(amount(100)));
	helpers.updateHistories(update().openTradeVolume(amount(500)).openFee(amount(5)));
	sub.owner = address("buyer");
	helpers.updateHistories(update().closeTradeVolume(amount(100)).closeFee(amount(4)));
	account.virtualAccount = null;
	helpers.updateHistories(update().liquidateTradeVolume(amount(75)));
	helpers.updateHistories(update().closeFee(amount(1)));
	const [day] = schema.DailySubAccountHistory.rows.values();
	assert.equal(day.owner.toHexString(), "original");
	assert.equal(day.openTradeVolume.value + day.closeTradeVolume.value + day.liquidateTradeVolume.value, 675);
	assert.equal(day.platformFeePaid.value, 10);
	assert.equal(schema.DailyVirtualAccountHistory.rows.values().next().value.platformFeePaid.value, 9);
	assert.deepEqual(
		[...schema.DailySubAccountOwnerTrade.rows.values()].map(row => [row.owner.toHexString(), row.volume.value, row.platformFeePaid.value]),
		[["original", 500, 5], ["buyer", 175, 5]],
	);
	for (const table of [schema.DailyAccountOwnerHistory, schema.TotalAccountOwnerHistory]) {
		assert.deepEqual([...table.rows.values()].map(row => row.platformFeePaid.value), [5, 5]);
	}
});

test("incomplete transfers preserve account activity and withhold owner credit across all histories", () => {
	const { sub, va, account, helpers, update, schema } = trading();
	sub.ownershipUnresolved = true;
	helpers.updateHistories(update().openTradeVolume(amount(300)).openFee(amount(3)));
	helpers.updateWithdrawHierarchyHistories(account, 1, amount(1), amount(1), amount(0), amount(25));
	helpers.updateQuoteBucketHierarchyHistories(sub, va, 1, amount(1), amount(0), amount(0), amount(0), amount(0), amount(0), amount(0));
	for (const table of [schema.DailySubAccountHistory, schema.DailyVirtualAccountHistory]) {
		const [day] = table.rows.values();
		assert.equal(day.platformFeePaid.value, 3);
		assert.equal(day.pendingWithdrawAmount.value, 25);
		assert.equal(day.pendingQuotesCount.value, 1);
	}
	assert.equal(schema.DailySubAccountOwnerTrade.rows.size, 0);
	assert.equal(schema.DailyAccountOwnerHistory.rows.size, 0);
	assert.equal(schema.TotalAccountOwnerHistory.rows.size, 0);
	sub.owner = address("buyer");
	sub.ownershipUnresolved = false;
	helpers.updateHistories(update().closeTradeVolume(amount(100)).closeFee(amount(1)));
	const [trade] = schema.DailySubAccountOwnerTrade.rows.values();
	assert.equal(trade.owner.toHexString(), "buyer");
	assert.equal(trade.platformFeePaid.value, 1);
	assert.equal(schema.DailyAccountOwnerHistory.rows.size, 1);
});
