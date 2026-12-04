import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";

type Box = { x: number; y: number; width: number; height: number };

const SETTINGS_SECTIONS: Record<string, string[]> = {
	Content: ["Records"],
	Output: ["Format", "Size"],
	Print: ["Print"],
	Files: ["Files"],
};

/** Opens the export settings sections a former tab held. */
export async function settingsTab(page: Page, name: string) {
	for (const title of SETTINGS_SECTIONS[name] ?? [name]) {
		const header = page
			.getByTestId("export-settings")
			.getByRole("button", { name: new RegExp(`^${title}`) })
			.first();
		if ((await header.getAttribute("aria-expanded")) === "false")
			await header.click();
	}
}

export const CARD_PRINTER = "Card printer (YMCKO dye-sub)";
const CARD_PRINTER_SHORT = "Card printer";

/** The Print group's target select. */
export const printTarget = (page: Page) =>
	page
		.getByTestId("export-print")
		.getByRole("button", { name: /Print target/ });

/** Picks a print target, or "None", in the Print group. */
export async function choosePrintTarget(page: Page, name = CARD_PRINTER) {
	await printTarget(page).click();
	await page.getByRole("listbox").getByRole("option", { name }).click();
	await expect(printTarget(page)).toContainText(
		name === CARD_PRINTER ? CARD_PRINTER_SHORT : name,
	);
}

/** Opens a bundled sample from the welcome screen and waits for its first paint. */
export async function openSample(page: Page, id = "membership-card") {
	await page.goto("/");
	await page.getByTestId(`sample-${id}`).click();
	await expect(page.getByTestId("artboard-canvas")).toBeAttached();
	await settle(page);
}

/** Waits until nothing is waiting to render. */
export async function settle(page: Page) {
	await page.waitForFunction(() => {
		const f = (window as unknown as { __freshcoat?: { renderIdle?: unknown } })
			.__freshcoat;
		return typeof f?.renderIdle === "function";
	});
	await page.evaluate(async () => {
		const f = (
			window as unknown as {
				__freshcoat: { renderIdle(): Promise<void> };
			}
		).__freshcoat;
		await new Promise((r) => requestAnimationFrame(() => r(null)));
		await f.renderIdle();
	});
}

/** Reads a slice of editor state through the controller exposed for tests. */
export function state<T>(page: Page, pick: string): Promise<T> {
	return page.evaluate((expr) => {
		const c = (
			window as unknown as {
				__freshcoat: { controller: { state: unknown; template: unknown } };
			}
		).__freshcoat.controller;
		return new Function("s", "t", "c", `return (${expr});`)(
			c.state,
			c.template,
			c,
		);
	}, pick);
}

export async function run(page: Page, code: string) {
	await page.evaluate((src) => {
		const c = (window as unknown as { __freshcoat: { controller: unknown } })
			.__freshcoat.controller;
		return new Function("c", src)(c);
	}, code);
	await settle(page);
}

/** Screen position of a template-space point on the artboard. */
export async function artboardPoint(page: Page, x: number, y: number) {
	const box = (await page.getByTestId("artboard").boundingBox()) as Box;
	const width = await state<number>(page, "t.width");
	const s = box.width / width;
	return { x: box.x + x * s, y: box.y + y * s, scale: s };
}

/** Drags in template units, in small steps so each one previews. */
export async function dragTemplate(
	page: Page,
	from: { x: number; y: number },
	by: { x: number; y: number },
	opts: { steps?: number; modifiers?: string[] } = {},
) {
	const a = await artboardPoint(page, from.x, from.y);
	const steps = opts.steps ?? 12;
	for (const m of opts.modifiers ?? []) await page.keyboard.down(m);
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	for (let i = 1; i <= steps; i++)
		await page.mouse.move(
			a.x + (by.x * a.scale * i) / steps,
			a.y + (by.y * a.scale * i) / steps,
		);
	await page.mouse.up();
	for (const m of opts.modifiers ?? []) await page.keyboard.up(m);
	await settle(page);
}

/** RGBA of a pixel on the painted artboard, in template units. The live
 *  canvas is repainted and copied in the same task, while its WebGL drawing
 *  buffer is still readable. */
