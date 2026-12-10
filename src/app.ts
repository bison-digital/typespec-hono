import { RegExpRouter } from "hono/router/reg-exp-router";
import type { SecurityRequirement } from "./runtime.js";
import {
	type EmittedPathSegment,
	isMediaRange,
	jsDocComment,
	mediaTypeEssenceOf,
	mediaTypeTypeOf,
	literal,
	objectKey,
	type EmittedResponse,
	type EmittedRoute,
	type EmittedService,
	type ResultMember as LibraryResultMember,
	resultMembersOf,
	type RouteSchemaNames,
	type SharedInputKey,
	STATUS_CODES,
	type StatusKey,
	statusCodesOf,
} from "typespec-http-zod";

/**
 * Hono's name for each class of status code, which is what a rendered result type spells.
 *
 * **The CODES are the library's (`STATUS_CODES`), and only the names are this package's.** The
 * generated route needs the literals, not only the type: a range arm is served from a `switch` on the
 * result's status, and TypeScript narrows the result to one member only through a `case` label per
 * literal - a type guard narrows the status and leaves the result a union, and merging the range into
 * `default` pairs every body with every status. Both measured on hono 4.13.1.
 *
 * This package and `typespec-http-mcp` each held a copy of the code table; the contract types need it
 * too, so it lives in the library once. `test/status-codes.test.ts` holds it equal to Hono's own
 * unions under these names, so a status Hono adds fails a test rather than silently falling out of a
 * range.
 */
export const HONO_STATUS_TYPES = {
	1: "InfoStatusCode",
	2: "SuccessStatusCode",
	3: "RedirectStatusCode",
	4: "ClientErrorStatusCode",
	5: "ServerErrorStatusCode",
} as const;

/**
 * Where every generated file imports its runtime from: the copy this package writes beside them.
 *
 * Declared here, where the import is rendered, and re-exported by the emitter that writes the file.
 */
export const DEFAULT_RUNTIME_MODULE = "./runtime.gen.js";

/** The library's result member, with the identifiers this route declares its schemas under. */
interface ResultMember extends LibraryResultMember<EmittedResponse> {
	/** The identifier the library declared this status's body under. */
	readonly schemaName: string | undefined;
	/** The identifier for this status's declared response headers, where it declares any. */
	readonly headersSchemaName: string | undefined;
}

/**
 * The members, as the library derives them, with the identifiers this route names each body and
 * header schema by.
 */
function membersOf(entry: AppRoute): ResultMember[] {
	return resultMembersOf(entry.route.responses, (response) => response.schema !== undefined).map(
		(member) => ({
			...member,
			schemaName: entry.names.arms[member.index]?.schema,
			headersSchemaName: entry.names.arms[member.index]?.headers,
		}),
	);
}

/** The class a status key's codes belong to: its codes from the library, its name from Hono. */
function groupOf(status: number | StatusKey):
	| {
			readonly type: (typeof HONO_STATUS_TYPES)[1 | 2 | 3 | 4 | 5];
			readonly codes: readonly number[];
	  }
	| undefined {
	const digit = typeof status === "number" ? Math.floor(status / 100) : Number(String(status)[0]);
	if (digit < 1 || digit > 5) return undefined;
	const key = digit as 1 | 2 | 3 | 4 | 5;
	return { type: HONO_STATUS_TYPES[key], codes: STATUS_CODES[key] };
}

/**
 * The codes a status key answers with, as `case` labels, or `"default"` for the catch-all.
 *
 * **A range excludes what is declared more precisely**, because OpenAPI resolves an exact code before
 * its range and `armFor` does the same: a `404` beside a `4XX` is the `404`'s. A bodied range also
 * excludes the statuses that cannot carry a body. The library's `statusCodesOf` is that rule.
 */
function caseLabelsOf(
	response: EmittedResponse,
	route: EmittedRoute,
): readonly number[] | "default" {
	if (response.status === "default") return "default";
	return statusCodesOf(response, route.responses, (candidate) => candidate.schema !== undefined);
}

/** What the rendered routes use from the runtime, collected as they are rendered. */
interface Uses {
	readonly runtime: Set<string>;
}

/**
 * Serve a handler's `result` for every response the operation declares, as statements at `depth`.
 *
 * **One `case` per status literal, and one Hono call per declared response.** `c.json(body, 404)` is
 * what gives `hc` a typed body for a 404, so the route serves each status through its own call rather
 * than through one call over the union, which measured as a single endpoint pairing every body with
 * every status.
 *
 * **Every served body is the PARSED body.** `servedBody` checks it against the schema the document
 * publishes for that status and throws `ResponseContractError` when it does not match, failures
 * included, and what is sent is the parse result - so a field the schema does not declare does not
 * reach the wire.
 */
function servingLines(entry: AppRoute, depth: number, uses: Uses): string[] {
	const indent = "\t".repeat(depth);
	const operationId = literal(entry.route.operationId);
	const members = membersOf(entry);
	const lines = [`${indent}switch (result.status) {`];
	let servesDefault = false;
	for (const response of entry.route.responses) {
		const labels = caseLabelsOf(response, entry.route);
		if (labels !== "default" && labels.length === 0) continue;
		if (labels === "default") {
			servesDefault = true;
			lines.push(`${indent}\tdefault: {`);
		} else {
			lines.push(...labels.map((code) => `${indent}\tcase ${code}:`));
			lines[lines.length - 1] = `${lines.at(-1) ?? ""} {`;
		}
		const status =
			labels !== "default" && labels.length === 1 ? String(labels[0]) : "result.status";
		const own = members.filter((member) => member.response === response);
		if (!own.some((member) => member.choosesMediaType)) {
			for (const member of own) {
				lines.push(`${indent}\t\t${serveCall(member, status, operationId, uses)}`);
			}
		} else {
			/**
			 * **Exact types by `case`, then ranges by `mediaTypeWithin`, then a throw.** A `case "image/*"`
			 * would compare the range's own spelling and never match the `image/png` the handler is typed
			 * to name. Every `case` returns, so after the switch TypeScript has already narrowed the
			 * result to the range members, whose bodies are served the same way.
			 */
			const exact = own.filter(
				(member) => member.mediaType !== undefined && !isMediaRange(member.mediaType),
			);
			if (exact.length > 0) {
				lines.push(`${indent}\t\tswitch (result.contentType) {`);
				for (const member of exact) {
					lines.push(`${indent}\t\t\tcase ${literal(member.mediaType)}:`);
					lines.push(`${indent}\t\t\t\t${serveCall(member, status, operationId, uses)}`);
				}
				lines.push(`${indent}\t\t}`);
			}
			for (const member of own) {
				if (member.mediaType === undefined || !isMediaRange(member.mediaType)) continue;
				uses.runtime.add("mediaTypeWithin");
				lines.push(
					`${indent}\t\tif (mediaTypeWithin(result.contentType, ${literal(member.mediaType)})) ${serveCall(member, status, operationId, uses)}`,
				);
			}
			uses.runtime.add("UndeclaredStatusError");
			lines.push(`${indent}\t\tthrow new UndeclaredStatusError(${operationId}, result);`);
		}
		lines.push(`${indent}\t}`);
	}
	if (!servesDefault) {
		/**
		 * **Unreachable from a typed handler**: every declared status has a `case`, so `result` is
		 * `never` here. A cast, or untyped data from a service binding, is what arrives - and serving
		 * it would publish a status the document does not declare.
		 */
		uses.runtime.add("UndeclaredStatusError");
		lines.push(`${indent}\tdefault:`);
		lines.push(`${indent}\t\tthrow new UndeclaredStatusError(${operationId}, result);`);
	}
	lines.push(`${indent}}`);
	return lines;
}

/** The one Hono call that serves one member, as a `return` statement. */
function serveCall(member: ResultMember, status: string, operationId: string, uses: Uses): string {
	const { response, mediaType } = member;
	const serving = member.serving;
	const headers: string[] = [];
	/**
	 * **`Content-Type` wherever `c.json` would not already say it.** `c.json` writes
	 * `application/json`, so a body it serves under exactly that type needs nothing. Anything else is
	 * stated: a `+json` type such as `application/problem+json`, the type with a parameter, and every
	 * body `c.body` serves, which states nothing - a file declared `application/json` is bytes, and
	 * went out with no media type at all when this skipped every `application/json`. The key is
	 * spelled `Content-Type` because Hono merges its own default under exactly that key, so a
	 * lowercase spelling would send both.
	 */
	const servedByJson = serving === "json" && mediaType === "application/json";
	if (mediaType !== undefined && serving !== "none" && !servedByJson) {
		const value =
			member.choosesMediaType || mediaType.includes("*")
				? "result.contentType"
				: literal(mediaType);
		headers.push(`"Content-Type": ${value}`);
	}
	const allOptional = response.headers.every((header) => header.optional);
	for (const header of response.headers) {
		const key = literal(header.name);
		headers.push(`${key}: result.headers${allOptional ? "?." : ""}[${key}]`);
	}
	/**
	 * **Declared headers are CHECKED, not only stringified**, which the body beside them always was.
	 * `headersOf` still serves a response whose only headers this emitter chose itself, such as the
	 * `Content-Type` a `c.body` call has to state.
	 */
	const checksHeaders = response.headers.length > 0 && member.headersSchemaName !== undefined;
	if (headers.length > 0) uses.runtime.add(checksHeaders ? "servedHeaders" : "headersOf");
	const headersArgument =
		headers.length === 0
			? ""
			: checksHeaders
				? `, servedHeaders(${member.headersSchemaName ?? "undefined"}, { ${headers.join(", ")} }, ${operationId}, ${status})`
				: `, headersOf({ ${headers.join(", ")} })`;
	const validated = (): string => {
		uses.runtime.add("servedBody");
		return `servedBody(${member.schemaName ?? "undefined"}, result.body, ${operationId}, ${status})`;
	};
	switch (serving) {
		case "none":
			return `return c.body(null, ${status}${headersArgument});`;
		case "json":
			return `return c.json(${validated()}, ${status}${headersArgument});`;
		case "text":
			return `return c.body(${validated()}, ${status}${headersArgument});`;
		case "stream":
		case "binary":
			uses.runtime.add("servedBytes");
			return `return c.body(servedBytes(result.body), ${status}${headersArgument});`;
		default:
			return `return c.body(result.body, ${status}${headersArgument});`;
	}
}

/**
 * A member's status as a TypeScript type: disjoint from every other member's, by construction.
 *
 * **Disjoint is the property that makes a wrong body a compile error.** Were `default` allowed to
 * overlap a declared status, `{ status: 404, body: <the default arm's body> }` would type-check
 * through the `default` member; measured, and the generated switch stopped compiling as well.
 */
function statusTypeOf(
	response: EmittedResponse,
	route: EmittedRoute,
	/** Every Hono status type the rendered text names, recorded as it is written. */
	named: Set<string>,
): string {
	const { status } = response;
	if (typeof status === "number") return String(status);
	const exact = route.responses.flatMap((candidate) =>
		typeof candidate.status === "number" ? [String(candidate.status)] : [],
	);
	if (status !== "default") {
		const group = groupOf(status);
		if (group === undefined) return "never";
		const excluded = [
			...exact.filter((code) => groupOf(Number(code))?.type === group.type),
			...(response.schema === undefined ? [] : ["ContentlessStatusCode"]),
		];
		named.add(group.type);
		if (response.schema !== undefined) named.add("ContentlessStatusCode");
		return excluded.length === 0 ? group.type : `Exclude<${group.type}, ${excluded.join(" | ")}>`;
	}
	const ranges = route.responses.flatMap((candidate) =>
		typeof candidate.status === "string" && candidate.status !== "default"
			? [groupOf(candidate.status)?.type ?? "never"]
			: [],
	);
	const base = response.schema === undefined ? "StatusCode" : "ContentfulStatusCode";
	for (const name of [base, "InfoStatusCode", "UnofficialStatusCode", ...ranges]) {
		if (name !== "never") named.add(name);
	}
	return `Exclude<${base}, ${["InfoStatusCode", "UnofficialStatusCode", ...exact, ...ranges].join(" | ")}>`;
}

/**
 * The header every emitted file carries.
 *
 * **`DO NOT EDIT` says what not to do and not what to do instead.** Only the project knows the
 * command that regenerates, so `regenerate-hint` supplies it and the generic line stands otherwise.
 * The library honours the same option for the files it writes; a hint reaching three files out of
 * five would be worse than none, because the two it missed are the two a reader opens first.
 */
export function generatedBanner(hint: string | undefined): string {
	const second =
		hint === undefined
			? "// Recompile the spec that produced it; edits here are overwritten on the next run."
			: `// Regenerate with: ${hint}`;
	return `// GENERATED by typespec-hono from the TypeSpec service definition. DO NOT EDIT.\n${second}\n`;
}

