export type ActivityCategory =
  | "ocr"
  | "texthook"
  | "intake"
  | "mining"
  | "obs"
  | "overlay"
  | "anki"
  | "system";

export type ActivityTone = "neutral" | "active" | "ok" | "warning" | "error";

export interface ActivityText {
  key: string;
  params?: Record<string, string | number>;
  fallback: string;
}

export interface ActivityTrackStatus {
  id: "ocr" | "texthook" | "intake" | "mining";
  category: ActivityCategory;
  tone: ActivityTone;
  status: ActivityText;
  detail?: string | null;
  active: boolean;
  updatedAt: number;
}

export interface ActivityEvent {
  id: number;
  ts: number;
  category: ActivityCategory;
  tone: ActivityTone;
  title: ActivityText;
  detail?: string | null;
}

export interface ActivitySnapshot {
  tracks: {
    ocr: ActivityTrackStatus;
    texthook: ActivityTrackStatus;
    intake: ActivityTrackStatus;
    mining: ActivityTrackStatus;
  };
  events: ActivityEvent[];
  totalRecorded: number;
}
