import { isDirectEntry } from '@agent/core/direct-entry';
import { pathResolver } from '@agent/core/path-resolver';
import { defineCatalogBackedActuator } from '@agent/core/actuator/actuator-sdk';
import { handleAction } from './wisdom-pipeline-helpers.js';
import { describeOps } from './op-catalog.js';
import { readWisdomJsonObjectAtPath } from './wisdom-persisted-json.js';
import {
  currentProcessArgv,
  runActuatorCli,
  runActuatorCliEntryPoint,
} from '@agent/core/cli-utils';

const main = async () => {
  const schema = readWisdomJsonObjectAtPath(
    pathResolver.rootResolve('knowledge/product/schemas/wisdom-action.schema.json'),
    'wisdom action schema'
  );
  await runActuatorCli({
    name: 'wisdom-actuator',
    args: currentProcessArgv(),
    handleAction,
    schema,
  });
};

if (isDirectEntry(import.meta.url, 'libs/actuators/wisdom-actuator/src/index.ts')) {
  void runActuatorCliEntryPoint(main, 'wisdom-actuator');
}

export {
  runIngestedOntologyCandidateExtraction,
  runOntologyCandidateExtraction,
} from './reasoning/reasoning-ops.js';
export { handleAction } from './wisdom-pipeline-helpers.js';
export const actuator = defineCatalogBackedActuator({
  id: 'wisdom-actuator',
  describeOps,
  handleAction,
});
export { dispatchWisdomOperation } from './decision-ops.js';
export { createWisdomDispatcher } from './wisdom-dispatcher.js';
export type { WisdomContext } from './contracts/wisdom-context.js';
export type { ExecutionKind, IdempotencyClass, WisdomReceipt } from './contracts/wisdom-result.js';
export type { WisdomOperationSpec } from './contracts/wisdom-operation.js';
export { validateWisdomRequest } from './contracts/wisdom-request.js';

export { describeOps };