/** A parameter name Hono can carry verbatim. Measured against Hono, not assumed. */
const PLAIN_PATH_PARAMETER = /^[A-Za-z0-9_.~-]+$/;

/** Text matched literally inside a Hono `{...}` parameter pattern. */
function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
}

/**
 * The Hono route for a route template, from the segments `typespec-http-zod` reads out of the
 * operation's RFC 6570 `uriTemplate`.
 *
 * **This used to convert `route.path`, which has every operator stripped**, so `array{.param*}`,
 * `array{;param}` and `optional{/name}` were mounted as `array:param` and `optional:name`, which Hono
 * does not match at all. Measured by request: 31 of the URIs `@typespec/http-specs` `routes` and
 * `parameters/path` declare answered 404 from a server generated from them.
 *
 * - A whole-segment expression is `:name`; a reserved or exploding `/` one crosses `/`, so it is
 *   `:name{.+}` (Hono's spelling of greedy); an optional last segment is `:name?`.
 * - An expression written beside literal text, or with a label or matrix operator, is a pattern
 *   parameter matching the whole segment: `:param{array\.[^\x2F]*}`. The captured text is the
 *   segment, and the path validator undoes the expansion. `\x2F` rather than `/`, so the mounted
 *   path still splits into its segments on `/` for the ordering and sub-app rules below.
 *
 * **A name Hono cannot carry is REFUSED rather than approximated**, and so is a segment holding two
 * expressions, which no segment router can split. The segment stays literal, so it matches nothing
 * rather than the wrong thing. A space, `+` and `!` are the characters that fail; a hyphen, a dot and
 * a tilde do not.
 *
 * **This runs at RENDER time, not during collection**, so what a request body must look like never
 * depends on whether one framework's router can express the path.
 */
export function toHonoPath(
	segments: readonly EmittedPathSegment[],
	refuse: (template: string, name: string) => void,
): string {
	const template = `/${segments
		.map((segment) =>
			segment.kind === "expression"
				? `${segment.prefix}{${segment.operator}${segment.parameter}${segment.explode ? "*" : ""}}${segment.suffix}`
				: segment.text,
		)
		.join("/")}`;
	const parts = segments.map((segment, index) => {
		if (segment.kind === "literal") return segment.text;
		if (segment.kind === "unsupported") {
			refuse(template, segment.text);
			return segment.text;
		}
		const name = segment.parameter;
		if (!PLAIN_PATH_PARAMETER.test(name)) {
			refuse(template, name);
			return `{${name}}`;
		}
		const whole =
			segment.prefix === "" &&
			segment.suffix === "" &&
			segment.operator !== "." &&
			segment.operator !== ";";
		if (whole) {
			if (segment.reserved || (segment.operator === "/" && segment.explode)) return `:${name}{.+}`;
			return segment.optional && index === segments.length - 1 ? `:${name}?` : `:${name}`;
		}
		const leader =
			segment.operator === "." || segment.operator === ";" ? escapeRegExp(segment.operator) : "";
		const body = segment.reserved ? ".*" : "[^\\x2F]*";
		return `:${name}{${escapeRegExp(segment.prefix)}${leader}${body}${escapeRegExp(segment.suffix)}}`;
	});
	return `/${parts.join("/")}`;
}

/**
 * The document's `security` as a TypeScript literal, for the generated `authorize` call. `{}` is the
 * anonymous alternative, written out so an `authorize` applying the documented rule (any one
 * requirement, every scheme within it) admits a caller who presents nothing.
 */
function renderSecurity(requirements: readonly SecurityRequirement[]): string {
	return `[${requirements
		.map((requirement) =>
			Object.keys(requirement).length === 0
				? "{}"
				: `{ ${Object.entries(requirement)
						.map(
							([scheme, scopes]) =>
								`${literal(scheme)}: [${scopes.map((scope) => literal(scope)).join(", ")}]`,
						)
						.join(", ")} }`,
		)
		.join(", ")}]`;
}

/**
 * The verb Hono actually dispatches under.
 *
 * `HEAD` is rewritten to `GET` before matching -- `hono-base.js` does it unconditionally at the top
 * of `#dispatch` -- so a route registered under `HEAD` is never reached. Registering it under `GET`
 * is what makes it reachable, and Hono strips the response body for a real HEAD request itself,
 * which is what RFC 9110 requires.
 *
 * The original verb is still available to the handler: `c.req.method` reads `HEAD` on a HEAD
 * request even after the rewrite, which is what lets one registration serve both.
 */
const REGISTRATION_VERB: Readonly<Record<string, string>> = { HEAD: "GET" };

function registrationVerbOf(verb: string): string {
	return REGISTRATION_VERB[verb] ?? verb;
}

/** `GET` -> `get`. Hono's per-verb helpers are the idiom; `app.on` is the escape hatch. */
const HONO_METHOD: Readonly<Record<string, string>> = {
	GET: "get",
	POST: "post",
	PUT: "put",
	PATCH: "patch",
	DELETE: "delete",
};

/**
 * A request location, as the DOCUMENT names it, mapped to the target `@hono/zod-validator` reads.
 *
 * **The two vocabularies are not the same, and only one of them is a contract fact.** OpenAPI says
 * `path`, `query`, `header`, `cookie` and a request body; zValidator says `param`, `query`,
 * `header`, `cookie` and `json`. The library publishes the first because that is what the document
 * states; translating is this package's job, and it is a map rather than a coincidence.
 *
 * `cookie` is the one location whose two spellings agree, and it is a first-class Hono target:
 * `ValidationTargets` declares it and Hono's own validator reads it with `getCookie`.
 */
const VALIDATOR_TARGET = {
	path: "param",
	query: "query",
	header: "header",
	cookie: "cookie",
	body: "json",
} as const;

/**
 * The `@hono/zod-validator` target for a request body, decided by what the wire actually carries.
 *
 * **This was `"json"` unconditionally, and that made every non-JSON body unservable.**
 * `zValidator("json", ...)` reads `c.req.json()`, so a `multipart/form-data` upload was parsed as JSON
 * and refused. Measured: 17 such registrations in `payload/multipart` alone, and **11 of the 17
 * request bodies in the Swagger Petstore are not JSON**, 5 urlencoded, 5 XML, 1 octet-stream.
 *
 * Hono's own target for both multipart and urlencoded is `"form"`, `c.req.parseBody()` handles the
 * two together, which is why one branch covers both.
 *
 * **Anything else stays `"json"` deliberately.** A media type this function does not recognise is
 * not a licence to guess: `application/xml` has no Hono target and no Zod representation the document
 * justifies, so it keeps the existing behaviour rather than acquiring a new one on the way past. That
 * gap is real and is stated in the README rather than papered over here.
 */
function targetForMediaType(type: string, textual: boolean): string | undefined {
	if (type === "application/x-www-form-urlencoded" || type.startsWith("multipart/")) return "form";
	// `application/json`, and the `+json` structured suffix RFC 6839 defines.
	if (type === "application/json" || type.endsWith("+json")) return VALIDATOR_TARGET.body;
	/**
	 * **A body the document says IS text is read as text**, `@body body: string` under `text/plain`
	 * being the ordinary case. `requestTextual` is the library's answer about the TYPE, so the same
	 * media type carrying a model stays unparseable and keeps its warning: `text/plain` says how the
	 * value is framed, not what it is.
	 *
	 * Measured before this existed: such a route emitted no body middleware at all, so the body was
	 * never read and the handler was called with an empty input.
	 */
	if (textual) return "text";
	return undefined;
}

interface BodyValidation {
	/** `[media type, zValidator target]`, one per type this can parse, in the document's order. */
	readonly byType: readonly (readonly [string, string])[];
	/** Types the document declares that no `zValidator` target can parse. */
	readonly unparseable: readonly string[];
}

/**
 * Which `zValidator` target parses each media type the request may carry.
 *
 * **This used to return ONE target for the whole route, and that was silently wrong for a mixed
 * body.** Which parser applies is decided by the caller's `Content-Type` at REQUEST time;
 * `zValidator`'s target is fixed at generation time. So a route declaring
 * `application/json | application/xml | application/x-www-form-urlencoded` -- which is `addPet` in
 * the Swagger Petstore, and 11 of its 17 request bodies are not JSON -- got `zValidator("json")` and
 * rejected every form-encoded body with a 400, raising no diagnostic at all.
 *
 * The answer is to decide at request time, which is the only time the answer exists. Where the
 * document declares one parseable type this still emits a single `zValidator` exactly as before.
 *
 * **`application/xml` and friends are reported, not guessed at.** There is no Hono parser and no
 * Zod representation for XML, and adding an XML dependency to a Zod emitter is not a trade this
 * package should make. Naming them is what stops a consumer believing a route is validated when it
 * is not -- the previous behaviour said nothing and rejected them.
 */
function bodyValidationFor(contentTypes: readonly string[], textual: boolean): BodyValidation {
	if (contentTypes.length === 0) return { byType: [["", VALIDATOR_TARGET.body]], unparseable: [] };
	const byType: (readonly [string, string])[] = [];
	const unparseable: string[] = [];
	for (const type of contentTypes) {
		/**
		 * **Keyed by the type's essence**, because that is what a request's `Content-Type` is reduced
		 * to before it is matched. A declared `application/json; charset=utf-8` kept its parameter
		 * here, so no request's media type equalled it and every one was refused.
		 */
		const essence = mediaTypeEssenceOf(type);
		const target = targetForMediaType(essence, textual);
		if (target === undefined) unparseable.push(type);
		else if (!byType.some(([declared]) => declared === essence)) byType.push([essence, target]);
	}
	return { byType, unparseable };
}

/**
 * The request-body middleware, emitted INTO the generated file rather than imported from the runtime
 * module.
 *
 * **Because the runtime module was a contract too, and it was the one that broke quietly.** An
 * application could point `runtime-module` at a module of its own, and everything the generated file
 * imported from there was something that application had to supply. A required, single-media-type body
 * used to be mounted by `zValidator`, which throws `HTTPException` on a body it cannot read - a
 * `text/plain` 400 raised before `deps.invalid` is called, so an API whose document declares a JSON
 * error envelope answered a shape its own contract forbids. Routing those through the runtime's
 * `byContentType` fixes it in one line and makes that export mandatory for every substituting app:
 * measured, 15 arms red, every one an app whose module has no such export.
 *
 * Emitting the middleware removes the choice. The runtime contract does not grow to close the gap -
 * it SHRINKS by the two names that used to serve it, and the mechanism now lives in the file that
 * uses it, where a reader can see what their route is mounted with.
 *
 * **One reader, one rejection, three positions.** Required, optional and dispatched bodies differ in
 * exactly two ways - whether an absent body is permitted, and how many media types may be declared -
 * and nothing else. `validateBody` covers required and dispatched, which are the same function with
 * one branch or several. `validateOptionalBody` is separate only because its `Input` type differs:
 * what it publishes may be `undefined`, and that cannot be a runtime argument.
 *
 * **`z.input` on the way in, `z.output` on the way out.** A `.default(...)` makes a property optional
 * to a caller and guaranteed to a handler, and Hono's chain types those two positions separately, so
 * saying `z.output` on both would require callers to send what the document says they may omit.
 *
 * Every rejection goes through `deps.invalid` first, and falls back to `zValidator`'s own answer when
 * the hook declines - kept identical so a route that changed shape does not change how it refuses.
 */
/**
 * **Parameter validators parse SYNCHRONOUSLY, through `zValidator`'s own typed extension point.**
 *
 * `zValidator` calls `safeParseAsync` by default, and nothing this emitter writes is asynchronous:
 * `vocabulary.test.ts` refuses every construct that could be - no `.transform()`, no `.pipe()`, and
 * the single permitted `.refine()` is a synchronous predicate on a multipart file part. So the async
 * path was buying nothing and costing on every request.
 *
 * Measured on an emitted five-property model, zod 4.6.5, 200k iterations after a 20k warm-up:
 *
 * | call | ns/parse |
 * | --- | --- |
 * | `safeParseAsync` | 444 |
 * | `safeParse` | 130 |
 *
 * **3.4x, on every parameter group of every request**, for a promise nothing awaited a result from.
 * It also unblocks `z.compile()`, whose fast path is bypassed for any async parse - measured from
 * `zod/compile`'s own shim, which returns the uncompiled run for `ctx.async`, and confirmed on the
 * same fixture: compiled `safeParse` is 64 ns and compiled `safeParseAsync` is 489 ns.
 *
 * **Zod 4.6's `.validate()` does not apply here**, though it looks as though it should. It is 121 ns
 * against 130 ns on the success path, and its advantage is on the FAILURE path, where it skips
 * building a `ZodError`. This runtime needs that error: it is what `deps.invalid` receives and what
 * `ResponseContractError` carries. The numbers on zod 4.5.2 were 958 and 371.
 *
 * `validationFunction` is `@hono/zod-validator`'s published option and its return type admits a
 * synchronous result, so this is the package's own seam rather than a way around it.
 *
 * `test/sync.test.ts` asserts that every schema emitted across the whole corpus really does parse
 * synchronously, because `safeParse` THROWS on a schema that cannot - a claim about output this file
 * does not produce is exactly the kind that needs an arm rather than a comment.
 */
