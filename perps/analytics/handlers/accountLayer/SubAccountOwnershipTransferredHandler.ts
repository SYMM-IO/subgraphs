import { ethereum } from "@graphprotocol/graph-ts"
import { SubAccountOwnershipTransferredHandler as CommonSubAccountOwnershipTransferredHandler } from "../../../common/handlers/accountLayer/SubAccountOwnershipTransferredHandler"
import { Account, SubAccount } from "../../../../generated/schema"
import { refreshHistoryOwner } from "../../utils/builders"
import { AccountLayerVersion } from "../../../common/BaseHandler"
import { syncAffiliateExpressWithdrawAccountMembership } from "../../utils/affiliateExpressWithdrawComponents"

export class SubAccountOwnershipTransferredHandler<T> extends CommonSubAccountOwnershipTransferredHandler<T> {
	handle(_event: ethereum.Event, version: AccountLayerVersion): void {
		// @ts-ignore
		super.handleAccount(_event, version)
		// The common handler leaves the whole hierarchy intact on a failed child lookup.
		// Keep the account totals visible, but do not attribute new trades to the former owner.
		if (version >= AccountLayerVersion.v_2) {
			// @ts-ignore
			const event = changetype<T>(_event)
			let sub = SubAccount.load(event.params.account.toHexString())
			let unresolved = this.transferredAccountAddresses.length == 0
			if (sub && sub.ownershipUnresolved != unresolved) {
				sub.ownershipUnresolved = unresolved
				sub.save()
			}
		}
		for (let i = 0; i < this.transferredAccountAddresses.length; i++) {
			let account = Account.load(this.transferredAccountAddresses[i].toHexString())
			if (account) {
				refreshHistoryOwner(account, _event.block.timestamp)
				syncAffiliateExpressWithdrawAccountMembership(account, _event.block.timestamp, _event.block.number)
			}
		}
	}
}
