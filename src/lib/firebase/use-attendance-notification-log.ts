"use client";

import { httpsCallable } from "firebase/functions";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DashboardNotificationRow } from "@/components/dashboard/dashboard-notifications-modal";
import { ABSENCE_REASON_LABELS, isAbsenceReason } from "@/lib/firebase/attn-schema";
import { getFirebaseFunctions } from "@/lib/firebase/client-app";

export type AttendanceLogItem = {
  id: string;
  academyId: string;
  /** 3-B: 수업 지각(late)·하원(left) */
  kind: "present" | "late" | "absent" | "left";
  /** 2-I: 등원(arrival)·반 출결(class) — 그 전 기록은 arrival. 3-B 하원(departure) */
  context?: "arrival" | "class" | "departure" | "lesson";
  /** 3-C 개별 수업 알림 — 시작 시각·길이(분) */
  startTime?: string | null;
  durationMinutes?: number | null;
  /** 3-B 기록 날짜(서울) — 다시 보내기는 오늘 알림만 */
  date?: string | null;
  lateMinutes?: number | null;
  /** 3-B 출결 설정에서 꺼 둔 종류 — 학부모에게 가지 않고 기록만(★9) */
  muted?: boolean;
  /** 3-B 다시 보낸 알림 */
  resend?: boolean;
  /** "absence_period" = 기간 결석 요약 */
  origin?: string | null;
  classId?: string | null;
  className?: string | null;
  /** 2-J: 기록 취소 정정 알림이면 "cancel"(kind = 취소한 기록의 상태) — 그 전 기록은 record */
  action?: "record" | "cancel";
  /** 미등원 사유(AbsenceReason) — 사유 도입 이전 기록은 null */
  reason?: string | null;
  studentId: string;
  studentName: string;
  /** 알림을 받은 보호자 계정들 */
  parentUids: string[];
  senderRole: string;
  senderUid: string;
  senderDisplayName: string;
  parentDisplayName: string;
  source: string;
  createdAtMillis: number | null;
};

/**
 * 알림 기록 이름(2-I 결정 4장) — 등원 / 미등원 / 미등원(질병) / 수업 출석 · A반 / 수업 결석 · A반.
 * 기타(general) 사유는 생략.
 * 2-J 취소 정정 알림: 등원 취소 / 미등원 취소 / 수업 출석 취소 · A반 / 수업 결석 취소 · A반.
 */
export function attendanceKindLabel(item: {
  kind: AttendanceLogItem["kind"];
  reason?: string | null;
  context?: AttendanceLogItem["context"];
  className?: string | null;
  action?: "record" | "cancel";
  lateMinutes?: number | null;
  startTime?: string | null;
  durationMinutes?: number | null;
}): string {
  const cancel = item.action === "cancel";
  // 3-B 하원 / 하원 취소
  if (item.context === "departure") return cancel ? "하원 취소" : "하원";
  // 3-C 개별 수업 — "개별 수업 출석 · 15:10 50분"
  if (item.context === "lesson") {
    const what =
      item.kind === "late"
        ? `개별 수업 지각${!cancel && typeof item.lateMinutes === "number" ? ` ${item.lateMinutes}분` : ""}`
        : "개별 수업 출석";
    const when = item.startTime ? ` · ${item.startTime}${item.durationMinutes ? ` ${item.durationMinutes}분` : ""}` : "";
    return `${what}${cancel ? " 취소" : ""}${when}`;
  }
  if (item.context === "class") {
    const name = item.className ? ` · ${item.className}` : "";
    const what =
      item.kind === "late"
        ? `수업 지각${!cancel && typeof item.lateMinutes === "number" ? ` ${item.lateMinutes}분` : ""}`
        : item.kind === "absent"
          ? "수업 결석"
          : "수업 출석";
    return `${what}${cancel ? " 취소" : ""}${name}`;
  }
  if (cancel) return item.kind === "present" ? "등원 취소" : "미등원 취소";
  if (item.kind === "present") return "등원";
  if (isAbsenceReason(item.reason) && item.reason !== "general") {
    return `미등원(${ABSENCE_REASON_LABELS[item.reason]})`;
  }
  return "미등원";
}

