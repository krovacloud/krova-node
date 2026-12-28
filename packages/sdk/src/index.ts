/**
 * `@krovacloud/sdk` — the official TypeScript SDK for the Krova Cloud API.
 *
 * @example
 * ```ts
 * import { KrovaClient } from "@krovacloud/sdk";
 *
 * const krova = new KrovaClient({ apiKey: process.env.KROVA_API_KEY! });
 * const cubes = await krova.cubes.list("space_123");
 * ```
 */
export {
  type AcceptedBackupShare,
  type AuthScheme,
  type Backup,
  type BackupListPage,
  type BackupShare,
  type BackupShareList,
  type BackupSharePage,
  type CancelCubeResult,
  type ConvertCubeResult,
  type CreateCubeInput,
  type CreateDomainInput,
  type CreatePreviewInput,
  type CreatePreviewResult,
  type CreateTcpMappingInput,
  type Cube,
  type CubeActionResult,
  type CubeBilling,
  type CubeSizeClass,
  type CubeSshInfo,
  DEFAULT_BASE_URL,
  type DeleteTemplate,
  type DemoteCubeResult,
  type Domain,
  type DomainListPage,
  type Image,
  KrovaClient,
  type KrovaClientOptions,
  type MigrateCubeResult,
  type Pagination,
  type Pool,
  type PoolMenu,
  type PoolMenuEntry,
  type PoolPreview,
  type PoolState,
  type PoolUsage,
  type Preview,
  type PreviewListPage,
  type PricingPool,
  type PricingTier,
  type PromoteCubeResult,
  type Region,
  type RequestableCubeBilling,
  type ResizeCubeInput,
  type ResizeCubeResult,
  type RestartCubeResult,
  type SetPoolInput,
  type SetPoolResult,
  type Snapshot,
  type SnapshotListPage,
  type Space,
  type TcpMapping,
  type TcpMappingListPage,
  type TemplateListPage,
  type TemplateRef,
  type WebhookListPage,
  type UndoCancelCubeResult,
  type UndoDemoteCubeResult,
  type UpdateCubeInput,
  type UpdateDomainInput,
} from "./client.js";
export {
  BILLING_REFUSAL_CODES,
  type BillingRefusalCode,
  BillingRefusedError,
  CUBE_SCOPED_KEY_CODE,
  CubeScopedKeyError,
  ExtendRefusedError,
  type ExtendRefusal,
  isBillingRefusalCode,
  KrovaError,
  type KrovaErrorBody,
  krovaErrorFrom,
  TerminationProtectedError,
  terminationProtectedFrom,
} from "./error.js";

export {
  CubeGuest,
  type FileInfo as GuestFileInfo,
  type GuestCommandOptions,
  GuestFiles,
  type GuestOutputChunk,
  type GuestOutputOptions,
  type GuestProcess,
  GuestProcesses,
  GuestRunTimeoutError,
  type GuestRunOptions,
  type GuestRunResult,
  GuestUnavailableError,
  GuestUnknownOutcomeError,
} from "./guest.js";

// Re-export the generated OpenAPI types for advanced/`.raw` consumers.
export type { components, paths } from "./generated/types.js";
