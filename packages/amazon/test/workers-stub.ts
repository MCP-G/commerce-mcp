/** Stands in for the "cloudflare:workers" module, which only exists inside the Workers runtime. */
export class DurableObject {
	constructor(
		protected ctx: DurableObjectState,
		protected env: unknown
	) {}
}