const GUARDED_PARSE = `/**
 * Parse, and treat input nested deeper than this runtime's stack as a refusal rather than a crash.
 *
 * **\`safeParse\` not throwing is the contract everything here rests on, and a deep enough value
 * breaks it.** Zod recurses once per level, so a recursive model meets a \`RangeError\` that is not a
 * validation failure and escapes to \`app.onError\` indistinguishable from a bug in the application's
 * own code. Measured on \`workerd\`: a 40.5 KB body, about 1,925 levels, which Ajv on the published
 * document calls VALID.
 *
 * It cannot be served, so it is refused - through \`deps.invalid\` like every other bad request, with
 * an issue that says which limit was met rather than a generic failure. Anything that is not a
 * \`RangeError\` is rethrown: a bug here must still look like one.
 */
function parsed(schema: z.ZodType, value: unknown): z.ZodSafeParseResult<unknown> {
	try {
		return schema.safeParse(value);
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		return {
			success: false,
			error: new z.ZodError([
				{
					code: "custom",
					path: [],
					message: "input is nested too deeply for this runtime to validate",
				},
			]),
		};
	}
}

`;

const SYNC_PARSE = `/** Parse synchronously: nothing emitted here is async, and the async path costs 3.4x. */
const SYNC = { validationFunction: (schema: z.ZodType, value: unknown) => parsed(schema, value) };

`;

const BODY_READER = `/** The two ways Hono can read a request body: \`c.req.json()\` and \`c.req.parseBody()\`. */
type BodyTarget = "json" | "form" | "text";

/**
 * A multipart part the document reads from text, and whether it is JSON alone - see
 * \`EmittedRoute.textParts\` in \`typespec-http-zod\`.
 */
type TextPart = readonly [name: string, json: boolean];

/**
 * A media type the body may arrive as, the reader that parses it, the schema that validates what it
 * reads, where that is not the body's own - a URL-encoded form carries text, read field by field - and
 * a multipart body's parts read from text.
 */
type BodyBranch = readonly [
	mediaType: string,
	target: BodyTarget,
	schema?: z.ZodType | undefined,
	parts?: readonly TextPart[],
];

/**
 * A body that is not what its content type claims.
 *
 * **BOTH readers can fail.** Hono's own validator catches in both branches and throws
 * \`HTTPException\` - which is what escapes the app's envelope. Catching here is what lets the failure
 * be reported like any other. Measured: an unreadable multipart body answered 500 while the JSON case
 * answered 400, from the same missing \`try\`.
 */
const UNREADABLE = Symbol("a body that is not what its content type claims");

/**
 * Reads a body in the form its target names.
 *
 * **JSON naming the object prototype is unreadable.** Zod strips a \`__proto__\` key unread
 * (colinhacks/zod#6386), so \`Record<boolean>\` accepted \`{"__proto__": 1}\`, which the document
 * refuses. Fastify and hapi refuse such a body by default, at the parser, through
 * \`secure-json-parse\` - a \`__proto__\` key, or \`constructor.prototype\`, anywhere in it - and so
 * does this reader. A body the document would accept is refused with it, as theirs is.
 */
async function readBody(
	c: Context,
	target: BodyTarget,
	parts: readonly TextPart[] = [],
): Promise<unknown> {
	try {
		if (target === "form") return await readForm(c, parts);
		// A text body IS the text: it is validated as the string the caller sent, not parsed first.
		if (target === "text") return await c.req.text();
		return parseJson(await c.req.text());
	} catch {
		return UNREADABLE;
	}
}

/**
 * **A form, each part the document reads from text handed over as its text.** A client may send such
 * a part with a filename - \`curl -F 'r=@data.json;type=application/json'\` - and \`parseBody\` then
 * hands it over as a file, which the part's schema, reading text, refused: the part's media type says
 * what it is, not the filename. A file part and raw bytes are left as they arrive.
 *
 * **A JSON part naming the object prototype is unreadable**, as a JSON body is - see \`readBody\`. Its
 * JSON is parsed by the part's schema, which \`secure-json-parse\` never saw, so \`{"__proto__": 1}\`
 * reached a \`Record<boolean>\` part and was accepted, the key dropped. A part that may be text or
 * JSON is read as either by its schema, and its text stays text.
 */
async function readForm(c: Context, parts: readonly TextPart[]): Promise<unknown> {
	const form = await c.req.parseBody({ all: true });
	for (const [name, json] of parts) {
		const value = form[name];
		if (value === undefined) continue;
		const texts = await Promise.all(
			(Array.isArray(value) ? value : [value]).map((each) =>
				typeof each === "string" ? each : each.text(),
			),
		);
		if (json && texts.some(namesPrototype)) return UNREADABLE;
		form[name] = Array.isArray(value) ? texts : (texts[0] ?? "");
	}
	return form;
}

/** JSON that \`secure-json-parse\` refuses where \`JSON.parse\` does not: the prototype named. */
function namesPrototype(text: string): boolean {
	try {
		JSON.parse(text);
	} catch {
		// No JSON at all, which the part's schema refuses as such.
		return false;
	}
	try {
		parseJson(text);
		return false;
	} catch {
		return true;
	}
}

/**
 * The failure an unreadable body produces, in the shape every other rejection has.
 *
 * Parsing \`undefined\` against the body's own schema is what makes a real Zod failure, so
 * \`deps.invalid\` receives what it receives for a failed parse rather than a special case it has to
 * know about. A schema that somehow accepts \`undefined\` still fails: a body that could not be read
 * is not a body that validated.
 */
function unreadableResult(schema: z.ZodType): { readonly success: boolean } {
	const result = parsed(schema, undefined);
	return result.success ? { success: false } : result;
}

/**
 * Which reader parses the media type the request actually carries.
 *
 * A route may declare several request media types needing different parsers, and which one applies is
 * decided by the caller's \`Content-Type\` when the request arrives - not when this file was
 * generated. Parameters (\`; charset=utf-8\`, \`; boundary=...\`) are not part of the match, which
 * matters because a multipart request always carries a boundary.
 *
 * **A \`Content-Type\` matching nothing declared is REFUSED, and used to be parsed anyway.** It fell
 * through to the first branch, and the comment here claimed the body would then "simply fail to
 * parse" - which is not what happened: \`c.req.json()\` reads the bytes whatever the header says, so a
 * route publishing \`application/json\` alone answered 200 to the same body sent as \`text/plain\`, as
 * \`multipart/form-data\`, and with no \`Content-Type\` at all. The document says which media types an
 * operation accepts, and a server that accepts others is not serving that document.
 *
 * \`undefined\` means "nothing declared covers this", and the caller refuses it through
 * \`deps.invalid\` like any other bad request. No status is invented that the document does not
 * describe, which is also what \`@typespec/http-server-js\` does with the identical case.
 */
function bodyBranch(
	c: Context,
	branches: readonly BodyBranch[],
): BodyBranch | undefined {
	const declared = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	if (declared === "") return undefined;
	/**
	 * A declared media RANGE matches the types inside it, which a string comparison cannot do.
	 * \`@typespec/http\` reports a bare \`string\`-typed \`contentType\` as the wildcard range, and an author
	 * may write a subtype wildcard such as text-slash-star outright. Comparing the range TEXT refuses
	 * every real request, because no caller sends the range itself as its \`Content-Type\`. This is the
	 * request-side counterpart of \`mediaTypeWithin\` in the runtime module, inlined because the branch
	 * list is emitted here.
	 */
	const covers = (range: string): boolean => {
		if (range === "*/*") return true;
		if (!range.endsWith("/*")) return false;
		const slash = declared.indexOf("/");
		return slash > 0 && declared.slice(0, slash) === range.slice(0, -2);
	};
	return branches.find(([mediaType]) => {
		const lowered = mediaType.toLowerCase();
		return lowered === declared || covers(lowered);
	});
}

/**
 * The failure an undeclared media type produces, in the shape every other rejection has.
 *
 * Reported as an issue on the body rather than a bare \`{ success: false }\`, so an application's
 * \`invalid\` hook can tell a caller WHICH thing was wrong - the same reason \`unreadableResult\` parses
 * \`undefined\` rather than inventing a result.
 */
function unsupportedMediaTypeResult(
	branches: readonly BodyBranch[],
): z.ZodSafeParseResult<unknown> {
	return {
		success: false,
		error: new z.ZodError([
			{
				code: "custom",
				path: ["content-type"],
				message: \`this operation accepts \${branches.map(([type]) => type).join(", ")}\`,
			},
		]),
	};
}

/** The app's rejection hook, as this file needs to name it. */
type BodyInvalid<E extends Env> = <P extends string, I extends Input>(
	result: { readonly success: boolean },
	c: Context<E, P, I>,
) => Response | undefined;

`;

/**
 * The required-body half, emitted only where a route declares one.
 *
 * **Split from the optional half because `noUnusedLocals` makes an unused declaration an error**, and
 * a generated file has to pass the lint of whatever project it lands in. Three declarations have
 * shipped that way already - `zValidator` and `z` imported unconditionally, and `Simplify<T>` written
 * into a contracts file with nothing to flatten. Emitting both functions whenever any body exists
 * made it four, in eight fixtures at once.
 */
const REQUIRED_BODY_MIDDLEWARE = `/**
 * Validate a REQUIRED request body, whatever media type it arrives as.
 *
 * The validated value is published under \`"json"\` whichever reader produced it: \`ValidationTargets\`
 * is a closed union in Hono, so there is no name to coin for "the body", and using one slot is what
 * makes every route the same shape downstream.
 */
function validateBody<E extends Env, S extends z.ZodType>(
	schema: S,
	invalid: BodyInvalid<E>,
	branches: readonly BodyBranch[],
): MiddlewareHandler<E, string, { in: { json: z.input<S> }; out: { json: z.output<S> } }> {
	return async (c, next) => {
		/**
		 * Annotated rather than inlined, and that is what removes a CAST from this file. \`Context\` is
		 * invariant in its environment and in its \`Input\`, so passing the outer \`c\` to a hook typed
		 * against the route's own input needs either an annotation here or an \`as never\` there.
		 */
		const parse: MiddlewareHandler<
			E,
			string,
			{ in: { json: z.input<S> }; out: { json: z.output<S> } }
		> = async (ctx, proceed) => {
			const branch = bodyBranch(ctx, branches);
			const reading = branch?.[2] ?? schema;
			const raw = branch === undefined ? UNREADABLE : await readBody(ctx, branch[1], branch[3]);
			const result =
				branch === undefined
					? unsupportedMediaTypeResult(branches)
					: raw === UNREADABLE
						? unreadableResult(reading)
						: parsed(reading, raw);
			const response = invalid(result, ctx);
			if (response !== undefined) return response;
			if (!result.success) return ctx.json(result, 400);
			ctx.req.addValidatedData("json", ("data" in result ? result.data : undefined) ?? {});
			await proceed();
			return undefined;
		};
		return parse(c, next);
	};
}

`;

/** The optional-body half. Emitted only where the document publishes `requestBody.required: false`. */
const OPTIONAL_BODY_MIDDLEWARE = `/**
 * Validate a body the document says is OPTIONAL, and let a request carrying none through.
 *
 * \`requestBody.required: false\` means a request with no body is one the contract permits. Nothing is
 * published when the body is absent, so \`c.req.valid("json")\` reads \`undefined\` and the handler is
 * told the truth - which is why an optional body is a NAMED property on the input rather than merged
 * into it. A body that is present but unreadable still fails, through the same hook.
 */
function validateOptionalBody<E extends Env, S extends z.ZodType>(
	schema: S,
	invalid: BodyInvalid<E>,
	branches: readonly BodyBranch[],
): MiddlewareHandler<
	E,
	string,
	{ in: { json: z.input<S> | undefined }; out: { json: z.output<S> | undefined } }
> {
	return async (c, next) => {
		const parse: MiddlewareHandler<
			E,
			string,
			{ in: { json: z.input<S> | undefined }; out: { json: z.output<S> | undefined } }
		> = async (ctx, proceed) => {
			/**
			 * Both halves are load-bearing. The platform reports \`null\` for a request sent without a
			 * body, and a caller may instead send \`content-length: 0\`, which is a body of no bytes and
			 * reads the same way to anything downstream. Neither alone covers what arrives.
			 */
			const absent =
				ctx.req.raw.body === null || (ctx.req.header("content-length") ?? "").trim() === "0";
			if (absent) {
				await proceed();
				return undefined;
			}
			const branch = bodyBranch(ctx, branches);
			const reading = branch?.[2] ?? schema;
			const raw = branch === undefined ? UNREADABLE : await readBody(ctx, branch[1], branch[3]);
			const result =
				branch === undefined
					? unsupportedMediaTypeResult(branches)
					: raw === UNREADABLE
						? unreadableResult(reading)
						: parsed(reading, raw);
			const response = invalid(result, ctx);
			if (response !== undefined) return response;
			if (!result.success) return ctx.json(result, 400);
			ctx.req.addValidatedData("json", ("data" in result ? result.data : undefined) ?? {});
			await proceed();
			return undefined;
		};
		return parse(c, next);
	};
}

`;

