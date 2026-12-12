import assert from "node:assert/strict";
import test from "node:test";
import { loadSource, read } from "./helpers/source.mjs";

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
		].map(name => [name, entity()]),
	);
	const common = {
		"@graphprotocol/graph-ts": { BigInt: { zero: () => amount(0) } },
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
	const helpers = read("perps/analytics/utils/historyHelpers.ts");
	assert.match(helpers, /recordOwnerTrading\(dh, sub\.owner, tradeVolume, totalFee\)/);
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
	assert.match(read("perps/analytics/utils/historyHelpers.ts"), /if \(!sub\.ownershipUnresolved\) recordOwnerTrading/);
	handler.handle({ ...event, resolved: true }, 1);
	assert.equal(sub.ownershipUnresolved, false);
});
