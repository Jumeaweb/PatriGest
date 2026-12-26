export const inventoryFollowUpBucket = "inventory-follow-up";
export type InventoryFollowUpKind = "signature" | "transmission" | "acknowledgment" | "response";
export type InventoryFollowUpEvent = {
  id: string;
  version_id: string;
  event_type: InventoryFollowUpKind;
  occurred_on: string;
  recipient: string | null;
  note: string | null;
  transmission_id: string | null;
  recorded_by: string | null;
  recorded_at: string;
  published_at: string | null;
  storage_path: string | null;
  file_name: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  sha256: string | null;
  object_id: string | null;
  object_version: string | null;
};
export type InventoryFollowUpDisplay = Pick<InventoryFollowUpEvent,
  "id" | "event_type" | "occurred_on" | "recipient" | "note" | "transmission_id" | "file_name">;

export function inventoryFollowUpPath(dossierId: string, versionId: string, eventId: string) {
  return `protected-persons/${dossierId}/inventaires/${versionId}/suivi/${eventId}`;
}
