import {
	type BleedMm,
	type CardSizeMm,
	cardSizeMm,
	variantSize,
} from "@freshcoat-js/coatfile";
import { templateStem } from "@freshcoat-js/coatfile/coat";
import {
	type OutputIntent,
	resolveOutputIntent,
} from "@freshcoat-js/engine/icc";
import type { CutSpots } from "../cut";
import { cutDxf } from "../cut-dxf";
import { cutSvg } from "../cut-svg";
import { slug } from "../ids";
import { type Imposition, SheetLayoutError } from "../impose";
import { presetOutputIntent } from "../output-intent";
import {
	exportCutFile,
	exportCutLines,
	planExport,
	vectorPages,
} from "../plan";
import type {
	Dataset,
	ExportItem,
	ExportPreset,
	PdfPage,
	SheetLayout,
	Workspace,
} from "../types";
import { boundDataset } from "../view";
import {
	assetsByRef,
	type ItemRenderer,
	type ItemSize,
	type ItemWarning,
	itemRequest,
	PIECES_NEED_RASTER_PAGES,
	type RasterizedLayer,
	type RenderOutput,
	type RenderRequest,
	withBleed,
} from "./item";
import { gamutPercent, type PrintOutcome } from "./print";
import {
	planSheets,
	presetBleed,
	presetBleedMm,
	type SheetItem,
	sheetLayout,
	withSideIndex,
} from "./sheets";
import {
	createPartZipSink,
	type JobFile,
	type OutputSink,
	type SinkResult,
} from "./sink";

export type JobProgress = {
	/** items finished, failed ones included */
	done: number;
	failed: number;
	total: number;
	etaMs: number;
	/** bytes handed to the destination so far */
	bytes?: number;
	/** set while a PDF is assembled: images embedded of all, one per card on
	 *  sheets */
	assembling?: { done: number; total: number };
};

export type JobItemResult = {
	key: string;
	recordId: string;
	side: string;
	fileName: string;
	ok: boolean;
	error?: string;
	/** how a rendered item came out; unset when it failed */
	print?: PrintOutcome;
	/** why the print path failed, for a "fallback" */
	printError?: string;
	/** the most photo color, in whole percent, pulled into printer range */
	gamut?: number;
	/** required fields rendered with their defaults, as `ExportItem` says */
	unfilled?: string[];
	/** what the render warned about without failing */
	warnings?: ItemWarning[];
	/** the layers its vector page drew as images */
	rasterized?: RasterizedLayer[];
};

/** The layers a side's vector pages drew as images, across a job, each once
 *  with every reason and every spot ink it lost. */
export type RasterizedSide = {
	side: string;
	layers: { layer?: string; features: string[]; spots: string[] }[];
};

export type JobStats = {
	poolSize: number;
	/** the most finished outputs held at once waiting to be written */
	maxHeld: number;
	/** the bound on items dispatched but not yet written: 2 x pool size */
	window: number;
};

export type JobResult = {
	/** the file still to hand over: a PDF, or a download's last part */
	file?: JobFile;
	items: JobItemResult[];
	cancelled: boolean;
	ms: number;
	/** what reached the destination, also when cancelled */
	sink?: SinkResult;
	/** set by every job that ran */
	stats?: JobStats;
	/** set when a vector page drew a layer as an image */
	rasterized?: RasterizedSide[];
};

/** Where a job's items render: a pool of workers, or `inlinePool` on this
 *  thread. At most `size` renders are asked for at once. */
export type JobPool = {
	readonly size: number;
	render(request: RenderRequest): Promise<RenderOutput>;
	/** Called when the job stops early; renders still running may be dropped. */
	cancel(): void;
};

/** A pool of one that renders on this thread. */
export function inlinePool(items: Pick<ItemRenderer, "render">): JobPool {
	return { size: 1, render: (request) => items.render(request), cancel() {} };
}

export type AssembleExtras = {
	signal?: AbortSignal;
	onProgress?: (done: number, total: number) => void;
};