/**
 * The caller context, established in middleware and handed to the handler.
 *
 * **Middleware, because a refusal returned inside the final handler erases the route's typed
 * responses** - see `registrations`. **A per-request `WeakMap`, because `c.set` cannot carry it
 * without leaking into the application's types.** Setting a variable needs the route's environment to
 * declare it, and Hono's `Context` is invariant in its environment through `set`: a generated
 * extension made every \`deps\` hook the application wrote against its own environment unassignable,
 * measured as \`TS2345\` at the application's call site. The map keys on the request's own
 * \`Context\`, which Hono passes unchanged from middleware to handler, including through a mounted
 * sub-app.
 */
const CONTEXT_MIDDLEWARE = `\tconst contexts = new WeakMap<object, { readonly value: C }>();
	const contextFor =
		(authentication: "none" | "optional" | "required"): MiddlewareHandler<AppEnv> =>
		async (c, next) => {
			const ctx = deps.context(c, authentication);
			if (ctx === null) return deps.noContext(c);
			contexts.set(c, { value: ctx });
			await next();
			return undefined;
		};
	const contextOf = (c: object): C => {
		const held = contexts.get(c);
		if (held === undefined) throw new Error("typespec-hono: no caller context was established for this request");
		return held.value;
	};

`;

/** A caller accepting none of the media types a negotiated route offers is refused here. */
const ACCEPTABLE_MIDDLEWARE = `\tconst acceptable =
		(offered: readonly string[]): MiddlewareHandler<AppEnv> =>
		async (c, next) => {
			if (selectContentType(c.req.header("accept"), offered) === undefined) {
				return deps.notAcceptable(c, offered);
			}
			await next();
			return undefined;
		};

`;

interface AppRoute {
	readonly route: EmittedRoute;
	readonly names: RouteSchemaNames;
	/** `[zValidator target, the identifier holding its schema]`, in the order they are applied. */
	readonly validators: readonly (readonly [string, string])[];
	/**
	 * How the request body is mounted, or `undefined` where the route declares none.
	 *
	 * **One field for what used to be three cases**, because required, optional and dispatched bodies
	 * differ in exactly two facts and nothing else: whether an absent body is permitted, and which
	 * media types may arrive. Both are recorded here and read by one emitted middleware. Before this
	 * they were three mounting paths - `zValidator`, `optionalBody` and `byContentType` - which is how
	 * a rejection came to be decided differently depending on which one a route happened to take.
	 */
	readonly body:
		| {
				/**
				 * `[media type, target]`, the schema a branch validates with where it is not the body's, and
				 * a multipart branch's parts read from text.
				 */
				readonly branches: readonly (readonly [
					string,
					string,
					(string | undefined)?,
					(readonly { readonly name: string; readonly json: boolean }[])?,
				])[];
				readonly identifier: string;
				readonly optional: boolean;
		  }
		| undefined;
}

/**
 * How an unparsed body reaches the handler, and as what.
 *
 * **This was always `c.req.text()` typed as `string`, and for a binary body that silently
 * corrupts.** `text()` UTF-8-decodes, so every byte outside ASCII becomes U+FFFD. Measured against a
 * Petstore `application/octet-stream` upload under `wrangler dev`:
 *
 * ```
 * sent     : 89 50 4e 47 0d 0a 1a 0a ff d8 ff e0 00 10 4a 46 49 46      (18 bytes)
 * received : fffd 50 4e 47 0d 0a 1a 0a fffd fffd fffd fffd 00 10 4a 46 49 46
 * ```
 *
 * Five bytes destroyed, unrecoverably, and the request answered **200**. Success status, corrupt
 * payload, no signal. The worst shape a defect can take.
 *
 * **`rawBodyProperty` conflated two different requirements, which is why one reader looked
 * sufficient.** Its docblock justifies `text()` by a webhook's MAC covering exactly what arrived, true,
 * and true only when what arrived is text. An upload is the other case, and it needs the bytes.
 * `EmittedRoute.rawBodyBinary` is the library's own answer for telling them apart; reading it rather
 * than re-deriving it is what keeps the two halves from disagreeing again.
 *
 * **A binary body is handed over as the UNREAD stream, not as an `ArrayBuffer`.** `arrayBuffer()`
 * materialises the whole payload in the isolate, and a Worker gets 128 MB against a request-body
 * limit of 100 MB, so an upload at the documented maximum cannot be served at all. The document
 * publishes only `contentMediaType` for such a body - **nothing a validator can check** - so
 * materialising it produced a value nothing validates, at the cost of the one thing a proxy
 * actually wants to do with it: pipe it somewhere without touching it.
 *
 * Handing over the stream is strictly more capable. A handler wanting the bytes writes
 * `await new Response(input.body).arrayBuffer()`; a handler wanting to stream into R2 pipes it. The
 * reverse was not possible.
 *
 * **It costs no ambient dependency, which was assumed to be a trade and then measured.**
 * `ReadableStream` needs `lib.dom`, `@cloudflare/workers-types` or `@types/node` - and the generated
 * server has needed exactly the same lib since it was first emitted, because it names `Response`.
 * Whatever a project already supplies to satisfy that declares `ReadableStream` too, so there is no
 * project that could build the old output and cannot build this. `test/streambody/` asserts both
 * halves; `test/compiles.test.ts` cannot, because it sets `target` without `lib` and TypeScript then
 * defaults to the `.full` variant, which includes DOM.
 *
 * `null` because a request may carry no body at all, which is what the platform reports.
 */
function rawBodyReaderFor(route: EmittedRoute): {
	readonly call: string;
	readonly type: string;
} {
	/**
	 * **The library's `rawBodyBinary`, not the media type, decides.** An `Http.File` body is bytes
	 * whatever it is declared as, so a file under `application/json` cannot be told from a JSON body
	 * by its media type; and a model under `application/xml` nothing can parse is the TEXT that
	 * arrived, though its media type is not JSON.
	 */
	return route.rawBodyBinary
		? { call: "c.req.raw.body", type: "ReadableStream<Uint8Array> | null" }
		: { call: "await c.req.text()", type: "string" };
}

/**
 * Everything an operation's input is made of, as a TypeScript type built from the schemas the library
 * declared.
 *
 * `z.infer` rather than a restatement: the handler receives exactly what the validators produced, so
 * deriving the type from the same consts is what makes the call site check itself. A restated
 * interface would be a second source of truth that drifts.
 */
/**
 * The validators whose fields are INTERSECTED into the input, as opposed to named beside it.
 *
 * Shared with the decision to emit `Fields<>` at all, so "is this helper used" is answered by the
 * same code that uses it rather than by searching the rendered output - an unused type declaration
 * fails `noUnusedLocals`, which a generated file has to pass like any other.
 */
function intersectedValidatorsOf(entry: AppRoute): readonly string[] {
	const bodyProperty = entry.route.bodyProperty;
	const bodyName = entry.names.body;
	return entry.validators
		.filter(([, name]) => bodyProperty === undefined || name !== bodyName)
		.map(([, name]) => name);
}

function inputTypeOf(entry: AppRoute): string | undefined {
	/**
	 * **A body the document says must not be flattened is NAMED, not intersected.**
	 *
	 * `EmittedRoute.bodyProperty` is set for a body with an indexer. Intersected, its index signature
	 * is imposed on every sibling, so an optional `@query q?: string` beside a `Record<string>` body
	 * failed with `TS2345: 'q' is incompatible with index signature` and the generated server did not
	 * compile at all. It was wrong before it failed to compile, too: the document states the
	 * parameters and the body separately, and merged, a body key named `q` silently overwrites the
	 * query parameter of that name.
	 */
	const bodyProperty = entry.route.bodyProperty;
	/**
	 * **The body validator is found by its SCHEMA, never by its target.** A JSON body validates under
	 * `"json"` and a form body under `"form"`, so keying on the JSON target silently missed every
	 * form - measured on a clean install, `@header contentType: "application/x-www-form-urlencoded"`
	 * with a `Record` body still emitted the intersection and still did not compile. The schema
	 * identifier is the same fact whichever parser reads it.
	 */
	const bodyName = entry.names.body;
	/**
	 * **`Fields<>` is what stops an EMPTY validator poisoning the intersection.**
	 *
	 * Zod 4 infers `Record<string, never>` for `z.object({})` - "no string key may exist" - which is
	 * a correct reading of an empty object on its own and lethal in an intersection: `{ id: string }
	 * & Record<string, never>` makes `id` into `string & never`, so the input type is uninhabitable
	 * and the generated call site fails `tsc` inside `app.gen.ts` itself. Measured on
	 * `model Empty {}` as an optional body: `TS2345: Argument of type '{ id: string; }' is not
	 * assignable to parameter of type '{ id: string; } & Record<string, never>'`.
	 *
	 * The emitted server not compiling is the worst shape available to this emitter, and no arm saw
	 * it because no fixture declared an empty model.
	 */
	const parts = intersectedValidatorsOf(entry).map((name) => `Fields<z.infer<typeof ${name}>>`);
	if (bodyProperty !== undefined && bodyName !== undefined) {
		/**
		 * **Optional on the input when the document says the body is optional**, which is the whole
		 * reason such a body is named rather than merged: a merge has no way to say "absent".
		 *
		 * **`?: T`, and the key is left out when no body arrived.** It was `?: T | undefined`, with the
		 * key always present: under `exactOptionalPropertyTypes` that is a different value from an
		 * absent key, and it is not assignable to the contract type, `WireInputs[op]`, whose body is
		 * `body?: T` - so the input could not be handed to a backend typed by the contract.
		 */
		const optionalMark = entry.route.optionalBody ? "?" : "";
		parts.push(`{ ${objectKey(bodyProperty)}${optionalMark}: z.infer<typeof ${bodyName}> }`);
	}
	if (entry.route.rawBodyProperty !== undefined) {
		const reader = rawBodyReaderFor(entry.route);
		parts.push(`{ ${objectKey(entry.route.rawBodyProperty)}: ${reader.type} }`);
	}
	return parts.length === 0 ? undefined : parts.join(" & ");
}

/**
 * `getWidget` -> `GetWidget`, `Avatar_getAvatarAsJson` -> `Avatar_getAvatarAsJson`.
 *
 * Only the first character moves. An operation id is already the name the DOCUMENT publishes, and
 * rewriting more of it would invent a second spelling of a contract fact for the sake of style. The
 * `_` that `resolveOperationId` inserts is part of the published name.
 */
function capitaliseId(operationId: string): string {
	return `${operationId.charAt(0).toUpperCase()}${operationId.slice(1)}`;
}

/**
 * **Each operation's type name, an identifier and no other operation's.** `@operationId("get.widget")`
 * is a valid id and `GetWidgetResult` is not what it spells: `export type Get.widgetResult` did not
 * parse, and neither did `handlersFor(c).get.widget(...)`. Each character no identifier may hold
 * becomes `_`, as `typespec-http-zod` names the same operation's validators, and an id meeting
 * another after that - `get_widget` beside `get.widget` - takes one more `_`.
 */
function typeNamesOf(operationIds: readonly string[]): ReadonlyMap<string, string> {
	const names = new Map<string, string>();
	const taken = new Set<string>();
	for (const operationId of operationIds) {
		let name = capitaliseId(operationId.replace(/[^\w$]/g, "_").replace(/^(\d)/, "_$1"));
		while (taken.has(name)) name = `${name}_`;
		taken.add(name);
		names.set(operationId, name);
	}
	return names;
}

/** A member access on an object: `.name` where the name is an identifier, `["name"]` where not. */
function memberAccess(name: string): string {
	return /^[A-Za-z_$][\w$]*$/.test(name) ? `.${name}` : `[${literal(name)}]`;
}

/**
 * Whether Hono's `RegExpRouter` can compile this route set, and the route it names if not.
 *
 * **Hono's own router, imported statically.** `hono` is a required peer - `runtime.ts` imports it and
 * the generated server cannot run without it - so there is nothing to degrade gracefully around, and
 * a guarded import would claim a resilience this package does not need. Running the real router is
 * what stops the check drifting from a rule Hono never documented.
 *
 * **`match` as well as `add`.** `RegExpRouter` builds its expressions lazily, so a conflict added
 * through `add` alone can go unreported until the first request. One `match` forces the build.
 */
