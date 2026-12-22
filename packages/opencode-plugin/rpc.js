export const CODEMEM_NOTIFICATION_RPC_ID = "codemem.notifications";

const record = (properties, required = Object.keys(properties)) => ({
	type: "object", properties, required, additionalProperties: false,
});
// OpenCode disables patterns in portable RPC schemas. The handlers validate IDs.
const id = { type: "string", minLength: 1, maxLength: 512 };
const version = { type: "integer", minimum: 0 };
const flag = { type: "boolean" };
const binding = { type: "string", minLength: 64, maxLength: 64 };
const session = { sessionId: id };
const turn = { ...session, messageId: id };
const ratings = ["useful", "irrelevant", "wrong", "outdated", "incorrect_replacement", "missing"];
const target = { type: "string", minLength: 36, maxLength: 36 };
const change = { ...turn, target, version, action: { enum: [...ratings, "skip", "undo"] } };
const mode = { enum: ["off", "on_demand", "active", "intensive"] };
const preferences = record({ enabled: flag, binding, version, mode });
const itemFields = {
	target, version, attemptId: { type: "string" }, excerpt: { type: ["string", "null"] },
	replacement: flag, rating: { enum: [...ratings, null] },
};
const item = record({ ...itemFields, empty: { const: true } }, Object.keys(itemFields));
const method = (input, output) => ({
	input, output: { oneOf: [output, record({ unavailable: { const: true } })] },
});

export const CodememFeedback = {
	id: "codemem.feedback",
	methods: {
		trainingPreferences: method(record(session), preferences),
		suggestTurn: method(record({
			...session, assistantId: id, sampleBinding: binding,
			resume: record({ messageId: id, target, version }),
		}, ["sessionId", "assistantId", "sampleBinding"]), record({ messageId: id, item })),
		setTraining: method(record({ ...session, binding, enabled: flag, mode }, ["sessionId","binding","enabled"]), preferences),
		listTurn: method(record({...turn,sampleBinding:binding},Object.keys(turn)), record({ targets: { type: "array", items: item },suggested:target },["targets"])),
		rateTurn: method(
			record({ ...change, correction: { type: "string", minLength: 1, maxLength: 2000 } }, Object.keys(change)),
			record({ saved: flag }),
		),
	},
	events: {},
};

const noticeSchema = {
	type: "object",
	properties: {
		id: { type: "string" },
		message: { type: "string" },
		variant: { enum: ["info", "success", "warning", "error"] },
	},
	required: ["id", "message", "variant"],
	additionalProperties: false,
};

export const CodememNotifications = {
	id: CODEMEM_NOTIFICATION_RPC_ID,
	methods: {
		drain: {
			input: { type: "object", additionalProperties: false },
			output: {
				type: "object",
				properties: {
					notices: { type: "array", items: noticeSchema },
				},
				required: ["notices"],
				additionalProperties: false,
			},
		},
	},
	events: {
		notice: { schema: noticeSchema },
		// Sent when a memory lookup has kept a prompt waiting, and again when it ends.
		lookup: { schema: record({ sessionId: id, active: flag }) },
	},
};
