import type { DeliverableArtifactVersion } from '../project/project-deliverable-artifact.js';
/** Pure contracts shared by information asset catalogs, collectors and intake recipes. */
import type { StorageDataTier } from '../storage-layout.js';
export type InformationJson =
  null | boolean | number | string | InformationJson[] | { [key: string]: InformationJson };
export type InformationObject = { [key: string]: InformationJson };
export interface InformationAssetScope {
  tenant_slug: string;
  organization_id: string;
  project_id?: string;
}
export interface InformationAssetDefinition {
  asset_type: string;
  title: string;
  description: string;
  aliases: string[];
  schema_ref?: string;
  /** The Information Class this business recipe acts on. */
  information_class?: string;
  default_freshness_seconds: number;
}
/** Risk and priority input (1 low .. 4 critical). Never an authorization input. */
export type InformationImportance = 1 | 2 | 3 | 4;
export type PersonalDataPresence = 'none' | 'possible' | 'always';
/** Product base class: what a piece of information is (knowledge/product/orchestration/information-classes.json). */
export interface InformationClassDefinition {
  class_id: string;
  title: string;
  description: string;
  aliases: string[];
  broader?: string;
  default_importance: InformationImportance;
  tier_ceiling: StorageDataTier;
  contains_personal_data: PersonalDataPresence;
  ingest: 'allowed' | 'forbidden';
  retention_hint?: string;
  legal_basis?: string[];
}
/** Tenant narrowing of a product class, stored in the organization catalog. */
export interface TenantInformationClass {
  class_id: string;
  title: string;
  description?: string;
  aliases: string[];
  broader: string;
  default_importance?: InformationImportance;
  contains_personal_data?: PersonalDataPresence;
  ingest?: 'allowed' | 'forbidden';
}
export interface InformationAssetRef {
  kind: 'asset' | 'organization_service';
  id: string;
}
export interface InformationContainerRef {
  kind:
    | 'mailbox_query'
    | 'calendar'
    | 'storage_folder'
    | 'wiki_space'
    | 'chat_channel'
    | 'issue_project'
    | 'repository'
    | 'filesystem_path'
    | 'database'
    | 'other';
  provider?: string;
  ref: string;
}
/** Outcome of the last minimal read of an access route (`probe-access`). */
export interface InformationAccessProbe {
  at: string;
  status: 'ok' | 'empty' | 'failed';
  item_count?: number;
  content_sha256?: string;
  error?: string;
}
/**
 * Operator-attended read route: one read-only hosted tool of the reasoning
 * backend (hosted-tool-policy.json) called with exact arguments.
 */
export interface InformationAccessRoute {
  route: 'hosted_tool';
  tool: string;
  args: InformationObject;
  last_probe?: InformationAccessProbe;
}
/** A place known to hold information but not (yet) collected through a binding. */
export interface InformationAssetInventoryEntry {
  inventory_id: string;
  scope: InformationAssetScope;
  title: string;
  information_classes: string[];
  container: InformationContainerRef;
  asset_ref?: InformationAssetRef;
  importance?: InformationImportance;
  tier: 'confidential';
  authoritative: boolean;
  /** Connected location that now collects this place, when one exists. */
  location_id?: string;
  /** How an operator-attended capture reads this place (e.g. a claude.ai connector tool). */
  access?: InformationAccessRoute;
  reviewed_at: string;
  review_interval_seconds: number;
  notes?: string;
  enabled: boolean;
  version: number;
  updated_at: string;
}
export interface InformationAssetLocation {
  location_id: string;
  asset_type: string;
  scope: InformationAssetScope;
  binding_id: string;
  service_id: string;
  collector_id: string;
  selectors: InformationObject;
  tier: Exclude<StorageDataTier, 'public'>;
  authoritative: boolean;
  freshness_seconds: number;
  enabled: boolean;
  version: number;
  updated_at: string;
  information_classes?: string[];
  asset_ref?: InformationAssetRef;
  importance?: InformationImportance;
}
export interface RepositoryAssetProof {
  repository_id: string;
  artifact_ref: string;
  repository_path: string;
  branch: string;
  commit: string;
  blob: string;
  remote_url?: string;
}

export interface ManagedAssetDelivery {
  project_id: string;
  deliverable_id: string;
  delivery_receipt_id: string;
  acceptance_receipt_id: string;
  artifact_digest: string;
  artifact_refs: string[];
  artifact_versions?: DeliverableArtifactVersion[];
  delivered_at: string;
  dataset_artifact_ref?: string;
  additional_dataset_artifact_refs?: string[];
  repository_proofs?: RepositoryAssetProof[];
}

/** Durable resource in the catalog's organization custody. */
export interface ManagedInformationAsset {
  asset_id: string;
  kind: 'repository' | 'service' | 'dataset' | 'knowledge_collection';
  name: string;
  parent_asset_id?: string;
  deliveries?: ManagedAssetDelivery[];
  /** Derived in catalog reads from visible, versioned handovers. */
  current_delivery?: ManagedAssetDelivery;
  resource_refs: Array<
    | {
        kind: 'repository';
        ref: string;
        repository?: {
          kind: string;
          root_path?: string;
          default_branch?: string;
          remote_url?: string;
        };
      }
    | { kind: 'service_binding' | 'vault'; ref: string }
  >;
}

export interface InformationAssetCatalog {
  version: number;
  scope: InformationAssetScope;
  locations: InformationAssetLocation[];
  assets?: ManagedInformationAsset[];
  classes?: TenantInformationClass[];
  inventory?: InformationAssetInventoryEntry[];
}
export interface InformationAssetObservation {
  event_id: string;
  scope: InformationAssetScope;
  asset_type: string;
  location_id: string;
  binding_id: string;
  service_id: string;
  subject_id: string;
  change_id: string;
  event_type: string;
  source_url?: string;
  occurred_at?: string;
  observed_at: string;
  content_sha256: string;
  data: InformationObject;
}
export interface InformationAssetCoverage {
  status: 'complete' | 'partial' | 'failed' | 'full_sync_required';
  observed_at: string;
  page_count: number;
  accepted_count: number;
  covered_through?: string;
  reason?: string;
}
export interface InformationAssetServiceRequest {
  service_id: string;
  action: string;
  params: Record<string, unknown>;
}
export type InformationAssetServiceCall = (
  request: InformationAssetServiceRequest
) => Promise<unknown>;
