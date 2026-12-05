# lumiere — catalogs, persistence and the darkroom workflow (v0.5)

Replaces "one implicit library + JSON preset files" with a real catalog system
modelled on how a photographer actually works: a shoot is a unit, work moves
between machines, and nothing lives in a text file the user has to babysit.

## 1. Storage: one database, no localStorage

Everything persistent moves into IndexedDB `lumiere.v1` (migrated once from
the databases the app used before it was renamed, `photolab.v2` and
`photolab.catalog.v1`, plus the `photolab.presets.v1` localStorage key; the
sources are verified and then left in place, never deleted):

| store | key | contents |
|-------|-----|----------|
| `catalogs` | id | Catalog: name, created, modified, cover photo id, counts, notes |
| `photos` | id | PhotoEntry + `catalogId`, `variantOf`, `snapshots`, keywords, colorLabel |
| `thumbs` | photoId | JPEG blob (512 px) |
| `handles` | photoId | FileSystemFileHandle |
| `styles` | id | Preset + `folder`, `builtin`, `createdAt` |
| `settings` | key | app state: active catalog, view prefs, panel layout |

`localStorage` is used for nothing. Preset JSON import/export remains available
but is no longer the persistence mechanism — it is an interchange format.

`navigator.storage.persist()` is requested on first import so the browser does
not evict the catalog under storage pressure; the UI shows the granted/denied
state and the current usage from `navigator.storage.estimate()`.

## 2. Catalogs (shoots)

A **catalog** is a named set of photos — "Iceland 2026", "Studio: Anna", "Rolls
to scan". The app always has exactly one active catalog; switching is instant
(the store is keyed by `catalogId`, no reload).

- Create, rename, duplicate (structure only or with edits), delete (with a
  confirm that states no source files are touched).
- A catalog switcher in the top bar shows the active catalog and photo count.
- Photos can be **moved or copied between catalogs** (drag onto the switcher,
  or a context-menu "Move to / Copy to").
- The library view is always scoped to the active catalog.

## 3. Portability: the .lumiere bundle

Export and import operate on real archives, not JSON blobs:

- **Export catalog** → a `.lumiere` file (uncompressed ZIP written by rawcore;
  stored entries so it streams). Contains `catalog.json` (schema version,
  catalog record, photo entries with edit states, snapshots, keywords),
  `thumbs/<id>.jpg`, `styles.json`, and — when "include originals" is checked —
  `originals/<name>` with the RAW files themselves.
- **Import catalog** → reads a bundle, creates a catalog, restores edits,
  thumbnails and styles. Without originals it imports as **offline**: entries
  exist with thumbnails and edits, marked "source missing", and a
  **Relink** action re-attaches them to a chosen folder by filename + size
  (this is how a photographer moves a catalog between machines while the RAWs
  live on a NAS or an external drive).
- **Export selected photos** → the same bundle scoped to a selection, or plain
  originals, or rendered images (batch export, section 5).
- Bundles carry a `schemaVersion`; importing a newer one refuses with a clear
  message instead of corrupting the catalog.

Relink is also the answer to a moved folder in an existing catalog: any photo
whose handle no longer resolves is shown as offline with a Relink action rather
than silently failing.

## 4. Variants, snapshots and edit transfer

Real culling and looks work needs these three, all catalog-persisted:

- **Variants** (Capture One's virtual copies): a second develop state over the
  same source file, zero extra bytes. `variantOf` points at the parent; the
  library shows variants adjacent with a badge; "New variant" duplicates the
  current edit, "New variant from default" starts clean.
- **Snapshots**: named states inside one photo, switchable from a versions
  popover. Cheap way to keep "warm print" and "cold print" side by side.
- **Copy / paste / sync settings**: copy the develop state of one photo, paste
  onto one or many selected photos, with a scope dialog (tone / colour / film +
  process / geometry / crop) so a paste never carries a crop the user did not
  ask for. Geometry and grain seed are excluded by default, as presets are.

## 5. Batch work

- **Multi-select** in the library (click, shift-range, cmd-toggle, select-all).
- **Batch rate/flag/label**, batch delete-from-catalog, batch move/copy.
- **Batch export**: the export dialog applied to a selection, run sequentially
  through the existing export path with a progress list, per-photo naming
  tokens (`{name}`, `{n}`, `{stock}`, `{date}`), and a cancel that stops
  cleanly between photos.
- **Contact sheet** (the darkroom proof sheet): render the selection onto a
  sheet — configurable grid, frame numbers, filename captions, optional rebate
  border — as a single exported image. This is the analog-lab counterpart to
  batch export and the natural companion to picks/rejects.

## 6. Filtering and finding

Beyond min-rating/flags/text: colour labels (5, the Capture One convention),
keywords (free tags, autocomplete from existing), camera/lens/ISO facets, date
range, "has edits", "is variant", "offline". Filters combine, and a filter set
can be saved to the catalog as a **smart album**.

## 7. UI surfaces added

- Top-bar **catalog switcher** (name, count, switch/create/manage).
- **Catalog manager** dialog: list, rename, duplicate, delete, export, import,
  storage usage and persistence state.
- Library **selection toolbar** appearing on multi-select: rate/flag/label,
  copy/paste settings, move/copy to catalog, batch export, contact sheet.
- Develop **versions popover**: variants and snapshots.
- **Offline badge** on cards plus a Relink action.

## 8. Contract additions (frozen before implementation)

`CatalogStore` gains catalog CRUD, `moveTo/copyTo`, selection-aware queries,
variant/snapshot operations, style storage, settings, and bundle
export/import. `UiHooks` gains a `catalog` section mirroring it. rawcore gains
ZIP writing/reading (`bundle_begin/bundle_add/bundle_finish`,
`bundle_open/bundle_entry`) so archives stream without materializing in JS.
Exact signatures land in `web/src/types.ts` and docs/contracts.md section 11
before any implementation starts.