export type AssemblePdf = (
	pages: PdfPage[],
	options: {
		dpi: number;
		title?: string;
		creator?: string;
		layout?: SheetLayout;
		cardMm?: CardSizeMm;
		bleedMm?: BleedMm;
		outputIntent?: OutputIntent | false;
		cutSpots?: CutSpots;
	},
	extras?: AssembleExtras,
) => Promise<Uint8Array>;

export type ExportJobOptions = {
	pool: JobPool;
	onProgress?: (progress: JobProgress) => void;
	signal?: AbortSignal;
	/** defaults to `assemblePdf` from `@freshcoat-js/workspace/pdf`, on this
	 *  thread */
	assemblePdf?: AssemblePdf;
	/** where a zip format's files go; defaults to one zip in memory, handed
	 *  back as `file` */
	sink?: OutputSink;
	/** Asked once three PDF pages are made, when the whole PDF would pass
	 *  `largePdfBytes`; false cancels the job. */
	confirmLargePdf?: (estimatedBytes: number) => Promise<boolean>;
	/** default PDF_CONFIRM_BYTES */
	largePdfBytes?: number;
	/** what a PDF names as its creator; default Freshcoat Studio */
	pdfCreator?: string;
	now?: () => number;
};

export const REPORT_FILE_NAME = "export-report.csv";
/** A PDF is assembled in memory, so past this it asks first. */
export const PDF_CONFIRM_BYTES = 1024 ** 3;
/** How many PDF pages a size estimate is taken from. */
export const PDF_SAMPLE_PAGES = 3;

const defaultAssemblePdf: AssemblePdf = async (pages, options, extras) =>
	(await import("../pdf")).assemblePdf(pages, {
		...options,
		...(extras?.onProgress ? { onProgress: extras.onProgress } : {}),
	});

/** The job's output name without an extension: the preset's name, else the
 *  template's file name. */
export function jobStem(workspace: Workspace, preset: ExportPreset): string {
	const entry = workspace.templates.find((t) => t.id === preset.templateId);
	const base = preset.name.trim() || templateStem(entry?.fileName ?? "").trim();
	return base ? slug(base) : "export";
}

/**
 * The preset a run over chosen records uses: every setting of its own, with
 * the record filter replaced by exactly these ids. `planExport` puts them in
 * dataset order and leaves out ids the dataset does not hold; a repeated id
 * counts once. The preset itself is not changed.
 */
export function withRecordIds(
	preset: ExportPreset,
	recordIds: readonly string[],
): ExportPreset {
	return { ...preset, records: "selected", selected: [...new Set(recordIds)] };
}

/** The job's output name: the preset's name, else the template's file name. */
export function jobFileName(
	workspace: Workspace,
	preset: ExportPreset,
): string {
	return `${jobStem(workspace, preset)}.${preset.format === "pdf" ? "pdf" : "zip"}`;
}

/** A cut file's bytes. */
function cutFileBytes(
	kind: "svg" | "dxf",
	cut: NonNullable<RenderOutput["cut"]>,
	dpi: number,
): Uint8Array {
	return new TextEncoder().encode(
		kind === "svg" ? cutSvg(cut, dpi) : cutDxf(cut, dpi),
	);
}

