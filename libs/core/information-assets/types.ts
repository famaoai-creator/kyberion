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
  default_freshness_seconds: number;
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
        repository?: { kind: string; root_path?: string; default_branch?: string; remote_url?: string };
      }
    | { kind: 'service_binding' | 'vault'; ref: string }
  >;
}

export interface InformationAssetCatalog {
  version: number;
  scope: InformationAssetScope;
  locations: InformationAssetLocation[];
  assets?: ManagedInformationAsset[];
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
