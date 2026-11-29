export type ReminderRequest =
  | { kind: 'schedule'; dueAt: number; delaySeconds: number; requestText: string; deliveryText: string }
  | { kind: 'cancel'; scope: 'latest' | 'all' | 'only' }
  | { kind: 'unsupported'; reason: string };

export interface Reminder {
  id: string;
  sourceEventId: string;
  requestText: string;
  deliveryText: string;
  createdAt: number;
  dueAt: number;
  expiresAt: number | null;
  status: 'pending' | 'delivered' | 'cancelled' | 'missed';
  origin: 'request' | 'legacy_audit';
  messageId?: number;
  deliveredAt?: number;
  updatedAt: number;
  reason?: string;
}

export interface ReminderApplication {
  kind: 'schedule' | 'cancel' | 'unsupported';
  reminderIds: string[];
  acknowledgement: string;
  reason?: string;
}
