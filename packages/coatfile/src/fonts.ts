import type { FontDescriptor, FontRequest } from "@freshcoat-js/engine";
import {
	type ByteLoader,
	type FontFetch,
	fontBytes,
	fontRequestKey,
	googleCss2Url,
	googleFamilyParam,
} from "@freshcoat-js/engine";
import { resolveFontRequest } from "@freshcoat-js/engine/internal";
import { assetDataUri, parseAssetUri } from "./assets";
import {
	barcodeFontFamily,
	defaultFontFamily,
	type FontUsage,
	fontUsage,
	withVariants,
} from "./font-usage";
import { walkElements } from "./tree";
import type { Template } from "./types";

// The FontRequests a template needs, gathered exactly as compileFrame does: every
// family referenced by a text element (walking nested frames and backgrounds,
// in the base design and in each variant applied to it),
// resolved against template.fonts for a descriptor — a bare `{ family }` when the
// family isn't declared. Kept in step with compile.ts's asset collection; changing
// how one discovers fonts means changing the other.
export function collectFontRequests(template: Template): FontRequest[] {
	const declaredByFamily = new Map(
		(template.fonts ?? []).map((f) => [f.family, f] as const),
	);

	const usedFamilies = new Set<string>();
	for (const t of withVariants(template)) {
		const fallbackFamily = defaultFontFamily(t);
		for (const frame of t.template_data)
			walkElements(frame.elements, (el) => {
				if (el.type === "text") usedFamilies.add(el.properties.font.family);
				if (el.type === "barcode") {
					const family = barcodeFontFamily(el, fallbackFamily);
					if (family) usedFamilies.add(family);
				}
			});
	}

	return [...usedFamilies].map((family) => {
		const descriptor = declaredByFamily.get(family);
		return descriptor ? { family, descriptor } : { family };
	});
}

// The requests a template needs at the weights it uses. A declared Google
// stylesheet is widened to those weights: the URL written when a family was
// added can be narrower than a later weight edit, and a single-weight Google
// URL serves a static face rather than the family's variable one.
export function templateFontRequests(template: Template): FontRequest[] {
	return requestsForUsage(template, fontUsage(template));
}

function requestsForUsage(
	template: Template,
	usage: Map<string, FontUsage>,
): FontRequest[] {
	return collectFontRequests(template).map((request) => {
		if (!("descriptor" in request)) return request;
		const used = usage.get(request.family);
		if (!used) return request;
		const descriptor = withRequestedWeights(request.descriptor, used);
		return descriptor === request.descriptor
			? request
			: { family: request.family, descriptor };
	});
}

function withRequestedWeights(
	descriptor: FontDescriptor,
	usage: FontUsage,
): FontDescriptor {
	if (descriptor.kind !== "google") return descriptor;
	const url = googleStylesheetWithWeights(
		descriptor.url,
		descriptor.family,
		usage,
	);
	return url === descriptor.url ? descriptor : { ...descriptor, url };
}

const GOOGLE_CSS_HOST = "fonts.googleapis.com";
const GOOGLE_CSS_PATH = "/css2";

// Add the weights a template uses to a Google css2 stylesheet URL, keeping its
// other query parameters. Anything that is not a css2 URL for this family, or
// uses axes other than `wght` / `ital,wght`, is left exactly as written.
function googleStylesheetWithWeights(
	url: string,
	family: string,
	usage: FontUsage,
): string {
	if (usage.weights.length === 0) return url;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return url;
	}
	if (
		parsed.hostname !== GOOGLE_CSS_HOST ||
		parsed.pathname !== GOOGLE_CSS_PATH
	)
		return url;
	const families = parsed.searchParams.getAll("family");
	if (families.length !== 1) return url;
	const raw = families[0] as string;
	const colon = raw.indexOf(":");
	const name = colon === -1 ? raw : raw.slice(0, colon);
	if (normalizeFamily(name) !== normalizeFamily(family)) return url;
	const axes = colon === -1 ? "" : raw.slice(colon + 1);
	const widened = widenWeightAxes(axes, usage);
	if (widened === axes) return url;
	const next = `${googleFamilyParam(normalizeFamily(name))}:${widened}`;
	return url.replace(
		/([?&]family=)[^&]*/,
		(_match, prefix: string) => `${prefix}${next}`,
	);
}