function csvCell(value: string): string {
	return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** Each side's rasterized layers across `items`, in plan order. */
export function rasterizedSides(
	items: readonly JobItemResult[],
): RasterizedSide[] {
	const sides = new Map<
		string,
		Map<string, RasterizedSide["layers"][number]>
	>();
	for (const item of items)
		for (const r of item.rasterized ?? []) {
			let layers = sides.get(item.side);
			if (!layers) {
				layers = new Map();
				sides.set(item.side, layers);
			}
			const key = r.layer ?? "";
			let entry = layers.get(key);
			if (!entry) {
				entry = {
					...(r.layer ? { layer: r.layer } : {}),
					features: [],
					spots: [],
				};
				layers.set(key, entry);
			}
			if (!entry.features.includes(r.feature)) entry.features.push(r.feature);
			if (r.spot && !entry.spots.includes(r.spot)) entry.spots.push(r.spot);
		}
	return [...sides].map(([side, layers]) => ({
		side,
		layers: [...layers.values()],
	}));
}

/** A side's rasterized layers that lost no spot, as one line, or null when
 *  there are none. */
export function describeRasterized(side: RasterizedSide): string | null {
	const shown = side.layers
		.filter((l) => l.spots.length === 0)
		.map((l) =>
			l.layer ? `${l.layer} (${l.features.join(", ")})` : l.features.join(", "),
		);
	return shown.length > 0
		? `Drawn as images in the PDF: ${shown.join("; ")}`
		: null;
}

/** The report: a row per item, then an info row per side whose vector pages
 *  drew layers as images. */
export function reportCsv(items: JobItemResult[]): string {
	const rows = [
		[
			"file",
			"record",
			"side",
			"status",
			"error",
			"print",
			"gamut",
			"unfilled",
			"warnings",
		],
	];
	for (const item of items)
		rows.push([
			item.fileName,
			item.recordId,
			item.side,
			item.ok ? "ok" : "failed",
			item.error ?? item.printError ?? "",
			item.print ?? "",
			item.gamut ? `${item.gamut}%` : "",
			item.unfilled?.join(" ") ?? "",
			(item.warnings ?? []).map((w) => w.message).join("; "),
		]);
	for (const side of rasterizedSides(items)) {
		const line = describeRasterized(side);
		if (line) rows.push(["", "", side.side, "info", "", "", "", "", line]);
	}
	return `${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

/** What a rendered item's report says about printing. */
function printResult(
	out: RenderOutput,
): Pick<
	JobItemResult,
	"print" | "printError" | "gamut" | "warnings" | "rasterized"
> {
	const gamut = gamutPercent(out.gamut);
	return {
		print: out.print ?? "off",
		...(out.printError ? { printError: out.printError } : {}),
		...(gamut > 0 ? { gamut } : {}),
		...(out.warnings?.length ? { warnings: out.warnings } : {}),
		...(out.rasterized?.length ? { rasterized: out.rasterized } : {}),
	};
}

function errorText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

export function boundDatasetOf(
	workspace: Workspace,
	preset: ExportPreset,
): Dataset | undefined {
	const entry = workspace.templates.find((t) => t.id === preset.templateId);
	return boundDataset(entry?.binding, workspace.datasets);
}

/** The pixel count of the largest photo the preset's items use, as stored,
 *  which is what a worker decodes whatever size it renders at. */
export function largestImagePixels(
	workspace: Workspace,
	preset: ExportPreset,
	plan: readonly ExportItem[] = planExport(workspace, preset),
): number {
	const assets = assetsByRef(boundDatasetOf(workspace, preset)?.assets);
	if (assets.size === 0) return 0;
	let largest = 0;
	const seen = new Set<string>();
	for (const item of plan)
		for (const value of Object.values(item.values)) {
			if (seen.has(value)) continue;
			seen.add(value);
			const asset = assets.get(value);
			if (asset?.width && asset.height)
				largest = Math.max(largest, asset.width * asset.height);
		}
	return largest;
}

/** Past this many pixels in one image the pool is capped at two workers: each
 *  worker holds the decoded photo, the surface it renders to and the pixels
 *  it reads back to encode, so a 50 MP photo is several hundred MB a worker. */
export const LARGE_IMAGE_PIXELS = 24_000_000;

export type PoolSizeInput = {
	/** cores, such as navigator.hardwareConcurrency or os.availableParallelism() */
	cores?: number;
	/** memory in GB, such as navigator.deviceMemory */
	memoryGb?: number;
	/** the largest image the job will decode, in pixels */
	largestImagePixels?: number;
};

/** One worker per core but one, at most four, and at most one per GB of
 *  memory; two at most when an image is over 24 MP. */
export function exportPoolSize(input: PoolSizeInput = {}): number {
	const cores = input.cores || 2;
	const memory = input.memoryGb ?? 4;
	let size = Math.max(1, Math.min(cores - 1, 4, Math.floor(memory / 1)));
	if ((input.largestImagePixels ?? 0) > LARGE_IMAGE_PIXELS)
		size = Math.min(size, 2);
	return size;
}

/** A PDF's pages, kept in memory until the document is assembled. */
function pdfCollector() {
	const pages: PdfPage[] = [];
	let bytes = 0;
	return {
		pages,
		get bytes() {
			return bytes;
		},
		add(page: PdfPage) {
			pages.push(page);
			bytes += page.bytes.length;
		},
	};
}

/**
 * Renders every item `planExport` gives through the pool and writes them in
 * plan order to the sink, or into one PDF.
 *
 * At most `pool.size` items render at once, and at most `2 * pool.size` are
 * dispatched but not yet written: finished outputs wait for the ones before
 * them, and a full window, or a sink whose `ready` is pending, holds dispatch
 * back. A failed item is recorded and the job goes on. Aborting `signal`
 * stops dispatching, cancels the pool, aborts the sink and resolves at once.
 */
export function runExportJob(
	workspace: Workspace,
	preset: ExportPreset,
	options: ExportJobOptions,
): Promise<JobResult> {
	const started = (options.now ?? (() => performance.now()))();
	const entry = workspace.templates.find((t) => t.id === preset.templateId);
	const plan = entry ? planExport(workspace, preset) : [];
	return runPreparedExportJob(workspace, preset, options, {
		entry,
		plan,
		started,
	});
}

type PreparedExportJob = {
	entry: Workspace["templates"][number] | undefined;
	plan: readonly ExportItem[];
	started: number;
};

export function runPreparedExportJob(
	workspace: Workspace,
	preset: ExportPreset,
	options: ExportJobOptions,
	prepared: PreparedExportJob,
): Promise<JobResult> {
	const { pool, onProgress, signal } = options;
	const now = options.now ?? (() => performance.now());
	const { entry, plan, started } = prepared;
	const total = plan.length;
	const pdf = preset.format === "pdf";
	const pieced = plan.some((item) => item.piece !== undefined);
	const concurrency = Math.max(1, pool.size);
	const windowSize = 2 * concurrency;
	const stats: JobStats = {
		poolSize: pool.size,
		maxHeld: 0,
		window: windowSize,
	};

	if (!entry || total === 0)
		return (async () => {
			// Nothing was written, so leave no sink waiting for a finish or a
			// close that would never come.
			await options.sink?.abort();
			return {
				items: [],
				cancelled: signal?.aborted ?? false,
				ms: now() - started,
				stats,
			};
		})();

	const template = entry.template;
	const assets = assetsByRef(boundDatasetOf(workspace, preset)?.assets);
	const sink: OutputSink | null = pdf
		? null
		: (options.sink ??
			createPartZipSink({
				name: jobStem(workspace, preset),
				partBytes: Number.POSITIVE_INFINITY,
			}));
	const collector = pdf ? pdfCollector() : null;
	// On sheets, every card is drawn at the template's size, and duplex pairs
	// a record's sides by their place in the plan, so a failed front still
	// leaves its back in the mirrored slot.
	const sheet = pdf ? sheetLayout(preset) : null;
	const pageBleed = presetBleed(template, preset);
	const pageOf = (item: ExportItem) =>
		withBleed(variantSize(template, item.variantId), pageBleed);
	/** A page's pixels: a piece's are what rendered, as its size depends on
	 *  the outline; a side's are its own or the photo's. */
	const pagePx = (index: number, out: RenderOutput, size?: ItemSize) =>
		plan[index]?.piece !== undefined
			? { width: out.width, height: out.height }
			: size?.resize !== undefined
				? { width: size.width, height: size.height }
				: pageOf(plan[index] as ExportItem);
	const sideIndex = withSideIndex(plan).map((item) => item.sideIndex);
	if (pdf && pieced && vectorPages(preset))
		return Promise.reject(new Error(PIECES_NEED_RASTER_PAGES));
	// Pieces are cards of their own size, bleed and all.
	let pieceSheets: Imposition<SheetItem> | undefined;
	// A missing or unreadable profile is refused before anything renders.
	let outputIntent: OutputIntent | false | undefined;
	if (pdf) {
		try {
			outputIntent = presetOutputIntent(workspace, preset);
			resolveOutputIntent(outputIntent);
		} catch (e) {
			return Promise.reject(e);
		}
	}
	if (sheet) {
		// Refused before anything renders, rather than after every page has.
		const sheets = planSheets(plan, template, preset);
		if (sheets?.error !== undefined)
			return Promise.reject(
				new SheetLayoutError(sheets.error, undefined, sheets.field),
			);
		if (pieced) pieceSheets = sheets?.imposition;
	}
	const cardMm =
		pieceSheets?.card ??
		cardSizeMm(template.width, template.height, preset.dpi);
	const pageBleedMm =
		pdf && !pieced ? presetBleedMm(template, preset) : undefined;

	const results: (JobItemResult | undefined)[] = new Array(total);
	const outputs: (RenderOutput | undefined)[] = new Array(total);
	const sizes: (ItemSize | undefined)[] = new Array(total);
	const recorded = () =>
		results.filter((r): r is JobItemResult => r !== undefined);

	return new Promise<JobResult>((resolve, reject) => {
		let settled = false;
		let next = 0;
		let written = 0;
		let inFlight = 0;
		let done = 0;
		let failed = 0;
		let busyMs = 0;
		let dispatching = false;
		let writing = false;
		let asked = false;
		const assembly = new AbortController();

		const bytesOut = () => sink?.bytes ?? collector?.bytes ?? 0;
		const sinkResult = (): SinkResult | undefined =>
			sink
				? { kind: sink.kind, files: sink.files, bytes: sink.bytes }
				: undefined;

		const finish = (result: Omit<JobResult, "ms" | "stats">) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", abort);
			assembly.abort();
			const rasterized = rasterizedSides(result.items);
			resolve({
				...result,
				ms: now() - started,
				stats,
				...(rasterized.length > 0 ? { rasterized } : {}),
			});
		};

		const fail = (e: unknown) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", abort);
			assembly.abort();
			pool.cancel();
			void sink?.abort();
			reject(e);
		};

		function abort() {
			if (settled) return;
			pool.cancel();
			void sink?.abort();
			finish({ items: recorded(), cancelled: true, sink: sinkResult() });
		}

		const complete = async () => {
			const items = recorded();
			try {
				if (sink) {
					await sink.ready;
					await sink.add(
						REPORT_FILE_NAME,
						new TextEncoder().encode(reportCsv(items)),
					);
					const out = await sink.finish();
					if (settled) return;
					const { file, ...rest } = out;
					finish({
						...(file ? { file } : {}),
						items,
						cancelled: false,
						sink: rest,
					});
					return;
				}
				let file: JobFile | undefined;
				if (collector && collector.pages.length > 0) {
					const assemble = options.assemblePdf ?? defaultAssemblePdf;
					const bytes = await assemble(
						collector.pages,
						{
							dpi: preset.dpi,
							title: preset.name || workspace.name,
							...(options.pdfCreator ? { creator: options.pdfCreator } : {}),
							...(sheet ? { layout: sheet, cardMm } : {}),
							...(pageBleedMm ? { bleedMm: pageBleedMm } : {}),
							...(outputIntent !== undefined ? { outputIntent } : {}),
							...(exportCutLines(preset) && preset.cutSpots
								? { cutSpots: preset.cutSpots }
								: {}),
						},
						{
							signal: assembly.signal,
							onProgress: (embedded, pages) => {
								if (settled) return;
								onProgress?.({
									done: total,
									failed,
									total,
									etaMs: 0,
									bytes: collector.bytes,
									assembling: { done: embedded, total: pages },
								});
							},
						},
					);
					if (settled) return;
					file = {
						blob: new Blob([bytes as BlobPart], { type: "application/pdf" }),
						name: jobFileName(workspace, preset),
						mediaType: "application/pdf",
					};
				}
				finish({ file, items, cancelled: false });
			} catch (e) {
				fail(e);
			}
		};

		/** Writes finished outputs in plan order, one at a time. */
		const drain = async () => {
			if (writing) return;
			writing = true;
			try {
				while (!settled && written < total && results[written]) {
					const index = written;
					const out = outputs[index];
					outputs[index] = undefined;
					if (out) {
						if (sink) {
							await sink.ready;
							if (settled) return;
							const { fileName } = plan[index];
							await sink.add(fileName, out.bytes, out.crc);
							const cutFile = exportCutFile(preset);
							if (cutFile !== "none" && out.cut) {
								await sink.ready;
								if (settled) return;
								await sink.add(
									`${fileName.replace(/\.[^.]*$/, "")}.${cutFile}`,
									cutFileBytes(cutFile, out.cut, preset.dpi),
								);
							}
						} else if (collector) {
							const size = sizes[index];
							collector.add({
								bytes: out.bytes,
								format:
									out.format === "jpeg" || out.format === "pdf"
										? out.format
										: "png",
								widthPx: pagePx(index, out, size).width,
								heightPx: pagePx(index, out, size).height,
								...(out.cut && exportCutLines(preset) ? { cut: out.cut } : {}),
								...(sheet
									? {
											recordId: plan[index].recordId,
											sideIndex: sideIndex[index],
											...(plan[index].variantId !== undefined
												? { variantId: plan[index].variantId }
												: {}),
										}
									: {}),
							});
							if (
								!asked &&
								options.confirmLargePdf &&
								collector.pages.length === PDF_SAMPLE_PAGES &&
								total > PDF_SAMPLE_PAGES
							) {
								asked = true;
								const estimate = (collector.bytes / PDF_SAMPLE_PAGES) * total;
								if (
									estimate > (options.largePdfBytes ?? PDF_CONFIRM_BYTES) &&
									!(await options.confirmLargePdf(estimate))
								) {
									abort();
									return;
								}
							}
						}
					}
					if (settled) return;
					written++;
					void dispatch();
				}
			} catch (e) {
				fail(e);
				return;
			} finally {
				writing = false;
			}
			if (!settled && written === total) void complete();
		};

		const settle = (
			index: number,
			startedAt: number,
			out: RenderOutput | undefined,
			error: unknown,
		) => {
			if (settled) return;
			if (startedAt >= 0) {
				inFlight--;
				busyMs += now() - startedAt;
			}
			const item = plan[index];
			const ok = out !== undefined;
			results[index] = {
				key: item.key,
				recordId: item.recordId,
				side: item.side,
				fileName: item.fileName,
				ok,
				...(ok ? printResult(out) : { error: errorText(error) }),
				...(item.unfilled ? { unfilled: item.unfilled } : {}),
			};
			outputs[index] = out;
			done++;
			if (!ok) failed++;
			stats.maxHeld = Math.max(stats.maxHeld, done - written);
			const remaining = total - done;
			onProgress?.({
				done,
				failed,
				total,
				etaMs:
					done > 0
						? Math.round(((busyMs / done) * remaining) / concurrency)
						: 0,
				bytes: bytesOut(),
			});
			if (settled) return;
			void drain();
			void dispatch();
		};

		const start = (index: number) => {
			const item = plan[index];
			const built = itemRequest(template, preset, item, assets);
			if ("error" in built) {
				settle(index, -1, undefined, new Error(built.error));
				return;
			}
			sizes[index] = built.size;
			const request = built.request;
			const startedAt = now();
			inFlight++;
			pool.render(request).then(
				(out) => settle(index, startedAt, out, undefined),
				(error) => settle(index, startedAt, undefined, error),
			);
		};

		const canDispatch = () =>
			!settled &&
			next < total &&
			inFlight < concurrency &&
			next - written < windowSize;

		/** Starts items while the pool and the window have room, waiting on the
		 *  sink's `ready` before each. */
		const dispatch = async () => {
			if (dispatching) return;
			dispatching = true;
			try {
				while (canDispatch()) {
					if (sink) {
						await sink.ready;
						if (!canDispatch()) continue;
					}
					start(next++);
				}
			} catch (e) {
				fail(e);
			} finally {
				dispatching = false;
			}
		};

		if (signal?.aborted) {
			abort();
			return;
		}
		signal?.addEventListener("abort", abort, { once: true });
		void dispatch();
	});
}