export async function pixel(page: Page, x: number, y: number) {
	return page.evaluate(
		async ([px, py]) => {
			const f = (
				window as unknown as {
					__freshcoat: {
						snapshot(): Promise<HTMLCanvasElement>;
						controller: { template: { width: number } };
					};
				}
			).__freshcoat;
			const c = await f.snapshot();
			const s = c.width / f.controller.template.width;
			const ctx = c.getContext("2d") as CanvasRenderingContext2D;
			return Array.from(
				ctx.getImageData(Math.round(px * s), Math.round(py * s), 1, 1).data,
			);
		},
		[x, y],
	);
}

/** Where the page imports an e2e probe from: its source on the dev server,
 *  or the module `vite build --mode e2e` emits for the production build. */
export function probePath(name: string): string {
	return process.env.FRESHCOAT_PREVIEW
		? `/e2e/probes/${name}.js`
		: `/e2e/probes/${name}.ts`;
}

// The Desktop Chrome project reports Windows through userAgentData, so the app
// takes Ctrl as its modifier whatever the host is. Firefox and WebKit report
// the native platform; a macOS cross-browser run overrides this with Meta.
export const mod =
	process.env.FRESHCOAT_E2E_MOD === "Meta" ? "Meta" : "Control";

const STUB_FONT = readFileSync(
	join(
		import.meta.dirname,
		"../src/samples/fonts/VendSans-Variable-latin.woff2",
	),
);

/**
 * Google Fonts answered locally, so previews and the picked family load the
 * same way on any machine: every stylesheet names one face, and every face is
 * Vend Sans. Returns the stylesheet URLs asked for.
 */
export async function stubGoogleFonts(page: Page) {
	const css: string[] = [];
	await page.route(/fonts\.googleapis\.com\/css2/, async (route) => {
		const url = route.request().url();
		css.push(url);
		const family = new URL(url).searchParams.get("family")?.split(":")[0];
		await route.fulfill({
			contentType: "text/css",
			headers: { "access-control-allow-origin": "*" },
			body: `@font-face {
  font-family: '${family}';
  font-style: normal;
  font-weight: 400;
  src: url(https://fonts.gstatic.com/stub/${encodeURIComponent(family ?? "x")}.woff2) format('woff2');
}`,
		});
	});
	await page.route(/fonts\.gstatic\.com/, (route) =>
		route.fulfill({
			contentType: "font/woff2",
			headers: { "access-control-allow-origin": "*" },
			body: STUB_FONT,
		}),
	);
	return css;
}

/** Adds a dataset of `count` members whose columns are the template's field keys. */
export async function addDataset(
	page: Page,
	id: string,
	name: string,
	count: number,
	names: Record<number, string> = {},
) {
	await page.evaluate(
		({ id, name, count, names }) => {
			const c = (
				window as unknown as {
					__freshcoat: {
						controller: {
							template: { fields: { properties: Record<string, unknown> } };
							state: { workspace: { datasets: unknown[] } };
							dispatch(action: unknown): void;
						};
					};
				}
			).__freshcoat.controller;
			const keys = Object.keys(c.template.fields.properties);
			const tiers = ["Gold", "Silver", "Bronze"];
			const values = (i: number): Record<string, string> => ({
				display_name: names[i] ?? `Member ${i + 1}`,
				tier: tiers[i % 3] as string,
				profile_url: `https://example.com/u/${i + 1}`,
				member_since: String(2000 + i),
				member_id: `LC ${String(i + 1).padStart(4, "0")} 0000`,
				verified: i % 2 === 0 ? "true" : "false",
			});
			const dataset = {
				id,
				name,
				columns: keys.map((key) => ({ key, type: "text" })),
				records: Array.from({ length: count }, (_, i) => ({
					id: `${id}_r${i + 1}`,
					status: "pending",
					values: Object.fromEntries(
						keys.map((k) => [k, values(i)[k] ?? `${k} ${i + 1}`]),
					),
				})),
				assets: [],
			};
			c.dispatch({
				type: "datasetEdit",
				datasets: [...c.state.workspace.datasets, dataset],
			});
		},
		{ id, name, count, names },
	);
}

export async function chooseDataset(page: Page, name: string) {
	await settingsTab(page, "Content");
	const editor = page.getByTestId("binding-editor");
	if (!(await editor.isVisible()))
		await page
			.getByTestId("export-settings")
			.getByRole("button", { name: /^Template binding/ })
			.click();
	await editor.getByRole("button", { name: /Dataset/ }).click();
	await page.getByRole("option", { name }).click();
}
