export const PROJECT_DELIVERY_GRANT_CAPABILITY = 'factory.project_delivery';

export interface ProjectDeliveryGrantScope {
  organization_id: string;
  project_id: string;
  principal_id: string;
  allowed_paths: string[];
  phase_ids?: string[];
  budget: { currency: string; amount_minor: number };
}

export function normalizeProjectDeliveryGrantScope(
  input: ProjectDeliveryGrantScope
): ProjectDeliveryGrantScope {
  const identifier = (value: string) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
  if (
    !input ||
    ![input.organization_id, input.project_id, input.principal_id].every(
      (id) => typeof id === 'string' && identifier(id)
    )
  )
    throw new Error('Project delivery requires an organization, project and principal ID.');
  const pathPattern = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*(?:\/\*\*)?$/u;
  if (
    !Array.isArray(input.allowed_paths) ||
    !input.allowed_paths.length ||
    input.allowed_paths.some(
      (path) =>
        typeof path !== 'string' ||
        !pathPattern.test(path) ||
        path.split('/').some((part) => part === '.' || part === '..')
    )
  )
    throw new Error('Project delivery requires repository-relative paths or directory /** rules.');
  if (
    input.phase_ids !== undefined &&
    (!Array.isArray(input.phase_ids) ||
      !input.phase_ids.length ||
      input.phase_ids.some((id) => typeof id !== 'string' || !identifier(id)))
  )
    throw new Error('Project delivery Phase restrictions must contain valid IDs.');
  const budget = input.budget;
  if (
    !budget ||
    typeof budget.currency !== 'string' ||
    !/^[A-Z]{3}$/u.test(budget.currency) ||
    !Number.isSafeInteger(budget.amount_minor) ||
    budget.amount_minor < 0
  )
    throw new Error('Project delivery requires a budget in minor units.');
  return {
    organization_id: input.organization_id,
    project_id: input.project_id,
    principal_id: input.principal_id,
    allowed_paths: [...new Set(input.allowed_paths)].sort(),
    ...(input.phase_ids ? { phase_ids: [...new Set(input.phase_ids)].sort() } : {}),
    budget: { currency: budget.currency, amount_minor: budget.amount_minor },
  };
}

export interface ProjectDeliveryGrantUse {
  organization_id: string;
  project_id: string;
  principal_id: string;
  phase_id?: string;
  paths: readonly string[];
  grant_id?: string;
}

export function projectDeliveryGrantCovers(
  scope: ProjectDeliveryGrantScope | undefined,
  use: ProjectDeliveryGrantUse | undefined
): boolean {
  return Boolean(
    scope &&
    use &&
    scope.organization_id === use.organization_id &&
    scope.project_id === use.project_id &&
    scope.principal_id === use.principal_id &&
    (!scope.phase_ids || (use.phase_id && scope.phase_ids.includes(use.phase_id))) &&
    use.paths.length &&
    use.paths.every(
      (path) =>
        /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/u.test(path) &&
        path.split('/').every((part) => part !== '.' && part !== '..') &&
        scope.allowed_paths.some(
          (allowed) =>
            allowed === path || (allowed.endsWith('/**') && path.startsWith(allowed.slice(0, -2)))
        )
    )
  );
}
