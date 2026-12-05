// Sidecar module — develop settings written next to the RAW, so a catalog can
// be rebuilt from the files alone (docs/product.md finding 1).
//
//   ./format.ts  the file format, the parser, and the conflict rule
//   ./fs.ts      File System Access handles: permission, read, write, scan
//   ./sync.ts    the catalog side: modes, sync marks, apply, rebuild
//
// The module depends on ../library/validate for develop-state sanitization
// (pure data, no DOM, no IndexedDB — the same trust boundary the catalog
// database uses) and on nothing else in the app.

export {
  LEGACY_SIDECAR_FORMAT, LEGACY_SIDECAR_SUFFIX,
  MAX_SIDECAR_BYTES, MAX_SIDECAR_RECORDS, SIDECAR_APP, SIDECAR_FORMAT,
  SIDECAR_FORMAT_VERSION, SIDECAR_NOTE, SIDECAR_SUFFIX, SIDECAR_SUFFIXES,
  buildSidecar, isLegacySidecarName, isSafeFileName, isSidecarName,
  legacySidecarFileName, parseSidecar, recordFromEntry,
  recordHasWork, resolveConflict, sanitizeMeta, serializeSidecar,
  sidecarFileName, sidecarPayloadJson, sidecarSuffixOf, sourceNameFor, stateOf,
} from './format';
export type {
  ConflictDecision, ConflictReason, ConflictWinner, Sidecar, SidecarParse,
  SidecarParseStatus, SidecarPhoto,
} from './format';

export {
  SOURCE_EXTENSIONS, canWrite, ensurePermission, isDirHandle, isSourceName,
  readSidecar, readSidecarHandle, removeSidecar, scanFolder, scanKey, writeSidecar,
} from './fs';
export type {
  DirHandleLike, FileHandleLike, FolderScan, PermissionState, ScannedFile,
  SidecarReadResult, SidecarReadStatus, SidecarWriteResult, SidecarWriteStatus,
  WritableLike,
} from './fs';

export {
  DEFAULT_SIDECAR_MODE, SETTING_SIDECAR_MODE, applySidecarGroups,
  applySidecarsFromDirectory, getSidecarMode, groupsFromDirectory, groupsFromScan,
  loadSyncMarks, markSynced, rebuildCatalogFromFolder, saveSyncMarks,
  setSidecarMode, syncedAt, writeCatalogSidecars, writeSidecarsFor,
} from './sync';
export type {
  PhotoWriteStatus, RebuildReport, SidecarApplyReport, SidecarCatalogDeps,
  SidecarConflict, SidecarGroup, SidecarMode, SidecarWriteReport, SyncMarks,
} from './sync';