function formatWhen(ms: number | null): string {
  if (!ms) return "시간 정보 없음";
  return new Date(ms).toLocaleString("ko-KR", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function dismissedStorageKey(scopeKey: string): string {
  return `attn_attendance_log_dismissed_v1_${scopeKey}`;
}

function loadDismissed(scopeKey: string): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(dismissedStorageKey(scopeKey));
    if (!raw) return new Set();
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.filter((x): x is string => typeof x === "string"));
  } catch {
    return new Set();
  }
}

function saveDismissed(scopeKey: string, set: Set<string>): void {
  try {
    const arr = [...set].slice(0, 500);
    localStorage.setItem(dismissedStorageKey(scopeKey), JSON.stringify(arr));
  } catch {
    // ignore quota/private mode
  }
}

export function useAttendanceNotificationLog(params: {
  academyId: string | null;
  limit?: number;
  includeAdminAll?: boolean;
  pollMs?: number;
  storageScopeKey: string;
}) {
  const {
    academyId,
    limit = 50,
    includeAdminAll = false,
    pollMs = 20_000,
    storageScopeKey,
  } = params;
  const [items, setItems] = useState<AttendanceLogItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDismissed(loadDismissed(storageScopeKey));
  }, [storageScopeKey]);

  const refresh = useCallback(async () => {
    if (!academyId && !includeAdminAll) {
      setItems([]);
      return;
    }
    setBusy(true);
    try {
      const fn = httpsCallable(getFirebaseFunctions(), "listAttendanceNotifications");
      const res = await fn({
        ...(academyId ? { academyId } : {}),
        limit,
      });
      const data = res.data as { items?: unknown };
      const next = Array.isArray(data.items)
        ? (data.items as AttendanceLogItem[])
        : [];
      if (!mountedRef.current) return;
      setItems(next);
      setError(null);
      setDismissed((prev) => {
        const idSet = new Set(next.map((x) => x.id));
        const filtered = new Set([...prev].filter((id) => idSet.has(id)));
        if (filtered.size !== prev.size) {
          saveDismissed(storageScopeKey, filtered);
          return filtered;
        }
        return prev;
      });
    } catch (e) {
      if (!mountedRef.current) return;
      setItems([]);
      setError(e instanceof Error ? e.message : "알림 기록을 불러오지 못했습니다.");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [academyId, includeAdminAll, limit, storageScopeKey]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!pollMs || pollMs < 5_000) return;
    const id = window.setInterval(() => {
      void refresh();
    }, pollMs);
    return () => window.clearInterval(id);
  }, [pollMs, refresh]);

  const visibleItems = useMemo(
    () => items.filter((x) => !dismissed.has(x.id)),
    [items, dismissed],
  );

  const modalItems = useMemo<DashboardNotificationRow[]>(
    () =>
      visibleItems.map((x) => ({
        id: x.id,
        title: `${x.resend ? "다시 알림 · " : ""}${attendanceKindLabel(x)} · ${x.studentName || x.studentId}${x.muted ? " (알림 꺼짐)" : ""}`,
        detail: `${formatWhen(x.createdAtMillis)} · ${x.senderDisplayName} · ${x.parentDisplayName} 학부모`,
      })),
    [visibleItems],
  );

  const dismissOne = useCallback(
    (id: string) => {
      setDismissed((prev) => {
        const next = new Set(prev);
        next.add(id);
        saveDismissed(storageScopeKey, next);
        return next;
      });
    },
    [storageScopeKey],
  );

  const dismissAll = useCallback(() => {
    setDismissed((prev) => {
      const next = new Set(prev);
      items.forEach((x) => next.add(x.id));
      saveDismissed(storageScopeKey, next);
      return next;
    });
  }, [items, storageScopeKey]);

  return {
    items,
    visibleItems,
    modalItems,
    count: visibleItems.length,
    error,
    busy,
    refresh,
    dismissOne,
    dismissAll,
  };
}
