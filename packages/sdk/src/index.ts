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
  type BackupShare,
  type BackupShareList,
  type CreateCubeInput,
  type CreateDomainInput,
  type CreatePreviewInput,
  type CreatePreviewResult,
  type CreateTcpMappingInput,
  type Cube,
  type CubeActionResult,
  type CubeSshInfo,
  DEFAULT_BASE_URL,
  type DeleteTemplate,
  type Domain,
  type Image,
  KrovaClient,
  type KrovaClientOptions,
  type Pagination,
  type Preview,
  type PricingTier,
  type Region,
  type ResizeCubeInput,
  type ResizeCubeResult,
  type RestartCubeResult,
  type Snapshot,
  type Space,
  type TcpMapping,
  type TemplateRef,
  type UpdateCubeInput,
  type UpdateDomainInput,
} from "./client.js";
export {
  ExtendRefusedError,
  type ExtendRefusal,
  KrovaError,
  type KrovaErrorBody,
  krovaErrorFrom,
  TerminationProtectedError,
  terminationProtectedFrom,
} from "./error.js";

// Re-export the generated OpenAPI types for advanced/`.raw` consumers.
export type { components, paths } from "./generated/types.js";
