/**
 * Unified transport selection and factory for Shared Thought Space dialogue ports.
 */

import type { ThoughtDialoguePort, ThoughtDialogueTransportKind } from '@agent/shared-interaction';
import {
  GeminiLiveThoughtDialogueAdapter,
  type GeminiLiveDialogueOptions,
} from './gemini-live-adapter.js';
import {
  KyberionNativeThoughtDialogueAdapter,
  type KyberionNativeDialogueOptions,
} from './kyberion-native-adapter.js';

export interface SelectThoughtDialogueTransportInput {
  preferred?: ThoughtDialogueTransportKind;
  geminiLiveAvailable: boolean;
  localOnly?: boolean;
}

/**
 * Resolve which concrete realtime transport backs `ThoughtDialoguePort`.
 * `localOnly` always enforces Kyberion Native so audio stays on-box/tenant-scoped.
 */
export function selectThoughtDialogueTransport(
  input: SelectThoughtDialogueTransportInput
): 'kyberion_native' | 'gemini_live' {
  if (input.localOnly) return 'kyberion_native';
  if (input.preferred === 'kyberion_native') return 'kyberion_native';
  if (input.preferred === 'gemini_live') {
    return input.geminiLiveAvailable ? 'gemini_live' : 'kyberion_native';
  }
  return input.geminiLiveAvailable ? 'gemini_live' : 'kyberion_native';
}

export type CreateThoughtDialoguePortConfig =
  | { kind: 'kyberion_native'; options: KyberionNativeDialogueOptions }
  | { kind: 'gemini_live'; options: GeminiLiveDialogueOptions };

/** Instantiate a `ThoughtDialoguePort` for the selected realtime backend. */
export function createThoughtDialoguePort(
  config: CreateThoughtDialoguePortConfig
): ThoughtDialoguePort {
  if (config.kind === 'kyberion_native') {
    return new KyberionNativeThoughtDialogueAdapter(config.options);
  }
  return new GeminiLiveThoughtDialogueAdapter(config.options);
}