function normalizeFamily(name: string): string {
	return name.trim().replace(/\s+/g, " ");
}

function widenWeightAxes(axes: string, usage: FontUsage): string {
	if (axes === "") return `wght@${sortedUnique(usage.weights).join(";")}`;
	const at = axes.indexOf("@");
	if (at === -1) return axes;
	const tags = axes.slice(0, at).split(",");
	const values = axes.slice(at + 1).split(";");
	if (tags.length === 1 && tags[0] === "wght") {
		const existing = values.map(Number);
		if (existing.some((weight) => !Number.isFinite(weight))) return axes;
		const next = sortedUnique([...existing, ...usage.weights]);
		return next.length === existing.length ? axes : `wght@${next.join(";")}`;
	}
	if (tags.length === 2 && tags[0] === "ital" && tags[1] === "wght") {
		const upright = new Set<number>();
		const italic = new Set<number>();
		for (const value of values) {
			const [ital, weight] = value.split(",");
			const parsed = Number(weight);
			if ((ital !== "0" && ital !== "1") || !Number.isFinite(parsed))
				return axes;
			(ital === "0" ? upright : italic).add(parsed);
		}
		const before = upright.size + italic.size;
		for (const weight of usage.weights) upright.add(weight);
		// Only add italic rows when the stylesheet already carries them. A
		// `wght`-only URL is left alone: adding `ital` changes its axes.
		if (usage.italic) for (const weight of usage.weights) italic.add(weight);
		if (upright.size + italic.size === before) return axes;
		const tuples = [
			...[...upright].sort((a, b) => a - b).map((w) => `0,${w}`),
			...[...italic].sort((a, b) => a - b).map((w) => `1,${w}`),
		];
		return `ital,wght@${tuples.join(";")}`;
	}
	return axes;
}

function sortedUnique(values: Iterable<number>): number[] {
	return [...new Set(values)].sort((a, b) => a - b);
}

export type FontCache = {
	get(key: string): Promise<Uint8Array[] | undefined> | undefined;
	set(key: string, bytes: Promise<Uint8Array[]>): unknown;
	delete(key: string): unknown;
};

export type FontFallback = {
	// Namespaces cache keys, so two fallbacks never share entries.
	id: string;
	load(family: string, weights: number[]): Promise<Uint8Array[]>;
};

export function googleFonts(
	opts: { fetch?: FontFetch; load?: ByteLoader } = {},
): FontFallback {
	return {
		id: "google",
		load: (family, weights) =>
			fontBytes(
				{
					kind: "descriptor",
					descriptor: {
						kind: "google",
						family,
						url: googleCss2Url(family, weights),
					},
				},
				opts.load,
				opts.fetch,
			),
	};
}

export type ResolveTemplateFontsOptions = {
	// Every http(s) request goes through it; the global fetch when omitted.
	fetch?: FontFetch;
	// Reads a `local` font file src that is neither data: nor http(s).
	load?: ByteLoader;
	// Looks up a family the `fonts` block does not declare. Google Fonts when
	// omitted, which sends those family names to Google; null disables the
	// lookup.
	fallback?: FontFallback | null;
	// Holds fetched bytes across calls. An empty result is deleted again, so a
	// family that failed is retried on the next call.
	cache?: FontCache;
};

export type ResolvedTemplateFonts = {
	// Font bytes per family, in the order the template uses them.
	fonts: Map<string, Uint8Array[]>;
	// Families the template declares in its `fonts` block.
	declared: string[];
	// Undeclared families the fallback had under that name.
	guessed: string[];
	// Families nothing produced bytes for. Their text paints with a fallback face.
	missing: string[];
};