export function regExpRouterRefusal(
	routes: readonly (readonly [string, string])[],
): { path: string; reason: string } | undefined {
	const first = routes[0];
	if (first === undefined) return undefined;
	const router = new RegExpRouter<() => undefined>();
	const noop = (): undefined => undefined;
	try {
		for (const [method, path] of routes) router.add(method, path, noop);
		router.match("GET", first[1]);
		return undefined;
	} catch (error) {
		/**
		 * **The CONSTRUCTOR name, not `.name`.** Hono's `UnsupportedPathError` extends `Error` without
		 * setting `this.name`, so the inherited `.name` reads `"Error"` and says nothing. Its `message`
		 * is the offending path and is the whole of what it reports.
		 */
		const thrown = error as { constructor?: { name?: string }; message?: string };
		return {
			path: thrown.message ?? "(unnamed)",
			reason: thrown.constructor?.name ?? "the router refused it",
		};
	}
}

/**
 * **The `[method, path]` pairs a router is given for one service**, exactly as the emitted server
 * registers them.
 *
 * One definition, used by the `regexp-router-unsupported` linter rule, so the rule judges the route
 * set the generated server really mounts. Built from the same helpers the render uses - the verb a
 * route registers under, `app.on` falling back to `GET` as Hono itself does, and `toHonoPath` on the
 * route's segments - and prefixed with each base path the service is served under.
 *
 * **The full path, never the one relative to a sub-app.** The relative form is what the emitted
 * text says and not what any router is given. Judging it reports conflicts between routes that are
 * not siblings at all: measured on five fixtures, two were called unmountable that mount perfectly.
 */
export function routerTableFor(
	routes: readonly {
		readonly verb: string;
		readonly pathSegments: readonly EmittedPathSegment[];
	}[],
	basePaths: readonly string[],
): (readonly [string, string])[] {
	const noRefusal = (): void => undefined;
	return routes.flatMap((route) => {
		const verb = registrationVerbOf(route.verb);
		const method = HONO_METHOD[verb] === undefined ? "GET" : verb;
		const path = toHonoPath(route.pathSegments, noRefusal);
		return (basePaths.length === 0 ? [""] : basePaths).map(
			(prefix) => [method, `${prefix}${path}` || "/"] as const,
		);
	});
}

/** The one thing a Hono server cannot express, handed back rather than thrown. */
export interface RenderRefusals {
	readonly unsupportedPathTemplate: (route: EmittedRoute, template: string, name: string) => void;
	readonly unvalidatableMediaType: (route: EmittedRoute, types: readonly string[]) => void;
	/** Two inputs the handler would be handed under one key: the route is not mounted. */
	readonly sharedInputKey: (route: EmittedRoute, shared: SharedInputKey) => void;
	readonly unvalidatedRequestMediaType: (route: EmittedRoute, types: readonly string[]) => void;
	readonly unvalidatedResponseMediaType: (
		route: EmittedRoute,
		status: StatusKey,
		types: readonly string[],
	) => void;
}

/**
 * The resource a route belongs to (its first path segment) or `undefined` when it has none.
 *
 * **A parameter is not a resource.** `/{id}/things` has no groupable head: mounting a sub-app at
 * `/:id` would make the parameter the resource name, which is not what the document says and not what
 * anybody would write.
 */
function resourceOf(path: string): string | undefined {
	const segment = path.split("/").filter((part) => part !== "")[0];
	if (segment === undefined || segment.startsWith(":") || segment.startsWith("{")) return undefined;
	return segment;
}

/**
 * A safe identifier for a resource's sub-app.
 *
 * Suffixed rather than named for the resource alone: every validator this file imports is named from
 * an operation id, and a bare `widgets` could collide with one. A collision here is a file that does
 * not compile, which is cheap to prevent and expensive to debug in generated output.
 */
function subAppNameOf(resource: string): string {
	const cleaned = resource.replace(/[^A-Za-z0-9]+(.)?/g, (_match, next: string | undefined) =>
		next === undefined ? "" : next.toUpperCase(),
	);
	const head = cleaned.charAt(0).toLowerCase() + cleaned.slice(1);
	return `${/^[A-Za-z_$]/.test(head) ? head : `r${head}`}Routes`;
}

/**
 * The generated Hono server.
 *
 * **Call sites, not a data table that a hand-written loop interprets at run time.** The emitter
 * knows, per operation, which validators apply and what the call looks like. A table flattens all of
 * it into one homogeneous array, which an application then has to recover dynamically and cannot.
 * Emitting the call sites keeps that knowledge, and every one of them is monomorphic and checked.
 *
 * **Plain `Hono` and `@hono/zod-validator`, deliberately not `@hono/zod-openapi`.** The latter is
 * the same validation plus a document generated FROM the code, spec-last, and a second source of
 * truth competing with the one `@typespec/openapi3` publishes from the spec. This package takes its
 * validation, not its documentation.
 *
 * **It declares no schema of its own.** Every validator this file names was declared by
 * `typespec-http-zod` into `schemas.gen.ts` and is imported by name. That is what makes the two
 * packages one emitter rather than two that must agree by coincidence, and it is why a project that
 * wants the validators without a server can simply not install this one.
 */
