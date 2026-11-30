import { pathToFileURL } from 'node:url';
import type { ValidateFunction } from 'ajv';
import { compileSchema, createAjv } from '../foundation/ajv.js';
import { pathResolver } from '../path-resolver.js';
import type { OutcomeContract } from '../task/outcome-contract.js';

export class ProjectDeliverableDecisionError extends Error {
  constructor(
    readonly code: 'scope' | 'accepting_party' | 'requirements' | 'closed',
    message: string
  ) {
    super(message);
    this.name = 'ProjectDeliverableDecisionError';
  }
}

/** A project scope commitment. Submission and acceptance are separate records. */
export interface ProjectDeliverable {
  deliverable_id: string;
  outcome: OutcomeContract;
  accepting_actor_id: string;
  /** Exact repository-relative code paths this commitment may change. */
  source_edit_paths?: string[];
}

export function assertProjectDeliverableAcceptingActor(deliverable: ProjectDeliverable): void {
  const actor = deliverable.accepting_actor_id;
  if (!actor.trim() || actor !== actor.trim())
    throw new Error('Project Deliverable requires an exact nonblank accepting actor ID.');
}

let validateDeliverables: ValidateFunction<ProjectDeliverable[]> | undefined;

export function parseProjectDeliverableCommitments(value: unknown): ProjectDeliverable[] {
  if (!validateDeliverables) {
    const schema = pathResolver.knowledge('product/schemas/project-record.schema.json');
    const ajv = createAjv();
    compileSchema(schema, ajv);
    validateDeliverables = ajv.getSchema<ProjectDeliverable[]>(
      pathToFileURL(schema).href + '#/properties/deliverables'
    );
  }
  if (!validateDeliverables?.(value)) throw new Error('Invalid project deliverables.');
  if (new Set(value.map((entry) => entry.deliverable_id)).size !== value.length)
    throw new Error('Duplicate project deliverable ID.');
  value.forEach(assertProjectDeliverableAcceptingActor);
  return value;
}

export interface DeliverableCriterionEvidence {
  criterion: string;
  evidence_refs: readonly string[];
}

/** Called after the surface has resolved the authenticated human and scoped evidence. */
export function validateProjectDeliverableAcceptance(input: {
  deliverable: ProjectDeliverable;
  actorId: string;
  artifactRefs: readonly string[];
  criterionEvidence: readonly DeliverableCriterionEvidence[];
}): void {
  const { deliverable } = input;
  if (!deliverable.accepting_actor_id.trim() || input.actorId !== deliverable.accepting_actor_id) {
    throw new ProjectDeliverableDecisionError(
      'accepting_party',
      'The designated accepting party must accept'
    );
  }
  if (!input.artifactRefs.length || input.artifactRefs.some((ref) => !ref.trim())) {
    throw new ProjectDeliverableDecisionError('requirements', 'A submitted artifact is required');
  }
  const criteria = new Set(
    deliverable.outcome.success_criteria.map((criterion) => criterion.trim())
  );
  if (!criteria.size || criteria.has('')) {
    throw new ProjectDeliverableDecisionError(
      'requirements',
      'The commitment must declare acceptance criteria'
    );
  }
  const evidenced = new Set<string>();
  for (const entry of input.criterionEvidence) {
    const criterion = entry.criterion.trim();
    if (!criteria.has(criterion) || evidenced.has(criterion)) {
      throw new ProjectDeliverableDecisionError(
        'requirements',
        'Invalid or duplicate criterion evidence'
      );
    }
    if (!entry.evidence_refs.length || entry.evidence_refs.some((ref) => !ref.trim())) {
      throw new ProjectDeliverableDecisionError('requirements', 'Every criterion needs evidence');
    }
    evidenced.add(criterion);
  }
  if (evidenced.size !== criteria.size) {
    throw new ProjectDeliverableDecisionError('requirements', 'Every criterion needs evidence');
  }
}
