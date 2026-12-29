/// <reference lib="esnext.disposable" preserve="true" />
export {
	A11Y_REPORT_FILE,
	type AuditEntry,
	type AuditFormat,
	type AuditOptions,
	type AuditReport,
	type AuditResult,
	type AuditSummary,
	type SarifLog,
	audit,
	auditExceedsThreshold,
	formatAuditMarkdown,
	formatAuditSarif,
	summarizeAudit,
} from './audit.js'
export {
	type BuildOptions,
	type BuildResult,
	type BuildStats,
	MANIFEST_FILE,
	build,
} from './build.js'
export {
	type A11yConfig,
	type GlimpseConfig,
	type LoadConfigOptions,
	type RendererConfig,
	type ResolvedA11yConfig,
	type ResolvedConfig,
	type ThemeConfig,
	defineConfig,
	loadConfig,
} from './config.js'
export type { Control, ControlValue } from './controls.js'
export { type DevServer, type DevServerOptions, startDevServer } from './dev.js'
export {
	DIFF_FILE,
	RELEASES_FILE,
	type DiffEntry,
	type DiffFormat,
	type DiffReport,
	type DiffStatus,
	type ReleaseEntry,
	type ReleaseIndex,
	decodeDiffReport,
	decodeReleaseIndex,
	diffEntryId,
	formatDiffMarkdown,
	parseDiffEntryId,
} from './diff-report.js'
export {
	type EntryImpact,
	type ExampleImpactGroup,
	type FindingKind,
	type ImpactFinding,
	type ImpactTier,
	type ReleaseVerdict,
	analyzeEntryImpact,
	buildUpgradePrompt,
	groupExampleImpacts,
	summarizeReleaseVerdict,
} from './diff-impact.js'
export { GlimpseError } from './errors.js'
export {
	type InitOptions,
	type InitResult,
	type ProjectProfile,
	type StarterFramework,
	detectProject,
	init,
} from './init.js'
export type { InteractionState, InteractionStep, SpecFence } from './markdown.js'
export {
	ENVIRONMENTS,
	type Manifest,
	type ManifestExample,
	type ManifestVariant,
} from './manifest.js'
export {
	type MountContext,
	type PreviewCleanup,
	type PreviewContext,
	type PreviewModule,
	type PreviewWrapperProps,
	type Props,
	type Renderer,
	definePreview,
	defineRenderer,
} from './renderers/contract.js'
export type {
	A11yImpact,
	A11yNodeResult,
	A11yReport,
	A11yViolation,
	CanvasMessage,
	ElementInspection,
	ElementRect,
	HostMessage,
	PropValue,
	PropsPayload,
} from './runtime/protocol.js'
export {
	type AcceptBaselineOptions,
	type AcceptBaselineResult,
	type AcceptBaselinesOptions,
	type AcceptBaselinesResult,
	type CaptureStats,
	type DiffOptions,
	type DiffResult,
	type DiffSnapshotsOptions,
	type DiffSnapshotsResult,
	MAX_ACCEPT_BASELINE_BATCH,
	SNAPSHOT_FILE,
	type Snapshot,
	type SnapshotEntry,
	type SnapshotOptions,
	type SnapshotResult,
	acceptBaseline,
	acceptBaselines,
	decodeSnapshot,
	diff,
	diffSnapshots,
	snapshot,
	writeReleaseIndex,
} from './snapshot.js'
export type { SpecCase, SpecDoc, SpecNode, SpecStatus, SpecSuite } from './spec-doc.js'
