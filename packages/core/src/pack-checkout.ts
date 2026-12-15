import * as z from "zod";

const condition = z
	.string()
	.min(1)
	.max(256)
	.regex(/^[^\s\p{Cc}\p{Cf}]+$/u);

/** Caller-supplied applicability hints. Never use these to choose a project or authorize access. */
export const packCheckoutSchema = z
	.strictObject({
		branch: condition.optional(),
		tool_version: condition.optional(),
	})
	.refine((value) => value.branch !== undefined || value.tool_version !== undefined);

export type PackCheckout = z.infer<typeof packCheckoutSchema>;

export function parsePackCheckout(input: unknown): PackCheckout {
	const result = packCheckoutSchema.safeParse(input);
	if (!result.success) throw new TypeError("Invalid pack checkout conditions");
	return result.data;
}
