import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { beforeAll, describe, expect, it } from "vitest";
import { compileFixture, type CompiledFixture } from "../support/compile-fixture.js";

/**
 * **What a caller of the generated server gets where `@typespec/openapi3` 1.18 publishes a value
 * differently from 1.17.** See `publishedvalues.tsp`.
 *
 * The library grades its validators against the document; this grades the server that runs them, at
 * the wire: which bodies reach the handler, which are answered by `deps.invalid`, what the handler
 * receives and what a response it returns must hold. At 3.1, the version the corpus grades, and at
 * 3.0, openapi3's default, because a tuple is published differently at each.
 */

const here = fileURLToPath(new URL(".", import.meta.url));

interface Served {
	readonly compiled: CompiledFixture;
	readonly app: Hono;
	/** What each handler call received, in order. */
	readonly received: unknown[];
	readonly thrown: unknown[];
}

const INVALID = 422;

async function serve(outName: string, openapiVersions: readonly string[] | null): Promise<Served> {
	const compiled = await compileFixture(here, "publishedvalues", { outName, openapiVersions });
	const { registerRoutes } = (await import(join(compiled.outDir, "app.gen.ts"))) as {
		registerRoutes: (app: Hono, handlersFor: unknown, deps: unknown) => Hono;
	};
	const received: unknown[] = [];
	const thrown: unknown[] = [];
	const app = new Hono();
	app.onError((error, c) => {
		thrown.push(error);
		return c.json({ error: error.name }, 500);
	});
	registerRoutes(
		app,
		() => ({
			createBook: (_ctx: unknown, input: Record<string, unknown>) => {
				received.push(input);
				const { isbn: _isbn, ...served } = input;
				// `legacy-value` serves the member's value, which the document no longer lists.
				const status = input["title"] === "legacy-value" ? 2 : input["status"];
				// `longer-size` serves a tuple one value past its last position.
				const size = input["title"] === "longer-size" ? [1, 2, 3] : input["size"];
				return { status: 200, body: { ...served, id: "b1", status, size } };
			},
		}),
		{
			authorize: () => async (_c: unknown, next: () => Promise<void>) => {
				await next();
			},
			context: () => ({}),
			noContext: () => new Response(null, { status: 401 }),
			notAcceptable: () => new Response(null, { status: 406 }),
			invalid: (result: { success: boolean }) =>
				result.success ? undefined : new Response(null, { status: INVALID }),
		},
	);
	return { compiled, app, received, thrown };
}

const book = {
	isbn: "978-0",
	title: "A title",
	status: 1,
	size: [3, 4],
	tags: [{ label: "fiction" }],
};

