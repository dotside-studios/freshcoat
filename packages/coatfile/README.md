# @freshcoat-js/coatfile

The template format, validator and compiler for
[Freshcoat](../../README.md). A template describes named frames, layers,
fields and variants.

| File | What it contains |
|---|---|
| `.coat` | A zip package with one template and any embedded fonts and images |
| `.coat.json` | A template as JSON, with any embedded assets encoded inline; plain `.json` also opens |
| `.coatworkspace` | A workspace with templates, datasets, bindings, export presets and assets |

See [Packages](#packages-coat) for template format details and the
[workspace README](../workspace/) for `.coatworkspace` files.

Use this package when you want to render a design with different values,
read or write template files, or build an authoring tool. Freshcoat Studio
and the Figma plugin both use it, but it has no dependency on either app or
on a UI framework.

`compile()` resolves fields, variants and template sizing into a
[`@freshcoat-js/engine`](../engine) node tree. The engine then resolves scene layout,
shapes text and paints it. The main entry contains the format and compiler;
the rendering helpers live on the `render` subpath.

## Quick start

```sh
npm install @freshcoat-js/coatfile
```

In Node or Bun, read a template and render each side as an image. Download
[`minimal-card.json`](fixtures/minimal-card.json) into your working directory:

```ts
import { writeFile } from "node:fs/promises";
import { createTemplateRenderer, readTemplateFile } from "@freshcoat-js/coatfile/node";

const { template } = await readTemplateFile("minimal-card.json");
const renderer = await createTemplateRenderer({ fontOptions: {} });
try {
  const [front] = await renderer.render(template, { displayName: "Alex" });
  await writeFile("front.png", front.bytes);
} finally {
  renderer.dispose();
}
```

The renderer keeps fonts and paint caches between calls. Create it once per
batch or worker and dispose it when finished. `fontOptions: {}` resolves
undeclared fonts through Google Fonts, including this example's Comfortaa.
Omit `fontOptions` to load only declared fonts and fonts supplied through
`fonts`. Pass `{ fontOptions: { fallback: null } }` to use the resolver without
looking up undeclared families; its other options configure fetching and caching.

Automatically resolved fonts refresh as descriptors or requested fallback
weights change. Fonts supplied through `fonts` or the underlying renderer's
`addFonts` take precedence. Render calls run in order, keeping font preparation
and painting together when a renderer is shared across templates.

`readTemplateFile` accepts template JSON and `.coat` packages. Its result also
includes `healed`, `renamedIds` and `packaged`. It throws `TemplateFileError`,
a `CoatError` with `filePath` and, for validation failures, `issues`.
`loadTemplate` remains available for callers that handle errors as results.

Pass engine options such as `fonts`, `load`, `cache` and `build: "full"` to
`createTemplateRenderer`. It grants no local asset access by default; supply
an engine `fileLoader` or your own `load` when needed. The full build supports
JPEG and WebP encoding. The underlying engine renderer is `renderer.renderer`.

In a browser or worker, import `createTemplateRenderer` from
`@freshcoat-js/coatfile/browser` and pass the URL directory holding CanvasKit
as its first argument, as with the [engine browser factory](../engine/#in-a-browser).

### Use an existing renderer

For hosts that already own an engine renderer, keep using `renderTemplate`
from `@freshcoat-js/coatfile/render`. This function loads declared fonts and
uses the host's renderer, loaders and lifetime:

```ts
import { renderTemplate } from "@freshcoat-js/coatfile/render";

const frames = await renderTemplate(renderer, template, { displayName: "Alex" });
```

`output` picks what comes back, as on the renderer: `{ encode: { format: "webp" } }`,
`{ pixels: true }`, or a live `{ canvas: true }`. `images` supplies bytes for
one render, such as a logo that changes per request.

Need the node tree first (e.g. to read its image srcs)? Use `compile()` for the
tree and `renderCompiled()` to paint it:

```ts
import { compile } from "@freshcoat-js/coatfile";
import { renderCompiled } from "@freshcoat-js/coatfile/render";

const compiled = compile(template, { displayName: "Alex" }, { width: 1012, height: 638 });
// compiled.frames[i].root: an engine GroupNode
// compiled.frames[i].assets.images: the srcs it draws
const [result] = await renderCompiled(renderer, compiled, { frameNames: ["front"] });
```

### Rendering many records

`compile()` keeps the value-independent work (validation, embedded assets, the
variant and `resize`) per template object, so compiling one template for many
records validates and prepares it once. `prepareTemplate(template, { variantId,
resize })` exposes that step. The cache is keyed by object identity: do not
mutate a template after compiling it; pass a new object instead.

Keep one renderer for the batch. Its text engine reuses shaping across
records, and its paint cache keeps decoded images, SVG pictures, paths and the
font provider. A paint frees the cached images it did not draw; with
`maxImagePixels` it keeps them, least recently used first out, until the cache
fits that many decoded pixels and at most `maxImages` entries (256 by default).
An SVG picture counts as the rasters it embeds plus a fixed cost for its
recorded drawing.

```ts
import { createRenderer } from "@freshcoat-js/engine";
import { renderTemplate } from "@freshcoat-js/coatfile/render";

const renderer = await createRenderer({ ck, cache: { maxImagePixels: 48_000_000 } });
for (const record of records)
  await renderTemplate(renderer, template, record, { frameNames: ["front"] });
renderer.dispose();
```

To render a compiled node tree yourself, use the coat engine's renderer or
`compileScene(root, ...)` directly.

`variantId` draws one of the template's variants; see [Variants](#variants).

### Export settings

`width`/`height` are the size the template is **compiled** at — layout, wrapping
and text shaping all happen there. `exports` is the density that compiled scene is
**rasterized** at, exactly like a row in Figma's export panel:

```ts
import { renderTemplate } from "@freshcoat-js/coatfile/render";

const results = await renderTemplate(renderer, template, values, {
  width: 1012,
  height: 638,
  exports: [
    {},                                                        // 1×
    { constraint: { kind: "scale", value: 2 }, suffix: "@2x" }, // 2024×1276
    { constraint: { kind: "width", value: 600 }, suffix: "-thumb" },
  ],
});
// one result per frame PER setting, grouped by frame, in export order:
// { name: "front", scale: 2, suffix: "@2x", width: 2024, height: 1276, bytes, format, … }
```

Every result includes its frame name, export `scale`, `suffix` and actual pixel
`width`/`height` after clamping, plus what `output` asked for. Omitting
`exports` produces a single 1× export per frame.

The layout is the compile's at every density: a 2× export is a 2× raster of the
*same* 1012-wide layout, not the layout a 2024-wide compile would produce. Text and
vectors re-rasterize and images resample from their source, so the extra pixels
carry real detail. Each frame is compiled once and painted once per setting, so an
extra size costs a paint, not a re-bake.

`{ kind: "width" | "height" }` derives the scale from the design size (aspect
preserved); a density large enough to exceed the coat engine's `MAX_EXPORT_DIMENSION`
is lowered to fit, and the `scale` on the result is the one actually used.

`@freshcoat-js/coatfile/render` holds `renderTemplate` and `renderCompiled`,
so the main entry stays free of the painter. `renderCompiledPdf(renderer,
compiled, { dpi })` paints each side as one PDF page of vectors instead; a layer
a PDF cannot express is drawn as an image, with a `vector_rasterized` warning,
or `spot_rasterized` when the layer paints a spot ink, which the image loses
(see the engine's [PDF output](../engine/README.md#pdf-output)), and
`text: "outline"` draws text as glyph outlines with no font in the file. `describeWarning(w)` there turns
one of a result's `warnings` into a line of readable text, such as
`Couldn't load image: logo.png`.

`print: true` (or a `PrintRenderOptions` object) renders through
[`@freshcoat-js/for-print`](../for-print)'s planner and whole-frame finish.
`print.target` picks the for-print `PrintTarget`, default `YMCKO_DYE_SUB`;
`policy`, `finish` and `balance` override parts of it, and `analyze: true`
corrects each photo from its own analysis.

### PNG size

PNG is written by the coat engine's own encoder.
`output: { encode: { format: "png", effort: "best" } }` also searches filtered
encodings for a smaller file, at the cost of more encoding work. Compression
gains depend on the image. `alpha: "keep"` writes RGBA even for an opaque
frame, for a consumer that requires a 32-bit PNG.

## Canvas and `product`

A template's `width` and `height` are positive integers. There is no product
registry, size table or aspect-ratio whitelist. `product` is optional metadata;
it does not affect compilation. A consumer can require it for its own catalog
or ordering workflow. `template_data` needs at least one frame, with unique
frame names; `front` and `back` are card conventions.

Two constraints do apply:

- `compile()` scales freely but reshapes only when asked. It throws if the
  target `width`/`height` ratio differs from the template's by ≥0.005
  (`aspect_mismatch`), unless `resize` is set (see [Constraints](#constraints)).
- A frame's `background` must fill it — `pos` `{x:0, y:0}` (or absent) and
  `size` equal to the template dims (or absent).

The figma plugin's custom export mode produces exactly this shape.

## Bleed and safe area

`bleed` and `safeArea` (1.5) are insets from the trim in design units: one
number for every side, or `{ top, right, bottom, left }`. Both are optional
and must be non-negative. The safe area must leave room inside the trim
(`safe_area_exceeds_trim`); the bleed has no upper bound.

```jsonc
{ "width": 1012, "height": 638, "bleed": 35, "safeArea": { "top": 35, "right": 35, "bottom": 35, "left": 35 } }
```

The trim stays at `0, 0` to `width`, `height`, so a layer placed at `0, 0` is at
the trim's corner whether or not a render includes the bleed. `safeArea` is a
guide for authoring tools and never changes a render.

A render includes the bleed only when asked: `compile(t, values, { width,
height, bleed: true })` or `renderTemplate(renderer, t, values, { bleed: true
})`. `width` and `height` stay the trim's size, and the scene grows by the bleed at the same
scale. The compiled template's `trim`, and each painted result's `trim`, give
the trim's box inside the output. Without the option, and for a template
without bleed, the output is exactly what it was.

With bleed:

- The background covers the whole bleed box.
- A top-level `rect`, `image`, or `frame` without a stroke or auto-layout,
  unrotated, that runs to a trim edge (within half a unit) grows past it by
  the bleed on that side. A frame's children keep their place on the card.
- Anything else keeps its box. Whatever of it lies past the trim is drawn,
  so a layer that should bleed and is not one of the above can be drawn past
  the trim by hand.

`bleedSize(t)`, `templateBleed(t)` and `templateSafeArea(t)` resolve the
insets; `extendIntoBleed` is the edge rule on its own. `resolveInsets` turns
either form into four sides, `compactInsets` turns four sides back into one
number when they agree, and `maxInsets` takes the largest on each side. These
also come from `@freshcoat-js/coatfile/bleed`, which has no runtime imports.

`safeAreaIssues(t, { safe })` lists the top-level layers with an edge between
the trim and the safe line, with the edges that cross it. A layer that runs to
the trim or past it counts as bleed and is not listed. `safe` defaults to the
template's `safeArea`.

`printGuidesFor(t)` is what a print preview draws: the template's own bleed and
safe area, and for a `card_cr80` product the trim corner radius and, unless the
template sets its own, the printer's 3 mm safe area, scaled from the template's
long side (`printGuideMetrics`). `templateHints(t)` is the advice a valid
template earns, as typed data for the caller to word: `variant` (from
`checkVariants`), `safe_area` (layers inside `printGuidesFor(t).safe`, with side,
layer id and edges), `image_dpi` (images that print below the minimum
resolution, below), `print` (layers that may not print as they look, below),
`format_newer` (a format newer than this kit reads) and `format_low` (fields
used from a later minor than the declared version).

### Image resolution

`effectiveImageDpi(pixels, placed, dpi, { fit, crop, focus })` is the
resolution an image prints at: its source pixels over the inches they cover,
where `placed` is the layer's box in design units and `dpi` the design units to
the inch. Only the part of the source a crop or a `cover` keeps counts, a
`contain` counts the box it fills, and the axis with fewer pixels to the inch
wins. A tile is drawn one pixel to the unit, so it prints at `dpi`. A 600 px
wide image placed 900 units (3 in) wide at 300 DPI prints at 200.

`templateHints(t, { dpi, min, pixelSize })` reports an `image_dpi` hint, with
side, layer id, src, `dpi` (rounded down) and `min`, for each image layer below
`min` (`DEFAULT_MIN_IMAGE_DPI`, 300; 0 turns it off) at `dpi`
(`DEFAULT_IMAGE_DPI_UNITS`, 300). Sizes come from the template's own `asset:`
and `data:` images (`inlineImageSize`) and from `pixelSize(src)` for the rest;
an image it has no size for is skipped. `imageDpiHints` gives only these.

An image bound to a field is known only at render time. `imageDpi: { dpi, min }`
on `renderCompiled`, `renderTemplate` or `renderCompiledPdf` adds an
`image_low_dpi` warning (layer, src, `dpi`, `min`) for each image the scene
draws below `min`, read from the bytes the paint uses; `describeWarning` words
it as `Image prints at 200 DPI, under 300: photo`. `imageDpiWarnings(commands,
load, { dpi, min })` runs the same check over compiled commands.

### Print checks

`printHints(t, options)` lists the layers that may not print as they look on
screen, the checks print plugins for design tools run. Each hint is
`{ kind: "print", side, sideName, path, id, issue }`, where `path` is the child
indices from the frame's `elements` down to the layer and `issue.code` is one of:

| Code | Fires when | Threshold (option, default) |
| --- | --- | --- |
| `small_text` | A font size is below the minimum at print size. A light face, weight 300 or less or a family named Thin, Hairline or Light, has a higher minimum. Carries `sizePt`, `minPt` and `light`. | `minTextPt`, 6 pt; `minLightTextPt`, 7 pt |
| `hairline_stroke` | A stroke on a rect, image, vector, frame or text is thinner than the minimum at print size. Carries `widthPt` and `minPt`. | `minStrokePt`, 0.25 pt |
| `rich_black_text` | Text under the size limit is filled with a near-black mixed from unequal channels. Carries `color`, `sizePt` and `maxPt`. | `richBlackTextPt`, 12 pt |
| `short_of_bleed` | With a `bleed`, a top-level rect, image or frame runs to a trim edge but stops short of the bleed line, and is not one the render grows into it (see `extendIntoBleed`). Carries `edges`. | the template's `bleed` |
| `qr_low_contrast` | A QR code's foreground, or a stop of its gradient, has a contrast ratio with its own `background` under the minimum. Carries `ratio` and `min`. | `MIN_QR_CONTRAST`, 3:1 |
| `qr_inverted` | A QR code's modules are lighter than its own `background`. | none |
| `qr_quiet_zone` | A QR code with a `background` keeps fewer light modules than the minimum between the symbol and the background's edge, counting `quietZone` and `margin`. Carries `modules` and `min`. | `MIN_QR_QUIET_ZONE`, 2 modules |
| `qr_logo_large` | A QR logo's `size` is over the cap; it is drawn at the cap. Carries `size` and `max`. | `MAX_QR_LOGO_SIZE`, 0.3 |

Sizes are read at `dpi` design units to the inch (default 300, so a 25-unit
font is 6 pt); `unitsToPt` and `unitsToMm` convert. `templateHints(t, images,
print)` includes them, at the image check's `dpi` unless `print` sets its own,
and `describePrintIssue(issue)` words one.

The pipeline is sRGB only, so the inks a colour separates into are the
printer's to decide. `isRichBlack(color)` is a heuristic: a colour whose
brightest channel is at most 64 of 255 and whose channels differ by at least 8
is likely to convert to a mix of all four inks, where pure black and neutral
greys can print from black alone. Small text in such a colour can blur when the
plates are slightly out of register; the hint is advice, not a measurement.

Text whose content or colour comes from a field, or that `fit: "shrink"`
scales down, is known only at render time. `printChecks: { dpi, ...thresholds }`
on `renderCompiled`, `renderTemplate` or `renderCompiledPdf` (where it takes
the PDF's `dpi`) adds a `print_check` warning (`layer`, `issue`) per layer and
check, the worst, read off the laid-out text and strokes, a path's stroke
scaled by its viewBox. A part drawn without an id of its own, such as a
barcode's caption, is reported as the layer it is in, and a layer drawn at zero
opacity is skipped. `describeWarning` words it as `Text is 4.8 pt at print
size, below 6 pt: fine_print`. `printCheckWarnings(commands, options)` runs the
same checks over compiled commands.

For print, `cardSizeMm(width, height, dpi)` is a design's trim size in
millimetres at a DPI, and `bleedMm(templateBleed(t), dpi)` is its bleed.
The CR80 constants (`CR80_LONG_MM`, `CR80_SHORT_MM`, `CR80_CORNER_MM`,
`CR80_SAFE_MM`) and `MM_PER_INCH` come from `@freshcoat-js/engine`.
`pxToUnit`, `unitToPx` and `parseLength` convert design px to and from mm,
in and pt at a DPI, and `resolveUnitSuffixes` rewrites `3mm` or `12pt` in
typed text as numbers in another unit.

## Inline assets

A template normally points at its rasters by URL. An authoring tool has none —
only bytes it just exported — so it can instead src an image `asset:<sha256>`
and carry the bytes in an optional top-level `assets` array:

```jsonc
{
  "format_version": "1.0",
  "id": "aurora", "name": "Aurora", "product": "card_cr80",
  "width": 1013, "height": 638,
  "fields": { "type": "object", "properties": {}, "required": [] },
  "template_data": [
    { "name": "front", "background": { … },
      "elements": [{ "id": "photo", "type": "image",
                     "properties": { "src": "asset:deadbeef", "fit": "cover" } }] }
  ],

  "assets":   [{ "sha256": "deadbeef", "base64": "…", "contentType": "image/png" }],
  "source":   { "kind": "figma", "importedAt": "…", "picks": { … }, "variants": { … } },
  "warnings": [{ "severity": "warn", "code": "…", "message": "…" }]
}
```

That is a `Template` — it validates, compiles and renders unchanged, because
`compile()` resolves `asset:` srcs against `assets` itself:

```ts
import { renderTemplate } from "@freshcoat-js/coatfile/render";
const [result] = await renderTemplate(renderer, exported, {}, { width: 1013, height: 638 });
```

A consumer that wants a template backed by real URLs uploads the bytes and ends
the inline state:

```ts
import { detachAssets, readAssets } from "@freshcoat-js/coatfile";

const urlByHash = await upload(readAssets(template));   // [{ sha256, blob, contentType }]
const stored = detachAssets(template, urlByHash);       // srcs → URLs, `assets` gone
```

`detachAssets` throws an `unresolved_asset` error rather than emit a template that
has silently lost an image. `collectAssetRefs` lists what still needs
resolving; `resolveAssetSrcs` is the non-throwing variant for previews.

### The three fields

All optional, all additive — a template without them is unchanged, and a
consumer that ignores them draws the same picture.

| Field | Who writes it | Who clears it |
|---|---|---|
| `assets` | an authoring tool, via `attachAssets` | `detachAssets`, after upload |
| `source` | an authoring tool | the consumer, if it stores provenance elsewhere |
| `warnings` | an authoring tool | the consumer, once surfaced |

`source` fixes only `kind`; every other key round-trips unread, so a design
tool's vocabulary — file keys, node ids, component instances — stays in that
tool's exporter rather than in the format.

## Packages (`.coat`)

`@freshcoat-js/coatfile/coat` reads and writes the packaged form. Base64 makes every
carried image and font about a third larger and forces a full parse to read
anything; a package holds the same template with its bytes in their own entries.
It is a zip:

```text
mimetype                    application/x-freshcoat+zip
template.json               the template, each `assets` entry without `base64`
assets/<sha256>.<ext>       one entry per asset, named by the sha256 of its bytes
```

| | |
|---|---|
| Extension | `.coat` |
| Media type | `application/x-freshcoat+zip`; template JSON is `application/x-freshcoat+json` |
| First entry | `mimetype`, stored uncompressed, so the media type starts at byte 38 |
| Asset key | lowercase hex sha256 of the entry's bytes |
| Asset extension | cosmetic, from `contentType`; a reader matches on the part before the first `.` |

`template.json` keeps `contentType` on each `assets` entry. Unpacking puts each
`base64` back, so the result validates, compiles and renders exactly as the JSON
form does. A reader rejects a package whose `mimetype` names another type (the
TemplateKit `application/vnd.davi.templatekit+zip` still reads), whose
`template.json` is missing or not JSON, or whose listed asset is missing or does
not hash to its name. Unlisted entries are ignored. A package and template JSON
are told apart by their first bytes (`PK\x03\x04` against `{`), not by name.

| Extension | Holds | |
|---|---|---|
| `.coat` | the zip package | written by `packTemplate` |
| `.coat.json` | template JSON, assets inline | written by `serializeTemplate` |
| `.tkit`, `.tkit.json` | the same two, under their TemplateKit names | read, never written |
| `.json` | template JSON, or the old Figma wrapper | read, never written |

The compound `.coat.json` keeps the file JSON to every editor, and lets one match
it by pattern to attach the JSON Schema (VS Code: `json.schemas` with
`"fileMatch": ["*.coat.json"]`). Both writers refuse a template from a newer 1.x
minor.

```ts
import { decodeTemplate, packTemplate } from "@freshcoat-js/coatfile/coat";

const bytes = await packTemplate(template);        // Uint8Array, deterministic
const read = await decodeTemplate(bytes);          // or JSON text, or JSON bytes
if (read.ok) validate(healElementIds(read.document));
```

`saveTemplate(template, "coat" | "json")` is the rule for writing a template out:
`writableTemplate` (unused assets pruned, `format_version` raised to cover the
fields used), `validate`, then `packTemplate` or `serializeTemplate`. It always
returns a promise of `{ ok: true, data }` or `{ ok: false, errors }`. A refused
write (a newer minor) is reported as an error on `/format_version`; any other
pack failure is `write_failed` at the template root. `loadTemplate` is its counterpart for
reading a file in.

Everything coatfile throws is a `CoatError`, with a `code` from the exported
`CoatErrorCode` union, an optional `path` (a JSON pointer into the template)
and the underlying `cause` where there is one. Match on `code`; messages are
for people and may change.

`packTemplate` re-keys every asset by the real hash of its bytes first
(`rehashAssets`), because that hash becomes its entry name and `unpackTemplate`
rejects an entry that does not match. Template JSON never had that check, so a
template keyed `deadbeef` still validates and renders; `verifyAssets` lists those
keys without changing anything.

Hashing defaults to `crypto.subtle`, which exists only in a secure context. A
Figma plugin's iframe is not one, so the plugin passes its own `sha256`.

## Hand-off links

`./handoff` is the format the Figma plugin uses to open a template in Studio
without a server: `<address>/edit#coat=<data>`, where `data` is the template
JSON, raw-deflated at level 9 and base64url-encoded without padding. The
fragment never reaches a server.

```ts
import {
	decodeHandoff,
	encodeHandoff,
	HANDOFF_MAX_CHARS,
	isHandoffOrigin,
} from "@freshcoat-js/coatfile/handoff";

const data = encodeHandoff(JSON.stringify(template));
if (data.length <= HANDOFF_MAX_CHARS) open(`${base}/edit#coat=${data}`);

const read = decodeHandoff(data); // { ok: true, json } or { ok: false, reason }
```

`decodeHandoff` refuses data that inflates past `HANDOFF_MAX_JSON_BYTES`
(64 MB). `isHandoffOrigin(url)` accepts https anywhere, or http on `localhost`
and `127.0.0.1`, with no sign-in in the address. Its only dependency is
`fflate`.

## Format versions

`FORMAT_VERSION` is what a writer stamps; `formatVersionStatus(v)` says whether
this kit reads `v` (`"current"`), reads it but would lose fields writing it back
(`"newer"`), or refuses it (`"unsupported"`). `validate` accepts every 1.x;
`packTemplate` refuses a `"newer"` template, because validation already stripped
what that minor added.

| Minor | Adds |
|---|---|
| 1.0 | the original format |
| 1.1 | `product` and `version` optional; `$schema` kept |
| 1.2 | linear fill `from` / `to`; element `constraints` |
| 1.3 | the `barcode` element |
| 1.4 | variant deltas: `pos`, `size`, `rotation`, `opacity`, `hidden` |
| 1.5 | `grid` layout; element `adjust`; image `focus` and `crop`; template `bleed` and `safeArea`; text `justify`, `start` and `end` alignment, `alignLast`, `direction`, `paragraphSpacing` and font `features`; per-corner frame `cornerRadius`; `linear-burn` blend mode; barcode `bearerBars` |
| 1.6 | frame `isolate`; text `arc` and `path`; element `backdropBlur`; gradient stroke `color`; variant `size`; vector `boolean` |
| 1.7 | rect and vector `slice`; element `hidden`; text `stroke` and `pdfText`; frame `cornerSmoothing`; per-corner image `cornerRadius` and image `cornerSmoothing`; rect and frame stroke `width` per side; element `effects`, with `grain` and `halftone` (and its `anchor`); rect and vector `spot`; QR `quietZone`, `moduleShape`, `finderOuter`, `finderInner`, `gradient` and `logo` |

This table and the history comment in `src/format.ts` are generated from
`FORMAT_HISTORY` by `bun run schema`.

A writer that re-saves a template it did not create keeps the version the file
was opened with, so a 1.2 file that gains a barcode would still say 1.2, and a
1.2 kit would re-save it and drop the barcode. `minimumFormatVersion(t)` names
the lowest minor that covers every field `t` uses, and `raiseFormatVersion(t)`
stamps it when it is higher than `t.format_version`. It never lowers the
version, leaves a `"newer"` or `"unsupported"` one untouched, and returns `t`
itself when nothing changes. Call it before `packTemplate` or
`serializeTemplate`.

`minimumFormatVersion` reads each minor from `formatHistory` tags on the zod
schema in `src/schemas.ts`. A variant delta's `properties` count as the
properties of the element it targets, so a key that element's type does not
have counts nothing. A field, union member or enum value added in a new minor is
tagged with it, as `.register(formatHistory, { since: "1.8" })` or
`{ values: { name: "1.8" } }` for an enum value, and listed in `FORMAT_HISTORY`;
a test fails until both are done.

```ts
import { raiseFormatVersion } from "@freshcoat-js/coatfile";

const bytes = await packTemplate(raiseFormatVersion(template));
```

`schema/coatfile.v1.schema.json` is the JSON Schema derived from the zod schema
`validate` runs. `bun run schema` regenerates it, and a test fails when it
drifts. Its `$id` is the copy the npm CDN serves from the published package,
`https://cdn.jsdelivr.net/npm/@freshcoat-js/coatfile/schema/coatfile.v1.schema.json`,
which is also what a template's `$schema` should point at. The URL carries no
package version and resolves to the latest published package, and the file name
carries the template format major. The file is exported as
`@freshcoat-js/coatfile/schema/coatfile.v1.schema.json` for a host that serves
its own copy.

## Reading a file in

A file that came from an authoring tool is often *nearly* a template.
`decodeTemplate` takes whatever was handed over (a `.coat` or `.tkit`, JSON
bytes, JSON text) and flattens the `{ schemaVersion: 1, template, assets, … }` wrapper the figma
plugin wrote before it emitted templates directly. `healElementIds` from
`@freshcoat-js/coatfile` carries the remaining fix. Both are idempotent, so running them over already-clean input is
free.

```ts
import { healElementIds, validate } from "@freshcoat-js/coatfile";
import { decodeTemplate } from "@freshcoat-js/coatfile/coat";

const read = await decodeTemplate(fileBytes);
const result = read.ok ? validate(healElementIds(read.document)) : null;
```

- `healElementIds` suffixes ids that repeat within a frame. `validate` rejects
  those, and a design with three layers named "Vector" produces three elements
  called `Vector` — so this is the common case, not the exotic one. It renames
  only the repeats `validate` refuses, which are among the top-level elements
  and for a boolean operand's id, which may not repeat any other element's on
  its side; `{ deep: true }` also renames repeats anywhere in a side's tree.
- `uniquifyElementIdsDeep(elements, options)` is the walk behind it: the first
  occurrence keeps its id and later ones get the next free suffix, depth
  first with a mask's shape before its content, so the same tree always gets
  the same ids. `separator` is `_` (`Vector_2`, the default) or `-`
  (`title-2`), `fromStem` counts on from a numbered id (`title-2` to
  `title-3`), `used` seeds and collects the ids taken, and `inPlace` renames
  the elements themselves. `nextFreeId(base, isTaken, options)` picks one id.

`healElementIds` renames layers, so a consumer that shows the file to a person
should say what changed rather than heal silently.

`loadTemplate` runs those steps in order: it decodes the input, validates
it, heals element ids only when the file does not validate as written, and
validates again. Studio and the workspace archive both read templates
through it.

```ts
import { loadTemplate } from "@freshcoat-js/coatfile";

const loaded = await loadTemplate(fileBytes);
if (loaded.ok) {
  loaded.template; // valid
  loaded.healed; // ids were renamed; loaded.renamedIds says which
} else if (loaded.reason === "unreadable") {
  loaded.code; // a CoatErrorCode, with loaded.message
} else {
  loaded.errors; // the file's validation errors as written
}
```

To inspect format and asset findings while loading, opt in to diagnostics:

```ts
const loaded = await loadTemplate(fileBytes, { diagnostics: true });
if (loaded.ok) console.log(loaded.diagnostics);
```

Diagnostics include `newerFormat` and `misKeyedAssets` (declared and actual hashes).
JSON assets are hashed only when diagnostics are enabled. A custom `sha256`
option handles both package integrity and diagnostics; a diagnostic hash failure
rejects the load. Package integrity checks always run.

`pruneUnusedAssets` (on `./coat` and the root) drops carried assets nothing
references. Image srcs in frames and variant overrides, and local font files,
count as references. Studio prunes before it saves, and the workspace archive
prunes each template it packs.

`templateStem(fileName)` is a file name without its template extension
(`.coat`, `.coat.json`, `.tkit`, `.tkit.json` or `.json`).

## Template modules

`defineTemplate` types a template written as a script, the module form the
[`freshcoat` command line](../cli/README.md#template-modules) evaluates before
it renders. It takes a template, a promise of one, or a function that returns
either, and returns it unchanged.

```ts
import { defineTemplate } from "@freshcoat-js/coatfile";

export default defineTemplate(async () => ({
  format_version: "1.6",
  id: "badge",
  name: "Badge",
  width: 200,
  height: 100,
  fields: { type: "object", properties: {}, required: [] },
  template_data: [],
}));
```

## Gradients

A `fill` is a colour string or a gradient: `linear`, `radial` or `angular`,
each with two or more `stops` (`offset` in `[0, 1]`). Positions are fractions of
the drawable's box, so a gradient follows the box when it is resized.

```jsonc
{ "kind": "linear", "angle": 90, "stops": [ … ] }                        // through the centre, downwards
{ "kind": "linear", "angle": 45, "from": [0, 0], "to": [1.2, 1.2], "stops": [ … ] }
{ "kind": "radial", "center": [0.5, 0.3], "radius": 0.6, "radiusY": 0.3, "rotation": 20, "stops": [ … ] }
{ "kind": "angular", "center": [0.5, 0.5], "rotation": 90, "stops": [ … ] }
```

A linear fill with only `angle` runs through the box's centre, 0 pointing right
and 90 down, reaching the edges. `from` and `to`, set together, place it
exactly; they may lie outside the box, and equal points fail validation
(`gradient_degenerate`). A writer that sets points also sets `angle` to
`linearGradientAngle(from, to)`, so a reader older than 1.2 draws the nearest
thing it can; `linearGradientPoints(angle)` goes the other way. A radial
`radius` is a fraction of the box's longest side, and an angular `rotation` has
0 at twelve o'clock. A radial `focus` moves where the first stop sits (same
units as `center`) and `focusRadius` gives it a circle (units of `radius`).
Linear and radial fills take `spread`: `pad` (the default) holds the end
colors, `reflect` mirrors the stops and `repeat` tiles them.

### Editing fills

`@freshcoat-js/coatfile/fills` reads and writes a layer's fills the way the
format stores them. `fillsOf(layer)` lists them bottom first: text has at most
one, its gradient `fill` or else its solid `color`, and a shape, frame or
background has `fill` as one value or a list. `fillsPatch(layer, fills)` is the
`properties` patch that writes a list back in that shape. `convertFill(fill,
kind)` turns a fill into another kind and keeps its colours, and
`linearPoints(gradient)` is where a linear gradient runs, from its points or
else its `angle`. The stop helpers (`addStop`, `removeStop`, `insertStop`,
`moveStop`, `reverseStops`, `sortedStops`) keep a gradient at two stops or
more with rising offsets, `colorAt(stops, offset)` is the colour a gradient
paints at an offset, and `rotateQuarter` and `withLinearAngle` turn a linear
gradient and its points.

## Patterns

A `pattern` fill is a procedural texture drawn by a CanvasKit shader, not an
image, so it costs no asset and stays sharp at any export density.

```jsonc
{ "kind": "pattern", "pattern": "noise", "scale": 1.5, "density": 0.5, "seed": 3, "colors": ["#ffffff00", "#00000040"] }
{ "kind": "pattern", "pattern": "paper", "scale": 24, "density": 0.35, "colors": ["#f7f3ea", "#d9d0bd"] }
{ "kind": "pattern", "pattern": "hatching", "scale": 8, "angle": 45, "density": 0.25 }
{ "kind": "pattern", "pattern": "dots", "scale": 10, "density": 0.2 }
```

| Field | Meaning |
|---|---|
| `pattern` | `noise` (film grain), `paper` (fibres and tooth), `hatching` (parallel lines) or `dots` (a grid of dots) |
| `scale` | feature size in template units: grain, fibre length, line spacing or dot pitch |
| `angle` | degrees, 0 pointing right and 90 down |
| `density` | `[0, 1]`, how much of the second colour covers the first: line width over spacing, dot area over cell area, or the noise bias |
| `seed` | integer; picks a different noise or paper texture |
| `colors` | `[background, ink]` |

Omitted fields take the pattern's defaults (`PATTERN_DEFAULTS` in the engine).
Unlike gradients, a pattern is measured in template units from the drawable's
top-left: resizing the box shows more of it rather than stretching it, and
`compile` scales it with the target size like every other length. The same
seed paints the same texture in every renderer.

## Constraints

`constraints` on any element says how it follows its parent when the parent is
laid out at another size, per axis, as in Figma:

```jsonc
{ "constraints": { "horizontal": "end", "vertical": "end" } }   // pinned bottom-right
```

| Value | Keeps |
|---|---|
| `start` (default) | the offset from the left / top |
| `end` | the offset from the right / bottom |
| `center` | the centre's offset from the parent's centre |
| `stretch` | both offsets; the size changes |
| `scale` | position and size as fractions of the parent |

Nothing moves unless something is resized. `compile(t, values, { width,
height, resize: { width, height } })` lays each frame out at `resize` design
units, then scales that to `width` x `height`; the aspect check is skipped, so
pick `resize` with the target's aspect. `fitDesignSize(t, w, h)` is that size
for a `w` x `h` target: the target's aspect, with its shorter axis as long as
the template's shorter side, so a mark keeps its size relative to a photo's
short edge. `resizeTemplate(t, w, h)` does the same re-placing on the document
itself and returns a template at the new size. Its variants come along: every
`pos` and `size` a delta already had, and every override background, takes the
value it has once that variant is laid out at the new size. A vector's delta
also takes its laid-out `d` when it already set one, or when its own `size`
leaves the path different from the resized base's.

- A frame or mask whose box changed re-places its own children the same way.
- An auto-layout frame's flow children ignore constraints, because the layout
  places them; an `absolute` child follows its own.
- A rotated element is constrained by its unrotated box.
- A QR code, Data Matrix or Aztec that would come out non-square takes the
  shorter side of its box, centred in it. 1D barcodes and PDF417 stretch.
- Images re-fit (`cover`, `contain`) and text rewraps in the new box; a frame's
  background always covers it.
- A vector's `d` scales with its box on each axis, arcs included. Path data
  that does not parse keeps its authored coordinates.

`resizeVectorPath(vector, size)` is that path for one vector at a new size,
`resizeVectorBoolean(vector, size)` the same for the operands of its boolean
operation, and
`barcodeBox(elementOrSymbology, box)` is the box a code takes in `box`: the
square of its shorter side, centred, for a code that only reads square, and
`box` itself for any other.

## Vectors and blend modes

A `vector` element's `d` is SVG path data with any number of subpaths, arcs
included. `fillRule: "evenodd"` keeps the hole in a ring drawn as two subpaths
wound the same way; the default is SVG's nonzero. `cornerRadius` rounds every
corner between two straight segments by one radius, as Skia's corner path
effect does; curves and arcs keep their shape. A `polygon` image mask takes the
same `cornerRadius`.

A vector's `boolean` (1.6) keeps a live boolean operation: `op` (`union`,
`subtract`, `intersect` or `exclude`) and `operands`, rects or vectors
positioned relative to the vector's box and combined bottom-most first, as
Figma does. Any other operand type fails validation with
`invalid_boolean_operand`. A vector operand can carry its own `boolean`. `d`
stays required and is the cached result, which is what a reader without a path
op draws. `compile` takes a `pathOp` that rebuilds `d` (and `fillRule`) from
the operands left after `hidden`, `visibleWhen`, the variant and `resize`: an
operand hidden by any of them drops out, and a vector with nothing left draws nothing but
keeps its box. `renderTemplate` passes one made with the renderer's CanvasKit;
`canvasKitPathOp(renderer.ck)` is that function for `compile`, with results
kept by operation and operand geometry. When the vector resizes, its operands
scale with its box on each axis, as `d` does. A kit that predates it ignores
`boolean` and draws `d`, but would drop the operands if it re-saved the file.

`svgToElements` from `@freshcoat-js/coatfile/svg` converts SVG markup into one
frame of editable `vector`, `frame`, `mask`, `image` and `text` elements in
design px, and returns the features it skipped. Images embedded as `data:`
URLs (directly or through a same-document reference) become `image`
elements; `<text>` and `<tspan>` become `text` elements with the SVG's font
family, size, weight, style, fill and anchor, and spans where the styles
differ. A text box is sized from an estimate of the line's width, placed so
the baseline lands where the SVG put it. Markers become vectors, and a pattern
fill becomes a mask of its tiles. An `image` element can also point at an SVG
source directly; the engine draws it as vector art.

`blendMode` is any of Figma's layer modes: `multiply`, `screen`, `overlay`,
`darken`, `lighten`, `color-dodge`, `color-burn`, `linear-burn` (1.5),
`hard-light`, `soft-light`, `difference`, `exclusion`, `hue`, `saturation`,
`color`, `luminosity`, and `plus` (linear dodge).

A frame's `isolate` (1.6) is Figma's Normal on a container: its children
composite in a layer of their own, so a blended child mixes only with the
frame's own content. Without it the frame is pass-through, and its children
blend with whatever is under it. `isolate` is separate from `blendMode`, which
picks the formula the composited frame blends with. A frame with `opacity`
below 1, `blendMode`, `blur`, `shadow` or `adjust` composites as one layer
anyway, so `isolate` changes nothing there. Files written before 1.6 have no
`isolate`, and read as pass-through, as they always rendered.

```jsonc
{
  "id": "card", "type": "frame",
  "pos": { "x": 0, "y": 0 }, "size": { "width": 400, "height": 300 },
  "properties": {
    "isolate": true,
    "children": [
      { "id": "tint", "type": "rect", "blendMode": "multiply", /* … */ }
    ]
  }
}
```

## QR codes

A `qr_code` element draws a QR code of a mustache `value`, encoded with
lean-qr. From 1.7 it takes style options, all optional:

```jsonc
{
  "id": "link", "type": "qr_code",
  "pos": { "x": 40, "y": 40 }, "size": { "width": 200, "height": 200 },
  "properties": {
    "value": "{{profile_url}}",
    "errorCorrection": "M",      // L, M, Q or H; default M
    "foreground": "#000000",     // default; "background" is none unless set
    "background": "#ffffff",
    "margin": 0,                 // design units inside the box
    "quietZone": 4,              // modules each side, inside the margin; default 0
    "moduleShape": "rounded",    // square (default), dot, rounded or classy
    "finderOuter": "rounded",    // the eyes' ring: square (default), rounded or circle
    "finderInner": "dot",        // the eyes' centre: square (default), rounded or dot
    "gradient": {                // paints the modules in place of foreground
      "kind": "linear", "angle": 45,
      "stops": [{ "offset": 0, "color": "#111827" }, { "offset": 1, "color": "#1d4ed8" }]
    },
    "logo": {
      "src": "asset:…",          // any image src, a {{field}} included
      "size": 0.2,               // side as a fraction of the symbol's; default 0.2
      "padding": 1               // modules cleared around it; default 1
    }
  }
}
```

`rounded` modules round each corner that no neighbour touches, so runs join
into blobs; `classy` rounds only the top-left and bottom-right corners. The
gradient is linear, with `from` and `to` as a fill's, and at least two stops.

A logo clears whole modules behind it, centred, and is drawn `contain` over
them. Scannability guards:

- With a logo the error correction is raised to at least Q, and to H once the
  cleared square covers more than 15% of the symbol (`QR_LOGO_H_COVERAGE`).
- A logo is drawn at most `MAX_QR_LOGO_SIZE` (0.3) of the symbol's side, and
  never over the finder patterns, their separators or the timing patterns;
  on a small symbol it gets smaller to fit, and a symbol with no room draws
  none.
- `qrIssues(el)` lists low contrast, inverted colours, a small quiet zone and
  an oversized logo; they are print checks, so `printHints` and
  `templateHints` include them (see [Print checks](#print-checks)).

The symbol compiles to one even-odd path in module units, with the logo as an
image over it, inside a group whose `snap` grid is the symbol plus its quiet
zone. A raster paint scales that group so every module covers whole output
pixels when the code is upright, as a barcode's are; a vector PDF draws the
modules as paths.

## Barcodes

A `barcode` element draws one of eight symbologies from a mustache `value`,
like `qr_code` does:

| `symbology` | Kind | Carries |
|---|---|---|
| `code128` | 1D | ASCII and Latin-1 |
| `ean13` | 1D | 12 digits, or 13 with the check digit |
| `upca` | 1D | 11 digits, or 12 with the check digit |
| `code39` | 1D | digits, capitals, space and `-.$/+%` (lower case is uppercased) |
| `itf14` | 1D | 13 digits, or 14 with the check digit |
| `pdf417` | 2D | text; `errorCorrection` is the level, 0 to 8 |
| `datamatrix` | 2D | text |
| `aztec` | 2D | text; `errorCorrection` is a percentage, 5 to 95 |

```jsonc
{
  "id": "ticket", "type": "barcode",
  "pos": { "x": 40, "y": 700 }, "size": { "width": 360, "height": 120 },
  "properties": {
    "value": "{{ticket_id}}", "symbology": "code128",
    "foreground": "#000000",   // default; "background" is none unless set
    "showText": true,          // 1D: the human-readable line; default true
    "textSize": 16,            // default 14% of the height, at least 8
    "fontFamily": "Inter",     // default the template's first font
    "quietZone": 10            // modules each side; default the symbology's minimum
  }
}
```

An `itf14` code takes `bearerBars` (1.5): `"none"` (the default), `"frame"`, or
`"horizontal"` for bars above and below only. The bars are 5 modules thick,
GS1's recommended 4.8 mm at the nominal 1.016 mm module and more than the two
narrow bars it requires. They sit outside the quiet zone and inside the box, so
the modules get narrower to make room. Other symbologies ignore the property.

A GS1 number (EAN-13, UPC-A, ITF-14) may leave its check digit off, and gets it
added, in the bars and the text. One with the wrong check digit is refused with
the digit it should be.

Barcodes are encoded with bwip-js as part of compile, as QR codes are with
lean-qr. `encodeBarcode()` is the same encoder on its own, for checking a value
before it reaches a template. `symbologyLabel("ean13")` is a symbology's usual
name ("EAN-13"), and `parseSymbology` reads one back from what a person typed:
an id, a label or a common alias (`upc`, `ean`, `itf`, `aztec code`), with
case, spaces, hyphens and underscores ignored. Both also come from
`@freshcoat-js/coatfile/barcode-encoder`, which has no runtime imports.

A code that can't be drawn still compiles, and says why in the frame's
`warnings`, which `renderTemplate()` passes on with the painter's own:

| Case | Draws | Warning |
|---|---|---|
| The encoder refuses the value | a hatched box naming the symbology | `barcode_invalid`, with its `message` |
| An empty value (an unfilled field) | the code's shape, faint | none |

The quiet zone is kept inside the element's box. 1D bars fill the height the
text line leaves; 2D codes keep square modules, centred. When a code is drawn
upright, the painter floors its module size to whole output pixels and centres
it, so every bar edge falls on a pixel boundary at any export scale.

## Masks

A `mask` element shows its `children` through the coverage of its `mask`
element. Both are positioned relative to the mask element, as a frame's children
are.

```jsonc
{
  "id": "avatar", "type": "mask",
  "pos": { "x": 40, "y": 40 }, "size": { "width": 120, "height": 120 },
  "properties": {
    "mask": { "id": "blob", "type": "vector", "size": { "width": 120, "height": 120 },
              "properties": { "d": "M60 0 C…Z", "fill": "#000" } },
    "children": [{ "id": "photo", "type": "image", "size": { "width": 120, "height": 120 },
                   "properties": { "src": "{{photo}}", "fit": "cover" } }],
    "channel": "alpha"   // or "luminance"; "invert": true shows the outside instead
  }
}
```

A single opaque rect or ellipse renders as a clip. Anything else (a path, an
image's alpha, a gradient, text, luminance, `invert`) renders through an
offscreen layer. The figma plugin emits one for every Figma "Use as mask" layer
and the layers above it.

## Slices

A `slice` property on a `rect` or `vector` marks its outline as an output piece
(a digital export split, a poster panel, a die-cut sticker) and/or a cut line
for a Cricut or Silhouette. It is a modifier, in the spirit of Figma's "Use as
mask". It differs from a `mask` in three ways: it is not a container, it does
not clip, and it acts at export, where an exporter reads the resolved slices.
The shape keeps its geometry and paints exactly as it would without the
modifier, so a visible sticker border can itself be the cut line. A shape with
no fill or stroke paints nothing, which is how a pure split region is authored.

```jsonc
{
  "id": "panel-1", "type": "rect",
  "pos": { "x": 0, "y": 0 }, "size": { "width": 600, "height": 800 },
  "properties": {
    "cornerRadius": 24,                            // the shape's own geometry
    "slice": {
      "name": "left",                              // file name; default the id
      "output": "piece",                           // or "none": a cut line only
      "edge": "through",                           // none, through, kiss, score, perforate
      "bleed": 12,                                 // design units, one number or per side
      "order": 1                                   // default: document order
    }
  }
}
```

The outline is the shape's own: a rect's `cornerRadius` (a number or per
corner) and `cornerSmoothing`, or a vector's `d`, `fillRule`, `cornerRadius`
and live `boolean`. The element may be rotated; the outline turns about the
center of its box. It must sit directly in a side's `elements` (not in a frame,
a mask, a boolean's operands or a background), needs a positive `size`, and its
slice name (`name`, else the element `id`) must be unique on its side. A
variant delta can set or replace `slice` through `properties`, as it does any
other property. `visibleWhen` and `constraints` apply as for any element.

A fold, score or perforation is a line, not a region: author it as a `vector`
whose `d` is an open path (`"M0 1 L180 1"`) with `output: "none"` and the
`edge`. Open subpaths stay open in the resolved `path` and in every cut file, so
a cutter scores the line once, where a thin rect would be cut along both long
edges. Closed subpaths stay closed, and a rect is always closed. A piece is cut
from a closed outline, so a vector with an open subpath is never a piece:
`resolveSlices` reports its `output` as `none` whatever the modifier says, an
export makes no piece of it and still draws its cut line, and `renderTemplate`
with `piece` naming it throws. Validation does not refuse it, since a slice
never changes how a side paints; `templateHints` reports `slice_open_piece` for
one that says `output: "piece"` (or leaves it at the default). A vector with a
live `boolean` is not read for open subpaths.

`resolveSlices(template, { frameName, values, variantId, resize, pathOp })`
returns a side's shown slices after the variant, values and relayout, sorted by
`order` then document order. Each has an SVG `path` in trim coordinates, closed as its shape is
and its `box`, the axis-aligned bounds of that path, plus `name`, `fillRule`,
`output`, `edge`, resolved `bleed` sides and `order`. Pass the same `pathOp` as
for `compile` to recompute a vector's live `boolean`; without it the cached `d`
is the outline.

To render one piece as a raster, pass `piece` (a slice name or id) to
`renderTemplate`, with the side in `frameNames` if it is not the first. The
result is the slice's `box` grown by its `bleed`, at the render's scale, cut
from the side's whole composite: every layer, above and below the slice shape,
with the shape painted as normal. Art that runs to the trim keeps running into
the template's `bleed` where the piece's bleed reaches past it. Unless the
outline is exactly its box (an unrotated rect with square corners), everything
outside the outline grown by the bleed is transparent; with per-side bleeds the
largest side sets that growth. The frame's `piece` gives the box's place in the
pixels, as `trim` does for a bleed render. `piece` takes the place of `bleed`,
and a slice with `output: "none"` can be rendered by name. An unknown name
throws.

## Spot colours

From 1.7 a `rect` or `vector` can print its fill or its stroke in a named spot
ink, as a white ink, foil or varnish layer does:

```jsonc
"properties": {
  "fill": "#ffffff",
  "spot": {
    "fill": { "spot": "White", "tint": 1, "alt": "#ffffff", "overprint": true },
    "stroke": { "spot": "Gold Foil" }
  }
}
```

`spot` names the ink, exactly as the press or RIP expects it. `tint` is in
`[0, 1]` and defaults to 1. `alt` is the colour every output but a vector PDF
paints, at the tint, and a viewer without the ink shows; it defaults to the layer's own
colour, the lead colour of its first fill or its stroke colour. `overprint`
defaults to false; set it for a finishing layer so the ink prints over the
artwork beneath rather than knocking it out.

A spot fill replaces every fill of the layer with one solid in `alt`, and a
spot stroke drops a gradient for a solid. A spot stroke on a layer without a
stroke draws nothing. An inherited `spot.*.alt` also overrides a variant's
`fill` or `stroke` color. Set `"spot": {}` in the variant to clear the spot ink,
or replace `spot` to change it. A vector PDF paints each spot in a
`/Separation` colour space whose tint transform runs from white to `alt` in RGB, with an
overprinting ExtGState when asked. Raster outputs, Studio's canvas among them,
paint what that transform gives at the tint: `alt` mixed with white, each
channel `255 - (255 - c) * tint`, so a 0.5 tint of `#d4af37` paints `#ead79b`,
as the PDF prints it lighter. A layer the PDF has to draw as an image, such as
one with a shadow, loses its spot, with a `spot_rasterized` warning naming the
layer and the ink; an export reports it for each item.

Validation reports `invalid_spot` for an empty name, the names `All` and
`None` (which PDF reserves), and an `alt` that is not a colour. There is no
colour library: type the name your printer uses.

## Grid layout

A frame's `layout` is a flex layout (`direction`, as before) or a grid:

```jsonc
"layout": {
  "type": "grid",
  "columns": [120, "1fr", "2fr"],   // px, "auto" or "<n>fr"
  "rows": ["auto", 80],             // optional; extra rows are "auto"
  "gap": [8, 12],                   // one number, or [row gap, column gap]
  "padding": { "top": 16, "left": 16 }
}
```

Children fill cells row by row. A child's `layoutChild.column` and
`layoutChild.row` pin it to a 1-based track, or span an inclusive
`[first, last]` range. A column span has to lie within `columns`; rows are
added as needed. A child with `width` or `height` set to `fill` stretches to
its cell, `hug` takes its content's size, and otherwise it keeps its own size
at the cell's top left. `fr` tracks need the frame's size on that axis, and
`auto` tracks size to their largest single-track child.

## Adjustments

Any element, and the background, can carry `adjust`: per-layer tone applied as
the layer composites. On a frame or mask it adjusts the composited result.

```jsonc
"adjust": {
  "saturation": 1.2,   // 1 = unchanged, 0 = grey
  "contrast": 1.1,     // 1 = unchanged, about the mid grey
  "brightness": 0.95,  // 1 = unchanged, a multiplier
  "gamma": 0.9,        // 1 = unchanged, below 1 lifts the mid tones
  "sharpen": 0.5,      // 0 = none
  "preserveHue": true  // give up saturation rather than hue when a boost clips
}
```

It compiles through the engine's `buildAdjust`. A print render composes its
correction after it rather than replacing it.

## Background blur

Any element can carry `backdropBlur` (1.6): what lies beneath it is blurred
inside its shape before the element paints, so a translucent fill over it reads
as frosted glass. The value uses the same scale as `blur` and scales with the
element. The shape is the element's outline: a frame's rounded box, a rect's
corners, an ellipse, a vector's fill, an image's mask, else its box. It is
painted at render time, so it follows whatever is placed beneath it, such as a
record's photo. It sees only what has been composited into the layer it is
drawn into: inside a frame with `isolate`, `opacity` below 1, `blendMode`,
`blur`, `shadow` or `adjust`, that is the frame's own content.

```jsonc
{ "id": "glass", "type": "rect", "backdropBlur": 24,
  "properties": { "fill": "#ffffff40", "cornerRadius": 16 } /* … */ }
```

## Grain and halftone

Two entries of an element's `effects` (1.7) texture its pixels, after
`adjust` and before blur, shadows and opacity. Sizes are design px and scale
with the element, so a 2× export looks the same, only sharper. An element
takes at most one of each.

```jsonc
"effects": [
  { "type": "grain", "amount": 0.3,      // 0 to 1
    "size": 1,                           // one grain's side; default 1
    "monochrome": true,                  // default true; false for colour grain
    "blendMode": "overlay",              // normal, overlay, soft-light, multiply, screen
    "seed": 7 },                         // 0 to 65535; default 0
  { "type": "halftone", "cellSize": 6,   // one cell's side
    "shape": "round",                    // round (default), line, square
    "angle": 45,                         // default 45, or 0 for cmyk
    "mode": "mono",                      // mono (default) or cmyk
    "anchor": "page",                    // page (default) or element
    "invert": false,                     // dots for light instead of dark
    "color": "#000000",                  // the ink, mono only
    "background": "#ffffff" }            // paper under the dots; default none
]
```

Grain is seeded, never random: one seed paints the same pixels in Studio, the
CLI and every worker. `"cmyk"` draws four screens at C 15°, M 75°, Y 0° and
K 45°, each turned by `angle`, multiplied together. It is a visual effect, not
colour separations. A screen printed at a DPI, one design px per dot, has
`dpi / cellSize` lines per inch.

`anchor` says where the screen sits. `"page"` lays one screen over the whole
side from its top-left, in design px, as print does: elements that meet share
one grid with no seam, and a rotated element keeps the screen's angle. The
screen stays on the side in every render: with or without bleed, trimmed, cut
into slice pieces, imposed on a sheet and in Studio at any zoom. `"element"`
starts the grid at the element's own corner and turns it with the element.

A solid fill keeps full dots right up to its edge, which clips them, so bold
text stays crisp. Soft alpha, such as a gradient to transparent or a blurred
image, breaks into dots that shrink with the alpha. Both draw as an image in a vector PDF, with a
`vector_rasterized` warning (`spot_rasterized` on a layer with a spot ink), which an export
lists once per side as an info line rather than per item, and need a CanvasKit build with runtime effects
(the default build has them); without them the element paints unchanged with
an `effect_unsupported` warning.

## Image focus and crop

`crop` selects part of an image's source before `fit` places it, as fractions of
the source's width and height; it has to lie inside the image. `focus` is the
point, as `[x, y]` fractions, that `cover` keeps centred, as near as the
source's edges allow. `tile` repeats the whole source and ignores `crop`.

```jsonc
"properties": {
  "src": "{{photo}}", "fit": "cover",
  "focus": "{{photo_focus}}",                           // or [0.4, 0.3]
  "crop": { "x": 0.1, "y": 0, "width": 0.8, "height": 1 }
}
```

Photos differ per record, so `focus` also takes an `"x,y"` string, which is how a
field supplies it. A value that does not read as a point in `[0, 1]` falls back
to the centre; `parseImageFocus` and `formatImageFocus` convert between the two
forms.

## Strokes and corners

A stroke's `align` is `center` (the default), `inside` or `outside`, and every
stroked `rect`, `image`, `vector`, `frame` and `text` honors it (see
[Text stroke](#text-stroke)). A rect, frame or
image strokes its outline inset or outset by half the width, following its
corners or mask. A vector strokes at twice the width, clipped to its own
interior or exterior under its `fillRule`, so an `evenodd` hole counts as
outside.

A stroke's `color` is a colour string or, from 1.6, a `linear`, `radial` or
`angular` gradient (see [Gradients](#gradients)). The gradient is placed in
the element's box exactly as a fill is, so an inside, centred or outside
stroke and its dashes all sample the same gradient as a fill would.

```jsonc
"stroke": { "width": 4, "align": "inside", "color": { "kind": "linear", "angle": 0, "stops": [ … ] } }
```

From 1.7 a `rect` or `frame` stroke's `width` can be one per side,
`{ top, right, bottom, left }`, each optional and 0 when left out, as a card
border or a divider line draws. Every other element keeps one number and
fails validation with an object. The stroke paints the band between the
outline moved out and moved in by each side's width, as `align` places it:
all inward for `inside`, all outward for `outside`, half each way for
`center`. Figma strokes a frame inside by default, so the plugin writes
`"align": "inside"` for one. A rounded corner's radius moves by its two
adjacent widths, one on each axis, so it turns elliptical where they differ;
with `cornerSmoothing` it moves by their mean. A sharp corner stays sharp,
so `join` does not apply. A `dash` runs around the whole outline along the
middle of the band, and each dash is cut to the band, so it is as thick as
the side it lies on; a trim cuts the same line. A gradient `color` fills the band as it would a uniform stroke.
Four equal sides draw as one width. `strokeSides` reads a width as each
side's, and `widestStroke` as its widest side.

```jsonc
"stroke": { "color": "#e5e7eb", "width": { "bottom": 1 }, "align": "inside" }
```

A `rect`, `frame` or `image` takes `cornerRadius` as one number or per
corner, `[topLeft, topRight, bottomRight, bottomLeft]`, and `cornerSmoothing`
from 0 to 1, Figma's corner smoothing. A frame applies them to its fill, its
stroke, its backdrop blur and, with `clipsContent`, its clip. A clipping frame
draws an `outside` stroke beyond its clip, so the clip never hides it. An
image applies them to its clip and its stroke; its `mask` wins over both.
Frame `cornerSmoothing`, per-corner image radii and image `cornerSmoothing`
need 1.7. A smoothed outline is a path, so PDF keeps it vector.

`trimStart` and `trimEnd` draw only part of a stroke, as fractions of
the outline's length from its start; `trimOffset` rotates that part along the
outline and wraps past its end. A start after the end swaps them. Each takes a
number or a string, so a field can drive it: `"trimEnd": "{{progress}}"`. A
string reads as a number, or with a trailing `%` as a percentage; one that
reads as neither leaves the default. Start and end clamp to `[0, 1]`.

A rect or frame trims clockwise from its top left corner. An image trims along
its mask. A vector trims along its own path, except that a vector drawing an
ellipse across its box, as Studio draws one, trims clockwise from the top like
a progress ring. The trim cuts the outline before any `dash`, so the pattern
starts at the trimmed start, and `cap` applies to the trimmed ends.

## Ellipses

There is no ellipse element. An ellipse is a `vector` whose `d` is two arcs
across its box, which the engine draws exactly as it would an ellipse node, and
which every 1.x reader already renders. A separate element would add nothing
to the picture and would make those files unreadable to older kits.

`ellipsePath(width, height)` writes that path, and `isEllipsePath(d, width,
height)` tells whether a path is one.

## Field keys

A field's key, and the id in a `{{id}}` token, matches `FIELD_ID`: a letter or
`_`, then letters, digits and `_`. `fieldKeyFrom(text)` makes one from any
text, such as a layer or column name: `First Name` and `firstName` give
`first_name`, `Año` gives `ano`, and `2nd` gives `_2nd`. Text with nothing
usable in it gives `field`, or the fallback passed as the second argument.

`FIELD_FORMATS` lists the values a field's `format` may take: `longText`,
`color`, `url`, `image` and `boolean`. A field without one is plain text.

All three come from `@freshcoat-js/coatfile/mustache`, which has no runtime
imports.

## Field patterns

A field's `pattern` is a JavaScript regular expression that `validateValues`
and workspace column checks enforce. It compiles with the `u` flag, so
`^\p{L}+$` matches letters in any script. A pattern that only parses without
`u`, such as `^\#\d+$` or `^[\w-.]+$`, compiles without flags instead. A
pattern invalid in both modes imposes no constraint, and the editor flags it as
not a valid regular expression.

Patterns are checked before they compile, so a pattern cannot stall validation:

- A pattern over 512 characters (`PATTERN_MAX_LENGTH`) is refused.
- A pattern that repeats a group which itself repeats, such as `(a+)+`,
  `(a*)*` or `(.*a){20}`, is refused. `{n}`, `{n,}` and `{n,m}` count as
  repeats.
- A pattern that repeats a group whose alternatives may overlap, such as
  `(a|aa)+` or `(\w|\d)*`, is refused. Any alternative that is not plain text
  (a class, `.` or an escape) counts as overlapping.
- A pattern that chains enough groups with overlapping alternatives to split
  a value more than 1,024 ways, such as eleven `(?:.|a)` in a row, is refused,
  even without an outer repeat. A variable quantifier before the chain that
  can stop on the chain's first characters counts as 256 ways, so
  `.*(?:.|a)(?:.|a)(?:.|a)b` is refused. In a pattern that does not start with
  `^`, a variable quantifier after the chain also counts as 256 ways, so
  `(?:.|a)(?:.|a)(?:.|a).*b` is refused.
- A pattern that puts two variable quantifiers able to match the same
  character next to each other, such as `\d*\d*` or `.*a.*`, is refused.
- A pattern with an inline modifier group (`(?i:...)`, `(?-i:...)`) is
  refused. Node 22 cannot compile them.
- A pattern with a backreference (`\1`, `\k<name>`) is refused.
- A value over 10,000 characters (`PATTERN_INPUT_MAX_LENGTH`) never matches a
  pattern. A pattern accepted only because a bounded repeat keeps its
  backtracking small, such as `^(\d{1,3}\.){3}\d{1,3}$`, or one with a group
  whose alternatives may overlap, such as `^(?:\d+|\.\d+)fr$`, has a lower cap of
  256 characters (`PATTERN_GUARDED_INPUT_MAX_LENGTH`);
  `patternInputMaxLength(pattern)` returns the cap for a pattern.

`validate` reports a refused pattern as `unsafe_field_pattern` on
`/fields/properties/<key>/pattern`. In `validateValues` and workspace column
checks a refused pattern imposes no constraint, like an invalid one, and
`patternProblem(pattern)` returns the message the editor shows. Compiled
patterns are cached in an LRU of 256 entries (`PATTERN_CACHE_MAX`).

## Fields a template reads

The main entry answers which fields a design uses.

- `elementFieldRefs(element)` lists the fields one element reads itself:
  `{{tokens}}` in its own properties (text, image, QR and barcode sources,
  colors) and the fields its `visibleWhen` tests. What it holds is left out.
- `templateFieldRefs(template)` lists every field the template reads: each
  side's background and elements, nested frame and mask children, and each
  variant's overrides (`variantFieldRefs`). `visibilityFieldRefs` lists only
  the fields a `visibleWhen` tests.
- `sampleValues(template)` is the declared defaults plus a stand-in for every
  blank field (`PLACEHOLDER_IMAGE` for a photo), so a template renders
  complete. A visibility field whose default is empty stays empty.
- `fieldTitle(id)` names a field in sentence case: `first_name` and
  `firstName` read "First name".
- `isSystemField(id, field)` is true for a field a pipeline fills rather
  than a person: `readOnly`, `x-source: "system"` or an id starting `$$`.

## Conditional visibility

`visibleWhen` on any element shows it only while a field is set, and drops it
before layout otherwise, so an auto-layout frame closes the gap it leaves:

```jsonc
{ "visibleWhen": { "field": "show_badge" } }                  // set
{ "visibleWhen": { "field": "title", "not": true } }          // not set
{ "visibleWhen": { "field": "tier", "equals": "gold" } }      // exactly "gold"
{ "visibleWhen": [{ "field": "show_badge" }, { "field": "photo" }] }  // all hold
```

"Set" means non-blank, except for a **toggle**: a field with `format: "boolean"`,
whose value is the string `"true"` or `"false"` and which is set only when
`"true"`. Values stay strings everywhere, so a toggle rides the same order,
share and validation paths as every other field. An unset toggle is its
`default` (or off), so it is never reported missing even when listed in
`required`.

An element with `hidden: true` (1.7) stays in the file but is never drawn,
whatever its `visibleWhen` says; a [variant](#variants) can show it again. Both
are applied before layout, and an element is drawn only when neither drops it.

`isElementVisible` and `fieldIsSet` are exported for a consumer that needs the
same answer compile gets. `isElementVisible` tests `visibleWhen` alone;
`pruneHiddenElements` also drops `hidden: true`.

## Variants

A variant is one version of the design, such as a colourway or a role: `{ id,
label, swatch?, overrides }`. Every variant shares the base's layers. Each
override names a side and may replace its `background` whole and carry element
deltas, matched by id at any depth, inside frames and masks too:

```jsonc
{
  "id": "title",
  "properties": { "color": "#ffffff" }, // merged into the element's own
  "pos": { "x": 40, "y": 24 },          // 1.4: replace the element's own
  "size": { "width": 200, "height": 32 },
  "rotation": 0,
  "opacity": 0.8,                       // 0..1
  "hidden": true                        // 1.4: leave the element out
}
```

An element can be hidden in the base with its own `hidden: true` (1.7): it stays
in the file but Default does not draw it. A delta with `hidden: false` shows it
in that variant, so a layer only some variants use is written once:

```jsonc
// in template_data
{ "id": "foil", "type": "rect", "hidden": true, "properties": { "fill": "#d4af37" } }
// in the "gold" variant's override
{ "id": "foil", "properties": {}, "hidden": false }
```

Whether an element is drawn is decided in this order:

1. a delta with `hidden: true` leaves it out; with several deltas for one
   element, any `hidden: true` wins over a `hidden: false`;
2. else a delta with `hidden: false` shows it;
3. else its own `hidden: true` leaves it out;
4. an element left in is then still tested by its `visibleWhen`, which a
   variant cannot change.

Leaving an element out leaves out everything inside it. A mask's shape is never
drawn itself, so `hidden` on it, in the base or a delta, is ignored; what the
mask holds is hidden as any element is. A hidden boolean operand drops out of
the combination. `isHiddenBy(element, delta)` answers steps 1 to 3 for one
element and its merged delta. A reader older than 1.7 does not know an
element's own `hidden` and draws the element in Default and in every variant;
`minimumFormatVersion` stamps 1.7 when an element uses it.

`properties` is required even when a delta changes only the shell, so write
`{}`. A 1.3 reader then still accepts the file, drops the keys it does not know
and draws the variant as a recolour only. A frame resized in a variant does not
re-place its children; a writer that moves them writes each move as its own
delta.

A variant can have its own `size`, such as a portrait or square version of a
landscape design:

```jsonc
{ "id": "portrait", "label": "Portrait", "size": { "width": 1200, "height": 1800 }, "overrides": [] }
```

The base is laid out at that size by its [constraints](#constraints) first,
and the variant's deltas apply to that layout, in its units. `variantSize(t,
variantId)` is the size a variant draws at (the template's when it has none),
which is what `renderTemplate` compiles at by default; `compile` needs a
`width` and `height` with that aspect. `variantBase(t, variantId)` is the base
laid out at the variant's size, before its deltas. `resizeTemplate` leaves a
sized variant as it is.

`DEFAULT_VARIANT_ID` (`"default"`) is how export file names, bindings and
pickers name Default, so no variant may take it. `variantIdFor(label, taken)`
makes an id from a label: accents stripped, lowercased, `-` between words,
`variant` when nothing is left, then `-2`, `-3` until it is neither in `taken`
nor `DEFAULT_VARIANT_ID`. It does not add the id to `taken`.

`closestVariant(t, aspect)` is the variant whose size is closest in aspect,
or undefined for Default, which wins a tie. `hasShapedVariants(t)` says
whether any variant's size changes the aspect. `isEmptyVariant(variant)` says
whether a variant draws exactly as Default.

`applyVariant(template, variantId, { hidden })` returns the template with one
variant applied, which is what `compile` draws for `variantId`. A hidden element
and everything inside it is removed by default (`hidden: "drop"`); `"keep"`
leaves it in with `hidden: true`, and without `hidden` where the variant shows
it, for an editor that still lists it. A mask's shape is never drawn
itself, so hiding it has no effect. The input is not mutated, `variants` is
kept, and an unknown id throws a `CoatError` with code `unknown_variant`. `compile` applies the
variant before `resize`, so its backgrounds and moved layers are laid out with
everything else.

Several overrides may name the same side; they apply in order. Reading them
back follows the same rule `applyVariant` draws by: `variantDeltas(t,
variantId)` maps each side's name to its `SideDeltas`, `{ background,
elements }`, with the last background and one merged delta per element id;
`sideDeltas(t, variantId, sideName)` is one side's. `mergedElementDelta(t,
variantId, sideName, elementId)` is one element's merged delta: later
`properties` merge over earlier ones, and a later shell field replaces an
earlier one only when it is set. An element is hidden when any of its deltas
says `hidden: true`, so a later `hidden: false` does not show it again.
`hiddenElementIds(t, variantId, sideName)` lists the ids a side hides, the
base's own `hidden` included and Default's with no variant, and
`sideBackground(t, variantId, sideName)` is the background it sets. An absent
or unknown variant id reads as having no deltas. `VARIANT_SHELL_KEYS` lists the shell
fields a delta can carry, and `isEmptyDelta(delta)` says whether it carries
nothing beyond its id.

`diffElement(base, next, { epsilon })` is the delta that turns one version of
an element into another, or undefined when they draw the same. `properties`
holds each key `next` sets to a different value; a key it removes is left out,
since a delta cannot remove one. A frame's `children` and a mask's `mask` and
`children` are never diffed, because each element inside gets its own delta.
A shell field is kept where `next` sets it and it differs from `base`'s, an
omitted one read as compile draws it: `pos` `{ x: 0, y: 0 }`, `rotation` 0,
`opacity` 1. It never sets `hidden`. Values compare with `sameJson(a, b, {
epsilon })`, which ignores key order, reads a missing key as `undefined` and
treats numbers less than `epsilon` apart as equal (exact by default).
`backgroundSwatch(background)` is the colour a background suggests for a
variant's swatch: a rect's fill, its first gradient stop or pattern colour,
undefined for an image or a `{{field}}` colour.

`validate` checks `{{field}}` references in variant backgrounds and deltas as it
does in the design, with paths under `/variants/<i>/overrides/<j>/`.
`checkVariants(template)` is a separate lint that never fails validation; it
returns `VariantIssue`s with the variant id, the side, the element id and a path:

| Code | Means |
|---|---|
| `variant_orphan_override` | a delta whose id is no element on its side; it is skipped when drawing |
| `variant_empty_override` | a delta with empty `properties` and no other field |
| `variant_shadowed_spot_override` | a delta's `fill` or `stroke` is painted over by an inherited `spot.*.alt`; clear or replace `spot` in the variant |

## Rendering

The supplied rendering path uses CanvasKit (WASM Skia). Text layout and painting
use CanvasKit Paragraph, keeping measurement and shaping on the same
implementation. See [`@freshcoat-js/engine`](../engine) for the scene model and runtimes.

## Fonts

A `local` font's files travel inside the template, so handing someone the
template hands them the font. Embed only a font whose license allows that.

`collectFontRequests` lists the families a template needs and where each is
declared, including the families a variant's deltas and barcodes bring in.

`fontUsage(template)` maps each family to the weights it is used at and
whether any of it is italic, across text, spans, barcodes and variants.
`googleCss2Url(family, weights?, italic?)` builds the Google Fonts css2
stylesheet URL for those, and `fontRequestKey(request)` names the bytes a
request resolves to, for a cache. Those two come from
`@freshcoat-js/engine`. `fontUsage` and `defaultFontFamily` also come from
`@freshcoat-js/coatfile/fonts`, which leaves out the font loaders:

```ts
import { googleCss2Url } from "@freshcoat-js/engine";
import { fontUsage } from "@freshcoat-js/coatfile/fonts";

for (const [family, { weights, italic }] of fontUsage(template))
	console.log(googleCss2Url(family, weights, italic));
```

### Resolving fonts

`resolveTemplateFonts(template, options)` loads every font a template needs and
says where each came from. Studio resolves fonts this way, and a script or
server gets the same result:

```ts
import { resolveTemplateFonts } from "@freshcoat-js/coatfile";

const { fonts, declared, guessed, missing } = await resolveTemplateFonts(template);
// fonts: Map<family, bytes[]>
// declared: families the `fonts` block describes
// guessed: undeclared families the fallback found by name (Google Fonts by default)
// missing: families nothing produced bytes for; their text uses a fallback face
```

A family the `fonts` block does not describe is looked up through the
`fallback` option, by name and at only the weights the template uses it at
(text, spans, barcodes, in the base design and every variant). The default
fallback is `googleFonts({ fetch, load })`, built from the same `fetch` and
`load` options, so the lookup is on by default and sends family names from the
template to Google. Pass `fallback: null` to turn it off: only declared fonts
load and an undeclared family is reported as missing. A family that fails to
load is reported as missing and never takes the others with it.

A fallback is `{ id, load(family, weights) }`, where `load` resolves to the
font bytes and `id` namespaces the cache keys, so two fallbacks never share
cache entries. A host that must not send requests to Google can pass its own,
for instance one that reads from an internal mirror:

```ts
import { type FontFallback, resolveTemplateFonts } from "@freshcoat-js/coatfile";

const mirror: FontFallback = {
  id: "mirror",
  load: async (family) => {
    const res = await fetch(`https://fonts.internal/${encodeURIComponent(family)}.ttf`);
    return res.ok ? [new Uint8Array(await res.arrayBuffer())] : [];
  },
};

await resolveTemplateFonts(template, { fallback: mirror });
```

The options leave network and storage to the host:

- `fetch` carries every http(s) request. Use it to block the network, add a
  proxy or redirect to a mirror. When it is omitted the global `fetch` is used,
  limited to `https:` URLs; a `fetch` you pass is not limited.
- `load` reads a `local` font file whose `src` is a path rather than a data: or
  http(s) URL, as the engine's loaders do.
- `cache` keeps bytes across calls. A `Map<string, Promise<Uint8Array[]>>`
  works as is. `get` may also return a promise of `undefined` for a miss, so a
  cache can sit on disk. An empty result is deleted again, so a family that
  failed is retried on the next call.

```ts
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveTemplateFonts, type FontCache } from "@freshcoat-js/coatfile";
import { createRenderer } from "@freshcoat-js/engine";
import { loadCanvasKit } from "@freshcoat-js/engine/node";
import { renderTemplate } from "@freshcoat-js/coatfile/render";

const dir = ".font-cache";
const file = (key: string) => join(dir, encodeURIComponent(key));
const diskCache: FontCache = {
  get: (key) =>
    readFile(file(key), "utf8").then(
      (json) => (JSON.parse(json) as number[][]).map((b) => new Uint8Array(b)),
      () => undefined,
    ),
  set: async (key, pending) => {
    const bytes = await pending;
    if (bytes.length === 0) return;
    await mkdir(dir, { recursive: true });
    await writeFile(file(key), JSON.stringify(bytes.map((b) => [...b])));
  },
  delete: () => {},
};

const { fonts, missing } = await resolveTemplateFonts(template, {
  cache: diskCache,
  fallback: process.env.OFFLINE ? null : undefined,
});
if (missing.length) console.warn("no font for", missing.join(", "));

const renderer = await createRenderer({
  ck: await loadCanvasKit(),
  fonts: Object.fromEntries(fonts),
});
const frames = await renderTemplate(renderer, template, values);
```

`renderTemplate` loads only the families the template declares, through the
renderer and its loader, and reports one that fails as a `font_load_failed`
warning. It does not guess. Fonts given to the renderer first, through its
`fonts` option or `addFonts`, take the place of the declared ones, so resolving
first and handing the map over is how a render gets the Google guess.

`collectFontBytes(template, options)` is the declared-only form: the `fonts`
map of `resolveTemplateFonts` with `fallback: null`.

`templateFontRequests(template)` finds the same families as
`collectFontRequests` and adds the template's current weights to declared
Google css2 stylesheet URLs. This lets a saved descriptor load weights added
by later edits. Italic rows are added only when the URL already has an `ital`
axis. If the expanded request fails, `resolveTemplateFonts` retries the
authored URL before reporting the family as missing. Use this list when
building a font cache key or resolving fonts in a host application.

A `google` / `fontsource` descriptor points at a **stylesheet**, not a font
file, and what that stylesheet contains depends on who asks. Servers send an old
user-agent and get one unsubsetted TTF back. Browsers can't — `user-agent` is a
forbidden header there — so they get the modern answer: one `@font-face` per
weight × unicode subset, with `latin-ext` listed *before* `latin`. The coat engine
loads every face and orders the Latin-covering ones first, so `Map<family,
bytes[]>` holds several faces per family in the browser and one on a server.
Both are normal. (Taking the stylesheet's first url instead gives you a face
whose range starts at U+0100 — no A–Z — and every ASCII glyph paints as .notdef
with perfectly correct metrics.)

A **variable** family answers every requested weight with the *same* file, so
`Map<family, bytes[]>` holds one face covering 300–700 rather than three. The
weight is applied when the text is shaped, via the font's `wght` axis — see
the coat engine's `paragraph-layout`. Nothing here has to distinguish the two cases.

### Weights and variation axes

`weight` is any step from 100 (Thin) to 900 (Black). `variations` sets
variable-font axes by OpenType tag: `{ "wdth": 85, "opsz": 14, "GRAD": -50 }`.
A `wght` entry overrides `weight`, which is how a weight between steps (350) is
written: the step stays as the value a static face is picked by. A span's
`variations` are merged over the element's. A static face ignores every axis,
and the stylesheet a `google` descriptor points at must request the axes a
template uses.

### OpenType features

`features` sets OpenType features by tag, on the element's `font` or a span's:
`{ "tnum": 1, "liga": 0, "ss01": 1, "salt": 2 }`. 1 turns a feature on, 0 off,
and a larger whole number picks an alternate. A span's `features` are merged
over the element's. A feature the face doesn't have is ignored.

### Vertical trim

`leadingTrim: true` on a text element is Figma's "Vertical trim: cap height to
baseline" — the cap line tucks against the box top. It is an **opt-in**, as in
Figma: without it the first baseline sits at half the leading plus the ascent,
which is where Figma puts it. (Compiling the trim by default lifted every block
by about `ascent − capHeight` — 0.39em in Vend Sans — above the layer it came
from.)

### Text on an arc

`arc` (1.6) sets a text element along a circle centered on its box, for seals,
badges and circular labels. Each hard line is one ring and nothing wraps.

```json
"arc": { "direction": "inside", "startAngle": 180, "align": "center" }
```

| Field | Meaning | Default |
|---|---|---|
| `radius` | Baseline radius of the first ring, in design units | Fits the glyphs inside the box |
| `startAngle` | Degrees clockwise from 12 o'clock where `align` anchors the ring | `0` |
| `direction` | `outside` reads clockwise with tops outward; `inside` reads counter-clockwise with tops inward | `outside` |
| `align` | `start`, `center` or `end` of the ring at `startAngle` | `center` |
| `sweep` | Spreads each ring's glyphs across this many degrees | Natural spacing |

Glyphs come from the same shaping as straight text, so ligatures, variable
axes and per-glyph font fallback carry over. Decorations are not drawn on an
arc.

### Text on a path

`path` (1.6) sets a text element along any path, as SVG's `<textPath>`. It
wins over `arc`. Each hard line is one baseline, the next a line height below
it, and nothing wraps.

```json
"path": { "ref": "swoosh", "startOffset": "50%", "align": "center" }
```

| Field | Meaning | Default |
|---|---|---|
| `d` | Path data in the element's own design units | |
| `ref` | Id of a sibling `vector` whose outline the text follows, rotation included | |
| `startOffset` | Where `align` anchors the text along the path: design units, or a share of its length as `"50%"` | `0` |
| `side` | `left` follows the path's direction; `right` reverses it | `left` |
| `align` | `start`, `center` or `end` of the text at `startOffset` | `start` |

One of `d` and `ref` is required; `d` wins when both are set. Each glyph is
placed by the middle of its advance. On an open path, a glyph whose middle
falls past either end is hidden; on a closed path the text wraps past the
start point, and only what would run more than a whole lap is hidden. Either
way the render reports a `text_path_overflow` warning naming the layer. A
`ref` that names no sibling vector hides the whole text the same way.

### Text stroke

`stroke` (1.7) outlines a text element's glyphs. It takes `color` (a colour
string or a gradient placed in the element's box), `width`, `join` and
`align`; `dash`, `cap` and the trims are not part of a text stroke.

```json
"stroke": { "color": "#e63946", "width": 2, "align": "outside", "join": "round" }
```

| `align` | Drawn as |
|---|---|
| `center` (default) | The stroke on the glyph edge, over the fill |
| `outside` | Twice the width, under the fill |
| `inside` | Twice the width, kept where the glyphs cover |

The stroke is the element's, so every span shares it. It follows straight,
arc and path text, ellipsized and shrink-fitted lines alike. Decorations are
not stroked. A PDF draws it as vector text (`Tr` 1, with `Tr` 7 clipping an
`inside` stroke); a gradient stroke is rasterized with a `vector_rasterized`
warning, which an export lists once per side as an info line, unless the text
is drawn as outlines.

### Outlined text in a PDF

`pdfText: "outline"` (1.7) on a text element draws it in a vector PDF as the
outlines of its glyphs, with no font, whatever the export asks for: for a
logotype or a licensed face that must not travel in the file. It looks the
same but cannot be selected. A whole export does the same with
`renderCompiledPdf`'s `text: "outline"`. See the engine's
[Text as outlines](../engine/README.md#text-as-outlines).

### Per-span line height

A span's `font.lineHeight` (a number or `"auto"`) is that span's own line box,
not decoration: Figma lets one text layer set 132% on its first line and Auto on
the rest, and each line is stacked by the box its own spans ask for. Font sizes
come through fractional (Figma's are routinely 14.11, and rounding one to 14
costs a pixel per line down a block).

### `lineHeight: "auto"`

A text element may say `lineHeight: "auto"` instead of a number: the font's own
line box (typo ascent + descent + line gap), which is what a design tool shows
as "Auto" and what its auto-height layers are sized by. It is per family — Vend
Sans is 1.48 — so it can only be resolved once the font is known, which the
render does. `compile()` marks the node and leaves `1.2` on it as the value a
consumer that ignores the mark will use, so a family whose metrics never arrive
renders exactly as it did before.

## Text layout

A newline in `value` or a span's `text` is a hard line break; other runs of
whitespace collapse to one space (CSS `white-space: pre-line`).
`paragraphSpacing` adds that much space after each hard break, in the same units
as `size`, and shrink-to-fit and a hug height both count it.

`fit: "shrink"` lowers the font size, in whole pixels down to 8, until the text
fits the box's height. With `spans`, every span's size and letter spacing scale
by the same factor, searched on the largest span's size, so their proportions
hold.

`direction` is the paragraph's base direction for bidirectional text: `ltr`
(the default), `rtl`, or `auto`, which takes the first letter of the resolved
text (after `{{field}}` substitution), as HTML's `dir="auto"` does.

`align` is `left`, `center`, `right`, `justify`, `start` or `end`. `start` and
`end` follow the direction; `left` and `right` never flip. Without `align`, text
sets to `left`, or to `start` when a `direction` is given. A justified paragraph
stretches the spaces of every line but its last, which `alignLast` sets
(`start` by default, or any other `align` value). A line with no space to
stretch stays at its natural width.

## Walking elements

`childElements(el)` is what one element holds: a frame's children, or a mask's
shape followed by the content it masks. `walkElements(elements, visit)` visits
every element and everything nested in it, each before what it holds; a visit
that returns `false` skips that element's contents. `allElements(elements)` is
the same walk as a list.

### Text case

`case` is `upper`, `lower`, `title` or `original`. Title case capitalises a
letter whose preceding character is not a Unicode letter, number or underscore,
looking across span boundaries, so `élan émile` becomes `Élan Émile` and a word
split over two spans keeps one capital. `applyCase(text, mode, prevChar?)`
applies the same rule; pass `{ preserveLength: true }` to keep a character whose
cased form changes length (`ß` in upper case), so string indices stay stable.

## Internal

`@freshcoat-js/coatfile/internal` holds helpers the other Freshcoat packages
share. It is unstable: it can change or lose exports in any release, minor and
patch included, so applications should not import it.

## Spec

The format is defined by the zod schemas in `src/schemas.ts`; `validate()` is
the reference check, including the cross-field rules zod alone does not express.

Each error is `{ path, code, message }`, with `path` a JSON pointer. The
message is for people and may be reworded. An `unknown_field_reference` also
carries `field`, the id it names, and `role`: `"src"` for an image source,
`"condition"` for a `visibleWhen`, and `"text"` for a `{{token}}` anywhere else.

## Fixtures

`@freshcoat-js/coatfile/fixtures` exports two canonical templates and their expected
compile outputs for snapshot testing in consumers.

## Test runner

`bun test` runs the suite.

## License

Apache-2.0, see [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE).
