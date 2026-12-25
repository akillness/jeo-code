/**
 * Shared action and result types for Computer Use execution.
 */
import type { ImageAttachment } from "../../ai/types";

export type ComputerActionName =
  | "screenshot"
  | "screen_info"
  | "click"
  | "right_click"
  | "middle_click"
  | "double_click"
  | "triple_click"
  | "move"
  | "drag"
  | "scroll"
  | "type"
  | "keypress"
  | "wait"
  | "batch";

export interface ComputerAction {
  action: ComputerActionName;
  x?: number;
  y?: number;
  fromX?: number;
  fromY?: number;
  text?: string;
  key?: string;
  deltaX?: number;
  deltaY?: number;
  duration?: number;
  button?: "left" | "right" | "middle";
  modifiers?: string[];
  display?: number;
  captureAfter?: boolean;
  settleMs?: number;
  maxSettleMs?: number;
  coordSpace?: "image" | "display";
  actions?: ComputerAction[];
}

export interface ExecuteComputerOptions {
  enabledOverride?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  cwd?: string;
  captureAfterDefault?: boolean;
  activeApp?: string;
  bundleId?: string;
  secureInputEnabled?: boolean;
  /** Internal flag used when a batch sub-action already passed policy/enabled checks. */
  skipRiskPolicy?: boolean;
}

export interface ComputerActionResult {
  success: boolean;
  output: string;
  error?: string;
  images?: ImageAttachment[];
  diffPct?: number;
  hash?: string;
  dtMs?: number;
  mutationMayHaveOccurred?: boolean;
}