// Load every font a template's text and barcodes need, in the base design and
// each variant. A declared family loads from its descriptor. A family the
// `fonts` block does not describe is looked up by name through the fallback
// (Google Fonts by default), at the weights the template uses it at. One family
// that fails never takes the others with it: it is reported as missing.
export async function resolveTemplateFonts(
	template: Template,
	options: ResolveTemplateFontsOptions = {},
): Promise<ResolvedTemplateFonts> {
	const { fetch, load, cache } = options;
	const fallback =
		options.fallback === undefined
			? googleFonts({ fetch, load })
			: options.fallback;
	const usage = fontUsage(template);

	const results = await Promise.all(
		requestsForUsage(template, usage).map(async (request) => {
			if ("descriptor" in request) {
				// A packaged template carries local font files as `asset:` srcs.
				// Point them at the bytes it carries, as compile does for images,
				// so the file is read from the template rather than the loader.
				const resolved = withCarriedFontAssets(template, request);
				let bytes = await cached(cache, `d:${fontRequestKey(resolved)}`, () =>
					fontBytes(resolveFontRequest(resolved), load, fetch),
				);
				if (bytes.length === 0 && request.descriptor.kind === "google") {
					// Google rejects a stylesheet that asks only for an unsupported
					// weight (a 400-only family at wght@800) but clamps when a
					// supported weight is also present. The authored descriptor's
					// face still works, so keep it.
					const authored = template.fonts?.find(
						(font) => font.family === request.family,
					);
					if (authored?.kind === "google") {
						const original = withCarriedFontAssets(template, {
							family: request.family,
							descriptor: authored,
						});
						if (fontRequestKey(original) !== fontRequestKey(resolved))
							bytes = await cached(cache, `d:${fontRequestKey(original)}`, () =>
								fontBytes(resolveFontRequest(original), load, fetch),
							);
					}
				}
				return { family: request.family, bytes, guessed: false };
			}
			if (!fallback)
				return { family: request.family, bytes: [], guessed: true };
			const wanted = usage.get(request.family)?.weights ?? [400];
			const bytes = await cached(
				cache,
				`g:${fallback.id}:${request.family}:${wanted.join(",")}`,
				() => fallback.load(request.family, wanted),
			);
			return { family: request.family, bytes, guessed: true };
		}),
	);

	const fonts = new Map<string, Uint8Array[]>();
	const declared: string[] = [];
	const guessed: string[] = [];
	const missing: string[] = [];
	for (const { family, bytes, guessed: isGuess } of results) {
		if (!isGuess) declared.push(family);
		if (bytes.length === 0) {
			missing.push(family);
			continue;
		}
		fonts.set(family, bytes);
		if (isGuess) guessed.push(family);
	}
	return {
		fonts,
		declared: declared.sort(),
		guessed: guessed.sort(),
		missing: missing.sort(),
	};
}

// A local font file can src `asset:<sha256>`, pointing at bytes the template
// carries in `assets`. Turn those into the data URI fontBytes already reads.
// An asset the template does not carry is left alone, so the family is still
// reported missing rather than silently loaded from somewhere else.
function withCarriedFontAssets(
	template: Template,
	request: Extract<FontRequest, { descriptor: unknown }>,
): FontRequest {
	const descriptor = request.descriptor;
	if (descriptor.kind !== "local" || !template.assets?.length) return request;
	const byHash = new Map(
		template.assets.map((asset) => [asset.sha256, asset] as const),
	);
	let changed = false;
	const files = descriptor.files.map((file) => {
		const sha = parseAssetUri(file.src);
		const asset = sha === null ? undefined : byHash.get(sha);
		if (!asset) return file;
		changed = true;
		return { ...file, src: assetDataUri(asset) };
	});
	return changed
		? { ...request, descriptor: { ...descriptor, files } }
		: request;
}

// The declared-only resolution: the bytes of every family the `fonts` block
// describes, with no fallback lookup and no report.
export async function collectFontBytes(
	template: Template,
	options: Omit<ResolveTemplateFontsOptions, "fallback"> = {},
): Promise<Map<string, Uint8Array[]>> {
	return (await resolveTemplateFonts(template, { ...options, fallback: null }))
		.fonts;
}

async function cached(
	cache: FontCache | undefined,
	key: string,
	fetchBytes: () => Promise<Uint8Array[]>,
): Promise<Uint8Array[]> {
	const load = () =>
		fetchBytes().then(
			(bytes) => bytes.filter((b) => b.length > 0),
			() => [] as Uint8Array[],
		);
	if (!cache) return load();
	const hit = cache.get(key);
	if (hit) {
		const bytes = await hit.catch(() => undefined);
		if (bytes?.length) return bytes;
	}
	const pending = load();
	cache.set(key, pending);
	const bytes = await pending;
	if (bytes.length === 0 && cache.get(key) === pending) cache.delete(key);
	return bytes;
}
