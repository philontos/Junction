import type { ContextMessage } from '../content.js';
import type { AgentItem } from '../session.js';
export function contentText(value: unknown): string;
export function projectContext(message: ContextMessage, runtime?: Partial<AgentItem>): AgentItem;
export function updateContextFields(message: ContextMessage | undefined, text: string, detail: string): ContextMessage | undefined;
export function legacyContext(row: unknown, id?: string): ContextMessage;