export function renderApp(
	emitted: EmittedService,
	refuse: RenderRefusals,
	/**
	 * Every path the DOCUMENT says this service is served under. All of them are mounted.
	 *
	 * **An OpenAPI path is relative to its server**, so `@server("/api/v1")` plus `/accounts` means
	 * the document publishes `/api/v1/accounts`. Mounting at the root made every client generated from
	 * the document, and every "try it" in a rendered document, 404.
	 */
	basePaths: readonly string[] = [],
): string {
	const mounted: AppRoute[] = emitted.routes.flatMap((route) => {
		const names = emitted.schemaNames.get(route.operationId);
		// The library declares a `Responses` const for every operation, so a missing entry is a bug in
		// this package's pairing rather than a spec the emitter chose not to serve.
		if (names === undefined) return [];
		/**
		 * **Two inputs under one key are not served.** The handler is called with the groups spread
		 * into one input, so the later one would replace the earlier after both were validated, and
		 * the input type says both at once. The library names every such pair; each is reported, and
		 * the operation is left unmounted rather than handed a value its contract does not state.
		 */
		if (route.sharedInputKeys.length > 0) {
			for (const shared of route.sharedInputKeys) refuse.sharedInputKey(route, shared);
			return [];
		}
		/**
		 * **A body handed over unchecked is said to be.** The library places a body declared only under
		 * media types nothing parses as the text or the bytes that arrived, and says its schema goes
		 * unchecked; a `bytes` or `Http.File` body declares no schema to check, so neither is this.
		 */
		if (route.rawBodyUnvalidated) {
			refuse.unvalidatedRequestMediaType(route, route.requestContentTypes);
		}
		const validators: (readonly [string, string])[] = [];
		let body: AppRoute["body"];
		for (const location of ["path", "query", "header", "cookie", "body"] as const) {
			const identifier = names[location];
			if (identifier === undefined) continue;
			if (location !== "body") {
				validators.push([VALIDATOR_TARGET[location], identifier]);
				continue;
			}
			/**
			 * **The body is the one location whose parser the document does not fix at generation
			 * time**, and it is the one whose rejection used to depend on which of three mountings it
			 * got. All three are now one emitted middleware; what the document decides is only the
			 * branches it is given and whether an absent body is permitted.
			 */
			const validation = bodyValidationFor(route.requestContentTypes, route.requestTextual);
			if (validation.unparseable.length > 0) {
				refuse.unvalidatableMediaType(route, validation.unparseable);
			}
			if (validation.byType.length === 0) continue;
			/**
			 * **Recorded under the canonical body slot whatever media type arrives.** The middleware
			 * publishes what it validated under one target, so the handler reads it with a single
			 * `c.req.valid("json")` whether the body was JSON, a form, or chosen from the request's
			 * `Content-Type`. A required form body used to be published under `"form"` instead, which
			 * made it the one route shape that read differently downstream for no reason the document
			 * states.
			 */
			validators.push([VALIDATOR_TARGET.body, identifier]);
			/**
			 * **A URL-encoded form is validated as the text it carries** - `typespec-http-zod`'s
			 * `formBody` reads each field against its schema - where the body is also taken under another
			 * media type. Validated by the JSON body's schema, `n=5` was a string where the document reads
			 * `5`, and every numeric or boolean field of a form was refused.
			 */
			const formBody = names.formBody;
			const textParts = route.textParts ?? [];
			const branches = validation.byType.map(([type, target]) =>
				formBody !== undefined && type === "application/x-www-form-urlencoded"
					? ([type, target, formBody] as const)
					: type.startsWith("multipart/") && textParts.length > 0
						? ([type, target, undefined, textParts] as const)
						: ([type, target] as const),
			);
			body = { branches, identifier, optional: route.optionalBody === true };
		}
		return [{ route, names, validators, body }];
	});

	const entries = mounted;
	const typeNames = typeNamesOf(entries.map((entry) => entry.route.operationId));
	const typeNameOf = (operationId: string): string => typeNames.get(operationId) ?? operationId;

	/**
	 * **One registration per verb+path, not per operation.**
	 *
	 * TypeSpec models content negotiation as several operations on one route; OpenAPI models it as one
	 * path entry whose response lists every media type. This emitter used to register all of them, and
	 * Hono matches in registration order, so every operation after the first was dead code that looked
	 * mounted, and the only symptom was an operation count two higher than the document's.
	 */
	const grouped = new Map<string, AppRoute[]>();
	for (const entry of entries) {
		const slot = `${entry.route.verb} ${entry.route.path}`;
		grouped.set(slot, [...(grouped.get(slot) ?? []), entry]);
	}

	/**
	 * The input type of an operation that declares no input.
	 *
	 * **Every operation takes `(ctx, input)`, including this one.** A surface written once against
	 * `Operations` - an RPC entrypoint, a proxy, any uniform dispatch - is typed `(ctx, input)`, and
	 * TypeScript refuses a function with MORE parameters than the signature it is assigned to. So a
	 * single parameterless operation emitting `(ctx)` made the whole surface unassignable, measured as
	 * `TS2322: Target signature provides too few arguments. Expected 2 or more, but got 1.`
	 *
	 * **Adding the parameter breaks nothing**, which is what makes this the right shape rather than a
	 * trade: FEWER parameters is always assignable, so a handler already written `(ctx) => ...` keeps
	 * compiling untouched. `test/openmodel/signature.test.ts` holds both halves.
	 *
	 * `Record<string, never>` rather than `{}`, because `{}` in TypeScript means "anything but null",
	 * which is the opposite of the claim being made.
	 */
	const EMPTY_INPUT = "Record<string, never>";
	/**
	 * Emitted only where an operation INTERSECTS a validator's fields, which is what names it.
	 *
	 * Decided from the routes rather than by searching the rendered text - the mistake that once
	 * dropped the `byContentType` import when a call gained an argument.
	 */
	const usesFields = entries.some((entry) => intersectedValidatorsOf(entry).length > 0);
	const fieldsHelper = usesFields
		? `/**
 * A validator's fields, or nothing at all when it declares none.
 *
 * **Zod 4 infers \`Record<string, never>\` for \`z.object({})\`.** That is a fair reading on its own -
 * no string key may exist - and lethal in an intersection: \`{ id: string } & Record<string, never>\`
 * makes \`id\` into \`string & never\`, so the input type is uninhabitable and the call site below
 * cannot compile. An empty model contributes nothing to an operation's input, so it becomes \`{}\`,
 * which is the identity of \`&\` over the object types an input is made of.
 *
 * **\`{}\`, not \`unknown\`.** \`unknown\` is the identity too, but an input made of nothing else
 * then WAS \`unknown\`: a handler for \`putEmpty(@body body: EmptyInput)\` could not hand its input
 * to anything typed \`{}\`, the empty object the contract types state for it.
 *
 * A DICTIONARY body is not this: \`Record<unknown>\` has a value type, so it survives untouched.
 */
type Fields<T> = string extends keyof T ? ([T[string]] extends [never] ? {} : T) : T;

`
		: "";
	/**
	 * **Which halves of the body middleware this file needs**, decided from the routes rather than from
	 * the rendered text - the rule the import block below states, and once broke by matching a
	 * substring that a new argument had moved.
	 *
	 * Each half is emitted only where something mounts it: `noUnusedLocals` makes an unused declaration
	 * an error, and a generated file has to pass the lint of whatever project it lands in.
	 */
	const mountsRequiredBody = entries.some((entry) => entry.body?.optional === false);
	const mountsOptionalBody = entries.some((entry) => entry.body?.optional === true);
	const mountsBody = mountsRequiredBody || mountsOptionalBody;
	const bodyHelper = mountsBody
		? `${BODY_READER}${mountsRequiredBody ? REQUIRED_BODY_MIDDLEWARE : ""}${mountsOptionalBody ? OPTIONAL_BODY_MIDDLEWARE : ""}`
		: "";
	/**
	 * **Whether any `zValidator` is actually emitted**, which is the same question the import block
	 * below asks - stated once, because `SYNC` is passed to every one of those calls and a second
	 * spelling of the rule is a second thing that can drift. A body's target is filtered out: it is
	 * mounted by the emitted middleware instead, so a route with only a body mounts no `zValidator`.
	 */
	const validates = entries.some(
		(entry) =>
			entry.validators.filter(
				([target]) => entry.body === undefined || target !== VALIDATOR_TARGET.body,
			).length > 0,
	);
	const syncHelper = validates ? SYNC_PARSE : "";
	/**
	 * `parsed` is used by `SYNC` and by both body middlewares, so it is emitted where either is, and
	 * BEFORE them: a generated file is read top to bottom and a helper used above its declaration
	 * reads as a mistake even where hoisting makes it legal.
	 */
	const guardedParse = validates || mountsBody ? GUARDED_PARSE : "";
	/**
	 * **One result type per operation: the union of every response its document declares.**
	 *
	 * A handler returns `{ status, body, headers }` for whichever response it means, success or
	 * failure. That is `c.json(body, status, headers)` as data - what `@hono/zod-openapi` requires of a
	 * handler as a union of typed responses - and the document's own Responses Object: keyed by status,
	 * each with its body and its headers.
	 *
	 * **Failures are returned, not thrown.** With the SUCCESS body alone as the return type, the arms
	 * would name every failure the document declares and no handler could return one, so failures
	 * would be thrown past the generated code into `onError`, where no declared status or body is
	 * checked.
	 *
	 * Data rather than a `Response`, so a handler stays transport-neutral: the same object can cross a
	 * Workers service binding and serve `typespec-http-mcp`'s tools.
	 */
	/**
	 * **The types the result unions name, recorded as they are written**: Hono's status types and
	 * `ByteStream`. They were read back off the rendered text by token, which a response header
	 * declared as `ByteStream` or `StatusCode` matched as well, importing a type nothing used -
	 * `TS6196` under `noUnusedLocals`, in a generated file nobody can edit.
	 */
	const statusTypeNames = new Set<string>();
	let namesByteStream = false;
	const resultTypes = entries.map((entry) => {
		for (const response of entry.route.responses) {
			const unvalidated = membersOf(entry)
				.filter((member) => member.response === response && member.unvalidated)
				.flatMap((member) => (member.mediaType === undefined ? [] : [member.mediaType]));
			if (unvalidated.length > 0) {
				refuse.unvalidatedResponseMediaType(entry.route, response.status, unvalidated);
			}
		}
		const members = membersOf(entry).map((member) => {
			const { response } = member;
			const fields = [`readonly status: ${statusTypeOf(response, entry.route, statusTypeNames)}`];
			if (member.choosesMediaType && member.mediaType !== undefined) {
				fields.push(`readonly contentType: ${mediaTypeTypeOf(member.mediaType)}`);
			}
			/**
			 * **What the handler SUPPLIES for this body, which is not always what the schema infers.** A
			 * stream or raw binary body is handed to Hono unread, a model under a textual non-JSON media
			 * type is text the handler serialised and under any other its bytes, and everything else is
			 * the producer's view of the schema.
			 */
			switch (member.serving) {
				case "none":
					fields.push("readonly body?: undefined");
					break;
				case "stream":
					namesByteStream = true;
					fields.push("readonly body: ByteStream");
					break;
				case "binary":
					/**
					 * **`ByteStream`, not `ReadableStream`, so a backend's contract value fits.** The
					 * contract types state a binary body structurally, because they cannot name the
					 * platform stream; a platform stream of bytes still satisfies it, and `servedBytes`
					 * turns either into what `c.body` takes. A stream of anything else, such as
					 * `ReadableStream<string>`, is refused, which Node already did when serving it.
					 */
					namesByteStream = true;
					fields.push("readonly body: ByteStream | Uint8Array<ArrayBuffer> | ArrayBuffer");
					break;
				case "unvalidated":
					fields.push("readonly body: string");
					break;
				default:
					/**
					 * **The schema's INPUT, because that is what the server checks the value against.**
					 * `servedBody` parses the result before serving it, so a `.default(0)` fills a
					 * property the handler left out; typed from the output, that property was required,
					 * and so was it in a value typed by the contract the library publishes for this result.
					 */
					fields.push(`readonly body: Produced<z.input<typeof ${member.schemaName}>>`);
			}
			if (response.headers.length > 0) {
				/**
				 * Keyed by the WIRE name, as the document publishes it. `headers` itself is optional only
				 * when every header in it is, so a response declaring a required header cannot be returned
				 * without one.
				 */
				const every = response.headers.every((header) => header.optional);
				const rendered = response.headers
					.map((header) =>
						header.optional
							? `readonly ${objectKey(header.name)}?: ${header.type} | undefined`
							: `readonly ${objectKey(header.name)}: ${header.type}`,
					)
					.join("; ");
				fields.push(`readonly headers${every ? "?" : ""}: { ${rendered} }`);
			}
			return `{ ${fields.join("; ")} }`;
		});
		const name = `${typeNameOf(entry.route.operationId)}Result`;
		const body =
			members.length <= 1
				? ` ${members[0] ?? "never"}`
				: members.map((member) => `\n\t| ${member}`).join("");
		return `export type ${name} =${body};`;
	});

	const methods = entries.map((entry) => {
		const { route } = entry;
		/**
		 * A negotiated member's `accept` is not in its validator (the negotiation supplies it) but it
		 * IS in the operation's declared input, so the interface has to keep it. The literal is known
		 * exactly: it is the only value that reaches this member.
		 */
		const selected = entry.names.selectedAccept;
		const negotiated =
			selected === undefined
				? undefined
				: `{ ${objectKey(selected.name)}: ${literal(selected.value)} }`;
		const validated = inputTypeOf(entry);
		const input =
			negotiated === undefined
				? validated
				: validated === undefined
					? negotiated
					: `${validated} & ${negotiated}`;
		/**
		 * **A PROPERTY signature, not a method signature, and the difference is a check.** TypeScript
		 * compares a method signature's parameters bivariantly, so a handler declaring a richer caller
		 * context than `deps.context` produces compiled against the method form - measured - and failed
		 * against this one.
		 */
		const doc = jsDocComment(route.summary, "\t");
		return `${doc}\treadonly ${objectKey(route.operationId)}: (ctx: C, input: ${input ?? EMPTY_INPUT}) => Awaitable<${typeNameOf(route.operationId)}Result>;`;
	});

	const returnsAnything = entries.some((entry) =>
		membersOf(entry).some((member) => {
			const serving = member.serving;
			return serving === "json" || serving === "text";
		}),
	);
	const declaredHelper = returnsAnything
		? `/**
 * What a handler must SUPPLY, as opposed to what it receives.
 *
 * **Two things that are true of an inferred type are not obligations on a producer**, and each one
 * made a value the application already held unreturnable:
 *
 * - an index signature, which an open model infers because its validator really does pass unknown
 *   keys through. TypeScript gives an interface no implicit index signature, so returning one meant
 *   spreading every level of the tree - a structural deep copy per response.
 *   **Only where the shape has declared keys beside it**: an index signature also arrives as a
 *   property's own declared type (\`Record<unknown>\`), where it is stated identically in both
 *   artefacts and stripping it would destroy the property. A string indexer means "dictionary" only
 *   when nothing is declared next to it, which is the same rule the contract types use;
 * - \`readonly\`, which a codebase commonly puts on the views its layers hand back. \`readonly T[]\`
 *   and \`T[]\` serialise to identical bytes, so mutability says nothing about a payload.
 *
 * The input types above keep both, deliberately: they describe the value in hand.
 *
 * **It is applied to the schema's INPUT, \`z.input\`, because that is what the server checks a
 * result against.** So a property with a default may be left out, and is served with it; an optional
 * property is \`?: T\`, because \`.exactOptional()\` refuses an explicit \`undefined\` and the
 * server would answer 500 for one. Both are what the contract types state for the same result, so a
 * value typed by them is returned as it is.
 *
 * Returning extra properties still works - excess-property checks apply to object literals, not to a
 * value the application already holds.
 */
type ProducedKeyOf<T> = keyof {
	[K in keyof T as string extends K
		? never
		: number extends K
			? never
			: symbol extends K
				? never
				: K]: 0;
};

type Produced<T> = T extends (...args: never[]) => unknown
	? T
	: T extends readonly unknown[]
		? // Mapped over the list itself, so a tuple keeps its positions and its length.
			{ readonly [K in keyof T]: Produced<T[K]> }
		: T extends object
			? [ProducedKeyOf<T>] extends [never]
				? { readonly [K in keyof T]: Produced<T[K]> }
				: {
						readonly [K in keyof T as string extends K
							? never
							: number extends K
								? never
								: symbol extends K
									? never
									: K]: Produced<T[K]>;
					}
			: T;

`
		: "";

	const aliases = entries.map(
		(entry) =>
			`export type ${typeNameOf(entry.route.operationId)}Handler<C = unknown> = Operations<C>[${literal(entry.route.operationId)}];`,
	);

	/**
	 * **Which resources get a sub-app, and which routes stay on the root.**
	 *
	 * **Hono's own guidance, followed rather than guessed at.** Its best-practices page says to use
	 * `app.route()` to build a larger application instead of Ruby-on-Rails-like controllers, while
	 * writing handlers *directly after the path definitions*, because a handler in a separate file
	 * cannot infer its path parameters. Both halves are honoured here: routes are grouped by resource,
	 * and every handler stays inline where `c.req.valid()` is typed.
	 *
	 * **Measured before relying on it:** `app.route(prefix, sub)` composes paths exactly, including a
	 * parameter in the prefix, and the PARENT's `app.routes` reports the fully composed path, so a
	 * route mounted through a sub-app is still countable, which is what every arm that counts routes
	 * depends on.
	 *
	 * A resource with ONE route is not a group, and gets no sub-app: that is what a Hono author writes,
	 * and a one-route sub-app is ceremony around a single line.
	 */
	const slotsByResource = new Map<string, string[]>();
	for (const slot of grouped.keys()) {
		const resource = resourceOf(slot.slice(slot.indexOf(" ") + 1));
		if (resource === undefined) continue;
		slotsByResource.set(resource, [...(slotsByResource.get(resource) ?? []), slot]);
	}
	const subApps = new Map<string, string>();
	for (const [resource, slots] of slotsByResource) {
		if (slots.length > 1) subApps.set(resource, subAppNameOf(resource));
	}

	/**
	 * Registration slots, which are not the same as negotiation groups.
	 *
	 * A HEAD operation shares GET's slot, because that is the only verb Hono will dispatch it under.
	 * So one slot can hold two groups -- the GET's and the HEAD's -- and the handler tells them apart
	 * with `c.req.method`. Everything else is one group per slot, exactly as before.
	 */
	const slots = new Map<string, AppRoute[][]>();
	for (const group of grouped.values()) {
		const { route } = group[0] as AppRoute;
		const slot = `${registrationVerbOf(route.verb)} ${route.path}`;
		slots.set(slot, [...(slots.get(slot) ?? []), group]);
	}

	const uses: Uses = { runtime: new Set() };
	const registrations = [...slots.values()].map(
		(
			groupsInSlot,
		): {
			target: string;
			path: string;
			/** The path a ROUTER sees: before the sub-app prefix is stripped off `path`. */
			mountedPath: string;
			method: string;
			text: string;
			headOnly: boolean;
		} => {
			const headGroups = groupsInSlot.filter((g) => (g[0] as AppRoute).route.verb === "HEAD");
			const plainGroups = groupsInSlot.filter((g) => (g[0] as AppRoute).route.verb !== "HEAD");
			/**
			 * When a path declares both, the GET is the one whose validators the single registration
			 * carries, and the HEAD branch is served from the same request. RFC 9110 defines HEAD as
			 * identical to GET apart from the response body, so the two accepting different inputs is a
			 * contradiction in the document rather than something to reconcile here.
			 */
			const primary = (plainGroups[0] ?? headGroups[0]) as AppRoute[];
			const headBranch = plainGroups.length > 0 ? headGroups[0] : undefined;
			const group = primary;
			const entry = group[0] as AppRoute;
			const { route, validators } = entry;
			/** A HEAD with no GET beside it: registered under GET, and guarded so only a HEAD reaches it. */
			const headOnly = plainGroups.length === 0 && headGroups.length > 0;
			const method = HONO_METHOD[registrationVerbOf(route.verb)] ?? "on";
			const path = toHonoPath(route.pathSegments, (template, name) =>
				refuse.unsupportedPathTemplate(route, template, name),
			);
			/**
			 * A route inside a sub-app is registered RELATIVE to the prefix it is mounted at.
			 *
			 * **The collection route is `"/"`, never the empty string.** Measured: `sub.get("/")` under
			 * `app.route("/widgets", sub)` answers `/widgets`, and `/widgets/` is a 404, so the composed
			 * path carries no trailing slash and the document's own path is what a caller reaches.
			 */
			const resource = resourceOf(path);
			const mountOn = resource === undefined ? undefined : subApps.get(resource);
			const target = mountOn ?? "app";
			const registeredPath =
				mountOn === undefined ? path : path.slice(`/${resource ?? ""}`.length) || "/";
			/**
			 * The scope gate goes FIRST, before any validator.
			 *
			 * A caller without the scope must be refused whatever their body looks like: validating first
			 * answers `400` to a request the contract says is not theirs to make, which tells somebody who
			 * may not call the operation at all which payloads are well-formed.
			 */
			/**
			 * **Emitted whenever the document declares ANY security, not only when it declares scopes.**
			 * `@useAuth(BearerAuth)` publishes `security: [{ "BearerAuth": [] }]` (no scopes) so a
			 * scopes-only gate covered OAuth2 and nothing else. Bearer, api-key and basic carried no gate at
			 * all and rested entirely on `deps.context` returning null, which answers "is somebody here"
			 * rather than "did they satisfy the scheme the contract names".
			 */
			/**
			 * Read from the route record, which carries the document's own `security` (`{}` for an
			 * anonymous alternative) and whether a caller is needed at all. **This package kept a second
			 * copy of that rule** in `security.ts`, because the library's once dropped `{}`; one copy now.
			 */
			const gate =
				route.authentication === "none"
					? []
					: [`\t\tdeps.authorize(${renderSecurity(route.security)}),`];
			/**
			 * A query string written into the route itself identifies it as much as the path does, so a
			 * request without it is not a request for this operation: 404, as any unrouted request gets.
			 */
			const literalQueryGuard =
				route.literalQuery.length === 0
					? []
					: [`\t\tliteralQuery(${literal(route.literalQuery)}),`];
			/**
			 * A HEAD operation with no GET beside it is registered under GET, because that is the only verb
			 * Hono dispatches. The guard keeps the registration honest: a real GET is not in the document,
			 * so it gets the 404 it would have got before this route was registered at all, and only a HEAD
			 * reaches the validators and the handler.
			 *
			 * A plain middleware rather than `except()` from `hono/combine`, deliberately. `except` wraps the
			 * final handler, which erases its response type, and Hono's RPC client derives its entire surface
			 * from that type -- measured, `hc<typeof app>` resolved the wrapped route's body to `unknown`.
			 */
			/**
			 * The body's own middleware, emitted into this file rather than imported - see
			 * `BODY_MIDDLEWARE` for why the runtime module is the wrong place for it.
			 *
			 * It stands IN FOR the body's `zValidator` rather than wrapping one, which is what lets it
			 * decide the rejection. A plain `MiddlewareHandler` contributes no `Input` to Hono's chain,
			 * so a wrapper made `c.req.valid("json")` in the handler below
			 * `TS2345: Argument of type '"json"' is not assignable to parameter of type '"header"'`, and
			 * dropped the body from the handler's declared input type entirely. Publishing to one known
			 * slot removes both.
			 *
			 * The branches are always emitted, even the single one: a route declaring one media type is
			 * the same question with one answer, and a special case there is what let three mountings
			 * drift apart in the first place.
			 */
			const bodyMiddleware =
				entry.body === undefined
					? []
					: [
							`\t\t${entry.body.optional ? "validateOptionalBody" : "validateBody"}(${entry.body.identifier}, deps.invalid, [`,
							...entry.body.branches.map(([type, target, schema, parts]) => {
								const read =
									parts === undefined
										? ""
										: `, [${parts.map((part) => `[${literal(part.name)}, ${part.json}]`).join(", ")}]`;
								const validated =
									schema === undefined ? (read === "" ? "" : ", undefined") : `, ${schema}`;
								return `\t\t\t[${literal(type)}, ${literal(target)}${validated}${read}],`;
							}),
							"\t\t]),",
						];
			/**
			 * Whether the operation requires a caller, and NOTHING else about the caller.
			 *
			 * **Only what the document states.** `@useAuth(NoAuth)` reaches OpenAPI as `security: []`, so
			 * "does this need a caller" is a contract fact and is generated. No OpenAPI keyword expresses
			 * anything finer about the caller, so nothing finer is derived, from the path or otherwise.
			 *
			 * **Middleware, after the validators, and never inline in the handler.** Hono reads a route's
			 * response types from its final handler, and one plain `Response` returned there collapses
			 * every typed response `hc` would otherwise see - measured, `res.json()` fell back to
			 * `unknown` for every status. A plain `Response` from middleware contributes nothing to those
			 * types, so the refusal moves there and the handler returns typed responses only.
			 */
			const authentication = route.authentication;
			/**
			 * Several operations, one route: the caller's `Accept` chooses which one answers, and a caller
			 * accepting none of them is refused in middleware for the same reason the context is.
			 */
			const offers =
				group.length > 1
					? group.flatMap((member) =>
							member.route.responseContentTypes.map((contentType) => ({ contentType, member })),
						)
					: [];
			const offered = `[${offers.map((offer) => literal(offer.contentType)).join(", ")}]`;
			const middleware = [
				...(headOnly ? ["\t\theadOnly,"] : []),
				...literalQueryGuard,
				...gate,
				...validators
					// The body's validator IS the middleware above; emitting a `zValidator` beside it would
					// parse the body twice and reject every media type but one.
					.filter(([target]) => entry.body === undefined || target !== VALIDATOR_TARGET.body)
					.map(
						([target, name]) => `\t\tzValidator(${literal(target)}, ${name}, deps.invalid, SYNC),`,
					),
				...bodyMiddleware,
				`\t\tcontextFor(${literal(authentication)}),`,
				...(offers.length > 0 ? [`\t\tacceptable(${offered}),`] : []),
			];
			const body: string[] = [];
			// A dispatched body is in `validators` under the body target like any other, so there is
			// nothing extra to spread: the body middleware published it there whichever parser ran.
			// Same rule as `inputTypeOf`: the body is identified by its schema, not by its target.
			const bodyTarget = validators.find(([, name]) => name === entry.names.body)?.[0];
			/**
			 * An optional body is read once into a local and assigned only when it is there, so the input
			 * leaves the key out rather than holding `undefined` - see `inputTypeOf`. Two reads of
			 * `c.req.valid(...)` would not narrow, which is why it is a local.
			 */
			const receivesOptionalBody =
				route.bodyProperty !== undefined && route.optionalBody && bodyTarget !== undefined;
			const pieces = validators.map(([target]) =>
				/**
				 * A named body is assigned rather than spread, matching the input type above and the
				 * document, which states the parameters and the body as separate things.
				 */
				route.bodyProperty !== undefined && target === bodyTarget
					? receivesOptionalBody
						? `...(received === undefined ? {} : { ${objectKey(route.bodyProperty)}: received })`
						: `${objectKey(route.bodyProperty)}: c.req.valid(${literal(target)})`
					: `...c.req.valid(${literal(target)})`,
			);
			if (route.rawBodyProperty !== undefined) {
				// The bytes ARE the contract: a signature covers exactly what arrived, so parsing and
				// re-serialising would verify a different string than the sender signed. WHICH reader
				// preserves them depends on the media type, see `rawBodyReaderFor`.
				const reader = rawBodyReaderFor(route);
				pieces.push(`${objectKey(route.rawBodyProperty)}: ${reader.call}`);
			}
			/**
			 * Call one operation's handler and serve what it returns, as statements at `depth` tabs.
			 *
			 * **Broken across lines rather than emitted as one.** Generated code is read far more often
			 * than it is written (in review, in a stack trace, in a diff), and a single call with several
			 * inputs runs past 200 characters, against the 60-to-80 of every example in Hono's own
			 * documentation. A call with no input stays on one line.
			 */
			const serve = (member: AppRoute, depth: number): string[] => {
				const indent = "\t".repeat(depth);
				// The member's own `accept` literal, which its input type requires and which the shared
				// validator no longer supplies. It is known exactly: it is this branch's.
				const selected = member.names.selectedAccept;
				const own =
					selected === undefined ? [] : [`${objectKey(selected.name)}: ${literal(selected.value)}`];
				const input = [...pieces, ...own];
				const call = `handlersFor(c)${memberAccess(member.route.operationId)}(contextOf(c), {`;
				const received = receivesOptionalBody
					? [`${indent}const received = c.req.valid(${literal(bodyTarget)});`]
					: [];
				const invocation =
					input.length === 0
						? // An empty object, because every operation takes `(ctx, input)`. See `EMPTY_INPUT`.
							[`${indent}const result = await ${call}});`]
						: [
								`${indent}const result = await ${call}`,
								...input.map((piece) => `${indent}\t${piece},`),
								`${indent}});`,
							];
				return [...received, ...invocation, ...servingLines(member, depth, uses)];
			};

			/**
			 * Both verbs on one path: `c.req.method` still reads `HEAD` after Hono's rewrite, so one
			 * registration serves both and each operation keeps its own handler and its own responses.
			 * Hono strips the body on the HEAD branch itself.
			 *
			 * The HEAD branch is emitted FIRST because it is the narrower condition, and it returns, so the
			 * GET path below is reached only by a real GET.
			 */
			if (headBranch !== undefined) {
				const headEntry = headBranch[0] as AppRoute;
				body.push(`\t\t\tif (c.req.method === "HEAD") {`);
				body.push(...serve(headEntry, 4));
				body.push("\t\t\t}");
			}

			if (group.length === 1) {
				body.push(...serve(entry, 3));
			} else {
				/**
				 * The offered list and which operation serves each type are both read from the document.
				 * `selectContentType` applies RFC 9110 section 12.5.1 to them. It lives in the runtime rather
				 * than in `deps` because both halves are derivable, and an app forced to supply it would be
				 * re-implementing the standard.
				 */
				body.push(`\t\t\tconst served = selectContentType(c.req.header("accept"), ${offered});`);
				for (const offer of offers) {
					body.push(`\t\t\tif (served === ${literal(offer.contentType)}) {`);
					body.push(...serve(offer.member, 4));
					body.push("\t\t\t}");
				}
				/**
				 * Unreachable: `acceptable` refused every request whose `Accept` matches none of these, and
				 * `selectContentType` only returns a member of the list it was given. Thrown rather than
				 * answered, because a plain `Response` here would erase every typed response on the route.
				 */
				body.push(
					`\t\t\tthrow new Error(${literal(`typespec-hono: no operation on ${route.verb} ${route.path} serves the negotiated media type`)});`,
				);
			}
			/**
			 * **`app.on` takes the METHOD first.** Only five verbs have a dedicated Hono method; everything
			 * else (`HEAD`, `OPTIONS`, anything a spec invents) goes through `app.on`, and without the verb
			 * Hono reads `app.on(path, handler)` as `on(method, path)`: the route would be emitted, counted
			 * by every arm that counts rows, and mounted nowhere.
			 */
			/**
			 * **Emitted as a CHAINED call fragment rather than a statement, and that is what makes Hono's
			 * RPC client work at all.** `hc<typeof app>` derives its entire surface from the `Schema` type
			 * parameter Hono accumulates through chaining, not from what is registered at run time. As
			 * separate statements each call's type was discarded, `registerRoutes` returned `void`, and
			 * measured in a fresh project `hc<typeof app>` resolved to **`unknown`**: not an empty client, an
			 * unusable one. A hand-chained app with the same sub-app-per-resource shape supports it
			 * perfectly, so the shape was never the obstacle, only the statements were.
			 */
			const text = [
				`\t\t.${method}(`,
				...(method === "on" ? [`\t\t\t${literal(registrationVerbOf(route.verb))},`] : []),
				`\t\t\t${literal(registeredPath)},`,
				...middleware.map((line) => `\t${line}`),
				"\t\t\tasync (c) => {",
				...body.map((line) => `\t${line}`),
				"\t\t\t},",
				"\t\t)",
			].join("\n");
			return { target, path: registeredPath, mountedPath: path, method, text, headOnly };
		},
	);

	/**
	 * Every identifier this file names, imported from the module that declares it.
	 *
	 * **Derived from what the rendered text actually references, not from what was available.** An
	 * unused import fails the lint a generated file has to pass like any other, and a missing one is a
	 * file that does not compile. Both have happened.
	 *
	 * **The text is TOKENISED and compared by equality, never matched name by name.** It used to build
	 * `new RegExp("\\b" + identifier + "\\b")` per name, and that was wrong twice over for any
	 * identifier containing a `$`, which TypeSpec permits in a model or operation name: `$` is an
	 * anchor in a regular expression, and escaping it alone does not help because `\b` is a WORD
	 * boundary and `$` is not a word character, so `\b\$select\b` cannot match either. Measured on
	 * `op list$Items(...): Item$Ref[]`, every identifier reported ABSENT, the whole
	 * `./schemas.gen.js` import was dropped, and the emitted file failed with four
	 * `TS2304: Cannot find name`. No diagnostic anywhere.
	 *
	 * Splitting on the language's own identifier rule and testing membership has neither failure: no
	 * metacharacter can be misread, and `Foo` cannot match `FooExtra`.
	 */
	const rendered = [
		...registrations.map((r) => r.text),
		...resultTypes,
		...methods,
		...aliases,
	].join("\n");
	const mentioned = new Set(rendered.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []);
	const referenced = [
		...new Set(
			entries.flatMap((entry) =>
				[
					entry.names.path,
					entry.names.query,
					entry.names.header,
					entry.names.cookie,
					entry.names.body,
					entry.names.formBody,
					...entry.names.arms.map((arm) => arm.schema),
					...entry.names.arms.map((arm) => arm.headers),
				].filter((name): name is string => name !== undefined),
			),
		),
	]
		.filter((identifier) => mentioned.has(identifier))
		.toSorted();
	const imports =
		referenced.length === 0
			? ""
			: `import {\n${referenced.map((id) => `\t${id},`).join("\n")}\n} from "./schemas.gen.js";\n`;

	/**
	 * One `Hono` per resource, declared before the routes and mounted after them.
	 *
	 * **Mounted AFTER, deliberately.** `app.route()` copies the sub-app's routes into the parent at
	 * the moment it is called, so mounting before the routes are registered mounts nothing, the same
	 * shape of defect as Hono middleware, which only applies to routes registered after it. Declaring
	 * at the top and mounting at the bottom is the arrangement that cannot be got wrong by reordering.
	 */
	/**
	 * **One chained expression per app, because that is the only shape `hc` can read.**
	 *
	 * Hono accumulates its `Schema` type through the chain, so a sub-app declared and then registered
	 * across separate statements throws every route's type away. Declaring it AS the chain keeps them,
	 * and mounting with a chained `.route()` carries them up into the parent.
	 *
	 * **The ordering property that used to need a comment is now structural.** Mounting before the
	 * routes were registered mounted nothing, and the fix was "declare at the top, mount at the
	 * bottom". A rule a reordering could break. A single expression cannot be reordered wrongly: the
	 * sub-app is complete at the point it is mounted because it is its own initialiser.
	 */
	/**
	 * **A concrete path is registered before a templated one it would otherwise lose to.**
	 *
	 * Hono runs the first registered handler that matches, so `GET /items/:id` registered before
	 * `GET /items/plain` answered every request for `/items/plain` - measured, with the wrong handler's
	 * body. OpenAPI's Paths Object states the opposite rule: "concrete (non-templated) paths would be
	 * matched before their templated counterparts". Ordering the registrations is how a router that
	 * matches in order applies it. Otherwise the document's own order is kept, because the sort is
	 * stable.
	 */
	registrations.sort((a, b) => {
		const left = a.path.split("/");
		const right = b.path.split("/");
		for (let index = 0; index < Math.min(left.length, right.length); index++) {
			const leftTemplated = (left[index] ?? "").startsWith(":");
			const rightTemplated = (right[index] ?? "").startsWith(":");
			if (leftTemplated !== rightTemplated) return leftTemplated ? 1 : -1;
		}
		return 0;
	});

	const byTarget = new Map<string, string[]>();
	for (const registration of registrations) {
		byTarget.set(registration.target, [
			...(byTarget.get(registration.target) ?? []),
			registration.text,
		]);
	}
	const subAppDeclarations =
		subApps.size === 0
			? ""
			: `${[...subApps.values()]
					.map(
						(name) =>
							`\tconst ${name} = new Hono<AppEnv>()\n${(byTarget.get(name) ?? []).join("\n")};`,
					)
					.join("\n\n")}\n\n`;
	const subAppMounts = [...subApps].map(
		([resource, name]) => `\t\t.route(${literal(`/${resource}`)}, ${name})`,
	);
	/**
	 * Everything that stays on the root, then every mount, as one returned chain.
	 *
	 * Returned rather than discarded: `registerRoutes` used to be `void`, and measured in a fresh
	 * project that made `hc<typeof app>` resolve to **`unknown`**. Hono's RPC client, which is one of
	 * the framework's headline features, was categorically unavailable to anything this emitter
	 * produced. Handing back the chained value costs nothing and restores it.
	 */
	const rootChain = [...(byTarget.get("app") ?? []), ...subAppMounts];

	// Imported only where a route actually negotiates: an unused import fails the repo's own lint.
	const negotiates = [...grouped.values()].some((group) => group.length > 1);
	// Same rule: imported only where a HEAD operation stands alone on its path.
	const guardsHead = registrations.some((registration) => registration.headOnly);
	const guardsQuery = emitted.routes.some((route) => route.literalQuery.length > 0);
	/**
	 * **Which runtime imports to write is read from the DATA, never from the rendered text.**
	 *
	 * Matching a substring of generated output is how one of these went missing already: it tested for
	 * `byContentType([`, the emitted call gained arguments before its bracket, the substring stopped
	 * matching, the import stopped being written, and the emitted module threw
	 * `ReferenceError: byContentType is not defined` at registration. Nothing in the emitter objected,
	 * because the check was a string about a string.
	 *
	 * `guardsHead` above had the same shape, and the sibling library had it in a worse place, deciding
	 * whether a parameter gets a wire decoder by `declared.startsWith("z.number()")`. A literal union
	 * (`@query size: 10 | 25 | 50`) begins with neither prefix, so every conformant caller of that
	 * parameter got a 400 that no document comparison could see.
	 *
	 * The rendered text is still read to decide which VALIDATOR identifiers to import, and that one is
	 * safe in a way these are not: an identifier absent from the text is genuinely not needed, so the
	 * check cannot be wrong in the direction that breaks a build.
	 */
	/**
	 * **Imported only where a route actually validates something, like every other value import here.**
	 *
	 * This one was unconditional while the three around it were not, and the comment above them stated
	 * the rule it was breaking. A service whose operations declare no parameters at all -- two bare
	 * `GET`s, which is where a health check starts and therefore where a new project starts -- emitted
	 * an import nothing used, and `tsp compile` reported success:
	 * `TS6133: 'zValidator' is declared but its value is never read`.
	 *
	 * Counted from the same filtered list the middleware is rendered from, so it cannot disagree with
	 * what was emitted: a body's validator is the middleware this file declares, not a `zValidator`.
	 */
	/**
	 * **`z` is only ever reached through `z.infer`**, which appears where an operation has an input
	 * type or a response body. A service whose every operation takes nothing and returns `void` names
	 * neither, so the import was written and never used:
	 * `TS6133: 'z' is declared but its value is never read`. Same shape as the `zValidator` one above,
	 * one step further along.
	 *
	 * The emitted body middleware names `z.input` and `z.output` as well, so a service whose only use
	 * of Zod is a request body still needs it.
	 */
	const usesZod =
		mountsBody ||
		// `SYNC` annotates its schema parameter `z.ZodType`, so the value import is load-bearing.
		validates ||
		entries.some((entry) => inputTypeOf(entry) !== undefined) ||
		returnsAnything;
	const runtimeModule = literal(DEFAULT_RUNTIME_MODULE);

	/**
	 * **One base sub-app, mounted with `app.route()`. Hono's own nesting, not a rewritten path on
	 * every registration.** Prefixing each path individually would fight the resource grouping, and
	 * would put the prefix in `hc`'s type surface as part of every route name rather than once. A
	 * nested `.route()` composes exactly, and the parent's `app.routes` still reports the fully
	 * composed path, which every arm that counts routes depends on.
	 */
	const usesBasePath = basePaths.length > 0;
	const needsHonoValue = subApps.size > 0 || usesBasePath;

	/** Hono's status-code types the result unions name, in a stable order. */
	const statusTypes = [
		"ClientErrorStatusCode",
		"ContentfulStatusCode",
		"ContentlessStatusCode",
		"InfoStatusCode",
		"RedirectStatusCode",
		"ServerErrorStatusCode",
		"StatusCode",
		"SuccessStatusCode",
		"UnofficialStatusCode",
	].filter((name) => statusTypeNames.has(name));
	const operates = entries.length > 0;
	const honoTypes = [
		"Context",
		...(mountsBody ? ["Env"] : []),
		...(needsHonoValue ? [] : ["Hono"]),
		"Input",
		...(operates || mountsBody ? ["MiddlewareHandler"] : []),
	];
	const runtimeValues = [
		...uses.runtime,
		...(negotiates ? ["selectContentType"] : []),
		...(guardsHead ? ["headOnly"] : []),
		...(guardsQuery ? ["literalQuery"] : []),
	].toSorted();
	const runtimeTypes = [
		"AppEnv",
		...(operates ? ["Awaitable"] : []),
		...(namesByteStream ? ["ByteStream"] : []),
		"RouteDeps",
	];

	return `${generatedBanner(emitted.options.regenerateHint)}
${validates ? 'import { zValidator } from "@hono/zod-validator";\n' : ""}${needsHonoValue ? 'import { Hono } from "hono";\n' : ""}import type { ${honoTypes.join(", ")} } from "hono";
${statusTypes.length > 0 ? `import type { ${statusTypes.join(", ")} } from "hono/utils/http-status";\n` : ""}${mountsBody ? 'import { parse as parseJson } from "secure-json-parse";\n' : ""}${usesZod ? 'import { z } from "zod";\n' : ""}import type { ${runtimeTypes.join(", ")} } from ${runtimeModule};${runtimeValues.length > 0 ? `\nimport { ${runtimeValues.join(", ")} } from ${runtimeModule};` : ""}
${imports}
${guardedParse}${syncHelper}${bodyHelper}${fieldsHelper}${declaredHelper}/**
 * What each operation may answer with: one member per response the document declares.
 *
 * A handler returns \`{ status, body, headers }\` for whichever response it means. The generated route
 * serves it with the Hono call for that status, so \`hc\` sees a typed body per status, and a status
 * or body the document does not declare does not compile.
 */
${resultTypes.join("\n\n")}

/**
 * One handler per operation, each concretely typed from the schemas it validates against.
 *
 * \`C\` is the caller context, inferred by \`registerRoutes\` from \`deps.context\`. There is no cast
 * anywhere in this file, and no dynamic lookup: the generated call sites name the handler, so an
 * implementation whose input or result does not match the contract fails to compile.
 */
export interface Operations<C = unknown> {
${methods.join("\n")}
}

/**
 * One alias per operation, so a handler can live beside the module it belongs to.
 *
 * **Derived by indexed access, never restated.** An indexed access into Operations cannot drift
 * from the interface; a second hand-written signature could, and a signature that silently disagrees
 * with the contract is the whole failure mode this emitter exists to remove.
 */
${aliases.join("\n")}

/**
 * **There is deliberately NO exported HandlersFor alias to annotate the factory with.**
 *
 * There was one, and it silently disabled the guard below. Annotating widens the value to
 * Operations, so T infers as Operations, Exclude<keyof T, keyof Operations> is never, and the
 * surplus-key constraint evaporates. Measured: a handler for an operation the spec no longer
 * declares produced no error at all through the annotated form, and TS2345 without it.
 *
 * Write the factory unannotated, inference then carries the real shape into registerRoutes:
 *
 *     const handlersFor = (c) => backendFor(c.env);
 *     registerRoutes(app, handlersFor, deps);
 */

/**
 * Refuses a handler set carrying an operation the spec no longer declares.
 *
 * **Removal is the change the type system misses, and it is the one that matters most.** Adding an
 * operation is a missing property; changing one is a wrong signature; both fail loudly. Removing one
 * leaves a handler that compiles forever against a route nobody mounts.
 *
 * The excess-property check catches it, but ONLY on an object literal assigned straight to an
 * annotated target. Mapping every surplus key to never makes the refusal structural instead: a key
 * outside Operations can only be satisfied by a value that cannot exist.
 */
export type Exhaustive<T> = T & Record<Exclude<keyof T, keyof Operations>, never>;

/** Mount every operation the service declares. */
export function registerRoutes<C, T extends Operations<C>>(
	app: Hono<AppEnv>,
	handlersFor: <P extends string, I extends Input>(c: Context<AppEnv, P, I>) => Exhaustive<T>,
	deps: RouteDeps<AppEnv, C>,
) {
${operates ? CONTEXT_MIDDLEWARE : ""}${negotiates ? ACCEPTABLE_MIDDLEWARE : ""}${subAppDeclarations}${
		usesBasePath
			? `\tconst basePathRoutes = new Hono<AppEnv>()\n${rootChain.join("\n")};\n\n\treturn app${basePaths.map((prefix) => `\n\t\t.route(${literal(prefix)}, basePathRoutes)`).join("")};`
			: `\treturn app\n${rootChain.join("\n")};`
	}
}
`;
}
