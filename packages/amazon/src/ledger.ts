import { DurableObject } from "cloudflare:workers";

/**
 * Remembers which confirm tokens have been used. A Durable Object, because
 * Worker memory is not shared and KV is only eventually consistent: with either,
 * two confirmations arriving together could both go through.
 */
export class ConfirmLedger extends DurableObject {
	/** True the first time a nonce is seen, false ever after. */
	async claim(nonce: string, expiresAt: number): Promise<boolean> {
		const claimed = await this.ctx.storage.transaction(async (tx) => {
			if ((await tx.get(nonce)) !== undefined) return false;
			await tx.put(nonce, expiresAt);
			return true;
		});
		if (claimed && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(expiresAt + 60_000);
		return claimed;
	}

	/** An expired token is refused anyway, so its record can go. */
	override async alarm(): Promise<void> {
		const now = Date.now();
		const entries = await this.ctx.storage.list<number>();
		let next: number | undefined;
		for (const [nonce, expiresAt] of entries) {
			if (expiresAt <= now) await this.ctx.storage.delete(nonce);
			else next = Math.min(next ?? expiresAt, expiresAt);
		}
		if (next !== undefined) await this.ctx.storage.setAlarm(next + 60_000);
	}
}
