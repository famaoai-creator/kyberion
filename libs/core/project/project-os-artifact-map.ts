import { defineCatalog } from '../foundation/governed-catalog.js';
import { pathResolver } from '../path-resolver.js';

export interface ProjectOperatingSystemArtifactMap {
  concept: string;
  layers: Array<{
    id: string;
    name: string;
    scope: 'project' | 'track' | 'mixed';
    artifacts: string[];
  }>;
  lifecycle: Array<{
    phase: string;
    scope: 'project' | 'track' | 'mixed';
    required: string[];
  }>;
  dependencies: string[][];
}

const PROJECT_OS_ARTIFACT_MAP_PATH = pathResolver.knowledge(
  'product/orchestration/project-operating-system-artifact-map.json'
);
const PROJECT_OS_ARTIFACT_MAP_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/project-operating-system-artifact-map.schema.json'
);
const projectOsArtifactMapCatalog = defineCatalog<ProjectOperatingSystemArtifactMap>({
  id: 'project-operating-system-artifact-map',
  path: PROJECT_OS_ARTIFACT_MAP_PATH,
  schema: PROJECT_OS_ARTIFACT_MAP_SCHEMA_PATH,
});

export function loadProjectOperatingSystemArtifactMap(): ProjectOperatingSystemArtifactMap {
  return projectOsArtifactMapCatalog.load();
}