async function post(served: Served, body: unknown): Promise<Response> {
	return served.app.request("/books", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

function typecheck(outDir: string, source: string): string {
	const consumer = join(outDir, "consumer.ts");
	const config = join(outDir, "tsconfig.consumer.json");
	writeFileSync(consumer, source);
	writeFileSync(
		config,
		JSON.stringify({
			compilerOptions: {
				target: "es2023",
				module: "nodenext",
				moduleResolution: "nodenext",
				strict: true,
				exactOptionalPropertyTypes: true,
				noEmit: true,
				skipLibCheck: true,
			},
			include: ["./*.ts"],
		}),
	);
	try {
		execFileSync(join(here, "..", "..", "node_modules", ".bin", "tsc"), ["-p", config], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return "";
	} catch (error) {
		const asExec = error as { stdout?: string; stderr?: string };
		return `${asExec.stdout ?? ""}${asExec.stderr ?? ""}`.trim();
	} finally {
		rmSync(consumer, { force: true });
	}
}

let at31: Served;
let at30: Served;

beforeAll(async () => {
	at31 = await serve("publishedvalues-31", ["3.1.0"]);
	at30 = await serve("publishedvalues-30", null);
}, 300_000);

describe("a tuple, published at 3.1", () => {
	it("reaches the handler holding exactly as many values as it has positions", async () => {
		const response = await post(at31, book);
		expect(response.status).toBe(200);
		expect(at31.thrown).toEqual([]);
	});

	it("is refused shorter, empty, or longer", async () => {
		for (const size of [[3], [], [3, 4, 5]]) {
			const response = await post(at31, { ...book, size });
			expect(response.status, JSON.stringify(size)).toBe(INVALID);
		}
	});

	it("checks each position", async () => {
		const response = await post(at31, { ...book, size: ["3", 4] });
		expect(response.status).toBe(INVALID);
	});

	it("is typed by its positions in the handler contract", () => {
		const output = typecheck(
			at31.compiled.outDir,
			`
import type { Operations } from "./app.gen.js";

export const exact: Operations["createBook"] = (_ctx, input) => {
	const size: [number, number] = input.size;
	return { status: 200, body: { id: "b1", title: input.title, status: input.status, size, tags: input.tags } };
};
`,
		);
		expect(output).toBe("");
		const longer = typecheck(
			at31.compiled.outDir,
			`
import type { Operations } from "./app.gen.js";

export const longer: Operations["createBook"] = (_ctx, input) => ({
	status: 200,
	body: { id: "b1", title: input.title, status: input.status, size: [1, 2, 3], tags: input.tags },
});
`,
		);
		expect(longer).toContain("error TS");
	});

	it("is refused in a response one value past its last position, as a ResponseContractError", async () => {
		at31.thrown.length = 0;
		const response = await post(at31, { ...book, title: "longer-size" });
		expect(response.status).toBe(500);
		expect(at31.thrown.map((error) => (error as Error).name)).toEqual(["ResponseContractError"]);
		at31.thrown.length = 0;
	});
});

describe("a tuple, published at 3.0, openapi3's default", () => {
	/**
	 * 3.0 has no `prefixItems`, so openapi3 publishes `items: {}` beside the two bounds, and the
	 * document checks the count and no position.
	 */
	it("reaches the handler with any values, as many as it has positions", async () => {
		const response = await post(at30, { ...book, size: ["three", null] });
		expect(response.status).toBe(200);
		expect(at30.thrown).toEqual([]);
	});

	it("is refused at any other length", async () => {
		for (const size of [[3], [], [3, 4, 5]]) {
			const response = await post(at30, { ...book, size });
			expect(response.status, JSON.stringify(size)).toBe(INVALID);
		}
	});
});

describe("a tuple, published at 3.0 and 3.1 together", () => {
	it("is refused with `ambiguous-tuple`, since the two documents disagree about it", async () => {
		const both = await compileFixture(here, "publishedvalues", {
			outName: "publishedvalues-both",
			openapiVersions: ["3.0.0", "3.1.0"],
		});
		expect(
			both.diagnostics
				.filter((diagnostic) => diagnostic.code === "typespec-http-zod/ambiguous-tuple")
				.map((diagnostic) => diagnostic.severity),
		).toEqual(["error"]);
	}, 300_000);
});

describe("an enum member renamed with `@encodedName`", () => {
	it("is accepted as the encoded name and handed to the handler as it", async () => {
		at31.received.length = 0;
		const response = await post(at31, { ...book, status: "shelved" });
		expect(response.status).toBe(200);
		expect(at31.received).toMatchObject([{ status: "shelved" }]);
		expect(await response.json()).toMatchObject({ status: "shelved" });
	});

	it("is refused as the member's value", async () => {
		const response = await post(at31, { ...book, status: 2 });
		expect(response.status).toBe(INVALID);
	});

	it("is refused as the member's value in a response, as a ResponseContractError", async () => {
		at31.thrown.length = 0;
		const response = await post(at31, { ...book, title: "legacy-value" });
		expect(response.status).toBe(500);
		expect(at31.thrown.map((error) => (error as Error).name)).toEqual(["ResponseContractError"]);
		at31.thrown.length = 0;
	});

	it("keeps an unrenamed member's value", async () => {
		const response = await post(at31, { ...book, status: 1 });
		expect(response.status).toBe(200);
	});
});

describe("a named list of a model the create does not reshape", () => {
	it("is the canonical list inside the create body, with no create view of its own", () => {
		const schemas = readFileSync(join(at31.compiled.outDir, "schemas.gen.ts"), "utf8");
		expect(schemas).toContain("export const bookCreateSchema = ");
		expect(schemas).toContain("export const tagsSchema = ");
		expect(schemas).not.toContain("tagsCreateSchema");
		const contracts = readFileSync(join(at31.compiled.outDir, "requests.gen.ts"), "utf8");
		expect(contracts).toMatch(/export type Tags = /);
		expect(contracts).not.toContain("TagsCreate");
	});

	it("validates the create body's list with that schema", async () => {
		const schemas = (await import(join(at31.compiled.outDir, "schemas.gen.ts"))) as {
			bookCreateSchema: { shape: Record<string, unknown> };
			tagsSchema: unknown;
		};
		expect(schemas.bookCreateSchema.shape["tags"]).toBe(schemas.tagsSchema);
		const response = await post(at31, { ...book, tags: [{ label: 7 }] });
		expect(response.status).toBe(INVALID);
	});
});
